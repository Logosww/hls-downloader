import { inspect } from '../inspect';
import { nodeTransport } from './request';
import { readBoundedResource } from '../bounded';
import { extractPosterFromBytes } from './poster';
import { finiteEngine } from '../engine';
import { transcodeFile } from './transcode';
import { assertActive, cancellable } from '../browser/request';
import { runMultiTrack, multiTrackCapabilities } from '../multitrack';
import {
  runRecording,
  recordingCapabilities,
  checkRecording,
  type RecordingBridgeFactory,
} from '../recording';
import { exportTimelineSubtitles } from '../timeline-subtitles';
import { timelineProfile } from '../timeline';
import { parseMediaMetadata, decryptionProfile } from '../keyed';
import { resolveMedia, selectAudio } from '../renditions';
import { withOperation, exportSubtitles } from '../prepared';
import {
  createAdapter,
  emitAdapterEvent,
  getDownloadProgress,
  getAdapterGlobalOptionsFromInternal,
  HlsDownloaderEvent,
  selectBestVariant,
  stripContext,
  ParseHlsCache,
  ResultCache,
  getCacheOwner,
  normalizeHlsError,
  type NodeRequestPolicy,
  type HlsDownloaderAdapterInternal,
  type HlsDownloaderDownloadOptions,
  type HlsDownloaderFetchOptions,
  type HlsDownloaderGlobalDownloadOptions,
  type HlsDownloaderTranscodeOptions,
  needsFfmpegTranscode,
  buildFfmpegOutputArgs,
  getDownloadOutputFilename,
  HlsDownloaderError,
  HlsDownloaderErrorCode,
  type ParseHlsResult,
  type Playlist,
  type Rendition,
  type Segment,
  type VariantSelectOptions,
  assertSupportedSegments,
} from '@hls-downloader/shared';
import {
  initFfmpeg,
  inspectRecoveryNative,
  probeNative,
  queryCapabilityNative,
  continuousCreate,
  continuousCommand,
  continuousRun,
  parseMediaPlaylistNative,
  parseHlsBytes,
  downloadAndMerge,
  extractPosterBytes,
  type NapiParseHlsResult,
  type NapiAria2Config,
} from './native.js';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, mkdtemp, link, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export type NodeAdapterResumeOptions = import('@hls-downloader/shared').HlsResumeOptions;
type DownloadOnlyOptions = {
  resume?: NodeAdapterResumeOptions;
} & import('@hls-downloader/shared').HlsFileFinalizationOptions;

export type NodeAdapterAria2Options = NapiAria2Config;
type AdditionalOptions = {
  aria2?: NodeAdapterAria2Options;
};
type DownloadResult = {
  filePath: string;
  totalSegments: number;
  report?: import('@hls-downloader/shared').HlsEngineReport;
};
export type HlsDownloaderNodeAdapter = HlsDownloaderAdapterInternal<
  AdditionalOptions,
  DownloadResult,
  DownloadOnlyOptions,
  {},
  Exclude<import('@hls-downloader/shared').HlsRecordingOutput, { type: 'blob' }>
>;

type NodeGlobalOptions = {
  trustedCredentialOrigins?: readonly string[];
  nodeRequestPolicy?: NodeRequestPolicy;
  download?: HlsDownloaderGlobalDownloadOptions;
  transcode?: HlsDownloaderTranscodeOptions;
} & AdditionalOptions;

function mergeFetchOptions(
  globalOptions: NodeGlobalOptions | null,
  options: Record<string, unknown>,
  onRedirect?: () => void,
) {
  const callOptions = stripContext(options) as HlsDownloaderFetchOptions;

  return {
    headers: globalOptions?.download?.headers,
    ...callOptions,
    browserRequest: nodeTransport(
      callOptions.url,
      globalOptions?.trustedCredentialOrigins,
      globalOptions?.nodeRequestPolicy,
      onRedirect,
    ),
  };
}

