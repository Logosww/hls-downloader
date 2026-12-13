import {
  HlsDownloaderError,
  HlsDownloaderErrorCode as Code,
  type HlsDownloadControl,
  type HlsDownloadWindow,
  type HlsDownloadWindowStatus,
  type HlsDownloaderDownloadOptions,
  type HlsDownloaderGlobalDownloadOptions,
  type HlsEngineMetrics,
} from '@hls-downloader/shared';
import { retryAfterMs, waitForDelay } from './browser/retry';

function validate(target: HlsDownloadWindow, resourceBytes: number) {
  if (
    !Number.isSafeInteger(target?.concurrency) ||
    target.concurrency < 1 ||
    target.concurrency > 0xffffffff ||
    !Number.isSafeInteger(target.bufferBytes) ||
    target.bufferBytes < 1 ||
    (target.concurrency > 1 && target.bufferBytes < resourceBytes)
  )
    throw new HlsDownloaderError(Code.RESOURCE_LIMIT_EXCEEDED, 'Invalid download window', {
      reason: 'InvalidOptions',
    });
}

export type DownloadPolicy = HlsDownloadWindow & {
  maxConcurrency: number;
  resourceBytes: number;
  adaptive: boolean;
  pace: ((size: number, signal: AbortSignal) => Promise<void>) | undefined;
  rate: number | undefined;
};

/** One clock per operation, shared by all tracks, retries and AAC repair attempts. */
export function downloadPolicy(
  options: HlsDownloaderDownloadOptions,
  defaults?: HlsDownloaderGlobalDownloadOptions,
): DownloadPolicy {
  const concurrency = options.downloadConcurrency ?? defaults?.concurrency ?? 4;
  const bufferBytes =
    options.downloadBufferBytes ?? defaults?.downloadBufferBytes ?? 64 * 1024 * 1024;
  const resourceBytes = options.decryption?.limits?.resourceBytes ?? 16 * 1024 * 1024;
  const adaptive = options.adaptiveConcurrency ?? defaults?.adaptiveConcurrency ?? false;
  const rate = options.maxDownloadBytesPerSecond ?? defaults?.maxDownloadBytesPerSecond;
  validate({ concurrency, bufferBytes }, resourceBytes);
  if (
    typeof adaptive !== 'boolean' ||
    (rate !== undefined && (!Number.isSafeInteger(rate) || rate <= 0))
  )
    throw new HlsDownloaderError(
      Code.RESOURCE_LIMIT_EXCEEDED,
      'Invalid download scheduling options',
    );

  let next = 0;
  const pace =
    rate === undefined
      ? undefined
      : (size: number, signal: AbortSignal) => {
          const now = performance.now();
          next = Math.max(next, now) + (1000 * size) / rate;
          return waitForDelay(next - now, signal);
        };
  return {
    concurrency: adaptive ? Math.min(4, concurrency) : concurrency,
    maxConcurrency: concurrency,
    resourceBytes,
    bufferBytes,
    adaptive,
    pace,
    rate,
  };
}

export type MediaScheduling = {
  pace?: DownloadPolicy['pace'];
  success?(bytes: number): void;
  failure?(error: unknown, retryAfter?: string | null): void;
};

