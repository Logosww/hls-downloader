import { HlsDownloader } from '../../packages/core/src/index';
import { BrowserAdapter } from '../../packages/adapters/src/browser/index';
import type { HlsDownloadControl } from '../../packages/shared/src';

const sdk = new HlsDownloader({ adapter: BrowserAdapter });
const url = location.origin + '/vod/media.m3u8?token=private';
const create = { taskId: 'test', mode: 'create', url, maxRetry: 1 } as const;
const resume = { ...create, mode: 'resume' } as const;
function check(value: unknown, detail: string) {
  if (!value) throw new Error(detail);
}
async function reject(promise: Promise<unknown>, code: string, reason?: string) {
  const error = await promise.then(
    () => null,
    (e) => e,
  );
  check(
    error?.code === code && (!reason || error.reason === reason),
    'Expected ' + code + ' ' + reason + ', got ' + JSON.stringify(error),
  );
  return error;
}
async function hash(blob: Blob) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())),
  ).join('.');
}
const folder = async () =>
  (await navigator.storage.getDirectory()).getDirectoryHandle('hls-downloader-v1');
async function media() {
  const dir = await folder();
  for await (const [, entry] of (dir as any).entries()) return entry as FileSystemFileHandle;
  throw new Error('No OPFS output');
}
async function baseline(url: string) {
  const chunks: BlobPart[] = [];
  const result = await sdk.downloadToWritable(
    { url, downloadConcurrency: 1 },
    new WritableStream({
      write(bytes) {
        chunks.push(Uint8Array.from(bytes));
      },
    }),
  );
  return { hash: await hash(new Blob(chunks)), report: result.report! };
}

// Leave the page with an OPFS close acknowledged and no matching checkpoint.
// Reload destroys the running WASM session and releases its Web Lock.
export async function suspendForRefresh() {
  const close = FileSystemWritableFileStream.prototype.close;
  let count = 0;
  const ready = Promise.withResolvers<string>();
  FileSystemWritableFileStream.prototype.close = async function () {
    await close.call(this);
    if (++count === 4) {
      ready.resolve(await hash(await (await media()).getFile()));
      await new Promise(() => {});
    }
  };
  return Promise.race([
    ready.promise,
    sdk.downloadToStorage(create).then(() => {
      throw Error('No unconfirmed boundary');
    }),
  ]);
}

export async function interrupt() {
  const { plan } = await sdk.inspect({ url, resume: true, probe: 'minimal' });
  check(
    plan.output === 'store-fmp4' &&
      plan.storage?.available &&
      plan.resumeSupported &&
      plan.resumeRequirements?.includes('ExclusiveStoreLease'),
    JSON.stringify(plan),
  );
  const put = IDBObjectStore.prototype.put;
  let reads = 0;
  IDBObjectStore.prototype.put = function (value, key) {
    if (this.name === 'checkpoints' && value.revision === '5') {
      // The uncommitted fragment is already visible in OPFS.
      throw new DOMException('full', 'QuotaExceededError');
    }
    return put.call(this, value, key);
  };
  try {
    const error = await reject(
      sdk.downloadToStorage({
        ...create,
        downloadConcurrency: 4,
        browserRequest: {
          fetch: async (input, init) => {
            if (input.endsWith('.ts')) reads++;
            return fetch(input, init);
          },
        },
      }),
      'RESUME_IO_FAILED',
      'Quota',
    );
    check(error.phase === 'Checkpoint' && reads >= 4, JSON.stringify({ error, reads }));
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  await sdk.removeStoredDownload(create.taskId);
}

export async function restore(before: string) {
  const handle = await media();
  const original = await handle.getFile();
  check((await hash(original)) === before, 'Refresh changed output');
  await reject(sdk.downloadToStorage(create), 'RESUME_CONFLICT', 'TaskExists');
  await reject(
    sdk.downloadToStorage({
      ...resume,
      browserRequest: {
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          return input === url
            ? new Response((await response.text()).replace('6.ts', 'different.ts'))
            : response;
        },
      },
    }),
    'RESUME_CONFLICT',
    'SelectionChanged',
  );
  check((await hash(await handle.getFile())) === before, 'Rejected selection modified media');
  await reject(
    sdk.downloadToStorage({
      ...resume,
      browserRequest: {
        fetch: async (input, init) =>
          input.endsWith('.ts') ? new Response(null, { status: 404 }) : fetch(input, init),
      },
    }),
    'RESUME_REPLAY_REQUIRED',
  );
  check((await hash(await handle.getFile())) === before, 'Missing replay truncated tail');
  const expected = await baseline(url);
  let control: HlsDownloadControl;
  const reads: string[] = [];
  const result = await sdk.downloadToStorage({
    ...resume,
    downloadConcurrency: 2,
    onDownloadControl(c) {
      control = c;
    },
    browserRequest: {
      fetch: async (input, init) => {
        if (input.endsWith('.ts')) {
          reads.push(input);
          if (reads.length <= 2)
            await control.setDownloadWindow({
              concurrency: reads.length === 1 ? 1 : 3,
              bufferBytes: 64 * 1024 * 1024,
            });
        }
        return fetch(input, init);
      },
    },
  });
  const { report, file } = result;
  check((await hash(file)) === expected.hash, 'Resumed output differs from baseline');
  check(
    report.inputs[0]!.committed === '10' &&
      report.downloadWindow?.revision === '2' &&
      BigInt(report.inputs[0]!.downloadedBytes) <
        BigInt(expected.report.inputs[0]!.downloadedBytes) &&
      report.inputs[0]!.committedBytes === report.inputs[0]!.downloadedBytes &&
      new Set(reads).size === reads.length,
    JSON.stringify({ report, reads }),
  );
  await reject(
    file.stream().pipeTo(
      new WritableStream({
        write() {
          throw { code: 'ExportFailed' };
        },
      }),
    ),
    'ExportFailed',
  );
  return expected.hash;
}

