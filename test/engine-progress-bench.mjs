// Run after building the SDK with node --expose-gc test/engine-progress-bench.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HlsDownloader, HlsDownloaderEvent } from '../packages/core/dist/index.mjs';
import { NodeAdapter } from '../packages/adapters/dist/node.mjs';
import { BrowserAdapter } from '../packages/adapters/dist/browser.mjs';
import { shiftTsTimestamps } from './fixtures/continuous-ts.ts';

const count = 256;
const original = readFileSync(new URL('./fixtures/media/ts/segment-00.ts', import.meta.url));
const parts = Array.from({ length: count }, (_, i) => shiftTsTimestamps(original, i * 2));
const manifest =
  '#EXTM3U\n#EXT-X-TARGETDURATION:2\n' +
  parts.map((_, i) => `#EXTINF:2,\n${i}.ts\n`).join('') +
  '#EXT-X-ENDLIST\n';

// Keep timestamp rewriting and network jitter outside the measured download.
globalThis.fetch = async (input) => {
  const url = new URL(input);
  if (url.protocol === 'file:' && url.href.endsWith('.wasm'))
    return new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } });
  assert.equal(url.host, 'test.invalid');
  return new Response(
    url.pathname === '/index.m3u8' ? manifest : parts[parseInt(url.pathname.slice(1), 10)],
  );
};

for (const [name, adapter] of [
  ['native', NodeAdapter],
  ['wasm', BrowserAdapter],
]) {
  let events = 0;
  const dl = new HlsDownloader({
    adapter,
    onEvent(event) {
      if (event === HlsDownloaderEvent.DOWNLOADING_SEGMENTS) events++;
    },
  });
  await dl.init();
  for (const slow of [false, true]) {
    // One warm-up followed by three alternating pairs.
    for (let i = -1; i < 6; i++) {
      const enabled = i % 2 === 1;
      global.gc();
      let peak = process.memoryUsage.rss(),
        samples = 0,
        last,
        writes = 0;
      events = 0;
      const interval = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage.rss());
      }, 10);
      const start = performance.now();
      try {
        await dl.downloadToWritable(
          {
            url: 'https://test.invalid/index.m3u8',
            progressIntervalMs: 50,
            onProgress: enabled
              ? (p) => {
                  samples++;
                  last = p;
                }
              : undefined,
          },
          new WritableStream({
            write() {
              if (slow && writes++ % 4 === 0)
                return new Promise((resolve) => setTimeout(resolve, 2));
            },
          }),
        );
      } finally {
        clearInterval(interval);
      }
      const ms = performance.now() - start;
      assert.equal(events, count);
      if (enabled) assert.equal(last.downloadedBytes, String(count * original.length));
      if (i >= 0)
        console.log(
          JSON.stringify({
            name,
            slow,
            enabled,
            ms: Math.round(ms),
            mibPerSecond: +((((count * original.length) / 1048576) * 1000) / ms).toFixed(2),
            rssMiB: Math.round(peak / 1048576),
            events,
            samples,
          }),
        );
    }
  }
}