function isTimeout(error: unknown) {
  const e = error as {
    name?: string;
    code?: string;
    status?: number;
    cause?: { code?: string };
  } | null;
  return (
    e?.status === 408 ||
    e?.name === 'TimeoutError' ||
    /^(?:ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(e?.code ?? e?.cause?.code ?? '')
  );
}

type Submit = <T>(command: object) => Promise<T>;

/** Bind to one bridge instance, never to a reusable user-supplied operation ID. */
export function scheduleSession(policy: DownloadPolicy): {
  media: MediaScheduling;
  start(
    submit: Submit,
    operationId: string,
    observer?: (control: HlsDownloadControl) => void,
  ): Promise<void>;
  watchWrite(write: Promise<void>): Promise<void>;
  close(): void;
} {
  let send: Submit | undefined;
  let adaptive = policy.adaptive;
  // The sink can temporarily restrict prefetch without changing the network estimate.
  let networkSlots = policy.concurrency;
  let blocked = false;
  let generation = 0;
  let pending = Promise.resolve();
  let sampleStart = 0,
    sampleBytes = 0,
    previousRate = 0,
    timeouts = 0;
  let holdUntil = 0;
  let lastCut = -Infinity;
  let burstFloor = 1;
  let probeDelay = 0;
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  function command<T>(value: object) {
    if (!send)
      throw new HlsDownloaderError(Code.RECORDING_FAILED, 'Download session closed', {
        reason: 'Closed',
      });
    return send<T>(value);
  }
  async function metrics(): Promise<HlsEngineMetrics> {
    return command({ action: 'metrics' });
  }
  function update(target: HlsDownloadWindow, manual: boolean) {
    // Serialize Native calls as well as WASM promises. A rejected change must not poison the queue.
    const result = pending.then(async (): Promise<HlsDownloadWindowStatus> => {
      if (!manual && !adaptive)
        throw new HlsDownloaderError(Code.RECORDING_FAILED, 'Adaptive scheduling ended');
      const status = await command<HlsDownloadWindowStatus>({
        action: 'setDownloadWindow',
        target: { concurrency: target.concurrency, buffer_bytes: String(target.bufferBytes) },
      });
      if (manual) adaptive = false;
      return status;
    });
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  function resetSamples() {
    generation++;
    sampleStart = Math.max(performance.now(), holdUntil);
    previousRate = sampleBytes = 0;
  }

  function applyWindow() {
    resetSamples();
    const concurrency = blocked ? Math.ceil(networkSlots / 2) : networkSlots;
    void update({ concurrency, bufferBytes: policy.bufferBytes }, false);
  }

  function failure(error: unknown, retryAfter?: string | null) {
    if (!adaptive || !send) return;
    const status = error instanceof HlsDownloaderError ? error.status : undefined;
    timeouts = isTimeout(error) ? timeouts + 1 : 0;
    if (status !== 429 && status !== 503 && timeouts < 2) return;

    const now = performance.now();
    const retryMs = retryAfterMs(retryAfter ?? null);
    holdUntil = Math.max(holdUntil, now + retryMs);
    // A single refusal may be transient. Count additional refusals in the
    // same wave, but never cut below half the original window in one burst.
    if (now - lastCut < 200) {
      // Multiple refusals with a server delay make another probe expensive.
      // Give retries one more interval to drain before testing capacity.
      if (retryMs) {
        probeDelay = Math.min(8000, Math.max(probeDelay, 2 * retryMs));
        holdUntil = Math.max(holdUntil, now + probeDelay);
      }
      if (networkSlots <= burstFloor) {
        resetSamples();
        return;
      }
      networkSlots--;
    } else {
      burstFloor = Math.ceil(networkSlots / 2);
      networkSlots = timeouts >= 2 ? burstFloor : Math.max(1, networkSlots - 1);
      // Repeated failed probes wait longer. A quiet period clears the history.
      probeDelay = now - lastCut > 10000 ? 500 : Math.min(8000, probeDelay * 2);
      lastCut = now;
      holdUntil = Math.max(holdUntil, now + probeDelay);
    }
    applyWindow();
  }

  function success(bytes: number) {
    timeouts = 0;
    if (!adaptive || !send || blocked || networkSlots >= policy.maxConcurrency) return;
    const now = performance.now();
    if (now < holdUntil) return;
    sampleBytes += bytes;
    const elapsed = now - sampleStart;
    if (elapsed < 100) return;
    const rate = (1000 * sampleBytes) / elapsed;
    sampleStart = now;
    sampleBytes = 0;
    const healthy = previousRate > 0 && rate >= previousRate * 0.95;
    previousRate = rate;
    if (!healthy || (policy.rate && rate >= policy.rate * 0.9)) return;
    previousRate = 0;
    // An older metrics request can finish after a new failure, write stall or manual change.
    const sampleGeneration = generation;
    void metrics()
      .then(({ downloads, downloadWindow }) => {
        if (
          !adaptive ||
          !send ||
          sampleGeneration !== generation ||
          !downloadWindow ||
          downloadWindow.overTarget
        )
          return;
        if (networkSlots > 1 && downloads.inFlight + downloads.ready < networkSlots) return;
        networkSlots++;
        applyWindow();
      })
      .catch(() => {});
  }
  return {
    media: { pace: policy.pace, ...(adaptive && { success, failure }) },
    async start(submit, operationId, observer) {
      send = submit;
      sampleStart = performance.now();
      if (!observer) return;
      try {
        const result: unknown = observer({
          operationId,
          metrics,
          async setDownloadWindow(target) {
            const snapshot = { ...target };
            validate(snapshot, policy.resourceBytes);
            return update(snapshot, true);
          },
        });
        if (result) void Promise.resolve(result).catch(() => {});
      } catch {
        // Observers cannot fail the writer.
      }
      // Apply updates submitted synchronously by the observer before starting the writer.
      await pending;
    },
    watchWrite(write) {
      if (!adaptive) return write;
      let slow = false;
      writeTimer = setTimeout(() => {
        slow = true;
        if (!blocked && adaptive && send) {
          blocked = true;
          applyWindow();
        }
      }, 250);
      return write.finally(() => {
        clearTimeout(writeTimer);
        if (blocked && !slow && adaptive && send) {
          blocked = false;
          applyWindow();
        }
      });
    },
    close() {
      clearTimeout(writeTimer);
      send = undefined;
    },
  };
}
