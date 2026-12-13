import { afterEach, describe, expect, it, vi } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { HlsDownloader } from '../packages/core/src/index';
import { NodeAdapter } from '../packages/adapters/src/node';
import { BrowserAdapter } from '../packages/adapters/src/browser';
import type { HlsDownloadControl, HlsDownloadProgress } from '../packages/shared/src';
import { scheduledMedia, url } from './fixtures/scheduling';
import { canonicalMp4 } from './fixtures/mp4';

const MiB = 1024 * 1024;
const target = (concurrency: number, mib: number) => ({ concurrency, bufferBytes: mib * MiB });
afterEach(() => {
  vi.unstubAllGlobals();
});

for (const [name, adapter] of [
  ['native', NodeAdapter],
  ['wasm', BrowserAdapter],
] as const) {
  describe(name, () => {
    it.each([
      ['concurrency', 2, 64],
      ['byte budget', 4, 32],
    ] as const)('refills on %s growth while every read is pending', async (_, slots, mib) => {
      const gate = Promise.withResolvers<void>();
      const starts: number[] = [];
      let control!: HlsDownloadControl;
      vi.stubGlobal(
        'fetch',
        scheduledMedia(4).transport(async (index) => {
          starts.push(index);
          await gate.promise;
        }),
      );
      const task = new HlsDownloader({ adapter }).downloadToStream(
        {
          url,
          downloadConcurrency: slots,
          downloadBufferBytes: mib * MiB,
          onDownloadControl(c) {
            control = c;
          },
        },
        () => {},
      );
      try {
        await vi.waitFor(() => expect(starts).toHaveLength(2));
        expect((await control.metrics()).downloads.reservedBytes).toBe(String(32 * MiB));
        const updated = await control.setDownloadWindow(target(4, 64));
        expect(updated).toMatchObject({ concurrency: 4, revision: '1', overTarget: false });
        await vi.waitFor(() => expect(starts).toHaveLength(4));
        expect((await control.metrics()).downloads).toMatchObject({
          inFlight: 4,
          ready: 0,
          reservedBytes: String(64 * MiB),
        });
      } finally {
        gate.resolve();
      }
      expect((await task).report!.inputs[0]!.committed).toBe('4');
      expect(starts.sort()).toEqual([0, 1, 2, 3]);
    });

    it('drains old work above target, switches through serial and preserves order', async () => {
      const dl = new HlsDownloader({ adapter });
      const media = scheduledMedia(9);
      const calls: number[] = [];
      const gates = Array.from({ length: 9 }, () => Promise.withResolvers<void>());
      const chunks: Buffer[] = [],
        baseline: Buffer[] = [];
      let control!: HlsDownloadControl;
      vi.stubGlobal(
        'fetch',
        media.transport(async (i) => {
          calls.push(i);
          await gates[i]!.promise;
        }),
      );
      const task = dl.downloadToStream(
        {
          url,
          operationId: 'same',
          onDownloadControl(c) {
            control = c;
          },
        },
        (b) => chunks.push(Buffer.from(b)),
      );
      try {
        await vi.waitFor(() => expect(calls.length).toBe(4));
        expect(control.operationId).toBe('same');
        for (const invalid of [
          target(0, 64),
          target(2, 1),
          target(2 ** 32, 64),
          target(1.5, 16),
          target(2, 2 ** 40),
        ]) {
          await expect(control.setDownloadWindow(invalid)).rejects.toMatchObject({
            code: 'RESOURCE_LIMIT_EXCEEDED',
          });
        }
        expect((await control.metrics()).downloadWindow).toMatchObject({
          revision: '0',
          concurrency: 4,
          bufferBytes: String(64 * MiB),
        });
        gates[3]!.resolve();
        await vi.waitFor(async () => expect((await control.metrics()).downloads.ready).toBe(1));
        for (const revision of ['1', '1'])
          expect(await control.setDownloadWindow(target(2, 32))).toEqual({
            concurrency: 2,
            bufferBytes: String(32 * MiB),
            revision,
            overTarget: true,
          });
        for (const i of [0, 1]) {
          gates[i]!.resolve();
          await vi.waitFor(async () => {
            const m = await control.metrics();
            expect(m.downloads.reservedBytes).toBe(String((3 - i) * 16 * MiB));
            expect(m.downloadWindow!.overTarget).toBe(i === 0);
          });
          expect(calls).toHaveLength(4);
        }
        await control.setDownloadWindow(target(1, 1));
        gates[2]!.resolve();
        await vi.waitFor(() => expect(calls).toContain(4));
        expect((await control.metrics()).downloads.reservedBytes).toBe('0');
        expect(await control.setDownloadWindow(target(8, 32))).toMatchObject({
          revision: '3',
          overTarget: false,
        });
        gates[4]!.resolve();
        await vi.waitFor(() => expect(calls).toHaveLength(7));
        expect((await control.metrics()).downloads.reservedBytes).toBe(String(32 * MiB));
      } finally {
        for (const gate of gates) gate.resolve();
      }
      const result = await task;
      expect(result.report!.downloadWindow).toMatchObject({ concurrency: 8, revision: '3' });
      expect(calls.sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      await dl.downloadToStream({ url, operationId: 'same', downloadConcurrency: 1 }, (b) =>
        baseline.push(Buffer.from(b)),
      );
      expect(
        Buffer.from(canonicalMp4(Buffer.concat(chunks))).equals(
          canonicalMp4(Buffer.concat(baseline)),
        ),
      ).toBe(true);
      await expect(control.setDownloadWindow(target(2, 32))).rejects.toMatchObject({
        reason: 'Closed',
      });
      await expect(control.metrics()).rejects.toMatchObject({ reason: 'Closed' });
    });

    it('applies a manual change before the first admission and isolates simultaneous sessions', async () => {
      vi.stubGlobal(
        'fetch',
        scheduledMedia(4).transport(async () => sleep(20)),
      );
      const dl = new HlsDownloader({
        adapter,
        options: { download: { adaptiveConcurrency: true } },
      });
      const results = await Promise.all(
        [1, 3].map(async (concurrency) => {
          const samples: HlsDownloadProgress[] = [];
          const r = await dl.downloadToStream(
            {
              url,
              operationId: 'shared',
              onProgress: (p) => samples.push(p),
              onDownloadControl: (c) => c.setDownloadWindow(target(concurrency, 48)),
            },
            () => {},
          );
          expect(samples.at(-1)?.engine?.downloadWindow).toEqual(r.report!.downloadWindow);
          return r.report!.downloadWindow!.concurrency;
        }),
      );
      expect(results).toEqual([1, 3]);
    });

    it('backs off after consecutive transport timeouts', async () => {
      let attempts = 0;
      const released = Promise.withResolvers<void>();
      vi.stubGlobal(
        'fetch',
        scheduledMedia(4).transport(async (i) => {
          if (i === 0) {
            if (++attempts <= 2) throw new DOMException('timeout', 'TimeoutError');
            released.resolve();
          } else await released.promise;
        }),
      );
      const r = await new HlsDownloader({ adapter }).downloadToStream(
        {
          url,
          adaptiveConcurrency: true,
          maxRetry: 3,
        },
        () => {},
      );
      expect(attempts).toBe(3);
      expect(r.report!.downloadWindow).toMatchObject({ concurrency: 2, revision: '1' });
    });

    it('honors global attempt limits and keeps non-retryable responses final', async () => {
      const dl = new HlsDownloader({ adapter, options: { download: { maxRetry: 1 } } });
      for (const status of [503, 404]) {
        let attempts = 0;
        vi.stubGlobal(
          'fetch',
          scheduledMedia(2).transport(async () => {
            attempts++;
            return new Response(null, { status, headers: { 'Retry-After': '60' } });
          }),
        );
        await expect(
          dl.downloadToStream(
            {
              url,
              downloadConcurrency: 1,
              maxRetry: status === 404 ? 3 : undefined,
            },
            () => {},
          ),
        ).rejects.toMatchObject({ status, attempt: 1 });
        expect(attempts).toBe(1);
      }
    }, 3000);

    it.each([429, 503])('reduces concurrency on %i without progress sampling', async (status) => {
      let attempts = 0;
      vi.stubGlobal(
        'fetch',
        scheduledMedia(5).transport(async (i) => {
          if (i === 0 && !attempts++) return new Response(null, { status });
        }),
      );
      const r = await new HlsDownloader({ adapter }).downloadToStream(
        {
          url,
          adaptiveConcurrency: true,
          maxRetry: 2,
        },
        () => {},
      );
      expect(attempts).toBe(2);
      expect(r.report!.downloadWindow).toMatchObject({ concurrency: 3, revision: '1' });
    });

    it('respects a two-request server limit after the first wave of rejections', async () => {
      let active = 0;
      const rejected: number[] = [];
      const served: number[] = [];
      vi.stubGlobal(
        'fetch',
        scheduledMedia(14).transport(async (i) => {
          if (active >= 2) {
            rejected.push(i);
            return new Response(null, { status: 429 });
          }
          active++;
          await sleep(20);
          served.push(i);
          active--;
        }),
      );
      const { report } = await new HlsDownloader({ adapter }).downloadToStream(
        {
          url,
          adaptiveConcurrency: true,
          maxRetry: 3,
        },
        () => {},
      );
      expect(rejected).toHaveLength(2);
      expect(served.sort((a, b) => a - b)).toEqual(Array.from({ length: 14 }, (_, i) => i));
      expect(report!.inputs[0]!.committed).toBe('14');
      expect(report!.downloadWindow).toMatchObject({ concurrency: 2, revision: '2' });
    });

    it('responds to a blocked writable while the write is still pending', async () => {
      let control!: HlsDownloadControl;
      vi.stubGlobal(
        'fetch',
        scheduledMedia(8).transport(async () => {}),
      );
      let checked = false;
      const { report } = await new HlsDownloader({ adapter }).downloadToWritable(
        {
          url,
          adaptiveConcurrency: true,
          onDownloadControl: (c) => {
            control = c;
          },
        },
        new WritableStream({
          async write() {
            if (checked) return;
            await vi.waitFor(async () =>
              expect((await control.metrics()).downloadWindow?.concurrency).toBe(2),
            );
            checked = true;
          },
        }),
      );
      expect(checked).toBe(true);
      expect(report!.downloadWindow).toMatchObject({ concurrency: 4, revision: '2' });
    });

    it('shares the body rate across simultaneous requests', async () => {
      const media = scheduledMedia(4);
      vi.stubGlobal(
        'fetch',
        media.transport(async () => {}),
      );
      const dl = new HlsDownloader({
        adapter,
        options: { download: { maxDownloadBytesPerSecond: media.bytes * 10 } },
      });
      await dl.init();
      const start = performance.now();
      await dl.downloadToStream({ url }, () => {});
      expect(performance.now() - start).toBeGreaterThanOrEqual(390);
    });

    it.each(['retry', 'rate'])(
      'cancels an outstanding %s wait',
      async (mode) => {
        const controller = new AbortController();
        const started = Promise.withResolvers<void>();
        let requests = 0;
        vi.stubGlobal(
          'fetch',
          scheduledMedia(3).transport(async () => {
            requests++;
            started.resolve();
            if (mode === 'retry')
              return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
          }),
        );
        const task = new HlsDownloader({ adapter }).downloadToStream(
          {
            url,
            signal: controller.signal,
            downloadConcurrency: 1,
            maxRetry: 2,
            maxDownloadBytesPerSecond: mode === 'rate' ? 1 : undefined,
          },
          () => {},
        );
        await started.promise;
        await sleep(30);
        controller.abort();
        await expect(task).rejects.toMatchObject({ code: 'ABORTED' });
        expect(requests).toBe(1);
      },
      3000,
    );
  });
}
