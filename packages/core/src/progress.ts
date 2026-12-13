import {
  HlsDownloaderErrorCode,
  type DownloadProgressTracker,
  type HlsDownloaderDownloadOptions,
  type HlsEngineMetrics,
} from '@hls-downloader/shared';

type ReadMetrics = () => Promise<HlsEngineMetrics>;
type Counts = { downloadedBytes: bigint; committedBytes: bigint; mapBytes: bigint };

export function createProgress(
  operationId: string,
  options: HlsDownloaderDownloadOptions,
): DownloadProgressTracker | undefined {
  if (!options.onProgress) return;
  const { onProgress, progressIntervalMs = 250 } = options;
  const interval =
    Number.isInteger(progressIntervalMs) &&
    progressIntervalMs > 0 &&
    progressIntervalMs <= 2147483647
      ? progressIntervalMs
      : 250;
  const start = performance.now();
  const history = [{ time: start, bytes: 0n }];
  const inputs = new Map<string, Counts>();
  let engine: HlsEngineMetrics | undefined;
  let read: ReadMetrics | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let polling: Promise<void> | undefined;

  // Only the identity-checked AAC retry can replace the session in one operation.
  // Its cached prefix covers the same logical positions in each selected input.
  function update(snapshot: HlsEngineMetrics) {
    engine = snapshot;
    for (const input of snapshot.inputs) {
      const counts = inputs.get(input.inputId) ?? {
        downloadedBytes: 0n,
        committedBytes: 0n,
        mapBytes: 0n,
      };
      for (const key of ['downloadedBytes', 'committedBytes', 'mapBytes'] as const) {
        const value = BigInt(input[key]);
        if (value > counts[key]) counts[key] = value;
      }
      inputs.set(input.inputId, counts);
    }
  }

  function emit() {
    const now = performance.now();
    let downloaded = 0n,
      committed = 0n,
      maps = 0n;
    for (const input of inputs.values()) {
      downloaded += input.downloadedBytes;
      committed += input.committedBytes;
      maps += input.mapBytes;
    }
    // Keep one sample just outside the window, including for sparse polling.
    while (history.length > 1 && history[1]!.time <= now - 3000) history.shift();
    const baseline = history[0]!;
    history.push({ time: now, bytes: downloaded });
    const elapsed = now - baseline.time;
    const speed =
      elapsed >= 250 ? (Number(downloaded - baseline.bytes) * 1000) / elapsed : undefined;
    const total = tracker.estimatedTotalBytes;
    try {
      const result: unknown = onProgress({
        operationId,
        phase: tracker.phase,
        elapsedMs: Math.round(now - start),
        receivedBytes: tracker.receivedBytes.toString(),
        activeRequests: tracker.activeRequests,
        retryCount: tracker.retryCount,
        cacheHits: tracker.cacheHits,
        downloadedBytes: downloaded.toString(),
        committedBytes: committed.toString(),
        mapBytes: maps.toString(),
        ...(engine && { engine: structuredClone(engine) }),
        ...(speed !== undefined && { speed }),
        ...(total !== undefined && { estimatedTotalBytes: total.toString() }),
        ...(total !== undefined && speed && tracker.phase === 'downloading' && total > downloaded
          ? { eta: Number(total - downloaded) / speed }
          : {}),
      });
      if (result) void Promise.resolve(result).catch(() => {});
    } catch {
      // Observers cannot fail a download or block output.
    }
  }
  async function sample(source: ReadMetrics) {
    try {
      const snapshot = await source();
      if (source === read) update(snapshot);
    } catch {
      // A diagnostic request must not replace the writer's result.
    }
  }
  const tracker: DownloadProgressTracker = {
    phase: 'preparing',
    receivedBytes: 0n,
    activeRequests: 0,
    retryCount: 0,
    cacheHits: 0,
    start() {
      timer = setInterval(() => {
        if (polling) return;
        if (!read) return emit();
        const source = read;
        polling = sample(source).then(() => {
          polling = undefined;
          if (source === read) emit();
        });
      }, interval);
      emit();
    },
    attach(source) {
      engine = undefined;
      read = source;
      tracker.phase = 'downloading';
    },
    async detach() {
      // Invalidate pending samples before releasing the WASM object.
      read = undefined;
      await polling;
      tracker.phase = 'finalizing';
    },
    report({ inputs, downloads, downloadWindow, bytesWritten }) {
      update({ scope: 'session', inputs, downloads, downloadWindow, bytesWritten });
    },
    finish(error) {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
      read = undefined;
      tracker.phase = !error
        ? 'completed'
        : error.code === HlsDownloaderErrorCode.ABORTED
          ? 'cancelled'
          : 'failed';
      emit();
    },
  };
  return tracker;
}
