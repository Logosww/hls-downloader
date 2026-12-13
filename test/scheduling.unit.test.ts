import { afterEach, expect, it, vi } from 'vitest';
import { downloadPolicy, scheduleSession } from '../packages/adapters/src/scheduling';
import {
  HlsDownloaderError,
  HlsDownloaderErrorCode,
  type HlsDownloadControl,
} from '../packages/shared/src';

afterEach(() => {
  vi.useRealTimers();
});

it('requires sustained throughput, full slots and room below the ceiling to grow', async () => {
  vi.useFakeTimers();
  const scheduler = scheduleSession(
    downloadPolicy({
      adaptiveConcurrency: true,
      downloadConcurrency: 5,
      downloadBufferBytes: 80 * 1024 * 1024,
    }),
  );
  let full = false;
  const applied: number[] = [];
  let control!: HlsDownloadControl;
  await scheduler.start(
    async ({ action, target }: any) => {
      if (action === 'metrics')
        return {
          downloadWindow: { overTarget: false },
          downloads: { inFlight: full ? 4 : 3, ready: 0 },
        } as any;
      applied.push(target.concurrency);
      return target;
    },
    'id',
    (c) => {
      control = c;
    },
  );
  const sample = async (bytes: number) => {
    await vi.advanceTimersByTimeAsync(400);
    scheduler.media.success!(bytes);
    await vi.advanceTimersByTimeAsync(0);
  };
  await sample(100);
  await sample(200);
  expect(applied).toEqual([]);
  full = true;
  await sample(200);
  await sample(100);
  expect(applied).toEqual([]);
  await sample(150);
  await sample(200);
  await sample(300);
  expect(applied).toEqual([5]);
  await control.setDownloadWindow({ concurrency: 1, bufferBytes: 1 });
  await sample(400);
  await sample(500);
  expect(applied).toEqual([5, 1]);
  scheduler.close();
});

it('validates portable window sizes and the rate before creating a bridge', () => {
  for (const rate of [0, -1, 1.5, Infinity, NaN, 2 ** 53])
    expect(() => downloadPolicy({ maxDownloadBytesPerSecond: rate })).toThrow();
  expect(() => downloadPolicy({ downloadConcurrency: 2 ** 32 })).toThrow();
  expect(() => downloadPolicy({ downloadConcurrency: 2, downloadBufferBytes: 1 })).toThrow();
  expect(
    downloadPolicy({ adaptiveConcurrency: false }, { adaptiveConcurrency: true, concurrency: 6 })
      .concurrency,
  ).toBe(6);
});

const throttle = new HlsDownloaderError(HlsDownloaderErrorCode.SEGMENT_FETCH_FAILED, 'throttle', {
  status: 429,
});
async function simulation(delay?: Promise<void>) {
  vi.useFakeTimers();
  const scheduler = scheduleSession(downloadPolicy({ adaptiveConcurrency: true }));
  let slots = 4;
  const applied: number[] = [];
  await scheduler.start(async ({ action, target }: any) => {
    if (action === 'metrics') {
      const snapshot = {
        downloads: { inFlight: slots, ready: 0 },
        downloadWindow: { concurrency: slots, overTarget: false },
      };
      await delay;
      return snapshot;
    }
    slots = target.concurrency;
    applied.push(slots);
    return target;
  }, 'id');
  return {
    scheduler,
    applied,
    async sample(ms = 100) {
      await vi.advanceTimersByTimeAsync(ms);
      scheduler.media.success!(1000);
      await vi.advanceTimersByTimeAsync(0);
    },
    async reject(header?: string) {
      scheduler.media.failure!(throttle, header);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

it('honors Retry-After, bounds burst cuts and spaces out failed probes', async () => {
  const { applied, sample, reject, scheduler } = await simulation();
  await reject('2');
  await reject();
  await reject();
  expect(applied).toEqual([3, 2]);
  await sample(1000);
  await sample(999);
  await sample(101);
  expect(applied).toEqual([3, 2]);
  await sample();
  expect(applied).toEqual([3, 2, 3]);
  await reject();
  await sample(600);
  await sample();
  expect(applied).toEqual([3, 2, 3, 2]);
  await sample(400);
  await sample();
  expect(applied).toEqual([3, 2, 3, 2, 3]);
  scheduler.close();
});

it('allows delayed retries to drain after multiple refusals before probing again', async () => {
  const { applied, sample, reject, scheduler } = await simulation();
  await reject('1');
  await reject('1');
  await sample(1100);
  await sample();
  expect(applied).toEqual([3, 2]);
  await sample(900);
  await sample();
  expect(applied).toEqual([3, 2, 3]);
  await reject('1');
  await sample(2100);
  await sample();
  expect(applied).toEqual([3, 2, 3, 2]);
  scheduler.close();
});

it('discards stale growth samples and never restores a throttled slot after a slow write', async () => {
  const delayed = Promise.withResolvers<void>();
  const { applied, sample, reject, scheduler } = await simulation(delayed.promise);
  await reject();
  await sample(600);
  await sample();
  await reject();
  delayed.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(applied).toEqual([3, 2]);
  const gate = Promise.withResolvers<void>();
  const write = scheduler.watchWrite(gate.promise);
  await vi.advanceTimersByTimeAsync(300);
  expect(applied).toEqual([3, 2, 1]);
  gate.resolve();
  await write;
  await scheduler.watchWrite(Promise.resolve());
  await vi.advanceTimersByTimeAsync(0);
  expect(applied).toEqual([3, 2, 1, 2]);
  scheduler.close();
  expect(vi.getTimerCount()).toBe(0);
});
