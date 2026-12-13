import {
  HlsDownloaderError,
  HlsDownloaderErrorCode as Code,
  type HlsCapabilityQuery,
  type HlsDownloaderAdapterInternal,
  type HlsDownloaderBrowserRequestOptions,
  type HlsInspectOptions,
  type HlsInspection,
  type HlsProbeReport,
  type HlsProbeLimits,
} from '@hls-downloader/shared';
import type { RequestBudget } from './bounded';
import { assertActive, cancellable } from './browser/request';
import { executeKeyed, keyedOptions, type KeyedEngine } from './keyed';
import {
  declaredMediaBytes,
  selectionReader,
  portableRejection,
  validateSelection,
  type PreparedInputs,
} from './selection';

type ProbeBridge = (
  request: string,
  read: Parameters<KeyedEngine>[1],
  resolve: Parameters<KeyedEngine>[3],
  abort: Parameters<KeyedEngine>[4],
) => Promise<string>;
const limit = (reason: string) =>
  new HlsDownloaderError(Code.RESOURCE_LIMIT_EXCEEDED, 'Inspection limit exceeded', { reason });
const MiB = 1024 * 1024;
function limits(options: HlsInspectOptions, count: number) {
  const l = options.probeLimits;
  const probeLimits: Required<HlsProbeLimits> = {
    maxSegmentsPerInput: l?.maxSegmentsPerInput ?? 2,
    maxDescriptorsPerInput: l?.maxDescriptorsPerInput ?? 32,
    maxResourceReads: l?.maxResourceReads ?? 8,
    maxTotalBytes: l?.maxTotalBytes ?? 32 * MiB,
    maxSamples: l?.maxSamples ?? 65536,
    maxSampleBytes: l?.maxSampleBytes ?? 64 * MiB,
  };
  const maxRequests = options.maxRequests ?? 32;
  const maxReceivedBytes = options.maxReceivedBytes ?? 64 * MiB;
  const timeoutMs = options.timeoutMs ?? 30000;
  if (
    [maxRequests, maxReceivedBytes, timeoutMs, ...Object.values(probeLimits)].some(
      (n) => !Number.isSafeInteger(n) || n < 1,
    ) ||
    timeoutMs > 0x7fffffff ||
    Math.max(
      probeLimits.maxSegmentsPerInput * count,
      probeLimits.maxDescriptorsPerInput * count,
      probeLimits.maxResourceReads,
      probeLimits.maxSamples,
      probeLimits.maxSampleBytes,
    ) > 0xffffffff
  )
    throw limit('InvalidLimits');
  return { maxRequests, maxReceivedBytes, timeoutMs, probeLimits };
}

function describe({ snapshots }: PreparedInputs, masters: HlsInspection['masters']) {
  const inputs: HlsInspection['inputs'] = snapshots.map(([inputId, { metadata: m }]) => {
    const methods = new Set<string>();
    let durationSeconds = 0,
      gapCount = 0;
    for (const s of m.segments) {
      durationSeconds += Number(s.duration.ticks) / s.duration.timescale;
      if (s.gap) gapCount++;
      for (const k of s.keys) methods.add(k.method);
      for (const k of s.map?.keys ?? []) methods.add(k.method);
    }
    return {
      inputId,
      mode: m.endList ? 'vod' : m.playlistType === 'Event' ? 'event' : 'live',
      endList: m.endList,
      segmentCount: m.segments.length,
      gapCount,
      durationSeconds,
      encryptionMethods: [...methods],
    };
  });
  const result: Pick<
    HlsInspection,
    'masters' | 'inputs' | 'estimateBasis' | 'estimatedTotalBytes'
  > = { masters, inputs };
  if (inputs.every((i) => i.endList && i.segmentCount > i.gapCount)) {
    const bytes = declaredMediaBytes(snapshots);
    const master = masters.at(-1);
    const bandwidth = master?.variants[master.selectedIndex]?.bandwidth;
    if (bytes !== undefined) {
      result.estimatedTotalBytes = String(bytes);
      result.estimateBasis = 'media-byte-ranges';
    } else if (inputs.length === 1 && !inputs[0]!.gapCount && bandwidth && bandwidth > 0) {
      const estimate = Math.ceil((inputs[0]!.durationSeconds * bandwidth) / 8);
      if (Number.isSafeInteger(estimate) && estimate > 0) {
        result.estimatedTotalBytes = String(estimate);
        result.estimateBasis = 'variant-bandwidth';
      }
    }
  }
  return result;
}

