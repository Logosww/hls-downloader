import type {
  HlsTimelineOptions,
  HlsMultiTimelineOptions,
  HlsTimelineMap,
  HlsOutputsResult,
  HlsSidecar,
  HlsTimelineTrackSelection,
} from './timeline';
import type { HlsDecryptionOptions, HlsDecryptionProgress, HlsMediaPlaylist } from './decryption';
import type { HlsDownloaderError } from './errors';

export type Segment = {
  uri: string;
  [key: string]: any;
};

export type Rendition = {
  type: 'audio' | 'subtitles' | 'video' | 'closed-captions';
  groupId: string;
  name: string;
  uri?: string;
  language?: string;
  default: boolean;
  autoselect: boolean;
  forced: boolean;
};

export type AudioSelection = { groupId: string; name: string } | { language: string };

export type Playlist = {
  name: string;
  bandwidth: number;
  uri: string;
  resolution?: { width: number; height: number };
  codecs?: string;
  frameRate?: number;
  /** 无 RESOLUTION 且 codecs 仅含音频时为 true（用于过滤纯音频 variant）。 */
  isAudioOnly?: boolean;
  /** Master playlist declares alternate audio/video/subtitle renditions. */
  hasAlternateRenditions?: boolean;
  audioGroup?: string;
  subtitlesGroup?: string;
  videoGroup?: string;
};

/**
 * `selectBestVariant` 的选择偏好。所有字段可选，缺省时取最高分辨率 → 最高带宽。
 * - `maxResolution`：候选 variant 像素数不超过此上限（width*height）。
 * - `maxBandwidth`：候选 variant 带宽不超过此上限（bps）。
 * - `preferredCodec`：优先匹配该 codec 前缀的 variant（如 `'avc1'`、`'hvc1'`）。
 * - `preferredAudio`：优先匹配该音频 codec 前缀的 variant（如 `'mp4a'`、`'ec-3'`）。
 * - `includeAudioOnly`：是否把纯音频 variant 纳入候选，默认 false。
 */
export type VariantSelectOptions = {
  maxResolution?: { width: number; height: number };
  maxBandwidth?: number;
  preferredCodec?: string;
  preferredAudio?: string;
  includeAudioOnly?: boolean;
};

/**
 * 可替换的 variant 选择策略。返回最合适的 variant，或 undefined 表示无候选。
 */
export type VariantSelector = (
  playlists: Playlist[],
  options?: VariantSelectOptions,
) => Playlist | undefined;

export type ParseHlsResult =
  | { type: 'playlist'; data: Playlist[]; renditions?: Rendition[]; message?: undefined }
  | { type: 'segment'; data: Segment[]; message?: undefined }
  | { type: 'error'; data?: undefined; message: string; error?: HlsDownloaderError };

export enum HlsDownloaderEvent {
  DECRYPTION_PROGRESS = 'decryption-progress',
  FFMPEG_LOADING = 'ffmpeg-loading',
  FFMPEG_LOADED = 'ffmpeg-loaded',
  STARTING_DOWNLOAD = 'starting-download',
  SOURCE_PARSED = 'source-parsed',
  DOWNLOADING = 'downloading',
  DOWNLOADING_SEGMENTS = 'downloading-segments',
  STITCHING_SEGMENTS = 'stitching-segments',
  READY_FOR_DOWNLOAD = 'ready-for-download',
  ERROR = 'error',
}

export type HlsDownloaderEventPayload<E extends HlsDownloaderEvent = HlsDownloaderEvent> = {
  operationId: string;
  total?: number;
  completed?: number;
  error?: HlsDownloaderError;
  decryption?: HlsDecryptionProgress;
} & (E extends HlsDownloaderEvent.DOWNLOADING_SEGMENTS | HlsDownloaderEvent.STITCHING_SEGMENTS
  ? { total: number; completed: number }
  : E extends HlsDownloaderEvent.ERROR
    ? { error: HlsDownloaderError }
    : E extends HlsDownloaderEvent.DECRYPTION_PROGRESS
      ? { decryption: HlsDecryptionProgress }
      : Record<string, never>);

export type HlsDownloaderAdapter = {
  name: string;
  onEvent?: <E extends HlsDownloaderEvent>(event: E, payload: HlsDownloaderEventPayload<E>) => void;
};

