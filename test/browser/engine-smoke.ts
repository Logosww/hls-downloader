import { encryptedRoutes } from '../fixtures/encrypted.ts';
import { shiftTsTimestamps } from '../fixtures/continuous-ts.ts';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { createCipheriv } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
const root = resolve(import.meta.dirname, '../..'),
  routes = new Map<string, Buffer>();
const key = Buffer.alloc(32, 7),
  iv = Buffer.alloc(16, 3);
for (const [kind, folder] of [
  ['ts', 'media/ts'],
  ['fmp4', 'media/fmp4'],
  ['packed', 'packed-aac/clear'],
] as const) {
  const directory = resolve(root, 'test/fixtures', folder);
  for (const file of readdirSync(directory)) {
    const data = readFileSync(join(directory, file));
    if (file.endsWith('.m3u8'))
      routes.set(
        `/gcm/${kind}/media.m3u8`,
        Buffer.from(
          data.toString().replace('#EXTM3U', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-256-GCM,URI="key"'),
        ),
      );
    else {
      const c = createCipheriv('aes-256-gcm', key, iv);
      routes.set(
        `/gcm/${kind}/${file}`,
        Buffer.concat([iv, c.update(data), c.final(), c.getAuthTag()]),
      );
    }
  }
  routes.set(`/gcm/${kind}/key`, key);
}
for (const [path, data] of [...routes])
  if (path.startsWith('/gcm/ts/')) {
    const changed = Buffer.from(data);
    if (path.endsWith('.ts')) changed[changed.length - 1] ^= 1;
    routes.set(path.replace('/gcm/ts/', '/tampered/'), changed);
  }
const encrypted = encryptedRoutes('fmp4');
const mediaRoot = resolve(root, 'test/fixtures/media');
for (const kind of ['ts', 'audio-ts', 'fmp4'])
  for (const file of readdirSync(join(mediaRoot, kind)))
    routes.set('/vod/' + kind + '/' + file, readFileSync(join(mediaRoot, kind, file)));
routes.set(
  '/vod/master.m3u8',
  Buffer.from(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="audio-ts/media.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=160x90,AUDIO="a"\nts/media.m3u8\n',
  ),
);
let manifest = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n';
for (let i = 0; i < 10; i++) {
  manifest += '#EXTINF:2,\n' + i + '.ts\n';
  routes.set(
    '/vod/' + i + '.ts',
    Buffer.from(shiftTsTimestamps(routes.get('/vod/ts/segment-00.ts')!, i * 2)),
  );
}
routes.set('/vod/media.m3u8', Buffer.from(manifest + '#EXT-X-ENDLIST\n'));
const server = await createServer({
  root,
  configFile: false,
  server: { host: '127.0.0.1', port: 0 },
  optimizeDeps: { entries: ['test/browser/engine.html'] },
  resolve: { alias: { '@hls-downloader/shared': resolve(root, 'packages/shared/src/index.ts') } },
  plugins: [
    {
      name: 'engine-fixtures',
      configureServer(s) {
        s.middlewares.use((req, res, next) => {
          const path = new URL(req.url!, 'http://local').pathname;
          if (path.endsWith('hls_transmux_browser_wasm_bg.wasm')) {
            res.setHeader('Content-Type', 'application/wasm');
            res.end(
              readFileSync(
                resolve(
                  root,
                  'packages/adapters/src/browser/generated/hls_transmux_browser_wasm_bg.wasm',
                ),
              ),
            );
            return;
          }
          if (encrypted[path]) {
            void encrypted[path]!(
              {
                path,
                method: req.method ?? 'GET',
                headers: req.headers,
                query: new URL(req.url!, 'http://local').searchParams,
                attempt: 1,
              },
              res,
            );
            return;
          }
          const data = routes.get(path);
          if (!data) {
            next();
            return;
          }
          res.end(data);
        });
      },
    },
  ],
});
await server.listen();
const dir = mkdtempSync(join(tmpdir(), 'hls-browser-engine-'));
const browser = await chromium.launch({ executablePath: process.env.HLS_TEST_CHROMIUM_PATH });
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(server.resolvedUrls!.local[0] + 'test/browser/engine.html');
  await page.waitForFunction(() => typeof (window as any).runEngine === 'function');
  await page.evaluate(() => (window as any).storageTest.interrupt());
  const before = await page.evaluate(() => (window as any).storageTest.suspendForRefresh());
  await page.reload();
  const expected = await page.evaluate(
    (before) => (window as any).storageTest.restore(before),
    before,
  );
  await page.reload();
  await page.evaluate((expected) => (window as any).storageTest.offline(expected), expected);
  const second = await page.context().newPage();
  await second.goto(page.url());
  const holding = page.evaluate(() => (window as any).storageTest.hold());
  await page.waitForFunction(() => (window as any).releaseStore !== undefined);
  await second.evaluate(() => (window as any).storageTest.compete());
  await page.evaluate(() => (window as any).releaseStore());
  await holding;
  await second.close();
  await page.evaluate(() => (window as any).storageTest.profiles());
  await page.evaluate(() => (window as any).storageTest.encryption());
  await page.evaluate(() => (window as any).storageTest.permissions());
  console.log(
    'Chrome storage: quota, reload, changed selection, resizing, offline export, corruption, cancellation, locks and external audio passed',
  );
  const results = await page.evaluate(() => (window as any).runEngine());
  assert.deepEqual(errors, []);
  for (const r of results) {
    const file = join(dir, r.kind + '.mp4');
    writeFileSync(file, Buffer.from(r.data, 'base64'));
    execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'], {
      stdio: 'pipe',
    });
  }
  console.log(
    'Chrome Engine: TS/fMP4/Packed AAC GCM decode, default rejection, key length, tampered authentication and collection budget passed',
  );
} finally {
  await browser.close();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
}
