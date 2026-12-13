import type { HlsDownloaderFetchOptions, HlsDownloaderDownloadOptions } from './types';
import type { HlsMediaTime, HlsPresentationRange, HlsTimelineTrack } from './timeline';
/** Native classic MP4 output options; ignored for fragmented MP4. */
export type HlsFileFinalizationOptions = {
  /** Default: copy. In-place avoids a second full media file; interrupted finalization cannot resume. */
  finalizationStrategy?: 'copy' | 'in-place';
  /** Default: 1 MiB. Zero or an integer from 8 to 4294967295; a hint, not an index limit. */
  headerReserveBytes?: number;
};

export type HlsResumeOptions = { directory: string; durability?: 'flush' | 'sync-all' };
export type HlsRecordingState =
  | 'preparing'
  | 'running'
  | 'paused'
  | 'draining'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'cancelled';
export type HlsRecordingInputId = 'primary' | 'audio';
export type HlsRecordingOutputRequest = { index: string; tracks: HlsTimelineTrack[] };
export type HlsRecordingOutputReport = HlsRecordingOutputRequest & {
  bytesWritten: string;
  duration: string;
  durationTimescale: number;
  segmentCount: string;
  collectedBytes: string;
  classicIndexSamples: string;
  filePath?: string;
};
export type HlsRecordingMapping = {
  inputId: string;
  generation: string;
  epoch: string;
  trackId: number;
  sourceStart: HlsMediaTime;
  presentationStart: HlsMediaTime;
  outputStart: HlsMediaTime;
  outputIndex: string;
  configurationId: number[];
  programDateTime: string | null;
};
export type HlsRecordingProgress = {
  inputId: string;
  total: null;
  discovered: string;
  accepted: string;
  downloaded: string;
  /** Validated media consumed in this session, before decryption. */
  downloadedBytes: string;
  /** Original media lengths committed in this session. */
  committedBytes: string;
  /** Initialization resources loaded in this session, separate from media. */
  mapBytes: string;
  decrypted: string;
  committed: string;
  committedSlot: { inputId: string; generation: string; epoch: string; sequence: string } | null;
};
/** Shared media prefetch window. Byte counters are decimal strings. */
export type HlsEngineDownloadStats = {
  inFlight: number;
  ready: number;
  reservedBytes: string;
  bufferedBytes: string;
  peakBufferedBytes: string;
};
export type HlsDownloadWindow = { concurrency: number; bufferBytes: number };
export type HlsDownloadWindowStatus = {
  revision: string;
  concurrency: number;
  bufferBytes: string;
  overTarget: boolean;
};
export type HlsDownloadControl = {
  readonly operationId: string;
  /** A successful manual update takes over from adaptive scheduling for this session. */
  setDownloadWindow(target: HlsDownloadWindow): Promise<HlsDownloadWindowStatus>;
  metrics(): Promise<HlsEngineMetrics>;
};
export type HlsEngineMetrics = {
  /** Absent when recording stops before an engine session is created. */
  downloadWindow?: HlsDownloadWindowStatus;
  scope: 'session';
  inputs: HlsRecordingProgress[];
  downloads: HlsEngineDownloadStats;
  /** Absolute engine output. May include restored output or an intermediate remux. */
  bytesWritten: string;
};
export type HlsEngineMediaReport = Omit<HlsEngineMetrics, 'scope'> & {
  aacRepairs?: import('./timeline').HlsAacRepairSummary[];
  schemaVersion: 1;
  endReason: 'Eof' | 'Stop' | 'DurationLimit';
  duration: HlsMediaTime;
  requestedRange: HlsPresentationRange | null;
  actualRange: HlsPresentationRange | null;
  gapCount: string;
  outputs: HlsRecordingOutputReport[];
  mappings: HlsRecordingMapping[];
  historyTruncated: boolean;
  peaks: {
    queuedDescriptors: string;
    queuedMetadataBytes: string;
    samples: string;
    sampleBytes: string;
  };
};
export type HlsRecordingEvent =
  | {
      type: 'aacTimestampRepaired';
      slot: import('./timeline').HlsTimelineSlot;
      correctedFrames: string;
      maxShift: HlsMediaTime;
    }
  | { type: 'state'; state: HlsRecordingState }
  | { type: 'mapping'; mapping: HlsRecordingMapping }
  | {
      type: 'gap';
      slot: NonNullable<HlsRecordingProgress['committedSlot']>;
      presentationStart: HlsMediaTime;
      duration: HlsMediaTime;
    }
  | { type: 'progress'; input: HlsRecordingProgress; bytesWritten: string }
  | { type: 'output'; output: HlsRecordingOutputReport };