function mergeDownloadOptions(
  adapter: HlsDownloaderNodeAdapter,
  globalOptions: NodeGlobalOptions | null,
  options: Record<string, unknown>,
) {
  const callOptions = stripContext(options) as HlsDownloaderFetchOptions &
    HlsDownloaderDownloadOptions &
    AdditionalOptions;
  const transcode = callOptions.transcode ?? globalOptions?.transcode;

  return {
    ...mergeFetchOptions(globalOptions, options),
    headers: callOptions.headers ?? globalOptions?.download?.headers,
    filename: getDownloadOutputFilename(callOptions.filename, transcode),
    maxRetry:
      callOptions.maxRetry ?? globalOptions?.download?.maxRetry ?? adapter.segmentRetryAttempts,
    downloadConcurrency:
      callOptions.downloadConcurrency ??
      globalOptions?.download?.concurrency ??
      adapter.chunkDownloadConcurrency,
    transcode,
    aria2: callOptions.aria2 ?? globalOptions?.aria2,
    signal: callOptions.signal,
  };
}

let ffmpegInitialized = false;
type InstanceCache = { manifests: ParseHlsCache; posters: ResultCache<string> };
const caches = new WeakMap<object, InstanceCache>();

function manifestRequest(adapter: HlsDownloaderNodeAdapter, options: Record<string, unknown>) {
  const globals = getAdapterGlobalOptionsFromInternal<NodeGlobalOptions>(adapter, options);
  const request = mergeFetchOptions(globals, options);
  const owner = getCacheOwner(options);
  let cache = owner && caches.get(owner);
  if (!cache) {
    cache = { manifests: new ParseHlsCache(), posters: new ResultCache<string>() };
    if (owner) caches.set(owner, cache);
  }
  const policy = globals?.nodeRequestPolicy;
  const context = createHash('sha256')
    .update(
      JSON.stringify([
        [...new Headers(request.headers)],
        new URL(request.url).origin,
        globals?.trustedCredentialOrigins?.slice().sort() ?? [],
        policy?.publicOnly ?? false,
        policy?.allowedOrigins?.slice().sort() ?? null,
      ]),
    )
    .digest('hex');
  return {
    ...request,
    cache,
    context,
    signal: request.signal ?? new AbortController().signal,
    resume: Boolean(options.resume),
  };
}

function toParseHlsResult(napi: NapiParseHlsResult): ParseHlsResult {
  switch (napi.resultType) {
    case 'playlist':
      return {
        type: 'playlist',
        renditions: (JSON.parse(napi.playlists?.[0]?.renditionsJson ?? '[]') as Rendition[]).map(
          (r) => ({ ...r, uri: r.uri ?? undefined, language: r.language ?? undefined }),
        ),
        data: (napi.playlists ?? []).map((p) => ({
          name: p.name,
          bandwidth: p.bandwidth,
          uri: p.uri,
          resolution: p.resolution
            ? { width: p.resolution.width, height: p.resolution.height }
            : undefined,
          codecs: p.codecs,
          frameRate: p.frameRate,
          isAudioOnly: p.isAudioOnly,
          hasAlternateRenditions: p.hasAlternateRenditions,
          audioGroup: p.audioGroup,
          subtitlesGroup: p.subtitlesGroup,
          videoGroup: p.videoGroup,
        })),
      };
    case 'segment':
      return {
        type: 'segment',
        data: (napi.segments ?? []).map((s) => ({
          uri: s.uri,
          duration: s.duration,
          key: s.encryptionMethod ? { method: s.encryptionMethod } : undefined,
          discontinuity: s.discontinuity,
          isLive: s.isLive,
        })),
      };
    default:
      const message = napi.message ?? 'Unknown error';
      return {
        type: 'error',
        message,
        error: new HlsDownloaderError(HlsDownloaderErrorCode.MANIFEST_INVALID, message, {
          adapter: 'NodeAdapter',
        }),
      };
  }
}

const init: HlsDownloaderNodeAdapter['init'] = async function (
  this: HlsDownloaderNodeAdapter,
  options,
) {
  if (
    (
      getAdapterGlobalOptionsFromInternal<NodeGlobalOptions>(this, options ?? {}) as Record<
        string,
        unknown
      > | null
    )?.resume !== undefined
  ) {
    throw new HlsDownloaderError(
      HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
      'Recovery is a per-download option',
    );
  }
  // FFmpeg is loaded only by APIs that need it.
};