export type AdapterCapabilities = Readonly<{
  download: boolean;
  stream: boolean;
  transcodePresets: readonly HlsDownloaderTranscodePreset[];
  configurableRetry: boolean;
  byteRange: boolean | 'unknown';
  aes128: boolean | 'unknown';
  decryption?: Readonly<{
    methods: readonly ('AES-128' | 'SAMPLE-AES' | 'SAMPLE-AES-CTR')[];
    profiles?: readonly Readonly<{
      method: string;
      container: string;
      scheme: string;
      codecs: readonly string[];
    }>[];
    containers: readonly ['ts', 'fmp4', 'packed-aac'];
    experimentalMethods?: readonly ['AES-256-GCM'];
    codecs: readonly ['avc', 'hevc', 'aac-lc'];
    finite: true;
    externalAudio: true;
    resume: boolean;
  }>;
  timeline?: Readonly<{ finite: true; ranges: true; epochs: true; split: true; resume: boolean }>;
  multiTrack?: import('./multitrack').HlsMultiTrackCapabilities;
  recording?: import('./recording').HlsRecordingCapabilities;
  liveRecording: boolean;
  persistentOutput: boolean;
  /** Supports backpressured fMP4 output to a caller-provided writable stream. */
  writableOutput?: boolean;
  alternateAudio?: boolean;
  subtitleExport?: boolean;
  /** Node plain file downloads with explicit persistent recovery storage. */
  resumableDownload?: boolean;
  /** Private browser fMP4 storage protocol. Check inspect() for host availability. */
  browserRecovery?: boolean;
}>;

export type NodeRequestPolicy = {
  publicOnly?: boolean;
  allowedOrigins?: readonly string[];
};

/** Browser media transport only; WASM loading is independent. */
export type HlsDownloaderBrowserRequestOptions = {
  /** One attempt. Preserve Response semantics and honor init.signal, including body reads. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  credentials?: RequestCredentials;
};

export type HlsDownloaderBrowserOperationOptions = {
  /** Replaces the instance configuration as a whole; {} selects native fetch defaults. */
  browserRequest?: HlsDownloaderBrowserRequestOptions;
};