export type HlsRecordingOutput =
  | { type: 'writable'; writable: WritableStream<Uint8Array> }
  | {
      type: 'writables';
      acquire: (output: HlsRecordingOutputRequest) => Promise<WritableStream<Uint8Array>>;
    }
  | { type: 'blob'; maxBytes: number; format?: 'mp4' | 'fmp4' }
  | ({ type: 'file'; path: string; format?: 'mp4' | 'fmp4' } & HlsFileFinalizationOptions)
  | ({
      type: 'files';
      acquire: (output: HlsRecordingOutputRequest) => Promise<string>;
      format?: 'mp4' | 'fmp4';
    } & HlsFileFinalizationOptions);
export type HlsRecordingOptions<O extends HlsRecordingOutput = HlsRecordingOutput> =
  HlsDownloaderFetchOptions &
    Pick<
      HlsDownloaderDownloadOptions,
      | 'operationId'
      | 'onProgress'
      | 'progressIntervalMs'
      | 'maxRetry'
      | 'variant'
      | 'audio'
      | 'decryption'
      | 'adaptiveConcurrency'
      | 'maxDownloadBytesPerSecond'
      | 'onDownloadControl'
      | 'downloadConcurrency'
      | 'downloadBufferBytes'
    > & {
      output: O;
      durationLimit?: HlsMediaTime;
      missingSegments?: 'fail' | 'skip' | 'split';
      timeline?: {
        range?: HlsPresentationRange;
        aacOverlapRepair?: import('./timeline').HlsAacOverlapRepair;
        gapPolicy?: 'preserve' | 'collapse';
        changePolicy?: 'fail' | 'split';
        tailDuration?: HlsMediaTime;
        anchors?: {
          inputId: HlsRecordingInputId;
          generation: string;
          epoch: string;
          source: HlsMediaTime;
          presentation: HlsMediaTime;
        }[];
      };
      limits?: {
        queuedDescriptors?: number;
        queuedMetadataBytes?: number;
        historyEntries?: number;
        samples?: number;
        sampleBytes?: number;
        probeSegments?: number;
        maxSkew?: HlsMediaTime;
        inputTimeoutMs?: number;
      };
      onEvent?: (event: HlsRecordingEvent & { operationId: string }) => void;
      transcode?: never;

      aria2?: never;
    } & (O extends { type: 'file' } ? { resume?: HlsResumeOptions } : { resume?: never });
export type HlsRecordingResult<O extends HlsRecordingOutput = HlsRecordingOutput> = {
  operationId: string;
  report: HlsRecordingReport;
} & (O extends { type: 'blob' }
  ? { blob: Blob }
  : O extends { type: 'file' }
    ? { filePath: string }
    : {});
export type HlsRecordingSession<O extends HlsRecordingOutput = HlsRecordingOutput> = {
  readonly operationId: string;
  readonly state: HlsRecordingState;
  readonly result: Promise<HlsRecordingResult<O>>;
  stop(): void;
  cancel(): void;
  pause(): Promise<void>;
  resume(): Promise<void>;
  endInput(inputId: HlsRecordingInputId): Promise<void>;
  restartInput(
    inputId: HlsRecordingInputId,
    options: { generation: string; url?: string },
  ): Promise<void>;
};
/** Adapter driver. Controls are independent of its running output future. */
export type HlsRecordingDriver = {
  command(value: {
    action: string;
    inputId?: string;
    generation?: string;
    url?: string;
  }): Promise<void>;
};
export type HlsRecordingHost = {
  ready(driver: HlsRecordingDriver): void;
  write(bytes: Uint8Array, index: string): Promise<void>;
  control(
    request:
      | { action: 'acquire'; output: HlsRecordingOutputRequest }
      | { action: 'event'; event: HlsRecordingEvent },
  ): Promise<string>;
};
export type HlsRecordingCapabilities = Readonly<{
  inputs: readonly ['vod', 'live', 'event'];
  externalAudio: true;
  pause: 'vod';
  outputs: readonly HlsRecordingOutput['type'][];
  split: true;
  ranges: true;
  methods: readonly string[];
  resume: boolean;
  startPosition: 'window-start';
}>;

export type HlsRecordingReport = import('./multitrack').HlsEngineReport;
export type HlsEngineOutputRequest = HlsRecordingOutputRequest;
export type HlsEngineOutputReport = HlsRecordingOutputReport;
export type HlsEngineEvent = import('./multitrack').HlsMultiTrackEvent;