function ensureFfmpegLoaded(adapter: HlsDownloaderNodeAdapter, options: Record<string, unknown>) {
  if (ffmpegInitialized) return;
  emitAdapterEvent(adapter, options, HlsDownloaderEvent.FFMPEG_LOADING);
  initFfmpeg();
  ffmpegInitialized = true;
  emitAdapterEvent(adapter, options, HlsDownloaderEvent.FFMPEG_LOADED);
}

const parseHls: HlsDownloaderNodeAdapter['parseHls'] = async function (
  this: HlsDownloaderNodeAdapter,
  options,
) {
  try {
    return await withOperation(
      options,
      (active) => parseManifest(manifestRequest(this, active), active.url),
      this.name,
    );
  } catch (cause) {
    const error = normalizeHlsError(cause, HlsDownloaderErrorCode.MANIFEST_FETCH_FAILED, {
      adapter: this.name,
    });
    return { type: 'error', message: error.message, error };
  }
};

async function parseManifest(request: ReturnType<typeof manifestRequest>, url: string) {
  assertActive(request.signal);
  const key = JSON.stringify([request.context, url]);
  const hit = !request.resume && request.cache.manifests.get(key);
  if (hit) return hit;
  const body = await readBoundedResource(
    { url },
    4 * 1024 * 1024,
    request.headers,
    1,
    request.signal,
    HlsDownloaderErrorCode.MANIFEST_FETCH_FAILED,
    request.browserRequest,
  );
  assertActive(request.signal);
  const parsed = await cancellable(
    parseHlsBytes(
      Buffer.from(body.bytes.buffer, body.bytes.byteOffset, body.bytes.byteLength),
      body.url,
    ),
    request.signal,
  );
  assertActive(request.signal);
  const result = toParseHlsResult(parsed);
  if (!request.resume) request.cache.manifests.set(key, result);
  return result;
}

async function resolveToSegments(
  adapter: HlsDownloaderNodeAdapter,
  options: Record<string, unknown>,
  request = manifestRequest(adapter, options),
  url = request.url,
  state: { visited: Set<string>; depth: number } = { visited: new Set(), depth: 0 },
): Promise<{ segments: Segment[]; resolvedUrl: string }> {
  if (state.depth > 8 || state.visited.has(url)) {
    throw new HlsDownloaderError(
      HlsDownloaderErrorCode.MANIFEST_INVALID,
      state.depth > 8
        ? 'Master playlist recursion limit exceeded'
        : 'Master playlist cycle detected',
      { adapter: adapter.name, url },
    );
  }
  const visited = new Set(state.visited).add(url);
  const result = await parseManifest(request, url);

  if (result.type === 'segment') {
    const segments = result.data as Segment[];
    assertSupportedSegments(segments, adapter.name);
    return { segments, resolvedUrl: url };
  }

  if (result.type === 'playlist') {
    const variant = (options as { variant?: VariantSelectOptions }).variant;
    const best = selectBestVariant(result.data as Playlist[], variant);
    if (!best) {
      throw new HlsDownloaderError(
        HlsDownloaderErrorCode.NO_VARIANT,
        'Empty master playlist: no variant available',
        { adapter: adapter.name },
      );
    }
    if (best.videoGroup)
      throw new HlsDownloaderError(
        HlsDownloaderErrorCode.UNSUPPORTED_RENDITION,
        'Alternate video groups are unsupported',
      );
    if (best.audioGroup && selectAudio(result.renditions ?? [], best.audioGroup)?.uri) {
      throw new HlsDownloaderError(
        HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
        'External audio is incompatible with recovery, transcoding or aria2',
        { adapter: adapter.name, url },
      );
    }
    return resolveToSegments(adapter, options, request, best.uri, {
      visited,
      depth: state.depth + 1,
    });
  }

  throw (
    result.error ??
    new HlsDownloaderError(
      HlsDownloaderErrorCode.MANIFEST_INVALID,
      result.message ?? 'Failed to parse HLS',
      { adapter: adapter.name },
    )
  );
}

