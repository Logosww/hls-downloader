// Isolate the engine's next admission point with no adaptive policy or HTTP retries.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { HlsDownloader } from '../packages/core/dist/index.mjs';
import { NodeAdapter } from '../packages/adapters/dist/node.mjs';
import { BrowserAdapter } from '../packages/adapters/dist/browser.mjs';
import { scheduledMedia, url } from './fixtures/scheduling.ts';
import { canonicalMp4 } from './fixtures/mp4.ts';

const media = scheduledMedia(4);
const target = { concurrency: 4, bufferBytes: 64 * 1024 * 1024 };
let baseline;
for (const [name, adapter] of [
  ['native', NodeAdapter],
  ['wasm', BrowserAdapter],
]) {
  const dl = new HlsDownloader({ adapter });
  globalThis.fetch = media.transport(async () => {});
  await dl.downloadToStream({ url }, () => {});
  for (let run = 0; run < 3; run++) {
    for (const mode of ['fixed2', 'fixed4', 'before', 'pending']) {
      const starts = [],
        chunks = [];
      let control, ack, firstDone;
      const start = performance.now();
      const elapsed = () => Math.round(performance.now() - start);
      globalThis.fetch = media.transport(async (i) => {
        assert.equal(starts[i], undefined);
        starts[i] = elapsed();
        if (i === 1 && mode === 'pending') {
          const status = await control.setDownloadWindow(target);
          ack = elapsed();
          assert.equal(status.concurrency, 4);
          assert.equal(status.revision, '1');
        }
        await sleep(i % 2 === 0 ? 250 : 25);
        if (i === 0) firstDone = elapsed();
      });
      const result = await dl.downloadToStream(
        {
          url,
          downloadConcurrency: mode === 'fixed4' ? 4 : 2,
          maxRetry: 1,
          onDownloadControl(c) {
            control = c;
            if (mode === 'before') return c.setDownloadWindow(target);
          },
        },
        (b) => chunks.push(Buffer.from(b)),
      );
      const ms = elapsed();
      assert.equal(result.report.inputs[0].committed, '4');
      assert.equal(result.report.downloadWindow.revision, mode.startsWith('fixed') ? '0' : '1');
      const output = canonicalMp4(Buffer.concat(chunks));
      baseline ??= output;
      assert.deepEqual(output, baseline);
      console.log(JSON.stringify({ name, run, mode, ms, starts, ack, firstDone }));
    }
  }
}
