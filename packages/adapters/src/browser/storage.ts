import {
  HlsDownloaderError,
  HlsDownloaderErrorCode as Code,
  type HlsInspection,
  type HlsStorageDownloadOptions,
} from '@hls-downloader/shared';
import { checkRecording, type RecordingBridgeFactory } from '../recording';
import { portableRejection } from '../selection';
import { assertActive } from './request';
import { ensureWasm, inspect_portable_browser } from './wasm';

const namespace = 'hls-downloader-v1';
const table = 'checkpoints';
const archiveLimit = 4 * 1024 * 1024; // continuous.rs default metadata budget
type Portable = NonNullable<RecordingBridgeFactory['portable']>;
type Context = NonNullable<Portable['offline']>;
type RecordV1 = {
  archive: Blob;
  revision: string;
  sealed: boolean;
  request: string;
  selection: string;
  context: Context;
};

function fail(code: Code, reason: string, phase = 'Inspect'): never {
  throw new HlsDownloaderError(code, 'Browser recovery failed (' + reason + ')', { phase, reason });
}

function reason(error: unknown) {
  if (error instanceof HlsDownloaderError) return error.reason ?? error.code;
  if (error instanceof DOMException) {
    if (error.name === 'QuotaExceededError') return 'Quota';
    if (['SecurityError', 'NotAllowedError'].includes(error.name)) return 'PermissionDenied';
    if (error.name === 'NoModificationAllowedError') return 'Conflict';
  }
  return 'Uncertain';
}

function prerequisites() {
  if (!globalThis.isSecureContext || !globalThis.crypto?.subtle) return 'SecureContextRequired';
  if (!navigator.locks?.request) return 'WebLocksUnavailable';
  if (!globalThis.indexedDB) return 'IndexedDBUnavailable';
  if (
    !navigator.storage?.getDirectory ||
    !globalThis.FileSystemFileHandle?.prototype.createWritable
  )
    return 'OPFSUnavailable';
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(namespace, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(table);
    open.onerror = () => reject(open.error);
    open.onblocked = () => {
      open.onsuccess = () => open.result.close();
      reject(new DOMException('Blocked', 'NoModificationAllowedError'));
    };
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

export async function inspectStorage(): Promise<NonNullable<HlsInspection['plan']['storage']>> {
  try {
    const missing = prerequisites();
    if (missing) return { available: false, reason: missing };
    await navigator.storage.getDirectory();
    (await database()).close();
    const { quota, usage } = (await navigator.storage.estimate?.()) ?? {};
    const full = quota !== undefined && usage !== undefined && usage >= quota;
    return {
      available: !full,
      reason: full ? 'Quota' : undefined,
      quotaBytes: quota?.toString(),
      usageBytes: usage?.toString(),
    };
  } catch (e) {
    return { available: false, reason: reason(e) };
  }
}

// Read, compare and replace in one transaction. A request success alone is not a commit.
function transaction(
  db: IDBDatabase,
  id: string,
  replace?: (previous?: RecordV1) => RecordV1 | undefined,
): Promise<RecordV1 | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(table, replace ? 'readwrite' : 'readonly');
    const store = tx.objectStore(table);
    const get = store.get(id);
    let next: RecordV1 | undefined;
    let failure: unknown;
    tx.oncomplete = () => resolve(next);
    tx.onabort = () => reject(failure ?? tx.error);
    get.onsuccess = () => {
      try {
        next = get.result;
        if (!replace) return;
        next = replace(next);
        if (next) store.put(next, id);
        else store.delete(id);
      } catch (e) {
        failure = e;
        tx.abort();
      }
    };
  });
}

async function digest(value: unknown) {
  const bytes = new TextEncoder().encode(
    JSON.stringify(value, (_, item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, item[key]]),
          )
        : item,
    ),
  );
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

