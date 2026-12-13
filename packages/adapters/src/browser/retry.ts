import { requestMedia } from './request';
import type { HlsDownloaderBrowserRequestOptions } from '@hls-downloader/shared';
import {
  HlsDownloaderError,
  HlsDownloaderErrorCode,
  isAbortError,
  type HlsDownloaderErrorCode as ErrorCode,
} from '@hls-downloader/shared';

export function normalizeMaxAttempts(value: number): number {
  return Math.max(1, Math.floor(Number.isFinite(value) ? value : 1));
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function retryDelayMs(attempt: number, random: number = Math.random()): number {
  const base = Math.min(4_000, 250 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.9 + random * 0.2));
}

/** Ignore malformed dates (Date.parse also accepts strings such as "1.5"). */
export function retryAfterMs(header: string | null, now: number = Date.now()): number {
  const value = header?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1000;
    return Number.isSafeInteger(ms) ? ms : 0;
  }
  // HTTP-date also accepts obsolete RFC 850 and asctime formats. asctime implies GMT.
  const asctime = /^[a-z]{3} [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/i.test(value);
  if (
    !asctime &&
    !/^[a-z]{3,9}, (?:\d{2} [a-z]{3} \d{4}|\d{2}-[a-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/i.test(
      value,
    )
  )
    return 0;
  const date = Date.parse(asctime ? value + ' GMT' : value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

/** Slice long waits so neither Node nor the browser wraps a timer into a busy retry. */
export async function waitForDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortError();
  while (ms > 0) {
    const delay = Math.min(Math.ceil(ms), 0x7fffffff);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delay);
      const onAbort = () => {
        clearTimeout(timeout);
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    if (signal?.aborted) throw abortError();
    ms -= delay;
  }
}

export function waitForRetry(
  attempt: number,
  signal?: AbortSignal,
  random?: () => number,
  retryAfter?: string | null,
): Promise<void> {
  return waitForDelay(
    Math.max(retryDelayMs(attempt, random?.()), retryAfterMs(retryAfter ?? null)),
    signal,
  );
}

type FetchWithRetryOptions = {
  browserRequest?: HlsDownloaderBrowserRequestOptions;
  url: string;
  init?: RequestInit;
  maxAttempts: number;
  errorCode: ErrorCode;
  adapter?: string;
  segmentIndex?: number;
  random?: () => number;
};

export async function fetchWithRetry({
  url,
  init,
  browserRequest,
  maxAttempts,
  errorCode,
  adapter = 'BrowserAdapter',
  segmentIndex,
  random,
}: FetchWithRetryOptions): Promise<Response> {
  const attempts = normalizeMaxAttempts(maxAttempts);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let retryAfter: string | null = null;
    try {
      const response = await requestMedia(url, init ?? {}, browserRequest);
      if (response.ok) return response;

      const retryable = isRetryableStatus(response.status);
      retryAfter = response.headers.get('retry-after');
      void response.body?.cancel().catch(() => {});
      if (!retryable || attempt === attempts) {
        throw new HlsDownloaderError(errorCode, `Request failed (${response.status})`, {
          url: response.url || url,
          status: response.status,
          segmentIndex,
          attempt,
          adapter,
          recoverable: retryable && attempt < attempts,
        });
      }
    } catch (cause) {
      if (isAbortError(cause) || init?.signal?.aborted) throw abortError(url, adapter, cause);
      if (cause instanceof HlsDownloaderError && !cause.recoverable) throw cause;
      if (attempt === attempts) {
        throw new HlsDownloaderError(errorCode, 'Request failed after all attempts', {
          url,
          segmentIndex,
          attempt,
          adapter,
          recoverable: false,
          cause,
        });
      }
    }
    await waitForRetry(attempt, init?.signal ?? undefined, random, retryAfter);
  }
  throw new HlsDownloaderError(errorCode, 'Request failed', { url, adapter });
}

function abortError(url?: string, adapter = 'BrowserAdapter', cause?: unknown) {
  return new HlsDownloaderError(HlsDownloaderErrorCode.ABORTED, 'Operation aborted', {
    url,
    adapter,
    cause,
  });
}