export async function offline(expected: string) {
  let requests = 0;
  const options = {
    ...resume,
    browserRequest: {
      fetch: async () => {
        requests++;
        throw Error('offline');
      },
    },
  };
  const { file, report } = await sdk.downloadToStorage(options);
  check(
    requests === 0 && (await hash(file)) === expected && report.inputs[0]?.downloadedBytes === '0',
    'Terminal replay used network',
  );
  const handle = await media();
  const writer = await handle.createWritable({ keepExistingData: true });
  await writer.seek(24);
  await writer.write(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
  await writer.close();
  const damaged = await hash(await handle.getFile());
  await reject(sdk.downloadToStorage(options), 'RESUME_INVALID');
  check(
    (await hash(await handle.getFile())) === damaged && requests === 0,
    'Corruption changed output',
  );
  await sdk.removeStoredDownload(create.taskId);
  await reject(sdk.downloadToStorage(resume), 'RESUME_INVALID', 'MissingCheckpoint');
}

export async function compete() {
  await reject(sdk.downloadToStorage(resume), 'RESUME_CONFLICT', 'TaskBusy');
  await reject(sdk.removeStoredDownload(create.taskId), 'RESUME_CONFLICT', 'TaskBusy');
}

export async function hold() {
  const controller = new AbortController();
  const gate = Promise.withResolvers<void>();
  const close = FileSystemWritableFileStream.prototype.close;
  FileSystemWritableFileStream.prototype.close = async function () {
    controller.abort();
    Object.assign(window, { releaseStore: gate.resolve });
    await gate.promise;
    await close.call(this);
  };
  try {
    await reject(sdk.downloadToStorage({ ...create, signal: controller.signal }), 'ABORTED');
  } finally {
    FileSystemWritableFileStream.prototype.close = close;
  }
  await sdk.removeStoredDownload(create.taskId);
}

export async function profiles() {
  const manifest = await (await fetch(url)).text();
  for (const [text, reason] of [
    [manifest.replace('#EXTM3U', '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT'), 'FiniteVodRequired'],
    [manifest.replace('0.ts', '#EXT-X-BYTERANGE:1024@0\n0.ts'), 'WholeResourcesRequired'],
  ] as const) {
    const browserRequest = { fetch: async () => new Response(text) };
    const { plan } = await sdk.inspect({ url, browserRequest, resume: true });
    check(plan.resumeSupported === false && plan.resumeReason === reason, JSON.stringify(plan));
    await reject(
      sdk.downloadToStorage({ ...create, browserRequest }),
      'UNSUPPORTED_OUTPUT',
      reason,
    );
  }
  for (const output of ['blob', 'writable'] as const) {
    const { plan } = await sdk.inspect({ url, probe: 'minimal', output, resume: true });
    check(
      !plan.resumeSupported && !plan.storage && !plan.capability?.supported,
      JSON.stringify(plan),
    );
  }

  for (const path of ['/vod/fmp4/media.m3u8', '/vod/master.m3u8']) {
    const url = location.origin + path;
    const expected = await baseline(url);
    const result = await sdk.downloadToStorage({ ...create, url });
    check((await hash(result.file)) === expected.hash, path);
    const again = await sdk.downloadToStorage({
      ...resume,
      url,
      browserRequest: {
        fetch: async () => {
          throw Error('offline');
        },
      },
    });
    check((await hash(again.file)) === expected.hash, 'Offline ' + path);
    await sdk.removeStoredDownload(create.taskId);
  }
}

type Stored = { archive: Blob };
async function checkpoint(change?: (record: Stored) => void) {
  const open = indexedDB.open('hls-downloader-v1');
  return new Promise<Stored>((resolve, reject) => {
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('checkpoints', change ? 'readwrite' : 'readonly');
      const cursor = tx.objectStore('checkpoints').openCursor();
      let record: Stored;
      cursor.onsuccess = () => {
        record = cursor.result!.value;
        if (change) {
          change(record);
          cursor.result!.update(record);
        }
      };
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        db.close();
        resolve(record);
      };
    };
  });
}

