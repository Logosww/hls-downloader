import { afterEach, expect, it, vi } from 'vitest';
import type { HlsDownloadProgress, HlsEngineMetrics } from '../packages/shared/src';
import { createProgress } from '../packages/core/src/progress';
import { readBoundedResource } from '../packages/adapters/src/bounded';
import { checkRecording } from '../packages/adapters/src/recording';

afterEach(() => {
  vi.useRealTimers();
});

function snapshot(bytes: string): HlsEngineMetrics {
  return checkRecording(
    JSON.stringify({
      scope: 'session',
      bytes_written: bytes,
      downloads: {
        ready: 0,
        in_flight: 0,
        reserved_bytes: '0',
        buffered_bytes: '0',
        peak_buffered_bytes: bytes,
      },
      inputs: ['primary', 'audio'].map((input_id) => ({
        input_id,
        downloaded_bytes: bytes,
        committed_bytes: bytes,
        map_bytes: '2',
        downloaded: '1',
        committed: '1',
        decrypted: '1',
        discovered: '1',
        accepted: '1',
        total: null,
        committed_slot: null,
      })),
    }),
  );
}

it('keeps large byte counters exact across attempts and isolates observer mutations', async () => {
  vi.useFakeTimers();
  const samples: HlsDownloadProgress[] = [];
  const tracker = createProgress('wide', {
    progressIntervalMs: 100,
    onProgress: (p) => samples.push(p),
  })!;
  tracker.start();
  tracker.attach(async () => snapshot('9007199254740993'));
  await vi.advanceTimersByTimeAsync(100);
  const first = samples.at(-1)!;
  expect(first.downloadedBytes).toBe('18014398509481986');
  expect(first.engine?.downloads.peakBufferedBytes).toBe('9007199254740993');
  first.engine!.inputs[0]!.downloadedBytes = '0';
  await tracker.detach();
  tracker.attach(async () => snapshot('100'));
  await vi.advanceTimersByTimeAsync(100);
  expect(samples.at(-1)).toMatchObject({
    downloadedBytes: '18014398509481986',
    engine: { bytesWritten: '100' },
  });
  await tracker.detach();
  tracker.report(snapshot('9007199254740995'));
  tracker.finish();
  expect(samples.at(-1)).toMatchObject({
    phase: 'completed',
    downloadedBytes: '18014398509481990',
    mapBytes: '4',
  });
  expect(vi.getTimerCount()).toBe(0);
});

it('samples ordered speed and omits ETA without a known total or positive rate', async () => {
  vi.useFakeTimers();
  const samples: HlsDownloadProgress[] = [];
  const tracker = createProgress('rate', { onProgress: (p) => samples.push(p) })!;
  tracker.start();
  tracker.attach(async () => snapshot('100'));
  await vi.advanceTimersByTimeAsync(250);
  expect(samples.at(-1)!.speed).toBe(800);
  expect(samples.at(-1)).not.toHaveProperty('eta');
  tracker.estimatedTotalBytes = 1000n;
  await vi.advanceTimersByTimeAsync(250);
  expect(samples.at(-1)).toMatchObject({ speed: 400, eta: 2 });
  await vi.advanceTimersByTimeAsync(3000);
  expect(samples.at(-1)!.speed).toBe(0);
  expect(samples.at(-1)).not.toHaveProperty('eta');
  await tracker.detach();
  tracker.finish();
});

it('includes a partial 8 MiB body followed by a successful 10 MiB retry', async () => {
  const MiB = 1024 * 1024;
  const tracker = createProgress('retry', { onProgress() {} })!;
  let attempts = 0;
  const { bytes } = await readBoundedResource(
    { url: 'https://example.test/segment' },
    10 * MiB,
    undefined,
    2,
    new AbortController().signal,
    undefined,
    {
      fetch: async () => {
        expect(tracker.activeRequests).toBe(1);
        if (++attempts === 2) return new Response(new Uint8Array(10 * MiB));
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(8 * MiB));
            },
            pull(controller) {
              controller.error(Error('disconnected'));
            },
          }),
        );
      },
    },
    tracker,
  );
  expect(bytes.length).toBe(10 * MiB);
  expect(tracker).toMatchObject({
    receivedBytes: BigInt(18 * MiB),
    retryCount: 1,
    activeRequests: 0,
  });
});