// Engine serde uses snake_case enum values. Use the public capability vocabulary for media facts.
const encryption = {
  clear: 'clear',
  aes128: 'AES-128',
  clear_and_aes128: 'clear-and-aes128',
  sample_aes: 'SAMPLE-AES',
  sample_aes_ctr: 'SAMPLE-AES-CTR',
  aes256_gcm: 'AES-256-GCM',
  other: 'other',
} as const;
function normalize(report: HlsProbeReport) {
  const method = (value: string) => encryption[value as keyof typeof encryption] ?? 'other';
  for (const input of report.inputs) {
    if (String(input.container) === 'packed_aac') input.container = 'packed-aac';
    for (const track of input.tracks) if (String(track.codec) === 'aac_lc') track.codec = 'aac-lc';
    for (const p of input.positions) {
      p.mediaEncryption = method(p.mediaEncryption);
      if (p.mapEncryption != null) p.mapEncryption = method(p.mapEncryption);
    }
  }
  return report;
}

function evidence(report: HlsProbeReport): HlsCapabilityQuery['inputs'] | undefined {
  if (report.status !== 'complete') return;
  const inputs: HlsCapabilityQuery['inputs'][number][] = [];
  for (const i of report.inputs) {
    const positions = i.positions.filter((p) => !p.gap);
    const methods = new Set(
      positions.flatMap((p) =>
        p.mapEncryption ? [p.mapEncryption, p.mediaEncryption] : [p.mediaEncryption],
      ),
    );
    const schemes = new Set(positions.map((p) => p.protection).filter((s) => s != null));
    const method =
      methods.size === 1
        ? [...methods][0]
        : methods.size === 2 && methods.has('clear') && methods.has('AES-128')
          ? 'clear-and-aes128'
          : undefined;
    const scheme = [...schemes][0];
    const codecs = i.tracks.filter((t) => t.selected).map((t) => t.codec);
    if (
      !i.container ||
      !method ||
      method === 'other' ||
      schemes.size > 1 ||
      scheme === 'other' ||
      !codecs.length ||
      codecs.includes(null)
    )
      return;
    inputs.push({
      id: i.inputId,
      container: i.container,
      codecs: codecs.filter((c) => c !== null),
      encryption: method,
      scheme,
    });
  }
  return inputs;
}
async function plan(
  adapter: HlsDownloaderAdapterInternal,
  options: HlsInspectOptions,
  selected: PreparedInputs,
  inputs: HlsInspection['inputs'],
  embeddedAudio: 'keep' | 'exclude',
  report?: HlsProbeReport,
): Promise<HlsInspection['plan']> {
  const mode = inputs.some((i) => i.mode === 'live')
    ? 'live'
    : inputs.some((i) => i.mode === 'event')
      ? 'event'
      : 'vod';
  const output =
    options.output ??
    (adapter.capabilities.persistentOutput
      ? mode === 'vod'
        ? 'file-mp4'
        : 'file-fmp4'
      : options.resume && adapter.capabilities.browserRecovery
        ? 'store-fmp4'
        : 'writable');
  const result: HlsInspection['plan'] = {
    output,
    embeddedAudio,
    capability: null,
    resumeSupported: null,
    transcodeRequired: null,
  };
  const store = output === 'store-fmp4';
  if (store) {
    result.resumeReason = portableRejection(selected, options.decryption, embeddedAudio);
    if (result.resumeReason) result.resumeSupported = false;
  }
  const facts = report && evidence(report);
  if (!facts) {
    if (store)
      result.resumeReason ??=
        report?.inputs.find((i) => i.status !== 'complete')?.stopReason ?? 'ProbeRequired';
    return result;
  }
  let ranges = false,
    encryptedRanges = false;
  for (const [, s] of selected.snapshots)
    for (const segment of s.metadata.segments) {
      for (const resource of [segment, segment.map])
        if (resource?.range) {
          ranges = true;
          if (resource.keys.length) encryptedRanges = true;
        }
    }
  const range = selected.primary.metadata.iframeOnly
    ? 'iframe'
    : encryptedRanges
      ? options.decryption?.encryptedRanges === 'complete-resources'
        ? 'complete-encrypted-resources'
        : 'arbitrary-encrypted-ranges'
      : ranges
        ? 'clear-byte-ranges'
        : 'whole-resources';
  const query: HlsCapabilityQuery = {
    inputs: facts,
    output,
    mode:
      store &&
      mode === 'vod' &&
      selected.snapshots.some(([, s]) => s.metadata.playlistType === 'Event')
        ? 'event'
        : mode,
    range,
    embeddedAudio,
    playbackTarget: options.playbackTarget,
    resume: store || options.resume,
    experimentalGcm: options.decryption?.experimentalGcm,
    decodeGaps: inputs.some((i) => i.gapCount > 0),
    maxBytes: output === 'blob' ? (options.maxBytes ?? 256 * MiB) : undefined,
  };
  result.capability = await adapter.queryCapability(query);
  if (result.capability.supported) result.transcodeRequired = false;
  result.resumeSupported = false;
  if (store) {
    result.resumeSupported = result.capability.supported && !result.resumeReason;
    result.resumeRequirements = result.capability.requirements;
    result.resumeReason ??= result.capability.rejections[0]?.dimension;
  } else if (adapter.capabilities.resumableDownload && output.startsWith('file-')) {
    const recovery = options.resume
      ? result.capability
      : await adapter.queryCapability({ ...query, resume: true });
    result.resumeSupported = recovery.supported;
    if (recovery.supported) result.resumeRequirements = recovery.requirements;
  }
  return result;
}