export type HlsDownloaderFetchOptions = {
  url: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export type HlsDownloadSchedulingOptions = {
  /** Start with at most four slots and adapt up to the configured concurrency. Off by default. */
  adaptiveConcurrency?: boolean;
  /** Aggregate media and MAP response body budget per operation, in bytes per second. */
  maxDownloadBytesPerSecond?: number;
};

export type HlsDownloaderGlobalDownloadOptions = HlsDownloadSchedulingOptions &
  Omit<HlsDownloaderFetchOptions, 'url'> & {
    concurrency?: number;
    /** Engine download window budget in bytes; defaults to 64 MiB. */
    downloadBufferBytes?: number;
    maxRetry?: number;
  };

/** Built-in transcode profiles. Explicit codec/format fields override the preset. */
export type HlsDownloaderTranscodePreset = 'h264' | 'hevc' | 'vp9';

/** libx264 / libx265 encoder speed preset (`-preset`). */
export type HlsDownloaderEncoderSpeed =
  | 'ultrafast'
  | 'superfast'
  | 'veryfast'
  | 'faster'
  | 'fast'
  | 'medium'
  | 'slow'
  | 'slower'
  | 'veryslow';

export type HlsDownloaderTranscodeOptions = {
  /** Shorthand encoding profile. Omit `transcode` entirely for default transmux/remux. */
  preset?: HlsDownloaderTranscodePreset;
  videoCodec?: string;
  audioCodec?: string;
  /** Output container format passed to FFmpeg `-f`. */
  format?: string;
  /** Constant rate factor for libx264 / libx265 / libvpx-vp9. Ignored when video is copied. */
  crf?: number;
  videoBitrate?: string | number;
  audioBitrate?: string | number;
  /** libx264 / libx265 `-preset`. Ignored when video is copied or not x264/x265. */
  speed?: HlsDownloaderEncoderSpeed;
};

export type HlsDownloaderBrowserTranscodeOptions = {
  preset: HlsDownloaderTranscodePreset;
  videoBitrate?: string | number;
  audioBitrate?: string | number;
};

/** Operation totals span automatic AAC repair attempts. All byte counts are decimal strings. */
export type HlsDownloadProgress = {
  operationId: string;
  phase:
    | Exclude<import('./recording').HlsRecordingState, 'running'>
    | 'downloading'
    | 'transcoding';
  elapsedMs: number;
  /** Media and MAP response bytes read, including retries and full responses to range requests. */
  receivedBytes: string;
  activeRequests: number;
  retryCount: number;
  cacheHits: number;
  downloadedBytes: string;
  committedBytes: string;
  mapBytes: string;
  /** Recent ordered media consumption in bytes per second. */
  speed?: number;
  estimatedTotalBytes?: string;
  /** Remaining media download time in seconds, when known. */
  eta?: number;
  /** Current or last session. Absent before the first engine snapshot. */
  engine?: import('./recording').HlsEngineMetrics;
};

export type HlsDownloaderDownloadOptions = HlsDownloadSchedulingOptions & {
  /** Called for each engine session, including an automatic AAC repair retry. */
  onDownloadControl?: (control: import('./recording').HlsDownloadControl) => void;
  /** Sample engine-backed downloads and receive one terminal update. */
  onProgress?: (progress: HlsDownloadProgress) => void;
  /** Sampling interval in milliseconds (default 250). */
  progressIntervalMs?: number;
  /** Maximum collected MP4 bytes; browser default is 256 MiB. */
  maxBytes?: number;
  timeline?: HlsTimelineOptions;
  decryption?: HlsDecryptionOptions;
  /** Stable identifier used to correlate lifecycle events for this operation. */
  operationId?: string;
  filename?: string;
  maxRetry?: number;
  /** Engine in-flight plus ready downloads; defaults to 4. Set 1 for serial reads. */
  downloadConcurrency?: number;
  /** Reserved bytes for in-flight plus ready media downloads; defaults to 64 MiB. */
  downloadBufferBytes?: number;
  transcode?: HlsDownloaderTranscodeOptions;
  signal?: AbortSignal;
  /** Master playlist variant 选择偏好；缺省时取最高分辨率 → 最高带宽。 */
  variant?: VariantSelectOptions;
  audio?: AudioSelection;
};

/** fMP4 passthrough only; global transcode settings are not applied. */
export type HlsDownloaderWritableOptions = HlsDownloaderFetchOptions &
  Omit<HlsDownloaderDownloadOptions, 'transcode'> & { transcode?: never };

export type HlsStorageDownloadOptions = Omit<
  HlsDownloaderWritableOptions,
  'timeline' | 'filename' | 'maxBytes'
> & {
  /** Stable, non-secret ID scoped to this origin. */
  taskId: string;
  mode: 'create' | 'resume';
  resume?: never;
  timeline?: never;
};

export type HlsStorageDownloadResult = HlsDownloaderStreamResult & {
  file: File;
  report: import('./multitrack').HlsEngineReport;
};

export type HlsDownloaderSubtitleOptions = HlsDownloaderFetchOptions & {
  decryption?: HlsDownloaderDownloadOptions['decryption'];
  /** Collected UTF-8 subtitle bytes. Defaults to 16 MiB. */
  maxBytes?: number;
  operationId?: string;
  filename?: string;
  maxRetry?: number;
  downloadConcurrency?: number;
  variant?: VariantSelectOptions;
  audio?: AudioSelection;
  subtitle: { groupId: string; name: string };
};
export type HlsDownloaderSubtitleResult = {
  operationId: string;
  text: string;
  mimeType: 'text/vtt';
  filename: string;
  totalSegments: number;
};

export type HlsDownloaderOutputsOptions = Omit<HlsDownloaderWritableOptions, 'timeline'> & {
  timeline?: HlsMultiTimelineOptions;
};
export type HlsDownloaderSubtitleOutputsOptions = HlsDownloaderSubtitleOptions & {
  timelineMap: HlsTimelineMap;
  track?: HlsTimelineTrackSelection;
};
/** Internal output control, completed after the upstream flush. */
export type HlsOutputControl = (request: {
  action: 'acquire' | 'complete';
  output: import('./recording').HlsRecordingOutputRequest;
}) => Promise<string>;

export type HlsDownloaderStreamResult = {
  report?: import('./multitrack').HlsEngineReport;
  operationId: string;
  totalSegments: number;
};

export interface HlsDownloaderAdapterInternal<
  AdditionalOptions extends Record<string, any> = {},
  DownloadResult = unknown,
  DownloadOnlyOptions extends Record<string, any> = {},
  RequestOptions extends Record<string, any> = {},
  RecordingOutput extends import('./recording').HlsRecordingOutput =
    import('./recording').HlsRecordingOutput,
> extends HlsDownloaderAdapter {
  runMultiTrack?(
    options: import('./multitrack').HlsMultiTrackOptions<RecordingOutput> & RequestOptions,
    host: import('./multitrack').HlsMultiTrackHost,
    finite: boolean,
  ): Promise<{ report: import('./multitrack').HlsMultiTrackReport }>;
  runRecording?(
    options: import('./recording').HlsRecordingOptions<RecordingOutput> & RequestOptions,
    host: import('./recording').HlsRecordingHost,
  ): Promise<{ report: import('./recording').HlsRecordingReport }>;
  inspect?(
    options: import('./inspection').HlsInspectOptions & RequestOptions,
  ): Promise<import('./inspection').HlsInspection>;
  parseMediaPlaylist?(text: string, url: string): Promise<HlsMediaPlaylist>;
  queryCapability(
    query: import('./capability').HlsCapabilityQuery,
  ): Promise<import('./capability').HlsCapabilityDecision>;
  readonly capabilities: AdapterCapabilities;
  chunkDownloadConcurrency: number;
  segmentRetryAttempts: number;
  init(options?: AdditionalOptions): Promise<void>;
  parseHls(options: HlsDownloaderFetchOptions & RequestOptions): Promise<ParseHlsResult>;
  download(
    options: HlsDownloaderFetchOptions &
      HlsDownloaderDownloadOptions &
      Partial<AdditionalOptions> &
      Partial<DownloadOnlyOptions> &
      RequestOptions,
  ): Promise<DownloadResult>;
  getPosterUrl(options: HlsDownloaderFetchOptions & RequestOptions): Promise<string | undefined>;
  downloadToStream(
    options: HlsDownloaderFetchOptions & HlsDownloaderDownloadOptions & RequestOptions,
    onChunk: (bytes: Uint8Array) => void,
  ): Promise<Omit<HlsDownloaderStreamResult, 'operationId'>>;
  /** Internal producer: await every write; the core owns sink close/abort and completion. */
  downloadToWritable?(
    options: HlsDownloaderWritableOptions & RequestOptions,
    write: (bytes: Uint8Array) => Promise<void>,
  ): Promise<Omit<HlsDownloaderStreamResult, 'operationId'>>;
  downloadToStorage?(
    options: HlsStorageDownloadOptions & RequestOptions,
  ): Promise<Omit<HlsStorageDownloadResult, 'operationId'>>;
  removeStoredDownload?(taskId: string): Promise<void>;
  downloadSubtitles?(
    options: HlsDownloaderSubtitleOptions & RequestOptions,
  ): Promise<Omit<HlsDownloaderSubtitleResult, 'operationId'>>;
  downloadOutputs?(
    options: HlsDownloaderOutputsOptions & Partial<AdditionalOptions> & RequestOptions,
  ): Promise<Omit<HlsOutputsResult<DownloadResult>, 'operationId'>>;
  downloadToWritables?(
    options: HlsDownloaderOutputsOptions & RequestOptions,
    write: (bytes: Uint8Array, index: string) => Promise<void>,
    control: HlsOutputControl,
  ): Promise<
    Omit<HlsDownloaderStreamResult, 'operationId'> & {
      report: import('./multitrack').HlsEngineReport;
    }
  >;
  downloadSubtitleOutputs?(
    options: HlsDownloaderSubtitleOutputsOptions & RequestOptions,
  ): Promise<{ outputs: HlsSidecar[]; totalSegments: number }>;
  /** 清空 adapter 内部的 parseHls / poster 缓存。可选实现。 */
  clearCache?(cacheOwner?: object): void;
}
