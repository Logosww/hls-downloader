// Run against the production build. The SDK, WASM and application run unmodified.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { encryptedRoutes } from '../fixtures/encrypted.ts';
import { multiTrackRoutes } from '../fixtures/multitrack.ts';
import { sendBytes, sendText, type FixtureHandler } from '../fixtures/http-server.ts';

const dir = resolve(import.meta.dirname, '../../packages/app/web');
const next = createRequire(resolve(dir, 'package.json'))('next');
const app = next({ dir, dev: false });
await app.prepare();
const handle = app.getRequestHandler();
const media = (path: string) =>
  readFileSync(resolve(import.meta.dirname, '../fixtures/media', path));
const release = Promise.withResolvers<void>();
const stalled = Promise.withResolvers<void>();
const attempts = new Map<string, number>();
const fixtures: Record<string, FixtureHandler> = {
  ...encryptedRoutes(),
  '/quality.m3u8': (_, res) =>
    sendText(
      res,
      `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=128x72
/multi/video/media.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=256x144
/ranges/media.m3u8
`,
    ),
  '/slow/media.m3u8': (_, res) => sendText(res, media('ts/media.m3u8').toString()),
  '/slow/segment-00.ts': async (_, res) => {
    await stalled.promise;
    await sendBytes(res, media('ts/segment-00.ts'));
  },
  '/slow/segment-01.ts': (_, res) => sendBytes(res, media('ts/segment-01.ts')),
  ...multiTrackRoutes('/multi', { primary: 'ts', audio: 'audio-ts' }),
  '/ranges/media.m3u8': (_, res) =>
    sendText(res, media('byterange/media.m3u8').toString().replace('media.ts', 'media.ts?first')),
  '/ranges/media.ts': async (req, res) => {
    const first = req.query.has('first');
    if (!first) await release.promise;
    const data = media('byterange/media.ts');
    const range = first ? '0-31771' : '31772-62415';
    res.writeHead(206, {
      'content-range': 'bytes ' + range + '/' + data.length,
      'cache-control': 'no-store',
    });
    res.end(first ? data.subarray(0, 31772) : data.subarray(31772));
  },
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  const path = url.pathname;
  if (!fixtures[path]) return handle(req, res);
  const attempt = (attempts.get(path) ?? 0) + 1;
  attempts.set(path, attempt);
  await fixtures[path](
    { method: req.method!, path, attempt, headers: req.headers, query: url.searchParams },
    res,
  );
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert(address && typeof address !== 'string');
const base = 'http://127.0.0.1:' + address.port;
let browser: Browser | undefined;
try {
  browser = await chromium.launch({
    executablePath: process.env.HLS_TEST_CHROMIUM_PATH,
    headless: true,
  });
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(7000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    // Hold close() open to distinguish completed media processing from a saved file.
    let cancelFirst = true;
    const picker = async () => {
      if (cancelFirst) {
        cancelFirst = false;
        await new Promise((resolve) => setTimeout(resolve, 50));
        throw new DOMException('Cancelled', 'AbortError');
      }
      return {
        name: 'direct.mp4',
        createWritable: async () =>
          new WritableStream({
            close() {
              return new Promise<void>((resolve) => {
                window.addEventListener('flush-file', () => resolve(), { once: true });
                document.documentElement.dataset.closing = 'true';
              });
            },
          }),
      };
    };
    Object.defineProperty(window, 'showSaveFilePicker', {
      value: location.search === '?direct' ? picker : undefined,
    });
  });
  await page.goto(base);
  const dialog = page.getByRole('alertdialog');
  const poster = dialog.getByRole('img', { name: '视频封面' });
  const probe = dialog.getByRole('region', { name: '媒体探测' });
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const open = async (path: string) => {
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('textbox', { name: '请输入 HLS 链接' }).fill(base + path);
    await page.getByRole('button', { name: '下载', exact: true }).click();
    await probe.waitFor();
  };
  try {
    await open('/ranges/media.m3u8');
    await probe.getByText(/AVC/).waitFor();
    assert.match(await probe.innerText(), /AAC-LC/);
    await poster.waitFor();
    assert.equal(attempts.get('/ranges/media.ts'), 2);
    await dialog.getByPlaceholder('output', { exact: true }).fill('example');
    await button('重新探测').click();
    await probe.getByText(/AVC/).waitFor();
    assert.equal(attempts.get('/ranges/media.ts'), 3);
    await button('下载').click();
    await page.getByText(/KiB\/s/).waitFor();
    assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'), '50');
    const stats = await page.locator('body').innerText();
    assert.match(stats, /已下载 31\.0 KiB \/ 61\.0 KiB/);
    assert.doesNotMatch(stats, /并发请求|预计剩余|重试|接收|中间输出|引擎输出|耗时/);
    release.resolve();
    await page.getByText(/普通下载 · 待保存/).waitFor();
    assert.equal(await page.getByRole('progressbar').count(), 0);
    const firstRead = page.waitForRequest((r) => r.url().endsWith('/slow/segment-00.ts'));
    await open('/slow/media.m3u8');
    await firstRead;
    await button('取消探测').click();
    await button('探测媒体').waitFor();
    await dialog.getByText('时间轴下载', { exact: true }).click();
    await dialog.getByText('完整下载', { exact: true }).click();
    await page.waitForTimeout(250);
    assert.equal(await button('探测媒体').count(), 1);
    await button('下载').click();
    await page.getByText(/总大小未知/).waitFor();
    assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'), null);
    assert.doesNotMatch(await page.locator('body').innerText(), /并发请求|预计剩余|耗时/);
    await page.getByRole('button', { name: '取消 output.mp4' }).click();
    await page.getByText(/普通下载 · 已取消/).waitFor();
    stalled.resolve();
    await open('/multi/master.m3u8');
    await probe.getByText(/外部音频/).waitFor();
    await poster.waitFor();
    const beforeOptions = new Map(attempts);
    await dialog.getByText('多轨下载', { exact: true }).click();
    await probe.getByText('上次结果').waitFor();
    await dialog.getByText('排除', { exact: true }).click();
    await dialog.getByText('保留', { exact: true }).click();
    await dialog.getByRole('spinbutton').fill('256');
    await dialog.getByText('时间轴下载', { exact: true }).click();
    await dialog.getByText('完整下载', { exact: true }).click();
    await page.waitForTimeout(250);
    assert.deepEqual(attempts, beforeOptions);
    assert.match(await probe.innerText(), /外部音频/);
    await button('重新探测').click();
    await probe.getByText(/AVC/).waitFor();
    assert.equal(await probe.getByText('上次结果').count(), 0);
    assert.doesNotMatch(await probe.innerText(), /外部音频/);
    await button('下载').click();
    await page.getByText(/多轨下载 · 普通下载 · 待保存/).waitFor();
    assert.equal(await page.getByText(/已下载 /).count(), 3);
    assert.equal(await page.getByText(/普通下载 · 已取消/).count(), 1);
    await open('/quality.m3u8');
    await poster.waitFor();
    await probe.getByText(/AVC/).waitFor();
    const beforeQuality = new Map(attempts);
    const reads = (path: string) => attempts.get(path) ?? 0;
    const ranges = reads('/ranges/media.ts');
    const segments = reads('/multi/video/segment-00.ts');
    await dialog.locator('button[aria-haspopup="listbox"]').first().click();
    await page.locator('[role="option"][aria-selected="false"]').first().click();
    await probe.getByText('上次结果').waitFor();
    await page.waitForTimeout(250);
    assert.deepEqual(attempts, beforeQuality);
    await button('重新探测').click();
    await probe.getByText(/AVC/).waitFor();
    const changed = [
      reads('/ranges/media.ts') - ranges,
      reads('/multi/video/segment-00.ts') - segments,
    ];
    assert.deepEqual(changed.sort(), [0, 1]);
    await button('取消').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await open('/video/media.m3u8');
    await button('允许本次读取密钥并重试').waitFor();
    assert.equal(attempts.get('/key'), undefined);
    await button('允许本次读取密钥并重试').click();
    await probe.getByText(/AVC/).waitFor();
    assert.equal(attempts.get('/key'), 1);
    assert(await probe.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await page.goto(base + '?direct');
    await open('/ranges/media.m3u8');
    await poster.waitFor();
    await probe.getByText(/可转封装为分片 MP4/).waitFor();
    const beforeToggle = new Map(attempts);
    await dialog.getByText('普通下载', { exact: true }).click();
    await button('下载').waitFor();
    assert.match(await probe.innerText(), /AVC/);
    assert.doesNotMatch(await probe.innerText(), /分片 MP4/);
    await page.waitForTimeout(300);
    assert.deepEqual(attempts, beforeToggle);
    await dialog.getByText('大文件直存', { exact: true }).click();
    await probe.getByText(/可转封装为分片 MP4/).waitFor();
    await page.waitForTimeout(300);
    assert.deepEqual(attempts, beforeToggle);
    await button('选择位置并下载').click();
    await button('选择位置并下载').waitFor();
    await page.waitForTimeout(250);
    assert.deepEqual(attempts, beforeToggle);
    await button('选择位置并下载').click();
    await page.locator('html[data-closing=true]').waitFor();
    await page.getByText(/大文件直存 · 正在完成保存/).waitFor();
    assert.equal(await page.getByRole('progressbar').count(), 1);
    await page.evaluate(() => window.dispatchEvent(new Event('flush-file')));
    await page.getByText(/大文件直存 · 已保存/).waitFor();
    assert.equal(await page.getByRole('progressbar').count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      'Web app passed: one automatic poster and probe per dialog, option changes without extra reads, manual retry, speed and progress, cancellation, encrypted mobile probe and direct save',
    );
  } catch (error) {
    process.exitCode = 1;
    console.error(attempts, errors, await page.locator('body').innerText());
    throw error;
  }
} finally {
  release.resolve();
  stalled.resolve();
  await browser?.close();
  server.close();
  await app.close();
}