const getPosterUrl: HlsDownloaderNodeAdapter['getPosterUrl'] = async function (
  this: HlsDownloaderNodeAdapter,
  options,
) {
  return withOperation(
    options,
    async (active) => {
      const request = manifestRequest(this, active);
      assertActive(request.signal);
      const key = JSON.stringify([request.context, request.url]);
      const cached = request.cache.posters.get(key);
      if (cached) return cached;

      const { segments } = await resolveToSegments(this, active, request);
      const segment = segments[Math.floor(segments.length * 0.25)];
      if (!segment) return undefined;
      const { bytes } = await readBoundedResource(
        { url: segment.uri },
        16 * 1024 * 1024,
        request.headers,
        1,
        request.signal,
        HlsDownloaderErrorCode.SEGMENT_FETCH_FAILED,
        request.browserRequest,
      );
      assertActive(request.signal);
      let poster = await cancellable(extractPosterFromBytes(bytes), request.signal);
      assertActive(request.signal);
      if (!poster) {
        ensureFfmpegLoaded(this, options);
        assertActive(request.signal);
        poster =
          (await cancellable(
            extractPosterBytes(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
            request.signal,
          )) ?? undefined;
      }
      assertActive(request.signal);
      if (poster) request.cache.posters.set(key, poster);
      return poster;
    },
    this.name,
  );
};

function aria2UsesCredentials(args: readonly string[] = []): boolean {
  return args.some((argument, index) => {
    if (/^--(?:load-cookies|http-user|http-passwd)(?:=|$)/.test(argument)) return true;
    const header =
      argument === '--header' ? args[index + 1] : argument.match(/^--header=(.*)$/)?.[1];
    return header !== undefined && /^\s*(?:authorization|cookie)\s*:/i.test(header);
  });
}

const download: HlsDownloaderNodeAdapter['download'] = async function (
  this: HlsDownloaderNodeAdapter,
  options,
): Promise<DownloadResult> {
  const globalOptions = getAdapterGlobalOptionsFromInternal<NodeGlobalOptions>(this, options);
  const {
    url,
    headers,
    filename,
    maxRetry,
    downloadConcurrency,
    aria2,
    transcode,
    signal,
    browserRequest,
  } = mergeDownloadOptions(this, globalOptions, options);

  if (
    (options.finalizationStrategy !== undefined || options.headerReserveBytes !== undefined) &&
    (needsFfmpegTranscode(transcode) || aria2?.enabled)
  ) {
    throw new HlsDownloaderError(
      HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
      'File finalization options require native HLS remux output',
    );
  }
  if (!needsFfmpegTranscode(transcode) && !aria2?.enabled) {
    const filePath = resolve(filename);
    const result = await finiteEngine(
      this,
      {
        ...options,
        url,
        headers,
        maxRetry,
        browserRequest,
        signal,
        transcode: undefined,
        __rejectAudio: transcode !== undefined,
      },
      {
        type: 'file',
        path: filePath,
        format: 'mp4',
        finalizationStrategy: options.finalizationStrategy,
        headerReserveBytes: options.headerReserveBytes,
      },
      nodeRecordingBridge,
    );
    emitAdapterEvent(this, options, HlsDownloaderEvent.READY_FOR_DOWNLOAD);
    return { filePath, totalSegments: result.totalSegments, report: result.report };
  }
  if (needsFfmpegTranscode(transcode) && !aria2?.enabled) {
    if (
      options.resume ||
      (options.timeline &&
        'changePolicy' in options.timeline &&
        options.timeline.changePolicy === 'split')
    )
      throw new HlsDownloaderError(
        HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
        'Transcoding cannot use recovery or split outputs',
      );
    const filePath = resolve(filename);
    const workDir = await mkdtemp(join(dirname(filePath), `.hls-transcode-${filename}-`));
    try {
      const input = join(workDir, 'input.mp4');
      const { aria2: _aria2, ...engineOptions } = options;
      const result = await finiteEngine(
        this,
        { ...engineOptions, url, headers, maxRetry, signal, browserRequest, transcode: undefined },
        { type: 'file', path: input, format: 'fmp4' },
        nodeRecordingBridge,
      );
      const progress = getDownloadProgress(options);
      if (progress) progress.phase = 'transcoding';
      emitAdapterEvent(this, options, HlsDownloaderEvent.STITCHING_SEGMENTS);
      const output = join(workDir, filename);
      ensureFfmpegLoaded(this, options);
      await transcodeFile(input, output, buildFfmpegOutputArgs(transcode), signal);
      assertActive(signal);
      // Publish without replacing an existing destination. Staging is on the same filesystem.
      try {
        await link(output, filePath);
      } catch (cause) {
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.OUTPUT_WRITE_FAILED,
          'Cannot publish transcoded output',
          { cause },
        );
      }
      emitAdapterEvent(this, options, HlsDownloaderEvent.READY_FOR_DOWNLOAD);
      return { filePath, totalSegments: result.totalSegments };
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
  const headerNames = new Headers(headers);
  if (
    globalOptions?.nodeRequestPolicy?.publicOnly ||
    globalOptions?.nodeRequestPolicy?.allowedOrigins ||
    headerNames.has('authorization') ||
    headerNames.has('cookie') ||
    aria2UsesCredentials(aria2?.extraArgs)
  )
    throw new HlsDownloaderError(
      HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
      'Use the built-in downloader for request policies or credentials',
    );
  if (
    options.resume ||
    options.decryption ||
    options.audio ||
    options.timeline ||
    options.onDownloadControl ||
    (options.adaptiveConcurrency ?? globalOptions?.download?.adaptiveConcurrency) ||
    (options.maxDownloadBytesPerSecond ?? globalOptions?.download?.maxDownloadBytesPerSecond) !==
      undefined
  )
    throw new HlsDownloaderError(
      HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
      'aria2 cannot use Engine options',
    );
  const { segments } = await resolveToSegments(this, { ...options, url, headers });
  emitAdapterEvent(this, options, HlsDownloaderEvent.SOURCE_PARSED);

  const workDir = join(process.cwd(), randomUUID());
  await mkdir(workDir, { recursive: true });
  const napiSegments = segments.map((s) => ({
    uri: s.uri,
    duration: s.duration ?? 0,
    encryptionMethod: typeof s.key?.method === 'string' ? s.key.method : undefined,
    discontinuity: s.discontinuity === true,
    isLive: s.isLive === true,
  }));

  const transcodeArgs = needsFfmpegTranscode(transcode) ? buildFfmpegOutputArgs(transcode) : null;

  try {
    ensureFfmpegLoaded(this, options);
    const self = this;
    const filePath = await downloadAndMerge(
      napiSegments,
      workDir,
      filename,
      Object.fromEntries(headerNames),
      downloadConcurrency,
      maxRetry,
      aria2 ?? null,
      transcodeArgs,
      (phase: string, completed: number, total: number) => {
        if (phase === 'downloading') {
          emitAdapterEvent(self, options, HlsDownloaderEvent.DOWNLOADING_SEGMENTS, {
            total,
            completed,
          });
        } else if (phase === 'merging') {
          emitAdapterEvent(self, options, HlsDownloaderEvent.STITCHING_SEGMENTS, {
            total,
            completed,
          });
        }
      },
    );

    emitAdapterEvent(this, options, HlsDownloaderEvent.READY_FOR_DOWNLOAD);

    return {
      filePath: filePath,
      totalSegments: segments.length,
    };
  } catch (e) {
    // Rust 侧成功/失败都已清理 workDir；此处仅保护 Rust 未被调用就失败的边界（如 ensureFfmpegLoaded）
    await rm(workDir, { recursive: true, force: true });
    throw e;
  }
};

const downloadToWritable: NonNullable<HlsDownloaderNodeAdapter['downloadToWritable']> =
  async function (this: HlsDownloaderNodeAdapter, options, write) {
    return finiteEngine(
      this,
      {
        ...options,
        ...mergeFetchOptions(getAdapterGlobalOptionsFromInternal(this, options), options),
      },
      { type: 'writable', writable: undefined as never },
      nodeRecordingBridge,
      (bytes) => write(bytes),
    );
  };

const downloadToStream: HlsDownloaderNodeAdapter['downloadToStream'] = async function (
  this: HlsDownloaderNodeAdapter,
  options,
  onChunk,
) {
  const merged = mergeDownloadOptions(
    this,
    getAdapterGlobalOptionsFromInternal<NodeGlobalOptions>(this, options),
    options,
  );
  if (options.audio && merged.transcode)
    throw new HlsDownloaderError(
      HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
      'Audio selection cannot be transcoded',
    );
  const result = await downloadToWritable.call(
    this,
    {
      ...options,
      transcode: merged.transcode,
    } as Parameters<NonNullable<HlsDownloaderNodeAdapter['downloadToWritable']>>[0],
    async (bytes) => {
      onChunk(bytes);
    },
  );
  emitAdapterEvent(this, options, HlsDownloaderEvent.READY_FOR_DOWNLOAD);
  return result;
};
const downloadSubtitles: NonNullable<HlsDownloaderNodeAdapter['downloadSubtitles']> =
  async function (this: HlsDownloaderNodeAdapter, options) {
    const merged = mergeDownloadOptions(
      this,
      getAdapterGlobalOptionsFromInternal<NodeGlobalOptions>(this, options),
      options,
    );
    return withOperation(
      { ...options, ...merged },
      async (request) => {
        emitAdapterEvent(this, options, HlsDownloaderEvent.STARTING_DOWNLOAD);
        const media = await resolveMedia(request);
        emitAdapterEvent(this, options, HlsDownloaderEvent.SOURCE_PARSED);
        return exportSubtitles(
          this,
          { ...request, subtitle: options.subtitle, filename: options.filename },
          media,
          nodeRecordingBridge,
        );
      },
      this.name,
    );
  };

const downloadToWritables: NonNullable<HlsDownloaderNodeAdapter['downloadToWritables']> =
  async function (this: HlsDownloaderNodeAdapter, options, write, control) {
    return finiteEngine(
      this,
      {
        ...options,
        ...mergeFetchOptions(getAdapterGlobalOptionsFromInternal(this, options), options),
      },
      {
        type: 'writables',
        acquire: async () => {
          throw new Error('internal output');
        },
      },
      nodeRecordingBridge,
      write,
      control,
    );
  };
const downloadOutputs: NonNullable<HlsDownloaderNodeAdapter['downloadOutputs']> = async function (
  this: HlsDownloaderNodeAdapter,
  options,
) {
  const base = (options.filename ?? 'output').replace(/\.mp4$/i, '');
  const outputs: any[] = [];
  const out = {
    type: 'files',
    acquire: async (o: import('@hls-downloader/shared').HlsRecordingOutputRequest) =>
      resolve(`${base}.${(BigInt(o.index) + 1n).toString().padStart(3, '0')}.mp4`),
    format: 'mp4',
  };
  const result = await finiteEngine(
    this,
    {
      ...options,
      ...mergeFetchOptions(getAdapterGlobalOptionsFromInternal(this, options), options),
    },
    out as import('@hls-downloader/shared').HlsRecordingOutput,
    nodeRecordingBridge,
    undefined,
    async (r) => {
      if (r.action === 'acquire') {
        const filePath = await out.acquire(r.output);
        outputs.push({ index: r.output.index, filePath });
        return filePath;
      }
      return '';
    },
  );
  return { ...result, outputs };
};

const downloadSubtitleOutputs: NonNullable<HlsDownloaderNodeAdapter['downloadSubtitleOutputs']> =
  async function (this: HlsDownloaderNodeAdapter, options) {
    const merged = mergeFetchOptions(
      getAdapterGlobalOptionsFromInternal<NodeGlobalOptions>(this, options),
      options,
    );
    return withOperation(
      { ...options, ...merged },
      (request) =>
        exportTimelineSubtitles(
          this,
          {
            ...request,
            subtitle: options.subtitle,
            timelineMap: options.timelineMap,
            track: options.track,
            filename: options.filename,
          },
          nodeRecordingBridge,
        ),
      this.name,
    );
  };

const nodeAdapter: HlsDownloaderNodeAdapter = createAdapter({
  name: 'NodeAdapter',
  async inspect(options) {
    const globals = getAdapterGlobalOptionsFromInternal<NodeGlobalOptions>(this, options);
    return inspect(
      this,
      {
        ...options,
        headers: options.headers ?? globals?.download?.headers,
        signal: options.signal ?? globals?.download?.signal,
        maxRetry: options.maxRetry ?? globals?.download?.maxRetry,
      },
      (redirect) => mergeFetchOptions(globals, options, redirect).browserRequest,
      (request, read, resolve, abort) => {
        if (typeof probeNative !== 'function')
          throw new HlsDownloaderError(
            HlsDownloaderErrorCode.BRIDGE_VERSION_MISMATCH,
            'Probe unavailable',
          );
        return probeNative(
          request,
          async (err, value) => {
            if (err) throw err;
            const bytes = await read(value);
            return bytes && Buffer.from(bytes);
          },
          async (err, value) => {
            if (err) throw err;
            const reply = await resolve(value);
            return { ...reply, key: Buffer.from(reply.key) };
          },
          (err, value) => {
            if (!err) abort(value);
          },
        );
      },
    );
  },
  async queryCapability(query) {
    return checkRecording(queryCapabilityNative(JSON.stringify(query)));
  },
  capabilities: {
    download: true,
    stream: true,
    transcodePresets: ['h264', 'hevc', 'vp9'],
    configurableRetry: true,
    byteRange: true,
    aes128: true,
    decryption: Object.freeze({ ...decryptionProfile, resume: true }),
    timeline: Object.freeze({ ...timelineProfile, resume: true }),
    liveRecording: true,
    recording: recordingCapabilities(false),
    multiTrack: multiTrackCapabilities(false),
    persistentOutput: true,
    writableOutput: true,
    alternateAudio: true,
    subtitleExport: true,
    resumableDownload: true,
  },
  chunkDownloadConcurrency: 10,
  segmentRetryAttempts: 10,
  init,
  parseHls,
  async runMultiTrack(options, host, finite) {
    const globalOptions = getAdapterGlobalOptionsFromInternal<NodeGlobalOptions>(this, options);
    return runMultiTrack(
      this,
      { ...options, ...mergeFetchOptions(globalOptions, options) },
      host,
      nodeRecordingBridge,
      finite,
    );
  },
  async runRecording(options, host) {
    const globalOptions = getAdapterGlobalOptionsFromInternal<NodeGlobalOptions>(this, options);
    return runRecording(
      this,
      { ...options, ...mergeFetchOptions(globalOptions, options) },
      host,
      nodeRecordingBridge,
    );
  },
  async parseMediaPlaylist(text: string, url: string) {
    return parseMediaMetadata(parseMediaPlaylistNative(text, url));
  },
  getPosterUrl,
  download,
  downloadToStream,
  downloadToWritable,
  downloadSubtitles,
  downloadSubtitleOutputs,
  downloadOutputs,
  downloadToWritables,
  clearCache: (owner) => {
    if (owner) caches.delete(owner);
  },
}) as HlsDownloaderNodeAdapter;

export const NodeAdapter: HlsDownloaderNodeAdapter = nodeAdapter;

export default NodeAdapter;

const nodeRecordingBridge: RecordingBridgeFactory = async (
  request,
  read,
  write,
  resolve,
  abort,
  control,
) => {
  if ([continuousCreate, continuousCommand, continuousRun].some((fn) => typeof fn !== 'function'))
    throw new HlsDownloaderError(
      HlsDownloaderErrorCode.BRIDGE_VERSION_MISMATCH,
      'Incompatible recording bridge',
    );
  const { id } = checkRecording(
    continuousCreate(
      request,
      async (err: Error | null, value: string) => {
        if (err) throw err;
        const bytes = await read(value);
        return bytes && Buffer.from(bytes);
      },
      async (err: Error | null, value: [Buffer, string]) => {
        if (err) throw err;
        await write(new Uint8Array(value[0]), value[1]);
      },
      async (err: Error | null, value: string) => {
        if (err) throw err;
        const reply = await resolve(value);
        return { ...reply, key: Buffer.from(reply.key) };
      },
      (err: Error | null, value: string) => {
        if (!err) abort(value);
      },
      async (err: Error | null, value: string) => {
        if (err) throw err;
        return control(value);
      },
    ),
  );
  return {
    command: (value) => continuousCommand(id, value),
    run: () => continuousRun(id),
    dispose() {},
  };
};

nodeRecordingBridge.inspectRecovery = async (directory) =>
  checkRecording(inspectRecoveryNative(directory));
