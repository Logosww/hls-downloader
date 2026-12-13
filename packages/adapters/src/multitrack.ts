import { downloadPolicy, scheduleSession, type DownloadPolicy } from './scheduling';
import { withAacOverlapRetry } from './aac-retry';
import {
  createTimelineRecorder,
  getDownloadProgress,
  getAdapterGlobalOptionsFromInternal,
  type HlsDownloaderGlobalDownloadOptions,
  HlsDownloaderError,
  HlsDownloaderErrorCode as Code,
  type HlsDownloaderAdapterInternal,
  type HlsMediaPlaylist,
  type HlsDownloaderBrowserOperationOptions,
} from '@hls-downloader/shared';
import { executeKeyed, decryptionProfile, type KeyedEngine } from './keyed';
import { type SelectedMedia, type RequestOptions } from './renditions';
import { createSidecars } from './sidecars';
import {
  selectionReader,
  declaredMediaBytes,
  validateSelection,
  type Snapshot,
  type PreparedInputs,
} from './selection';
export { validateSelection } from './selection';
import { assertActive, cancellable } from './browser/request';
import { camelCaseReport, validateAacOverlapRepair } from './timeline';

import {
  recordingDelay,
  checkRecording,
  type RecordingBridge,
  type RecordingBridgeFactory,
} from './recording';
import { parseEmbeddedWebVtt } from './multitrack-subtitles';
import type {
  HlsMultiTrackOptions,
  HlsMultiTrackHost,
  HlsMultiTrackReport,
  HlsMultiTrackCapabilities,
} from '@hls-downloader/shared';

function subtitleFingerprint(segment: HlsMediaPlaylist['segments'][number]): string {
  // Declaration ordinals are local to a playlist snapshot. Sliding windows
  // renumber unchanged keys, including a MAP's captured key context.
  const stableKeys = (keys: typeof segment.keys) =>
    keys.map(({ declaration: _declaration, ...key }) => key);
  return JSON.stringify({
    ...segment,
    keys: stableKeys(segment.keys),
    map: segment.map && { ...segment.map, keys: stableKeys(segment.map.keys) },
  });
}

export function multiTrackCapabilities(browser: boolean): HlsMultiTrackCapabilities {
  return Object.freeze({
    inputs: Object.freeze(['vod', 'live', 'event'] as const),
    containers: Object.freeze(['ts', 'fmp4', 'packed-aac'] as const),
    maxMediaInputs: 32,
    maxSubtitleTracks: 32,
    subtitles: 'wvtt-plain-text',
    subtitleResources: Object.freeze(['clear', 'AES-128'] as const),
    subtitleSidecars: Object.freeze({
      outputs: Object.freeze(
        browser
          ? (['writable', 'writables'] as const)
          : (['writable', 'writables', 'file'] as const),
      ),
      resume: !browser,
    }),
    decryption: Object.freeze({
      methods: decryptionProfile.methods,
      profiles: decryptionProfile.profiles,
    }),
    outputs: Object.freeze(
      browser
        ? (['blob', 'writable', 'writables'] as const)
        : (['file', 'files', 'writable', 'writables'] as const),
    ),
    pause: 'vod',
    split: true,
    ranges: true,
    resume: !browser,
  });
}
const emptyReport = (): HlsMultiTrackReport => ({
  configurationId: [],
  tracks: [],
  subtitleReports: [],
  trackHistoryTruncated: false,
  subtitleHistoryTruncated: false,
  schemaVersion: 1,
  endReason: 'Stop',
  inputs: [],
  downloads: {
    inFlight: 0,
    ready: 0,
    reservedBytes: '0',
    bufferedBytes: '0',
    peakBufferedBytes: '0',
  },
  bytesWritten: '0',
  duration: { ticks: '0', timescale: 1 },
  requestedRange: null,
  actualRange: null,
  gapCount: '0',
  outputs: [],
  mappings: [],
  historyTruncated: false,
  peaks: { queuedDescriptors: '0', queuedMetadataBytes: '0', samples: '0', sampleBytes: '0' },
});
// The private store is a finite adapter target, never a public recording sink.
export type EngineOptions = Omit<HlsMultiTrackOptions, 'output'> & {
  output: HlsMultiTrackOptions['output'] | { type: 'store-fmp4' };
};
type PreparationCache = { bootstrap?: PreparedInputs };

