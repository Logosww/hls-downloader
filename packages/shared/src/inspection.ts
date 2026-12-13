import type { HlsCapabilityDecision, HlsCapabilityQuery } from './capability';
import type { HlsAudioTrackSelection } from './multitrack';
import type {
  HlsDownloaderDownloadOptions,
  HlsDownloaderFetchOptions,
  Playlist,
  Rendition,
} from './types';

export type HlsProbeLimits = {
  maxSegmentsPerInput?: number;
  maxDescriptorsPerInput?: number;
  maxResourceReads?: number;
  maxTotalBytes?: number;
  maxSamples?: number;
  maxSampleBytes?: number;
};

export type HlsInspectOptions = HlsDownloaderFetchOptions &
  Pick<
    HlsDownloaderDownloadOptions,
    'variant' | 'audio' | 'maxRetry' | 'operationId' | 'decryption'
  > &
  Pick<HlsCapabilityQuery, 'embeddedAudio' | 'playbackTarget' | 'resume' | 'maxBytes'> & {
    audioTracks?: readonly HlsAudioTrackSelection[];
    output?: HlsCapabilityQuery['output'];
    /** Omit for manifest-only inspection. */
    probe?: 'minimal';
    probeLimits?: HlsProbeLimits;
    /** Permit identity HTTP keys or the supplied resolver during a minimal probe. */
    allowKeyResolution?: boolean;
    /** Host budgets include selected playlists, retries and built-in key requests. */
    maxRequests?: number;
    maxReceivedBytes?: number;
    timeoutMs?: number;
  };

export type HlsProbeStatus = 'complete' | 'partial' | 'unsupported';
export type HlsProbeStopReason =
  | 'evidence_ready'
  | 'segment_limit'
  | 'descriptor_limit'
  | 'read_limit'
  | 'byte_limit'
  | 'snapshot_exhausted'
  | 'key_required'
  | 'epoch_boundary'
  | 'configuration_changed'
  | 'unsupported_playlist'
  | 'unsupported_encryption'
  | 'unsupported_media';
export type HlsProbeUsage = {
  descriptorsExamined: number;
  segmentsAttempted: number;
  resourceReads: number;
  mediaBytes: string;
  mapBytes: string;
};
export type HlsProbeSlot = { inputId: string; generation: string; epoch: string; sequence: string };
type Facts = HlsCapabilityQuery['inputs'][number];
export type HlsProbePosition = {
  slot: HlsProbeSlot;
  gap: boolean;
  mapEncryption: Facts['encryption'] | 'other' | null;
  mediaEncryption: Facts['encryption'] | 'other';
  mapValidated: boolean;
  mediaValidated: boolean;
  protection: 'none' | 'cenc' | 'cbcs' | 'other' | null;
};
export type HlsProbeTrack = {
  id: number;
  kind: 'video' | 'audio';
  selected: boolean;
  codec: Facts['codecs'][number] | null;
  configurationComplete: boolean;
  configurationFromMap: boolean;
  sampleObserved: boolean;
  width: number | null;
  height: number | null;
  sampleRate: number | null;
  channelCount: number | null;
  timescale: number | null;
  profile: number | null;
  level: number | null;
};
export type HlsProbeInputReport = {
  inputId: string;
  role: 'primary' | 'audio';
  status: HlsProbeStatus;
  stopReason: HlsProbeStopReason;
  container: Facts['container'] | null;
  tracks: HlsProbeTrack[];
  positions: HlsProbePosition[];
  usage: HlsProbeUsage;
  issue: {
    inputId: string;
    reason: HlsProbeStopReason;
    dimension: string;
    slot: HlsProbeSlot | null;
  } | null;
};
export type HlsProbeReport = {
  status: HlsProbeStatus;
  usage: HlsProbeUsage;
  inputs: HlsProbeInputReport[];
};

/** Safe error kinds only. Transport and resolver messages are discarded. */
export type HlsProbeFailure = {
  kind: string;
  stage: 'validation' | 'map' | 'media' | 'demux';
  slot: HlsProbeSlot | null;
  resource: string | null;
  sample: string | null;
  key: string | null;
  provider: string | null;
};

export type HlsInspection = {
  /** One entry per master along the selected path. Resource locations are omitted. */
  masters: {
    variants: (Omit<Playlist, 'uri' | 'bandwidth'> & { bandwidth?: number })[];
    selectedIndex: number;
    renditions: Omit<Rendition, 'uri'>[];
  }[];
  inputs: {
    inputId: string;
    mode: 'vod' | 'event' | 'live';
    endList: boolean;
    segmentCount: number;
    gapCount: number;
    durationSeconds: number;
    encryptionMethods: string[];
  }[];
  estimatedTotalBytes?: string;
  estimateBasis?: 'media-byte-ranges' | 'variant-bandwidth';
  probe?: HlsProbeReport;
  transport: { requestCount: number; retryCount: number; receivedBytes: string; elapsedMs: number };
  plan: {
    output: HlsCapabilityQuery['output'];
    embeddedAudio: 'keep' | 'exclude';
    capability: HlsCapabilityDecision | null;
    /** Browser storage checks are advisory and independent of the engine decision. */
    storage?: {
      available: boolean;
      reason?: string;
      quotaBytes?: string;
      usageBytes?: string;
    };
    resumeReason?: string;
    resumeSupported: boolean | null;
    resumeRequirements?: string[];
    transcodeRequired: boolean | null;
  };
};