export async function encryption() {
  const url = location.origin + '/video/media.m3u8?token=private';
  const key = Uint8Array.from({ length: 16 }, (_, i) => 17 * i);
  const decryption = { keyResolver: async () => ({ key, version: 'v1' }) };
  const missing = await sdk.inspect({ url, output: 'store-fmp4' });
  check(missing.plan.resumeReason === 'StableKeyVersionRequired', 'Expected stable key warning');
  await reject(sdk.downloadToStorage({ ...create, url }), 'KEY_INVALID');
  await reject(
    sdk.downloadToStorage({ ...create, url, decryption: { keyResolver: async () => ({ key }) } }),
    'KEY_INVALID',
  );
  const put = IDBObjectStore.prototype.put;
  let failAt = '3';
  let sealed = 0;
  IDBObjectStore.prototype.put = function (value, key) {
    if (value.sealed) sealed++;
    if (value.revision === failAt || sealed === 2)
      throw new DOMException('full', 'QuotaExceededError');
    return put.call(this, value, key);
  };
  try {
    await reject(
      sdk.downloadToStorage({ ...create, url, decryption }),
      'RESUME_IO_FAILED',
      'Quota',
    );
    const before = await hash(await (await media()).getFile());
    const state = await checkpoint();
    const binary = new TextDecoder('latin1').decode(await state.archive.arrayBuffer());
    check(
      !binary.includes(new TextDecoder('latin1').decode(key)) &&
        ![binary, JSON.stringify(state)].some(
          (text) => text.includes('private') || text.includes('http://'),
        ),
      'Sensitive archive',
    );
    failAt = '';
    await reject(
      sdk.downloadToStorage({
        ...resume,
        url,
        decryption: { keyResolver: async () => ({ key, version: 'v2' }) },
      }),
      'RESUME_CONFLICT',
    );
    check((await hash(await (await media()).getFile())) === before, 'Key conflict mutated media');
    const error = await reject(
      sdk.downloadToStorage({ ...resume, url, decryption }),
      'RESUME_IO_FAILED',
      'Quota',
    );
    check(error.phase === 'Completed', JSON.stringify(error));
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  const options = {
    ...resume,
    url,
    browserRequest: {
      fetch: async () => {
        throw Error('offline');
      },
    },
  };
  const result = await sdk.downloadToStorage(options);
  const expected = await baseline(location.origin + '/vod/fmp4/media.m3u8');
  check((await hash(result.file)) === expected.hash, 'Encrypted MAP replay differs');
  await checkpoint((state) => {
    state.archive = new Blob([new Uint8Array([1]), state.archive.slice(1)]);
  });
  await reject(sdk.downloadToStorage(options), 'RESUME_INVALID');
  check(
    (await hash(await (await media()).getFile())) === expected.hash,
    'Bad archive mutated media',
  );
  await sdk.removeStoredDownload(create.taskId);
}

export async function permissions() {
  await sdk.downloadToStorage(create);
  const entry = await media();
  await (await folder()).removeEntry(entry.name);
  await reject(sdk.downloadToStorage(resume), 'RESUME_INVALID', 'MissingMedia');
  await sdk.removeStoredDownload(create.taskId);
  const getDirectory = navigator.storage.getDirectory;
  navigator.storage.getDirectory = async () => {
    throw new DOMException('revoked', 'NotAllowedError');
  };
  try {
    const { plan } = await sdk.inspect({ url, output: 'store-fmp4', probe: 'minimal' });
    check(
      plan.capability?.supported &&
        !plan.resumeSupported &&
        plan.storage?.reason === 'PermissionDenied',
      JSON.stringify(plan),
    );
    await reject(sdk.downloadToStorage(create), 'RESUME_IO_FAILED', 'PermissionDenied');
  } finally {
    navigator.storage.getDirectory = getDirectory;
  }
}
