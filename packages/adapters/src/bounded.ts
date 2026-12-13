import { HlsDownloaderError, HlsDownloaderErrorCode as Code } from '@hls-downloader/shared';
import type {
  DownloadProgressTracker,
  HlsDownloaderBrowserRequestOptions,
} from '@hls-downloader/shared';
import { assertActive, cancellable, requestMedia } from './browser/request';
import { normalizeMaxAttempts, isRetryableStatus, waitForRetry } from './browser/retry';

export class ResourceByteLimit extends HlsDownloaderError {
  constructor(code: Code) {
    super(code, 'Resource exceeds byte limit');
  }
}

export interface RequestBudget {
  request(retry: boolean): void;
  receive(size: number): void;
  check(size: bigint): void;
}

/** Bounds bytes while consuming the body; protocol offsets never pass through Number. */
export async function readBoundedResource(
  resource: { url: string; offset?: string | null; length?: string | null },
  maxBytes: number,
  headers: Record<string, string> | undefined,
  maxRetry: number,
  signal: AbortSignal,
  code: Code = Code.SEGMENT_FETCH_FAILED,
  transport?: HlsDownloaderBrowserRequestOptions,
  progress?: DownloadProgressTracker,
  budget?: RequestBudget,
  scheduling?: import('./scheduling').MediaScheduling,
): Promise<{ bytes: Uint8Array; url: string }> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
    throw new HlsDownloaderError(Code.RESOURCE_LIMIT_EXCEEDED, 'Invalid resource limit');
  const offset = resource.offset == null ? undefined : BigInt(resource.offset);
  const length = resource.length == null ? undefined : BigInt(resource.length);
  if (offset !== undefined && (offset < 0n || length === undefined || length <= 0n))
    throw new HlsDownloaderError(Code.ENCRYPTION_INVALID, 'Invalid byte range');
  if (length !== undefined && length > BigInt(maxBytes))
    throw new HlsDownloaderError(Code.RESOURCE_LIMIT_EXCEEDED, 'Resource exceeds byte limit');
  const capCode =
    code === Code.KEY_RESOLUTION_FAILED ? Code.KEY_INVALID : Code.RESOURCE_LIMIT_EXCEEDED;
  for (let attempt = 1; ; attempt++) {
    assertActive(signal);
    budget?.request(attempt > 1);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let retryable = true;
    let retryAfter: string | null = null;
    if (progress) {
      progress.activeRequests++;
      if (attempt > 1) progress.retryCount++;
    }
    try {
      const requestHeaders = new Headers(headers);
      if (offset !== undefined)
        requestHeaders.set('Range', `bytes=${offset}-${offset + length! - 1n}`);
      const response = await requestMedia(
        resource.url,
        { headers: requestHeaders, signal, mode: 'cors' },
        transport,
      );
      reader = response.body?.getReader();
      if (!response.ok) {
        retryable = isRetryableStatus(response.status);
        retryAfter = response.headers.get('retry-after');
        throw new HlsDownloaderError(code, 'Resource request failed', {
          status: response.status,
          attempt,
        });
      }
      const fullRangeResponse = offset !== undefined && response.status === 200;
      if (offset !== undefined && !fullRangeResponse) {
        const match = response.headers
          .get('content-range')
          ?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i);
        if (
          response.status !== 206 ||
          !match ||
          BigInt(match[1]!) !== offset ||
          BigInt(match[2]!) !== offset + length! - 1n ||
          (match[3] !== '*' && BigInt(match[3]!) <= BigInt(match[2]!))
        ) {
          retryable = false;
          throw new HlsDownloaderError(code, 'Range response does not match request');
        }
      }
      const declared = response.headers.get('content-length');
      if (budget && declared && /^\d+$/.test(declared)) budget.check(BigInt(declared));
      if (declared && /^\d+$/.test(declared) && BigInt(declared) > BigInt(maxBytes)) {
        retryable = false;
        throw new ResourceByteLimit(capCode);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (reader) {
        const part = await cancellable(reader.read(), signal);
        assertActive(signal);
        if (part.done) break;
        budget?.receive(part.value.length);
        if (progress) progress.receivedBytes += BigInt(part.value.length);
        if (part.value.length > maxBytes - size) {
          retryable = false;
          throw new ResourceByteLimit(capCode);
        }
        size += part.value.length;
        if (!fullRangeResponse && length !== undefined && BigInt(size) > length) {
          retryable = false;
          throw new HlsDownloaderError(code, 'Range response is too long');
        }
        if (scheduling?.pace) await scheduling.pace(part.value.length, signal);
        chunks.push(part.value);
      }
      if (
        length !== undefined &&
        (fullRangeResponse ? BigInt(size) < offset! + length : BigInt(size) !== length)
      ) {
        retryable = false;
        throw new HlsDownloaderError(code, 'Incomplete byte range');
      }
      scheduling?.success?.(size);
      const bytes = new Uint8Array(size);
      let position = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, position);
        position += chunk.length;
      }
      return {
        bytes: fullRangeResponse ? bytes.slice(Number(offset!), Number(offset! + length!)) : bytes,
        url: response.url || resource.url,
      };
    } catch (error) {
      assertActive(signal);
      scheduling?.failure?.(error, retryAfter);
      if (
        error instanceof HlsDownloaderError &&
        (error.code === Code.REQUEST_POLICY_DENIED || error.code === Code.RESOURCE_LIMIT_EXCEEDED)
      )
        throw error;
      if (!retryable || attempt >= normalizeMaxAttempts(maxRetry))
        throw error instanceof HlsDownloaderError
          ? error
          : new HlsDownloaderError(code, 'Resource request failed', { attempt });
    } finally {
      if (progress) progress.activeRequests--;
      if (reader) {
        try {
          void reader.cancel().catch(() => {});
        } catch {
          /* already cancelled */
        }
        try {
          reader.releaseLock();
        } catch {
          /* pending non-cooperative read */
        }
      }
    }
    await waitForRetry(attempt, signal, undefined, retryAfter);
  }
}