async function locked<T>(
  taskId: string,
  work: (db: IDBDatabase, root: FileSystemDirectoryHandle, id: string) => Promise<T>,
): Promise<T> {
  if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 256)
    fail(Code.UNSUPPORTED_OUTPUT, 'InvalidTaskId');
  try {
    const missing = prerequisites();
    if (missing) fail(Code.UNSUPPORTED_OUTPUT, missing);
    const id = await digest(taskId);
    return await navigator.locks.request(
      namespace + ':' + id,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) fail(Code.RESUME_CONFLICT, 'TaskBusy');
        const db = await database();
        try {
          const root = await navigator.storage.getDirectory();
          return await work(db, root, id);
        } finally {
          db.close();
        }
      },
    );
  } catch (e) {
    if (e instanceof HlsDownloaderError) throw e;
    fail(Code.RESUME_IO_FAILED, reason(e));
  }
}

function absent(e: unknown) {
  if (!(e instanceof DOMException && e.name === 'NotFoundError')) throw e;
  return undefined;
}

export async function removeStoredDownload(taskId: string): Promise<void> {
  return locked(taskId, async (db, root, id) => {
    const dir = await root.getDirectoryHandle(namespace).catch(absent);
    await dir?.removeEntry(id + '.mp4').catch(absent);
    await transaction(db, id, () => undefined);
  });
}

async function readArchive(record: RecordV1, limit = archiveLimit) {
  if (!(record.archive instanceof Blob) || !record.archive.size || record.archive.size > limit)
    fail(Code.RESUME_INVALID, 'InvalidArchive');
  return new Uint8Array(await record.archive.arrayBuffer());
}

function exact(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) fail(Code.UNSUPPORTED_OUTPUT, 'OffsetOverflow');
  return value;
}

// OPFS exposes the old File until close. Keep one staged stream per engine
// boundary, and never publish a checkpoint for bytes still in that stream.
class MediaObject {
  private handle?: FileSystemFileHandle;
  private writer?: FileSystemWritableFileStream;
  private offset = 0;
  private root: FileSystemDirectoryHandle;
  private name: string;

  constructor(root: FileSystemDirectoryHandle, id: string) {
    this.root = root;
    this.name = id + '.mp4';
  }

  async inspect() {
    const dir = await this.root.getDirectoryHandle(namespace).catch(absent);
    const actual = await dir?.getFileHandle(this.name).catch(absent);
    if (this.handle && (!actual || !(await this.handle.isSameEntry(actual))))
      fail(Code.RESUME_CONFLICT, 'Conflict');
    this.handle = actual;
    return actual ? (await this.file()).size : undefined;
  }

  async file() {
    if (!this.handle) fail(Code.RESUME_INVALID, 'MissingMedia');
    const file = await this.handle.getFile();
    exact(file.size);
    return file;
  }

  async verifyLength(length: number) {
    if ((await this.file()).size !== length) fail(Code.RESUME_INVALID, 'LengthMismatch');
  }

  async create() {
    if ((await this.inspect()) !== undefined) fail(Code.RESUME_CONFLICT, 'Conflict');
    const dir = await this.root.getDirectoryHandle(namespace, { create: true });
    this.handle = await dir.getFileHandle(this.name, { create: true });
    await this.verifyLength(0);
  }

  async read(position: number, length: number) {
    const end = exact(position + exact(length));
    return new Uint8Array(await (await this.file()).slice(position, end).arrayBuffer());
  }

  private async open() {
    if (!this.handle) fail(Code.RESUME_INVALID, 'MissingMedia');
    const options = { keepExistingData: true, mode: 'exclusive' as const };
    this.writer = await this.handle.createWritable(options);
    return this.writer;
  }

  async truncate(position: number) {
    if ((await this.file()).size < position) fail(Code.RESUME_INVALID, 'LengthMismatch');
    const writer = await this.open();
    await writer.truncate(position);
    this.offset = position;
    await this.persist(position);
  }

  async append(position: number, bytes: Uint8Array<ArrayBuffer>) {
    const end = exact(position + bytes.length);
    if (!this.writer) {
      await this.verifyLength(position);
      await (await this.open()).seek(position);
      this.offset = position;
    }
    if (this.offset !== position) fail(Code.RESUME_CONFLICT, 'Conflict');
    await this.writer!.write(bytes);
    this.offset = end;
    return String(bytes.length);
  }