export async function inspect(
  adapter: HlsDownloaderAdapterInternal,
  options: HlsInspectOptions,
  transport: (redirect: () => void) => HlsDownloaderBrowserRequestOptions | undefined,
  bridge: ProbeBridge,
  inspectStorage?: () => Promise<NonNullable<HlsInspection['plan']['storage']>>,
): Promise<HlsInspection> {
  const start = performance.now();
  assertActive(options.signal);
  if (
    (options.probe !== undefined && options.probe !== 'minimal') ||
    (options.maxBytes !== undefined &&
      (!Number.isSafeInteger(options.maxBytes) ||
        options.maxBytes <= 0 ||
        options.maxBytes > 0xffffffff)) ||
    (options.allowKeyResolution !== undefined && typeof options.allowKeyResolution !== 'boolean')
  )
    throw limit('InvalidProbeOptions');
  if (options.audio && options.audioTracks)
    throw new HlsDownloaderError(Code.UNSUPPORTED_RENDITION, 'Conflicting audio selections');
  const audioTracks = options.audio
    ? [{ id: 'audio', selector: options.audio }]
    : options.audioTracks;
  const embeddedAudio = options.embeddedAudio ?? (audioTracks?.length ? 'exclude' : 'keep');
  validateSelection({ audioTracks, embeddedAudio, playbackTarget: options.playbackTarget });
  if (
    options.output !== undefined &&
    ![
      'writable',
      ...(adapter.capabilities.browserRecovery ? ['store-fmp4'] : []),
      ...(adapter.capabilities.persistentOutput ? ['file-mp4', 'file-fmp4'] : ['blob']),
    ].includes(options.output)
  )
    throw new HlsDownloaderError(Code.UNSUPPORTED_OUTPUT, 'Output unavailable on this adapter');
  const automaticAudio = options.embeddedAudio === undefined && !audioTracks;
  const { maxRequests, maxReceivedBytes, timeoutMs, probeLimits } = limits(
    options,
    1 + (automaticAudio ? 1 : (audioTracks?.length ?? 0)),
  );
  keyedOptions(options);
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    cancel();
  }, timeoutMs);
  options.signal?.addEventListener('abort', cancel, { once: true });
  let requestCount = 0,
    retryCount = 0,
    receivedBytes = 0;
  const budget: RequestBudget = {
    request(retry) {
      assertActive(signal);
      if (performance.now() - start >= timeoutMs) throw limit('timeoutMs');
      if (receivedBytes >= maxReceivedBytes) throw limit('maxReceivedBytes');
      if (++requestCount > maxRequests) throw limit('maxRequests');
      if (retry) retryCount++;
    },
    check(bytes) {
      if (bytes > BigInt(maxReceivedBytes - receivedBytes)) throw limit('maxReceivedBytes');
    },
    receive(size) {
      this.check(BigInt(size));
      receivedBytes += size;
    },
  };
  try {
    const request = { ...options, signal, browserRequest: transport(() => budget.request(false)) };
    const masters: HlsInspection['masters'] = [];
    const selected = await selectionReader(
      adapter,
      {
        url: request.url,
        headers: request.headers,
        browserRequest: request.browserRequest,
        decryption: request.decryption,
        variant: request.variant,
        maxRetry: request.maxRetry,
        audioTracks,
        embeddedAudio,
      },
      signal,
      false,
      automaticAudio,
      budget,
      masters,
    ).prepare();
    const manifest = describe(selected, masters);
    const embedded = automaticAudio && selected.audioSelections.length ? 'exclude' : embeddedAudio;
    let probe: HlsProbeReport | undefined;
    if (options.probe === 'minimal') {
      const { url, text } = selected.primary;
      const fields = {
        probeLimits,
        embeddedAudio: embedded,
        allowKeyResolution: options.allowKeyResolution === true,
        audioTracks: selected.snapshots.slice(1).map(([id, { text, url }]) => ({ id, text, url })),
      };
      const result = await cancellable(
        executeKeyed(
          adapter,
          request,
          { primary: { url, text, segments: [] }, subtitles: [], totalSegments: 0 },
          (request, read, _write, resolve, abort) => bridge(request, read, resolve, abort),
          'probe',
          async () => {
            throw new Error('Unexpected probe output');
          },
          undefined,
          undefined,
          { budget, fields },
        ),
        signal,
      );
      if (!result.probe)
        throw new HlsDownloaderError(Code.BRIDGE_VERSION_MISMATCH, 'Probe unavailable');
      probe = normalize(result.probe);
    }
    const decision = await cancellable(
      plan(adapter, options, selected, manifest.inputs, embedded, probe),
      signal,
    );
    if (decision.output === 'store-fmp4' && inspectStorage) {
      decision.storage = await cancellable(inspectStorage(), signal);
      if (!decision.storage.available) {
        decision.resumeSupported = false;
        decision.resumeReason = decision.storage.reason;
      }
    }
    const elapsedMs = performance.now() - start;
    if (elapsedMs >= timeoutMs) throw limit('timeoutMs');
    return {
      ...manifest,
      ...(probe && { probe }),
      plan: decision,
      transport: { requestCount, retryCount, receivedBytes: String(receivedBytes), elapsedMs },
    };
  } catch (error) {
    if (timedOut) throw limit('timeoutMs');
    assertActive(signal);
    if (!(error instanceof HlsDownloaderError))
      throw new HlsDownloaderError(Code.MANIFEST_INVALID, 'Inspection failed');
    const { phase, reason, inputId, originalSequence, generation, epoch, status, attempt } = error;
    throw new HlsDownloaderError(error.code, 'Inspection failed', {
      phase,
      probeFailure: error.probeFailure,
      reason,
      inputId,
      originalSequence,
      generation,
      epoch,
      status,
      attempt,
    });
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', cancel);
  }
}
