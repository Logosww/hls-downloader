import { afterAll, beforeAll, expect, it } from 'bun:test';
import { HlsDownloader } from '@hls-downloader/core';
import { NodeAdapter } from '@hls-downloader/adapters/node';
import { TaskManager } from './task-manager';
import { createApp } from './app';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const dir = mkdtempSync(join(tmpdir(), 'bun-app-media-'));
const media = resolve(import.meta.dirname, '../../../test/fixtures/media');
let server: ReturnType<typeof Bun.serve>;
let manager: TaskManager;
beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.headers.get('authorization') !== 'Bearer fixture')
        return new Response(null, { status: 403 });
      if (path === '/master.m3u8')
        return new Response(
          '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/media.m3u8"\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",URI="sub.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100000,AUDIO="a",SUBTITLES="s"\nvideo/media.m3u8\n',
        );
      if (path === '/sub.m3u8')
        return new Response(
          '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsub.vtt\n#EXT-X-ENDLIST\n',
        );
      if (path === '/sub.vtt')
        return new Response(
          'WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:126000\n\n00:00:00.500 --> 00:00:01.000\nHello\n',
        );
      return new Response(
        Bun.file(
          join(media, path.startsWith('/audio/') ? 'audio-ts' : 'ts', path.split('/').at(-1)!),
        ),
      );
    },
  });
  const downloader = new HlsDownloader({
    adapter: NodeAdapter,
    onEvent: (event, payload) => manager.handleLibraryEvent(event, payload),
  });
  manager = new TaskManager(downloader, { outputDirectory: dir });
});
afterAll(() => {
  manager.dispose();
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

it('streams selected audio through the real Bun/N-API writable bridge and exports aligned subtitles', async () => {
  const app = createApp(manager);
  const input = {
    url: `http://127.0.0.1:${server.port}/master.m3u8`,
    headers: { Authorization: 'Bearer fixture' },
    audio: { language: 'EN' },
  };
  const post = (path: string, body: unknown) =>
    app.handle(
      new Request('http://test' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  const created = await post('/download', { ...input, stream: true });
  const id = (await created.json()).data.id;
  const response = await app.handle(new Request(`http://test/downloads/${id}/stream`));
  expect(response.status).toBe(200);
  const bytes = Buffer.from(await response.arrayBuffer());
  const file = manager.getFilePath(id)!;
  expect(readFileSync(file)).toEqual(bytes);
  for (let i = 0; i < 100 && manager.get(id)?.status !== 'completed'; i++) await Bun.sleep(5);
  expect(manager.get(id)?.status).toBe('completed');
  expect(manager.get(id)?.totalSegments).toBe(6);
  const pcm = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    file,
    '-map',
    '0:a:0',
    '-f',
    'f32le',
    '-ac',
    '1',
    '-ar',
    '48000',
    'pipe:1',
  ]);
  const samples = new Float32Array(
    pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength),
  );
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) if (samples[i - 1]! <= 0 && samples[i]! > 0) crossings++;
  expect(crossings / (samples.length / 48000)).toBeGreaterThan(800);
  const subtitles = await post('/subtitles', {
    ...input,
    subtitle: { groupId: 's', name: 'English' },
  });
  expect(subtitles.status).toBe(200);
  expect((await subtitles.json()).data.text).toContain('00:00:00.500 --> 00:00:01.000');
}, 20000);

it('exports subtitles and chapters from the completed timeline report without changing the media result', async () => {
  const app = createApp(manager);
  const post = (path: string, body: unknown) =>
    app.handle(
      new Request('http://test' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  const created = await post('/download', {
    url: `http://127.0.0.1:${server.port}/master.m3u8`,
    headers: { Authorization: 'Bearer fixture' },
    timeline: {},
    filename: 'timeline-subtitles',
  });
  const id = (await created.json()).data.id;
  for (let i = 0; i < 1000 && manager.get(id)?.status === 'downloading'; i++) await Bun.sleep(5);
  expect(manager.get(id)?.status).toBe('completed');
  const subtitles = await post(`/downloads/${id}/subtitles`, {
    subtitle: { groupId: 's', name: 'English' },
  });
  expect(subtitles.status).toBe(200);
  expect((await subtitles.json()).data.outputs[0].text).toContain('Hello');
  const chapters = await post(`/downloads/${id}/chapters`, {
    chapters: [
      {
        title: 'Introduction',
        range: { start: { ticks: '0', timescale: 1 }, end: { ticks: '1', timescale: 1 } },
      },
    ],
  });
  expect(chapters.status).toBe(200);
  expect((await chapters.json()).data[0].text).toContain('Introduction');
  const invalid = await post(`/downloads/${id}/subtitles`, {
    subtitle: { groupId: 'missing', name: 'missing' },
  });
  expect(invalid.status).toBe(422);
  expect(manager.get(id)?.status).toBe('completed');
}, 20000);

it('inspects selected inputs without queuing a download or exposing request credentials', async () => {
  const app = createApp(manager);
  const before = manager.size;
  const post = (options: Record<string, unknown> = {}) =>
    app.handle(
      new Request('http://test/inspect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: `http://127.0.0.1:${server.port}/master.m3u8?token=secret`,
          headers: { Authorization: 'Bearer fixture' },
          audio: { language: 'en' },
          ...options,
        }),
      }),
    );
  const manifest = await (await post()).json();
  expect(manifest.successful).toBe(true);
  expect(manifest.data.probe).toBeUndefined();
  expect(manifest.data.transport.requestCount).toBe(3);
  expect(manifest.data.inputs.map((i: { inputId: string }) => i.inputId)).toEqual([
    'primary',
    'audio',
  ]);
  const partial = await (
    await post({ probe: 'minimal', probeLimits: { maxResourceReads: 1 } })
  ).json();
  expect(partial.data.probe.status).toBe('partial');
  expect(partial.data.probe.inputs[1].stopReason).toBe('read_limit');
  expect(partial.data.plan.capability).toBeNull();
  const full = await (await post({ probe: 'minimal', output: 'writable' })).json();
  expect(full.data.probe.status).toBe('complete');
  expect(full.data.plan.capability.supported).toBe(true);
  expect(JSON.stringify(full)).not.toMatch(/Bearer|secret|127\.0\.0\.1/);
  const limited = await post({ probe: 'minimal', maxRequests: 3 });
  expect(limited.status).toBe(422);
  expect(await limited.json()).toMatchObject({
    successful: false,
    errorCode: 'RESOURCE_LIMIT_EXCEEDED',
    reason: 'maxRequests',
  });
  const invalid = await post({ probeLimits: { maxResourceReads: 0 } });
  expect(invalid.status).toBe(422);
  expect(await invalid.text()).not.toMatch(/Bearer|secret/);
  expect(manager.size).toBe(before);
});