  async persist(position: number) {
    if (this.writer) {
      if (this.offset !== position) fail(Code.RESUME_CONFLICT, 'Conflict');
      await this.writer.close();
      this.writer = undefined;
    }
    await this.verifyLength(position);
  }

  async abort() {
    await this.writer?.abort().catch(() => {});
  }
}

export async function withStorage<T>(
  options: HlsStorageDownloadOptions,
  run: (portable: Portable) => Promise<T>,
): Promise<T & { file: File }> {
  if (
    !['create', 'resume'].includes(options.mode) ||
    [
      'transcode',
      'resume',
      'timeline',
      'durationLimit',
      'subtitleTracks',
      'audioTracks',
      'writable',
      'output',
      'maxBytes',
      'aria2',
      'filename',
      'missingSegments',
      'format',
      'split',
      'embeddedAudio',
      'subtitle',
      'playbackTarget',
      'primaryAudio',
      'finalizationStrategy',
    ].some((key) => (options as Record<string, unknown>)[key] !== undefined) ||
    options.decryption?.experimentalGcm
  )
    fail(Code.UNSUPPORTED_OUTPUT, 'InvalidStoreOptions');
  const { signal, url, variant, audio } = options;
  assertActive(signal);
  return locked(options.taskId, async (db, root, id) => {
    await ensureWasm();
    const request = await digest({ url, variant, audio });
    const media = new MediaObject(root, id);
    let record = await transaction(db, id);
    const size = await media.inspect();
    if (options.mode === 'create') {
      if (record || size !== undefined) fail(Code.RESUME_CONFLICT, 'TaskExists');
      const { quota, usage } = (await navigator.storage.estimate?.()) ?? {};
      if (quota !== undefined && usage !== undefined && usage >= quota)
        fail(Code.RESUME_IO_FAILED, 'Quota');
    } else {
      if (!record) fail(Code.RESUME_INVALID, 'MissingCheckpoint');
      if (record.request !== request) fail(Code.RESUME_CONFLICT, 'SelectionChanged');
    }
    const archive = record && (await readArchive(record));
    const info = archive && checkRecording(inspect_portable_browser(archive));
    if (
      record &&
      (info.revision !== record.revision ||
        !record.context ||
        typeof record.sealed !== 'boolean' ||
        !Array.isArray(record.context.audio) ||
        record.context.audio.length > 1 ||
        !Number.isSafeInteger(record.context.descriptors) ||
        record.context.descriptors < 128 ||
        record.context.descriptors > 0xffffffff ||
        typeof record.selection !== 'string')
    )
      fail(Code.RESUME_INVALID, 'InvalidCheckpoint');
    if (info) {
      const prefix = exact(Number(info.bytes));
      if (prefix && size === undefined) fail(Code.RESUME_INVALID, 'MissingMedia');
      if ((size ?? 0) < prefix || (info.terminal && size !== prefix))
        fail(Code.RESUME_INVALID, 'LengthMismatch');
    }
    let context = record?.context;
    let selection = record?.selection;
    // A Web Lock covers both records. Keep it until every Promise issued by WASM settles,
    // even when cancellation drops the Rust future in the middle of an OPFS close.
    let pending: Promise<unknown> | undefined;
    let closed = false;
    let denied = false;
    const operate = async (op: string, n: string, arg: unknown) => {
      assertActive(signal);
      if (op === 'inspect') {
        const current = await transaction(db, id);
        if (
          current?.request !== record?.request ||
          current?.selection !== record?.selection ||
          current?.revision !== record?.revision ||
          current?.sealed !== record?.sealed
        )
          fail(Code.RESUME_CONFLICT, 'Conflict');
        const length = await media.inspect();
        return [
          id + ':' + request + ':' + selection,
          length?.toString() ?? null,
          current ? await readArchive(current, exact(Number(n))) : null,
          current?.sealed ?? false,
        ];
      }
      if (op === 'commit' || op === 'seal') {
        const seal = op === 'seal';
        if (seal) await media.verifyLength(exact(Number(n)));
        const expected = seal ? String(arg) : n;
        const bytes =
          !seal && arg instanceof Uint8Array
            ? new Blob([arg as Uint8Array<ArrayBuffer>])
            : undefined;
        record = await transaction(db, id, (previous) => {
          if (
            (previous?.revision ?? '0') !== expected ||
            previous?.request !== record?.request ||
            previous?.sealed !== record?.sealed ||
            previous?.selection !== record?.selection
          )
            fail(Code.RESUME_CONFLICT, 'Conflict');
          if (seal && previous) return { ...previous, sealed: true };
          if (!context || !selection || !bytes || bytes.size > archiveLimit)
            fail(Code.RESUME_INVALID, 'InvalidArchive');
          return {
            context,
            selection,
            request,
            archive: bytes,
            revision: String(BigInt(n) + 1n),
            sealed: previous?.sealed ?? false,
          };
        });
        return;
      }
      const position = exact(Number(n));
      if (op === 'read') return media.read(position, Number(arg));
      if (record?.sealed) fail(Code.RESUME_CONFLICT, 'Conflict');
      if (op === 'create') {
        if (record?.revision !== '1') fail(Code.RESUME_CONFLICT, 'Conflict');
        return media.create();
      }
      if (op === 'truncate') return media.truncate(position);
      if (op === 'append' && arg instanceof Uint8Array)
        return media.append(position, arg as Uint8Array<ArrayBuffer>);
      if (op === 'persist') {
        const write = media.persist(position);
        return portable.watchWrite ? portable.watchWrite(write) : write;
      }
      fail(Code.UNSUPPORTED_OUTPUT, 'Unsupported');
    };

    const portable: Portable = {
      archive,
      offline: info?.terminal ? context : undefined,
      async bind(inputs) {
        const { snapshots, audioSelections } = inputs;
        const invalid = portableRejection(
          inputs,
          options.decryption,
          audioSelections.length ? 'exclude' : 'keep',
        );
        if (invalid === 'StableKeyVersionRequired') fail(Code.KEY_INVALID, invalid);
        if (invalid === 'UnsupportedEncryption') fail(Code.UNSUPPORTED_ENCRYPTION, invalid);
        if (invalid) fail(Code.UNSUPPORTED_OUTPUT, invalid);
        const descriptors = snapshots.reduce((n, [, s]) => n + s.metadata.segments.length, 0);
        selection = await digest(snapshots.map(([input, s]) => [input, s.url, s.text]));
        if (record && record.selection !== selection)
          fail(Code.RESUME_CONFLICT, 'SelectionChanged');
        context = {
          descriptors: Math.max(128, descriptors),
          audio: audioSelections.map(({ id, metadata }) => ({ id, metadata })),
        };
      },
      async store(op, n, data) {
        if (closed || pending) throw 'conflict';
        try {
          pending = operate(op, n, data);
          return await pending;
        } catch (e) {
          if (signal?.aborted) throw 'cancelled';
          if (e instanceof HlsDownloaderError) {
            if (e.code === Code.RESUME_INVALID) throw 'corrupt';
            if (e.code === Code.UNSUPPORTED_OUTPUT) throw 'unsupported';
          }
          const cause = reason(e);
          denied = cause === 'PermissionDenied';
          throw denied ? 'io' : cause.toLowerCase();
        } finally {
          pending = undefined;
        }
      },
    };
    try {
      const result = await run(portable);
      assertActive(signal);
      if (!record?.sealed) fail(Code.RESUME_INVALID, 'MissingSeal');
      const completed = checkRecording(inspect_portable_browser(await readArchive(record)));
      const output = await media.file();
      if (!completed.completed || completed.bytes !== String(output.size))
        fail(Code.RESUME_INVALID, 'IncompleteOutput');
      assertActive(signal);
      return { ...result, file: output };
    } catch (e) {
      assertActive(signal);
      if (denied && e instanceof HlsDownloaderError)
        fail(Code.RESUME_IO_FAILED, 'PermissionDenied', e.phase);
      throw e;
    } finally {
      closed = true;
      await pending?.catch(() => {});
      await media.abort();
    }
  });
}