export async function runMultiTrack(
  adapter: HlsDownloaderAdapterInternal,
  options: EngineOptions & HlsDownloaderBrowserOperationOptions,
  host: HlsMultiTrackHost,
  factory: RecordingBridgeFactory,
  finite: boolean,
  automaticAudio = false,
): Promise<{ report: HlsMultiTrackReport }> {
  const progress = getDownloadProgress(options);
  progress?.start();
  const globals = getAdapterGlobalOptionsFromInternal<{
    download?: HlsDownloaderGlobalDownloadOptions;
  }>(adapter, options)?.download;
  const policy = downloadPolicy(options, globals);
  if (options.maxRetry === undefined && globals?.maxRetry !== undefined)
    options = { ...options, maxRetry: globals.maxRetry };
  validateAacOverlapRepair(options.timeline?.aacOverlapRepair);
  // A retry must never duplicate external writes or cross recovery identities.
  const eligible =
    finite &&
    !options.resume &&
    (options.output.type === 'file' || options.output.type === 'blob') &&
    !options.subtitleTracks?.some((t) => t.sidecar) &&
    options.timeline?.changePolicy !== 'split' &&
    options.missingSegments !== 'split';
  const run = (bridge: RecordingBridgeFactory, cache?: PreparationCache) =>
    runMultiTrackOnce(policy, adapter, options, host, bridge, finite, automaticAudio, cache);
  if (!eligible || options.timeline?.aacOverlapRepair === false) return run(factory);
  const preparation: PreparationCache = {};
  return withAacOverlapRetry(
    factory,
    options.timeline?.aacOverlapRepair,
    options.signal,
    (retryFactory) => run(retryFactory, preparation),
    progress,
  );
}

