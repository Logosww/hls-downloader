// Build the SDK first. Optional arguments select an adapter and scenario, e.g.
// node test/engine-scheduling-bench.mjs native persistent
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { HlsDownloader } from '../packages/core/dist/index.mjs';
import { NodeAdapter } from '../packages/adapters/dist/node.mjs';
import { BrowserAdapter } from '../packages/adapters/dist/browser.mjs';
import { scheduledMedia, url } from './fixtures/scheduling.ts';
import { canonicalMp4 } from './fixtures/mp4.ts';

const profiles = {
  steady: { count: 48, delay: 65 },
  jitter: { count: 48, delay: [120, 15, 80, 45] },
  limited: { count: 48, delay: 65, single: true },
  slow: { count: 48, delay: 65, slow: true },
  long: { count: 512, delay: 32 },
  persistent: { count: 64, delay: 45, limitedSegments: 64 },
  recovery: { count: 160, delay: 32, limitedSegments: 80 },
  persistentRetryAfter: { count: 128, delay: 65, limitedSegments: 128, retryAfter: '1' },
};
const [, , platform, scenario] = process.argv;
const adapters = { native: NodeAdapter, wasm: BrowserAdapter };
if (platform) assert.ok(Object.hasOwn(adapters, platform));
if (scenario) assert.ok(Object.hasOwn(profiles, scenario));
const digests = new Map();

async function measure(dl, media, config, mode) {
  const { count, delay, single, limitedSegments, slow } = config;
  const attempts = Array(count).fill(0);
  const served = Array(count).fill(0);
  let active = 0,
    peakActive = 0,
    rejected = 0;
  const changes = [];
  const start = performance.now();
  globalThis.fetch = media.transport(async (i) => {
    const attempt = ++attempts[i];
    // Only requests admitted by the server occupy a service slot.
    if (limitedSegments && i < limitedSegments && active >= 2) {
      rejected++;
      await sleep(5);
      return new Response(null, {
        status: 429,
        headers: config.retryAfter ? { 'Retry-After': config.retryAfter } : undefined,
      });
    }
    active++;
    peakActive = Math.max(active, peakActive);
    await sleep(Array.isArray(delay) ? delay[i % delay.length] : delay);
    active--;
    if (single && i === 6 && attempt === 1) {
      rejected++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
    }
    served[i]++;
  });
  let last;
  const chunks = [];
  const { report } = await dl.downloadToWritable(
    {
      url,
      downloadConcurrency: mode === 'fixed2' ? 2 : 4,
      adaptiveConcurrency: mode === 'adaptive',
      maxRetry: limitedSegments ? 6 : 2,
      onProgress(p) {
        last = p;
        const window = p.engine?.downloadWindow;
        if (window && window.revision !== changes.at(-1)?.revision)
          changes.push({ ms: p.elapsedMs, revision: window.revision, slots: window.concurrency });
      },
    },
    new WritableStream({
      write(chunk) {
        chunks.push(Buffer.from(chunk));
        if (slow && chunks.length === 3) return sleep(400);
      },
    }),
  );
  const ms = Math.round(performance.now() - start);
  const hash = createHash('sha256')
    .update(canonicalMp4(Buffer.concat(chunks)))
    .digest('hex');
  if (!digests.has(count)) digests.set(count, hash);
  assert.equal(hash, digests.get(count));
  assert.equal(last.retryCount, rejected);
  if (!limitedSegments) assert.equal(rejected, single ? 1 : 0);
  if (limitedSegments === count) assert.ok(peakActive <= 2);
  if (mode === 'fixed2') assert.equal(rejected, 0);
  assert.equal(
    attempts.reduce((a, b) => a + b),
    count + rejected,
  );
  assert.ok(served.every((n) => n === 1));
  assert.equal(report.inputs[0].committed, String(count));
  return {
    ms,
    retries: last.retryCount,
    peakBytes: Number(report.downloads.peakBufferedBytes),
    peakActive,
    finalSlots: report.downloadWindow.concurrency,
    revisions: Number(report.downloadWindow.revision),
    changes,
    hash,
  };
}

for (const [name, adapter] of Object.entries(adapters)) {
  if (platform && platform !== name) continue;
  const dl = new HlsDownloader({ adapter });
  globalThis.fetch = scheduledMedia(48).transport(async () => {});
  await dl.downloadToStream({ url }, () => {});
  for (const [profile, config] of Object.entries(profiles)) {
    if (scenario && scenario !== profile) continue;
    const media = scheduledMedia(config.count);
    const modes = ['fixed', 'adaptive'];
    if (config.limitedSegments) modes.push('fixed2');
    for (let run = 0; run < 3; run++) {
      for (const mode of modes) {
        const measurements = await measure(dl, media, config, mode);
        console.log(JSON.stringify({ name, profile, run, mode, ...measurements }));
      }
      modes.push(modes.shift());
    }
  }
}