async function runMultiTrackOnce(
  policy: DownloadPolicy,
  adapter: HlsDownloaderAdapterInternal,
  options: EngineOptions & HlsDownloaderBrowserOperationOptions,
  host: HlsMultiTrackHost,
  factory: RecordingBridgeFactory,
  finite: boolean,
  automaticAudio = false,
  preparation?: PreparationCache,
): Promise<{ report: HlsMultiTrackReport }> {
  const progress = getDownloadProgress(options);
  const opts = options as EngineOptions & RequestOptions;
  const timelineRecorder = createTimelineRecorder(
    options.limits?.historyEntries ?? 128,
    options.timeline?.gapPolicy === 'collapse',
  );
  const completed: import('@hls-downloader/shared').HlsEngineOutputReport[] = [];
  const outputPaths = new Map<string, string>();
  const describeOutput = (output: import('@hls-downloader/shared').HlsEngineOutputReport) => {
    const filePath =
      outputPaths.get(output.index) ??
      (opts.resume && options.output.type === 'file'
        ? options.output.path +
          (output.index === '0' ? '' : `.part-${output.index.padStart(6, '0')}.mp4`)
        : undefined);
    return { ...output, ...(filePath ? { filePath } : {}) };
  };
  const originalHost = host;
  host = {
    ...host,
    control: async (r) => {
      if (progress && r.action === 'event' && r.event.type === 'state') {
        const state = r.event.state;
        if (state === 'running') progress.phase = 'downloading';
        else if (state === 'paused' || state === 'draining' || state === 'finalizing')
          progress.phase = state;
      }
      if (r.action === 'event') timelineRecorder.event(r.event as any);
      if (r.action === 'event' && r.event.type === 'output') {
        r.event.output = describeOutput(r.event.output);
        if (completed.length >= (options.limits?.historyEntries ?? 128))
          outputPaths.delete(completed.shift()!.index);
        completed.push(r.event.output);
      }
      const result = await originalHost.control(r);
      if (r.action === 'acquire' && result && ['file', 'files'].includes(options.output.type))
        outputPaths.set(r.output.index, result);
      return result;
    },
  };
  const out = options.output;
  const fileOptions = out as import('@hls-downloader/shared').HlsFileFinalizationOptions;
  if (
    out.type !== 'file' &&
    out.type !== 'files' &&
    (fileOptions.finalizationStrategy !== undefined || fileOptions.headerReserveBytes !== undefined)
  )
    throw new HlsDownloaderError(
      Code.UNSUPPORTED_OUTPUT,
      'File finalization requires native file output',
    );
  if (out.type === 'file' || out.type === 'files') {
    if (
      out.finalizationStrategy !== undefined &&
      !['copy', 'in-place'].includes(out.finalizationStrategy)
    )
      throw new HlsDownloaderError(Code.UNSUPPORTED_OUTPUT, 'Unknown file finalization strategy');
    if (
      out.format !== 'fmp4' &&
      out.finalizationStrategy === 'in-place' &&
      out.headerReserveBytes !== undefined &&
      (!Number.isSafeInteger(out.headerReserveBytes) ||
        out.headerReserveBytes < 0 ||
        out.headerReserveBytes > 0xffffffff ||
        (out.headerReserveBytes > 0 && out.headerReserveBytes < 8))
    )
      throw new HlsDownloaderError(
        Code.UNSUPPORTED_OUTPUT,
        'headerReserveBytes must be zero or an integer from 8 to 4294967295',
      );
  }
  if (opts.resume && out.type !== 'file')
    throw new HlsDownloaderError(Code.UNSUPPORTED_OUTPUT, 'Recovery requires a native file path');
  validateSelection(options);
  const sidecars = createSidecars(options, !!factory.inspectRecovery);
  if (opts.transcode !== undefined || opts.aria2 !== undefined)
    throw new HlsDownloaderError(
      Code.UNSUPPORTED_OUTPUT,
      'Engine output does not support transcode or aria2',
    );
  if (
    (options.missingSegments === 'split' || options.timeline?.changePolicy === 'split') &&
    !['files', 'writables'].includes(out.type) &&
    !(opts.resume && out.type === 'file')
  )
    throw new HlsDownloaderError(Code.UNSUPPORTED_OUTPUT, 'Split requires an output factory');
  if (out.type === 'blob' && (!Number.isSafeInteger(out.maxBytes) || out.maxBytes <= 0))
    throw new HlsDownloaderError(Code.RESOURCE_LIMIT_EXCEEDED, 'Blob recording requires maxBytes');
  const scheduling = scheduleSession(policy);
  for (const [name, value] of Object.entries(options.limits ?? {}))
    if (name !== 'maxSkew' && (!Number.isSafeInteger(value) || (value as number) <= 0))
      throw new HlsDownloaderError(Code.RESOURCE_LIMIT_EXCEEDED, 'Invalid recording limits');
  let stopped = false,
    finished = false,
    firstFailure: unknown;
  let bridge: RecordingBridge | undefined;
  let resolveBridge!: (bridge: RecordingBridge) => void;
  let rejectBridge!: (cause: unknown) => void;
  const bridgeReady = new Promise<RecordingBridge>((resolve, reject) => {
    resolveBridge = resolve;
    rejectBridge = reject;
  });
  void bridgeReady.catch(() => {});
  const initial = new AbortController();
  const lifetime = new AbortController();
  const lanes = new Map<
    string,
    {
      controller: AbortController;
      generation: string;
      revision: bigint;
      url: string;
      task?: Promise<void>;
      ended: boolean;
      snapshot?: Snapshot;
    }
  >();
  const tasks = new Set<Promise<unknown>>();
  type TextLane = {
    id: string;
    timelineInputId: string;
    url: string;
    controller: AbortController;
    generation: string;
    revision: bigint;
    lastSequence?: bigint;
    seen: Map<string, string>;
    cueKeys: Set<string>;
    references: Map<string, bigint>;
    ended: boolean;
    task?: Promise<void>;
  };
  const textLanes = new Map<string, TextLane>();
  let textLock: Promise<void> = Promise.resolve();
  let pendingText: Promise<void> | undefined;
  let outputReady: Promise<unknown> = Promise.resolve();
  const send = async (value: object) => {
    const pending = bridge!.command(JSON.stringify(value));
    track(pending);
    return checkRecording(await pending);
  };
  const stopPolling = () => {
    initial.abort();
    for (const lane of lanes.values()) lane.controller.abort();
    for (const lane of textLanes.values()) lane.controller.abort();
  };
  const abort = () => {
    stopPolling();
    lifetime.abort();
    void bridge?.command('{"action":"cancel"}').catch(() => {});
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const { fetchSnapshot, prepare } = selectionReader(
    adapter,
    opts,
    initial.signal,
    finite,
    automaticAudio,
  );
  const fail = (error: unknown) => {
    if (finished || stopped || options.signal?.aborted) return;
    firstFailure ??= error;
    abort();
  };
  const track = (promise: Promise<unknown>) => {
    tasks.add(promise);
    void promise.finally(() => tasks.delete(promise)).catch(() => {});
  };
  const prepareText = (
    lane: TextLane,
    snapshot?: Snapshot,
    initialAdmission = false,
  ): Promise<void> => {
    const task = textLock.then(async () => {
      if (lane.ended || stopped || finished || pendingText) return;
      const signal = lane.controller.signal;
      assertActive(signal);
      assertActive(options.signal);
      await cancellable(outputReady, signal);
      const current = snapshot ?? (await fetchSnapshot(lane.url, signal));
      if (
        current.metadata.segments.some((segment) =>
          [...segment.keys, ...(segment.map?.keys ?? [])].some((key) => key.method !== 'AES-128'),
        )
      )
        throw new HlsDownloaderError(
          Code.UNSUPPORTED_ENCRYPTION,
          'WebVTT supports only clear or AES-128 resources',
        );
      const mediaLane = lanes.get(lane.timelineInputId)!;
      const generation = mediaLane.generation;
      if (lane.generation !== generation) {
        lane.generation = generation;
        lane.seen.clear();
        lane.cueKeys.clear();
        lane.references.clear();
        lane.lastSequence = undefined;
        lane.revision = 0n;
      }
      const indices: number[] = [];
      const seen = new Map<string, string>();
      const epochs = new Set(mediaLane.snapshot?.metadata.segments.map((s) => s.epoch));
      for (const [index, segment] of current.metadata.segments.entries()) {
        if (!epochs.has(segment.epoch))
          throw new HlsDownloaderError(
            Code.SUBTITLE_INVALID,
            'Subtitle epoch has no bound media mapping',
            { inputId: lane.id, epoch: segment.epoch, reason: 'MissingSubtitleMapping' },
          );
        const identity = segment.epoch + ':' + segment.originalSequence;
        const fingerprint = subtitleFingerprint(segment);
        seen.set(identity, fingerprint);
        const old = lane.seen.get(identity);
        if (old !== undefined && old !== fingerprint)
          throw new HlsDownloaderError(Code.RESOURCE_CHANGED, 'Subtitle resource changed', {
            inputId: lane.id,
          });
        if (
          old !== undefined ||
          (lane.lastSequence !== undefined && BigInt(segment.originalSequence) <= lane.lastSequence)
        )
          continue;
        if (segment.gap) {
          if ((options.missingSegments ?? 'fail') === 'fail')
            throw new HlsDownloaderError(Code.SUBTITLE_INVALID, 'Missing subtitle segment', {
              inputId: lane.id,
            });
          continue;
        }
        indices.push(index);
      }
      const command = {
        revision: lane.revision.toString(),
        inputId: lane.id,
        generation,
        url: current.url,
        text: current.text,
        segments: indices,
      };
      const finish = async (acceptance?: {
        trackId: number;
        accepted: number;
        rejectedLate: number;
        clipped: number;
      }) => {
        assertActive(signal);
        if (acceptance)
          await host.control({
            action: 'event',
            event: { type: 'subtitles', inputId: lane.id, ...acceptance },
          });
        lane.seen = seen;
        if (indices.length) lane.revision++;
        const last = current.metadata.segments.at(-1)?.originalSequence;
        if (last !== undefined) lane.lastSequence = BigInt(last);
        for (const epoch of lane.references.keys())
          if (!epochs.has(epoch)) lane.references.delete(epoch);
        if (current.metadata.endList) {
          await send({ action: 'endSubtitles', inputId: lane.id });
          lane.ended = true;
        }
      };
      if (!indices.length) {
        await finish();
        return;
      }
      const priorKeys = lane.cueKeys,
        priorReferences = new Map(lane.references);
      const acceptance = await cancellable(
        send({ ...command, action: initialAdmission ? 'initialText' : 'tryText' }),
        signal,
      );
      if (!acceptance.wouldBlock) {
        await finish(acceptance);
        return;
      }
      lane.cueKeys = priorKeys;
      lane.references = priorReferences;
      // One bounded pending text batch across all tracks. Media must continue to
      // make space: waiting here before admitting media would deadlock the budget.
      const pending = cancellable(send({ ...command, action: 'text' }), signal).then(finish);
      pendingText = pending;
      track(pending);
      void pending
        .catch((e) => {
          if (!signal.aborted) fail(e);
        })
        .finally(() => {
          if (pendingText === pending) pendingText = undefined;
        });
    });
    textLock = task.catch(() => {});
    return task;
  };
  const poll = async (id: string, snapshot?: Snapshot) => {
    const lane = lanes.get(id)!;
    const signal = lane.controller.signal;
    let previous: string | undefined;
    try {
      while (!stopped && !finished && !lane.ended) {
        assertActive(signal);
        await cancellable(outputReady, signal);
        const current = snapshot ?? (await fetchSnapshot(lane.url, signal));
        snapshot = undefined;
        assertActive(signal);
        if (
          current.metadata.segments.some((s) =>
            [...s.keys, ...(s.map?.keys ?? [])].some(
              (k) =>
                !['AES-128', 'SAMPLE-AES', 'SAMPLE-AES-CTR'].includes(k.method) &&
                !(k.method === 'AES-256-GCM' && opts.decryption?.experimentalGcm),
            ),
          )
        )
          throw new HlsDownloaderError(Code.UNSUPPORTED_ENCRYPTION, 'GCM requires experimentalGcm');
        lane.snapshot = current;
        for (const textLane of textLanes.values())
          if (textLane.timelineInputId === id && !textLane.ended) await prepareText(textLane);
        const revision = (lane.revision++).toString();
        const acceptance = send({
          action: 'accept',
          inputId: id,
          generation: lane.generation,
          revision,
          url: current.url,
          text: (current.metadata.endList &&
          [...textLanes.values()].some((t) => t.timelineInputId === id && !t.ended)
            ? current.text.replace(/^#EXT-X-ENDLIST[^\n]*(?:\n|$)/m, '')
            : current.text
          ).replace(
            finite ? /^#EXT-X-PLAYLIST-TYPE:EVENT[^\n]*/m : /$^/,
            '#EXT-X-PLAYLIST-TYPE:VOD',
          ),
        });
        track(acceptance);
        await cancellable(acceptance, signal);
        if (
          current.metadata.endList &&
          ![...textLanes.values()].some((t) => t.timelineInputId === id && !t.ended)
        ) {
          lane.ended = true;
          return;
        }
        const changed = previous !== current.text;
        previous = current.text;
        const seconds = Number(current.metadata.targetDuration);
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2147483647)
          throw new HlsDownloaderError(Code.MANIFEST_INVALID, 'Invalid target duration');
        await recordingDelay(seconds * (changed ? 1000 : 500), signal);
      }
    } catch (e) {
      if (!signal.aborted && !stopped && !finished) fail(e);
    }
  };
  host.ready({
    async command(value) {
      if (value.action === 'stop') {
        stopped = true;
        stopPolling();
        if (bridge) await send(value);
        return;
      }
      if (value.action === 'cancel') {
        abort();
        return;
      }
      await cancellable(bridgeReady, lifetime.signal);
      if (stopped || finished)
        throw new HlsDownloaderError(Code.MULTITRACK_FAILED, 'Recording closed', {
          reason: 'Closed',
        });
      if (value.action === 'end' || value.action === 'restart') {
        const lane = lanes.get(value.inputId!);
        if (!lane)
          throw new HlsDownloaderError(Code.MULTITRACK_FAILED, 'Unknown input', {
            reason: 'UnknownInput',
          });
        if (
          value.action === 'restart' &&
          (!/^(0|[1-9]\d*)$/.test(value.generation ?? '') ||
            BigInt(value.generation!) <= BigInt(lane.generation) ||
            BigInt(value.generation!) > 18446744073709551615n)
        )
          throw new HlsDownloaderError(Code.MULTITRACK_FAILED, 'Invalid generation', {
            reason: 'GenerationMismatch',
          });
        if (value.url !== undefined) new URL(value.url);
        if (
          value.action === 'restart' &&
          [...textLanes.values()].some((t) => t.timelineInputId === value.inputId && t.ended)
        )
          throw new HlsDownloaderError(Code.SUBTITLE_INVALID, 'Subtitle binding has ended', {
            reason: 'Closed',
          });
        // Seal before aborting a pending old-generation admission.
        await send(value);
        lane.controller.abort();
        for (const textLane of textLanes.values())
          if (textLane.timelineInputId === value.inputId) textLane.controller.abort();
        await lane.task;
        if (value.action === 'end') {
          lane.ended = true;
          return;
        }
        for (const textLane of textLanes.values()) {
          if (textLane.timelineInputId === value.inputId) {
            if (textLane.ended)
              throw new HlsDownloaderError(
                Code.SUBTITLE_INVALID,
                'Cannot restart a binding after subtitle EOF',
                { reason: 'Closed' },
              );
            textLane.controller.abort();
          }
        }
        lane.generation = value.generation!;
        lane.revision = 0n;
        lane.ended = false;
        lane.url = value.url ?? lane.url;
        lane.controller = new AbortController();
        for (const textLane of textLanes.values())
          if (textLane.timelineInputId === value.inputId)
            textLane.controller = new AbortController();
        lane.task = poll(value.inputId!);
        track(lane.task);
        return;
      }
      await send(value);
    },
  });
  try {
    assertActive(options.signal);
    const restoration =
      opts.resume && factory.inspectRecovery
        ? await factory.inspectRecovery(opts.resume.directory)
        : undefined;
    // An AAC retry belongs to the same VOD selection. Re-fetching a master can
    // rotate CDN session URLs even when the underlying media has not changed.
    const portable = factory.portable;
    if (portable) portable.watchWrite = scheduling.watchWrite;
    const offline = portable?.offline;
    const bootstrap: PreparedInputs | undefined = offline
      ? undefined
      : (restoration?.request?.bootstrap ??
        (preparation?.bootstrap ? structuredClone(preparation.bootstrap) : await prepare()));
    if (preparation && !preparation.bootstrap) preparation.bootstrap = structuredClone(bootstrap);
    if (portable && bootstrap) await portable.bind(bootstrap);
    const { snapshots, subtitleSnapshots, audioSelections, subtitleSelections, vod, primary } =
      bootstrap ?? {
        snapshots: [],
        subtitleSnapshots: [],
        audioSelections: offline!.audio,
        subtitleSelections: [],
        vod: true,
        primary: { url: '', text: '' },
      };
    if (
      progress &&
      finite &&
      !portable &&
      !opts.resume &&
      !options.timeline?.range &&
      !options.durationLimit
    ) {
      progress.estimatedTotalBytes = declaredMediaBytes(snapshots);
    }
    const recoverySnapshots: object[] = [];
    if (restoration?.request && !restoration.terminal && !vod) {
      for (const [id, snapshot] of snapshots) {
        const previous = restoration.journal?.findLast(
          (c) => c.action === 'accept' && c.inputId === id,
        );
        if (previous && !/^#EXT-X-ENDLIST/m.test(previous.text)) {
          const current = await fetchSnapshot(previous.url ?? snapshot.url, initial.signal);
          recoverySnapshots.push({
            action: 'accept',
            inputId: id,
            generation: previous.generation,
            revision: (BigInt(previous.revision) + 1n).toString(),
            url: current.url,
            text: current.text,
          });
        }
      }
    }
    if (stopped) return { report: emptyReport() };
    const media: SelectedMedia = {
      primary: { ...primary, segments: [] },
      subtitles: [],
      totalSegments: 0,
    };
    const engine: KeyedEngine = async (request, read, write, resolve, abortRead) => {
      let replayReady!: () => void;
      const replayComplete = new Promise<void>((r) => (replayReady = r));
      const wire = JSON.parse(request);
      const recording = {
        vod,
        downloadConcurrency: policy.concurrency,
        downloadBufferBytes: policy.bufferBytes,
        outputType: out.type,
        finalizationStrategy:
          (out.type === 'file' || out.type === 'files') && out.format !== 'fmp4'
            ? out.finalizationStrategy
            : undefined,
        headerReserveBytes:
          (out.type === 'file' || out.type === 'files') &&
          out.format !== 'fmp4' &&
          out.finalizationStrategy === 'in-place'
            ? out.headerReserveBytes
            : undefined,
        format: 'format' in out ? (out.format ?? 'mp4') : 'fmp4',
        maxBytes: out.type === 'blob' ? out.maxBytes : undefined,
        durationLimit: options.durationLimit,
        missingSegments: options.missingSegments,
        limits: {
          ...options.limits,
          // The engine admits each VOD snapshot atomically. Its recording default
          // of 128 descriptors must not become a finite playlist length limit.
          queuedDescriptors:
            offline?.descriptors ??
            options.limits?.queuedDescriptors ??
            (finite
              ? Math.max(
                  128,
                  snapshots.reduce((total, [, s]) => total + s.metadata.segments.length, 0),
                )
              : undefined),
        },
        timeline: { ...options.timeline, aacOverlapRepair: undefined },
      };
      bridge = await factory(
        JSON.stringify({
          ...wire,
          timeline: undefined,
          bridgeVersion: 4,
          bootstrap: portable ? undefined : bootstrap,
          portableInputs: portable && snapshots.map(([id, { url, text }]) => [id, { url, text }]),
          recoverySnapshots,
          identity: {
            url: options.url,
            output: out,
            variant: options.variant,
            embeddedAudio:
              automaticAudio && audioSelections.length ? 'exclude' : options.embeddedAudio,
            playbackTarget: options.playbackTarget,
            primaryAudio: options.primaryAudio,
            audioTracks: options.audioTracks,
            subtitleTracks: options.subtitleTracks?.map((t) => ({
              ...t,
              sidecar: sidecars.wire(t.id),
            })),
            timeline: options.timeline,
            durationLimit: options.durationLimit,
            missingSegments: options.missingSegments,
            experimentalGcm: options.decryption?.experimentalGcm ?? false,
            encryptedRanges: options.decryption?.encryptedRanges ?? 'reject',
          },
          recording,
          recovery: opts.resume && {
            ...opts.resume,
            path: out.type === 'file' ? out.path : undefined,
          },
          multitrack: {
            embeddedAudio:
              automaticAudio && audioSelections.length ? 'exclude' : options.embeddedAudio,
            primaryAudio: options.primaryAudio ?? {},
            audioTracks: audioSelections.map(({ id, metadata }) => ({ id, metadata })),
            subtitleTracks: subtitleSelections.map(({ id, metadata, timelineInputId }) => ({
              id,
              metadata,
              timelineInputId,
              embedded: options.subtitleTracks?.find((t) => t.id === id)?.embedded,
              sidecar: sidecars.wire(id),
            })),
            playbackTarget: options.playbackTarget,
          },
        }),
        read,
        write,
        resolve,
        abortRead,
        async (text) => {
          try {
            const r = camelCaseReport(JSON.parse(text));
            if (r.action === 'recoveryReady') {
              replayReady();
              return '';
            }
            if (r.action === 'subtitleCommit' || r.action === 'subtitleFinish') {
              await sidecars.control(r);
              if (r.action === 'subtitleCommit')
                await host.control({
                  action: 'event',
                  event: { type: 'subtitleCommit', commit: r.commit },
                });
              return '';
            }
            if (r.action === 'parseSubtitle') {
              const lane = textLanes.get(r.inputId)!;
              const anchor = options.timeline?.anchors?.find(
                (a) =>
                  a.inputId === lane.timelineInputId &&
                  a.generation === r.generation &&
                  a.epoch === r.epoch,
              );
              const parsed = parseEmbeddedWebVtt(r.text, {
                generation: r.generation,
                epoch: r.epoch,
                header: r.header ?? undefined,
                reference:
                  lane.references.get(r.epoch) ??
                  (anchor
                    ? (BigInt(anchor.source.ticks) * 90000n) / BigInt(anchor.source.timescale)
                    : undefined),
              });
              lane.references.set(r.epoch, parsed.reference);
              // HLS repeats a spanning cue in consecutive resources. Preserve
              // duplicate occurrences inside one resource while removing only
              // repetitions already present in the preceding resource.
              const previous = lane.cueKeys;
              lane.cueKeys = new Set(parsed.cues.map((c) => JSON.stringify(c)));
              return JSON.stringify({
                cues: parsed.cues.filter((c) => !previous.has(JSON.stringify(c))),
                keys: [...lane.cueKeys],
                reference: parsed.reference.toString(),
                epoch: r.epoch,
              });
            }
            if (r.action === 'wait') {
              await recordingDelay(Number(r.ms), lifetime.signal);
              return '';
            }
            if (r.action === 'event' && r.event.type === 'mapping') {
              const mapping = r.event.mapping;
              for (const textLane of textLanes.values()) {
                if (
                  textLane.timelineInputId !== mapping.inputId ||
                  textLane.generation !== mapping.generation
                )
                  continue;
                const reference = textLane.references.get(mapping.epoch);
                const source =
                  (BigInt(mapping.sourceStart.ticks) * 90000n) /
                  BigInt(mapping.sourceStart.timescale);
                if (
                  reference !== undefined &&
                  (reference - source >= 1n << 32n || source - reference >= 1n << 32n)
                )
                  throw new HlsDownloaderError(
                    Code.SUBTITLE_INVALID,
                    'Ambiguous subtitle timestamp wrap; provide a source anchor',
                    {
                      inputId: textLane.id,
                      epoch: mapping.epoch,
                      reason: 'MissingSubtitleMapping',
                    },
                  );
              }
            }
            if (
              r.action === 'event' &&
              r.event.type === 'state' &&
              ['draining', 'finalizing', 'completed', 'failed', 'cancelled'].includes(r.event.state)
            )
              stopPolling();
            return await host.control(r);
          } catch (error) {
            if (!finished) firstFailure ??= error;
            throw error;
          }
        },
      );
      for (const [id, snapshot] of snapshots)
        lanes.set(id, {
          controller: new AbortController(),
          generation: '0',
          revision: 0n,
          url: snapshot.url,
          ended: false,
          snapshot,
        });
      for (const selection of subtitleSelections)
        textLanes.set(selection.id, {
          ...selection,
          controller: new AbortController(),
          generation: '0',
          revision: 0n,
          seen: new Map(),
          cueKeys: new Set(),
          references: new Map(),
          ended: false,
        });
      if (restoration?.journal) {
        for (const command of restoration.journal) {
          const lane = lanes.get(command.inputId);
          if (lane && command.action === 'accept') {
            lane.generation = command.generation;
            lane.revision = BigInt(command.revision) + 1n;
            lane.url = command.url;
            lane.ended = /^#EXT-X-ENDLIST/m.test(command.text);
          }
          if (['initialText', 'tryText', 'text'].includes(command.action)) {
            const textLane = textLanes.get(command.inputId)!;
            const metadata = await adapter.parseMediaPlaylist!(command.text, command.url);
            textLane.generation = command.generation;
            textLane.revision = BigInt(command.revision ?? '0') + 1n;
            for (const index of command.segments) {
              const segment = metadata.segments[index];
              textLane.seen.set(
                segment.epoch + ':' + segment.originalSequence,
                subtitleFingerprint(segment),
              );
              textLane.lastSequence = BigInt(segment.originalSequence);
            }
            for (const group of command.groups ?? []) {
              textLane.cueKeys = new Set(group.keys ?? []);
              if (group.reference !== undefined)
                textLane.references.set(group.epoch, BigInt(group.reference));
            }
          }
          if (command.action === 'endSubtitles') {
            const textLane = textLanes.get(command.inputId);
            if (textLane) textLane.ended = true;
          }
        }
      }
      for (const command of recoverySnapshots as any[]) {
        const lane = lanes.get(command.inputId)!;
        lane.generation = command.generation;
        lane.revision = BigInt(command.revision) + 1n;
        lane.url = command.url;
        lane.ended = /^#EXT-X-ENDLIST/m.test(command.text);
      }
      // Initial subtitle batches are admitted atomically before media execution.
      // A full initial budget fails immediately, rather than waiting for an engine not yet running.
      try {
        if (!restoration?.request)
          for (const [id, snapshot] of subtitleSnapshots)
            await prepareText(textLanes.get(id)!, snapshot, true);
      } catch (error) {
        await bridge.command('{"action":"cancel"}').catch(() => {});
        await bridge.run().catch(() => {});
        bridge.dispose();
        bridge = undefined;
        throw error;
      }
      if (stopped) {
        await bridge.command('{"action":"cancel"}');
        await bridge.run();
        bridge.dispose();
        bridge = undefined;
        return JSON.stringify({ report: emptyReport(), totalSegments: 0 });
      }
      await scheduling.start(send, options.operationId!, options.onDownloadControl);
      const running = bridge.run();
      progress?.attach(async () => checkRecording(await bridge!.command('{"action":"metrics"}')));
      void running.catch(() => {});
      resolveBridge(bridge);
      try {
        if (restoration?.request && !restoration.terminal)
          await Promise.race([replayComplete, running]);
        if (options.signal?.aborted || lifetime.signal.aborted) await send({ action: 'cancel' });
        else if (stopped) await send({ action: 'stop' });
        else if (!portable && !restoration?.terminal)
          for (const [id, snapshot] of snapshots) {
            const lane = lanes.get(id)!;
            if (lane.ended) continue;
            lane.task = poll(id, restoration?.request ? undefined : snapshot);
            track(lane.task);
          }
        return await running;
      } finally {
        finished = true;
        scheduling.close();
        stopPolling();
        lifetime.abort();
        await Promise.allSettled([...tasks]);
        if (progress) await progress.detach();
        bridge.dispose();
      }
    };
    const execution = (await executeKeyed(
      adapter,
      {
        ...opts,
        timeline: undefined,
        signal: options.signal!,
        scheduling: scheduling.media,
        portableRecovery: !!portable,
      },
      media,
      engine,
      'continuous',
      (bytes, index) => {
        const pending = scheduling.watchWrite(host.write(bytes, index ?? '0'));
        outputReady = pending;
        return pending;
      },
    )) as unknown as { report: HlsMultiTrackReport };
    if (firstFailure) throw firstFailure;
    execution.report.outputs = execution.report.outputs.map(describeOutput);
    execution.report.timelineMap = timelineRecorder.finish(execution.report);
    return execution;
  } catch (e) {
    sidecars.abort(e);
    rejectBridge(e);
    if (stopped && !bridge && !options.signal?.aborted) return { report: emptyReport() };
    const cause = firstFailure ?? e;
    if (cause instanceof HlsDownloaderError) {
      const published = cause.completedRecordingOutputs?.map(describeOutput) ?? completed;
      throw new HlsDownloaderError(cause.code, cause.message, {
        ...cause,
        adapter: adapter.name,
        completedOutputs: published,
        completedRecordingOutputs: published,
        completedMultiTrackOutputs: published,
      });
    }
    throw cause;
  } finally {
    finished = true;
    stopPolling();
    lifetime.abort();
    sidecars.abort(new HlsDownloaderError(Code.ABORTED, 'Operation ended'));
    options.signal?.removeEventListener('abort', abort);
  }
}
