import { afterAll, describe, expect, it, vi } from 'vitest';
import { canonicalMp4 } from './fixtures/mp4';
import { timelineCases, timelineRoutes } from './fixtures/timeline';
import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, basename } from 'node:path';
import { createCipheriv } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HlsDownloader } from '../packages/core/src/index';
import { NodeAdapter } from '../packages/adapters/src/node/index';
import { BrowserAdapter } from '../packages/adapters/src/browser/index';
import { exportChapters, type HlsDownloadProgress } from '../packages/shared/src/index';
import { startFixtureServer, sendText, sendBytes } from './fixtures/http-server';
import { shiftTsTimestamps } from './fixtures/continuous-ts';
const dir = mkdtempSync(join(tmpdir(), 'hls-engine-sdk-'));
const media = (name: string) => readFileSync(resolve(import.meta.dirname, 'fixtures/media', name));
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input, init) =>
  String(input).startsWith('file:') && String(input).endsWith('.wasm')
    ? new Response(
        readFileSync(
          resolve(
            import.meta.dirname,
            '../packages/adapters/src/browser/generated/hls_transmux_browser_wasm_bg.wasm',
          ),
        ),
        { headers: { 'content-type': 'application/wasm' } },
      )
    : originalFetch(input, init)) as typeof fetch;
const files: string[] = [];
afterAll(() => {
  globalThis.fetch = originalFetch;
  rmSync(dir, { recursive: true, force: true });
  for (const f of files) {
    rmSync(f, { force: true });
    rmSync(f + '.hls-partial', { force: true });
  }
});
const output = () => {
  const p = resolve(`${basename(dir)}-${serial++}.mp4`);
  files.push(p);
  return p;
};
let serial = 0;
async function fixture(gcm = false, tamper = false, modify = (text: string) => text) {
  const key = Buffer.alloc(32, 7),
    iv = Buffer.alloc(16, 3);
  let fail = false;
  const encrypt = (b: Buffer) => {
    const c = createCipheriv('aes-256-gcm', key, iv);
    const out = Buffer.concat([iv, c.update(b), c.final(), c.getAuthTag()]);
    if (tamper) out[out.length - 1] ^= 1;
    return out;
  };
  const source = media('ts/media.m3u8').toString();
  const playlist = gcm
    ? source.replace('#EXTM3U', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-256-GCM,URI="key"')
    : source;
  const server = await startFixtureServer({
    '/media.m3u8': (_, res) => sendText(res, modify(playlist)),
    '/key': (_, res) => sendBytes(res, key),
    '/segment-00.ts': (_, res) =>
      sendBytes(res, gcm ? encrypt(media('ts/segment-00.ts')) : media('ts/segment-00.ts')),
    '/segment-01.ts': (_, res) =>
      fail
        ? res.writeHead(503).end()
        : sendBytes(res, gcm ? encrypt(media('ts/segment-01.ts')) : media('ts/segment-01.ts')),
  });
  return {
    ...server,
    key,
    url: server.origin + '/media.m3u8',
    fail: (v: boolean) => {
      fail = v;
    },
  };
}
for (const [name, adapter] of [
  ['node', NodeAdapter],
  ['browser', BrowserAdapter],
] as const) {
  describe(name, () => {
    it('samples an out-of-order window before commit and waits for writable close', async () => {
      const a = media('ts/segment-00.ts'),
        b = media('ts/segment-01.ts');
      const gate = Promise.withResolvers<void>();
      const f = await startFixtureServer({
        '/media.m3u8': (_, res) => sendText(res, media('ts/media.m3u8').toString()),
        '/segment-00.ts': async (_, res) => {
          await gate.promise;
          await sendBytes(res, a);
        },
        '/segment-01.ts': (_, res) => sendBytes(res, b),
      });
      const samples: HlsDownloadProgress[] = [];
      let closed = false,
        size = 0;
      const downloader = new HlsDownloader({ adapter });
      try {
        const pending = downloader.downloadToWritable(
          {
            url: f.origin + '/media.m3u8?secret=hidden',
            operationId: 'window',
            headers: { Authorization: 'private-token' },
            downloadConcurrency: 2,
            progressIntervalMs: 10,
            onProgress(p) {
              samples.push(p);
              if (p.phase === 'preparing') throw Error('ignored observer failure');
            },
          },
          new WritableStream<Uint8Array>({
            write(chunk) {
              size += chunk.length;
            },
            async close() {
              await new Promise((resolve) => setTimeout(resolve, 40));
              expect(samples.some((p) => p.phase === 'completed')).toBe(false);
              closed = true;
            },
          }),
        );
        try {
          await vi.waitFor(
            () => expect(samples.some((p) => p.engine?.downloads.ready === 1)).toBe(true),
            { timeout: 3000 },
          );
        } finally {
          gate.resolve();
        }
        const { report } = await pending;
        expect(closed).toBe(true);
        expect(samples.find((p) => p.engine?.downloads.ready === 1)).toMatchObject({
          operationId: 'window',
          receivedBytes: String(b.length),
          activeRequests: 1,
          downloadedBytes: '0',
          committedBytes: '0',
          engine: {
            scope: 'session',
            downloads: {
              inFlight: 1,
              ready: 1,
              bufferedBytes: String(b.length),
              reservedBytes: String(32 * 1024 * 1024),
            },
          },
        });
        expect(samples.filter((p) => p.phase === 'completed')).toHaveLength(1);
        const bytes = String(a.length + b.length);
        expect(samples.at(-1)).toMatchObject({
          phase: 'completed',
          activeRequests: 0,
          receivedBytes: bytes,
          downloadedBytes: bytes,
          committedBytes: bytes,
          mapBytes: '0',
          engine: {
            inputs: report!.inputs,
            downloads: report!.downloads,
            bytesWritten: String(size),
          },
        });
        expect(report!.downloads).toMatchObject({
          inFlight: 0,
          ready: 0,
          reservedBytes: '0',
          bufferedBytes: '0',
        });
        expect(BigInt(report!.downloads.peakBufferedBytes)).toBeGreaterThanOrEqual(
          BigInt(b.length),
        );
        expect(JSON.stringify(samples)).not.toMatch(/hidden|private-token|segment-00/);
      } finally {
        gate.resolve();
        await f.close();
      }
    });

    it('isolates parallel operations and counts full Range responses and retries', async () => {
      const data = media('byterange/media.ts');
      const f = await startFixtureServer({
        '/media.m3u8': (_, res) => sendText(res, media('byterange/media.m3u8').toString()),
        '/media.ts': (req, res) => {
          if (req.attempt === 1) {
            res.writeHead(503).end();
            return;
          }
          return sendBytes(res, data);
        },
      });
      try {
        const dl = new HlsDownloader({ adapter });
        const results = await Promise.all(
          ['a', 'b'].map(async (operationId) => {
            const samples: HlsDownloadProgress[] = [];
            const result = await dl.downloadToStream(
              {
                operationId,
                url: f.origin + '/media.m3u8',
                downloadConcurrency: 1,
                maxRetry: 2,
                onProgress: (p) => samples.push(p),
              },
              () => {},
            );
            expect(samples.every((p) => p.operationId === operationId)).toBe(true);
            expect(result.report!.downloads).toEqual({
              inFlight: 0,
              ready: 0,
              reservedBytes: '0',
              bufferedBytes: '0',
              peakBufferedBytes: '0',
            });
            expect(samples.at(-1)).toMatchObject({
              phase: 'completed',
              activeRequests: 0,
              receivedBytes: String(2 * data.length),
              downloadedBytes: String(data.length),
              committedBytes: String(data.length),
              estimatedTotalBytes: String(data.length),
            });
            return samples.at(-1)!.retryCount;
          }),
        );
        expect(results.sort()).toEqual([0, 1]);
      } finally {
        await f.close();
      }
    });

    it('reports the original input at each commit and counts the shared MAP once', async () => {
      const a = media('fmp4/segment-00.m4s'),
        b = media('fmp4/segment-01.m4s'),
        init = media('fmp4/init.mp4');
      const f = await startFixtureServer({
        '/media.m3u8': (_, res) => sendText(res, media('fmp4/media.m3u8').toString()),
        '/init.mp4': (_, res) => sendBytes(res, init),
        '/segment-00.m4s': (_, res) => sendBytes(res, a),
        '/segment-01.m4s': (_, res) => sendBytes(res, b),
      });
      try {
        const commits: string[] = [];
        const samples: HlsDownloadProgress[] = [];
        const { report } = await new HlsDownloader({ adapter }).startRecording({
          url: f.origin + '/media.m3u8',
          output: { type: 'writable', writable: new WritableStream() },
          onEvent(e) {
            if (e.type === 'progress') commits.push(e.input.committedBytes);
          },
          onProgress: (p) => samples.push(p),
        }).result;
        const bytes = String(a.length + b.length);
        expect(commits).toEqual([String(a.length), bytes]);
        expect(report.inputs[0]).toMatchObject({
          downloadedBytes: bytes,
          committedBytes: bytes,
          mapBytes: String(init.length),
        });
        expect(samples.at(-1)).toMatchObject({
          phase: 'completed',
          receivedBytes: String(a.length + b.length + init.length),
          mapBytes: String(init.length),
        });
      } finally {
        await f.close();
      }
    });

    it.each(['cancelled', 'failed'])('stops sampling after a %s write', async (phase) => {
      const f = await fixture();
      const samples: HlsDownloadProgress[] = [];
      const controller = new AbortController();
      try {
        const pending = new HlsDownloader({ adapter }).downloadToWritable(
          {
            url: f.url,
            signal: controller.signal,
            progressIntervalMs: 5,
            onProgress: (p) => samples.push(p),
          },
          new WritableStream({
            async write() {
              await new Promise((resolve) => setTimeout(resolve, 30));
              if (phase === 'cancelled') controller.abort();
              else throw Error('sink failure');
            },
          }),
        );
        await expect(pending).rejects.toMatchObject({
          code: phase === 'cancelled' ? 'ABORTED' : 'OUTPUT_WRITE_FAILED',
        });
        const last = samples.at(-1)!;
        expect(last).toMatchObject({
          phase,
          activeRequests: 0,
          engine: { downloads: { inFlight: 0, ready: 0, reservedBytes: '0', bufferedBytes: '0' } },
        });
        expect(BigInt(last.downloadedBytes)).toBeGreaterThan(0n);
        expect(BigInt(last.committedBytes)).toBeLessThanOrEqual(BigInt(last.downloadedBytes));
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(samples.at(-1)).toBe(last);
      } finally {
        await f.close();
      }
    });
    it('bounds concurrent downloads, honors global defaults and preserves ordered output', async () => {
      let active = 0,
        peak = 0;
      const count = 8;
      const f = await startFixtureServer({
        '/media.m3u8': (_, res) =>
          sendText(
            res,
            '#EXTM3U\n#EXT-X-TARGETDURATION:2\n' +
              Array.from({ length: count }, (_, i) => `#EXTINF:2,\nsegment.ts?i=${i}\n`).join('') +
              '#EXT-X-ENDLIST\n',
          ),
        '/segment.ts': async (req, res) => {
          active++;
          peak = Math.max(peak, active);
          const i = Number(req.query.get('i'));
          await new Promise((resolve) => setTimeout(resolve, i % 2 ? 10 : 60));
          active--;
          sendBytes(res, shiftTsTimestamps(media('ts/segment-00.ts'), i * 2));
        },
      });
      try {
        const downloader = new HlsDownloader({
          adapter,
          options: { download: { concurrency: 2, downloadBufferBytes: 32 * 1024 * 1024 } },
        });
        let baseline: Buffer | undefined;
        for (const [options, expected] of [
          [{ downloadConcurrency: 1 }, 1],
          [{}, 2],
          [{ downloadConcurrency: 4, downloadBufferBytes: 16 * 1024 * 1024 }, 1],
          [{ downloadConcurrency: 4 }, 2],
          [{ downloadConcurrency: 3, downloadBufferBytes: 64 * 1024 * 1024 }, 3],
        ] as const) {
          peak = 0;
          const chunks: Buffer[] = [];
          const result = await downloader.downloadToWritable(
            { url: f.origin + '/media.m3u8', ...options },
            new WritableStream<Uint8Array>({
              write(bytes) {
                chunks.push(Buffer.from(bytes));
              },
            }),
          );
          expect(result.totalSegments).toBe(count);
          expect(peak).toBe(expected);
          const bytes = Buffer.from(canonicalMp4(Buffer.concat(chunks)));
          if (baseline) expect(bytes.equals(baseline)).toBe(true);
          else baseline = bytes;
        }
        for (const options of [
          { downloadConcurrency: 0 },
          { downloadConcurrency: 1.5 },
          { downloadBufferBytes: 0 },
          { downloadBufferBytes: 1024 },
        ]) {
          await expect(
            downloader.downloadToWritable(
              { url: f.origin + '/media.m3u8', ...options },
              new WritableStream(),
            ),
          ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT_EXCEEDED' });
        }
      } finally {
        await f.close();
      }
    });

    it('downloads VOD beyond the recording queue default and honors explicit queue limits', async () => {
      const count = 130;
      const f = await startFixtureServer({
        '/media.m3u8': (_, res) =>
          sendText(
            res,
            '#EXTM3U\n#EXT-X-TARGETDURATION:2\n' +
              Array.from({ length: count }, (_, i) => `#EXTINF:2,\nsegment.ts?i=${i}\n`).join('') +
              '#EXT-X-ENDLIST\n',
          ),
        '/segment.ts': (req, res) =>
          sendBytes(
            res,
            shiftTsTimestamps(media('ts/segment-00.ts'), Number(req.query.get('i')) * 2),
          ),
      });
      try {
        const downloader = new HlsDownloader({ adapter });
        const url = f.origin + '/media.m3u8';
        let bytes = 0;
        const result = await downloader.downloadToWritable(
          { url },
          new WritableStream<Uint8Array>({
            write(chunk) {
              bytes += chunk.length;
            },
          }),
        );
        expect(result.totalSegments).toBe(count);
        expect(bytes).toBeGreaterThan(0);
        await expect(
          downloader.downloadMultiTrack({
            url,
            embeddedAudio: 'keep',
            limits: { queuedDescriptors: 128 },
            output: { type: 'writable', writable: new WritableStream() },
          }),
        ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT_EXCEEDED', reason: 'QueueLimit' });
        await expect(
          downloader.downloadMultiTrack({
            url,
            embeddedAudio: 'keep',
            limits: { queuedMetadataBytes: 64 },
            output: { type: 'writable', writable: new WritableStream() },
          }),
        ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT_EXCEEDED' });
      } finally {
        await f.close();
      }
    });

    it('finite downloads use Engine reports and exact sidecar mappings', async () => {
      const f = await fixture();
      try {
        const result = await new HlsDownloader({ adapter }).download({
          url: f.url,
          filename: output(),
        });
        expect(result.report?.tracks.length).toBeGreaterThan(0);
        expect(result.report?.timelineMap?.complete).toBe(true);
        expect(result).not.toHaveProperty('timelineReport');
        const map = result.report!.timelineMap!;
        const chapters = exportChapters({
          timelineMap: map,
          chapters: [{ range: map.outputs[0]!.actualRange, title: 'Chapter' }],
        });
        expect(chapters[0]!.text).toContain('Chapter');
        const file = 'filePath' in result ? result.filePath : join(dir, `blob-${serial++}.mp4`);
        if ('blobURL' in result) {
          writeFileSync(file, Buffer.from(await (await fetch(result.blobURL)).arrayBuffer()));
          URL.revokeObjectURL(result.blobURL);
        }
        execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'], {
          stdio: 'pipe',
        });
      } finally {
        await f.close();
      }
    });
    it('rejects derived exports when mapping history is truncated', async () => {
      const f = await fixture();
      try {
        const r = await new HlsDownloader({ adapter }).downloadMultiTrack({
          url: f.url,
          embeddedAudio: 'keep',
          limits: { historyEntries: 1 },
          output: { type: 'writable', writable: new WritableStream() },
        });
        expect(r.report.timelineMap?.complete).toBe(false);
        expect(() =>
          exportChapters({ timelineMap: r.report.timelineMap!, chapters: [] }),
        ).toThrow();
      } finally {
        await f.close();
      }
    });
    it('GCM requires opt-in, authenticates media and rejects tampered tags', async () => {
      const f = await fixture(true);
      try {
        const dl = new HlsDownloader({ adapter });
        const opts = { url: f.url, filename: output(), maxRetry: 0 };
        await expect(dl.download(opts)).rejects.toMatchObject({ code: 'UNSUPPORTED_ENCRYPTION' });
        const result = await dl.download({ ...opts, decryption: { experimentalGcm: true } });
        const encryptedBytes = String(
          media('ts/segment-00.ts').length + media('ts/segment-01.ts').length + 64,
        );
        expect(result.report?.inputs[0]).toMatchObject({
          committed: '2',
          downloadedBytes: encryptedBytes,
          committedBytes: encryptedBytes,
        });
        if ('blobURL' in result) URL.revokeObjectURL(result.blobURL);
      } finally {
        await f.close();
      }
      const bad = await fixture(true, true);
      try {
        await expect(
          new HlsDownloader({ adapter }).download({
            url: bad.url,
            filename: output(),
            decryption: { experimentalGcm: true },
          }),
        ).rejects.toMatchObject({ code: 'AUTHENTICATION_FAILED' });
      } finally {
        await bad.close();
      }
    });
    it('GCM rejects invalid key length, explicit IV and unconfirmed byte ranges before output', async () => {
      for (const kind of ['key', 'iv', 'range', 'tag'] as const) {
        const f = await fixture(true, kind === 'tag', (text) =>
          kind === 'iv'
            ? text.replace('URI="key"', 'URI="key",IV=0x01')
            : kind === 'range'
              ? text.replace('segment-00.ts', '#EXT-X-BYTERANGE:64@0\nsegment-00.ts')
              : text,
        );
        let written = 0;
        try {
          const error = await new HlsDownloader({ adapter })
            .downloadToWritable(
              {
                url: f.url,
                maxRetry: 0,
                decryption: {
                  experimentalGcm: true,
                  ...(kind === 'key'
                    ? { keyResolver: async () => ({ key: new Uint8Array(16) }) }
                    : {}),
                },
              },
              new WritableStream({
                write(b) {
                  written += b.length;
                },
              }),
            )
            .catch((e) => e);
          expect(error.code, kind).toBe(
            kind === 'tag'
              ? 'AUTHENTICATION_FAILED'
              : kind === 'key'
                ? 'KEY_INVALID'
                : kind === 'iv'
                  ? 'MANIFEST_INVALID'
                  : 'UNSUPPORTED_ENCRYPTION',
          );
          expect(written).toBe(0);
        } finally {
          await f.close();
        }
      }
    });
    it('capability query separates playback from container and gates GCM/recovery', async () => {
      const dl = new HlsDownloader({ adapter });
      const query = {
        inputs: [
          {
            id: 'primary',
            container: 'ts' as const,
            encryption: 'AES-256-GCM' as const,
            codecs: ['avc' as const, 'aac-lc' as const],
          },
        ],
        output: 'writable' as const,
      };
      expect((await dl.queryCapability(query)).supported).toBe(false);
      expect((await dl.queryCapability({ ...query, experimentalGcm: true })).supported).toBe(true);
      expect(
        (await dl.queryCapability({ ...query, experimentalGcm: true, resume: true })).supported,
      ).toBe(false);
    });
  });
}
it('browser enforces collection capacity', async () => {
  const f = await fixture();
  try {
    await expect(
      new HlsDownloader({ adapter: BrowserAdapter }).download({ url: f.url, maxBytes: 32 }),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT_EXCEEDED' });
  } finally {
    await f.close();
  }
});
it('schema-2 completed recovery succeeds offline and does not overwrite unrelated output', async () => {
  const f = await fixture(),
    directory = join(dir, `resume-${serial++}`),
    filename = output();
  const dl = new HlsDownloader({ adapter: NodeAdapter });
  const opts = { url: f.url, filename, resume: { directory } };
  const result = await dl.download(opts);
  const before = readFileSync(result.filePath);
  expect(
    JSON.parse(readFileSync(join(directory, 'engine-state.json'), 'utf8')).checkpoint
      .schema_version,
  ).toBe(2);
  await f.close();
  const samples: HlsDownloadProgress[] = [];
  const resumed = await dl.download({ ...opts, onProgress: (p) => samples.push(p) });
  expect(samples.at(-1)).toMatchObject({
    phase: 'completed',
    receivedBytes: '0',
    downloadedBytes: '0',
    committedBytes: '0',
    engine: { bytesWritten: String(before.length) },
  });
  expect(resumed.report!.inputs[0]).toMatchObject({
    committed: '2',
    downloadedBytes: '0',
    committedBytes: '0',
  });
  expect(resumed.filePath).toBe(result.filePath);
  expect(readFileSync(result.filePath)).toEqual(before);
  writeFileSync(result.filePath, Buffer.from('unrelated'));
  await expect(dl.download(opts)).rejects.toMatchObject({ code: 'RESUME_INVALID' });
  expect(readFileSync(result.filePath, 'utf8')).toBe('unrelated');
});
it('schema-2 resumes a failed acquisition with replay identities intact', async () => {
  const f = await fixture(),
    directory = join(dir, `resume-${serial++}`),
    filename = output();
  const dl = new HlsDownloader({ adapter: NodeAdapter });
  const opts = { url: f.url, filename, resume: { directory }, maxRetry: 0 };
  try {
    f.fail(true);
    await expect(dl.download(opts)).rejects.toBeDefined();
    expect(existsSync(join(directory, 'engine-state.json'))).toBe(true);
    f.fail(false);
    const result = await dl.download(opts);
    expect(result.report?.inputs[0]?.committed).toBe('2');
    execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', result.filePath, '-f', 'null', '-'], {
      stdio: 'pipe',
    });
  } finally {
    await f.close();
  }
});

describe('native in-place finalization', () => {
  for (const headerReserveBytes of [undefined, 0, 8]) {
    it(`produces decodable fast-start MP4 with reservation ${headerReserveBytes}`, async () => {
      const f = await fixture();
      try {
        const node = new HlsDownloader({ adapter: NodeAdapter });
        const baseline = await node.download({ url: f.url, filename: output() });
        const result = await node.download({
          url: f.url,
          filename: output(),
          finalizationStrategy: 'in-place',
          headerReserveBytes,
        });
        const bytes = readFileSync(result.filePath);
        const boxes: string[] = [];
        for (let offset = 0; offset < bytes.length;) {
          boxes.push(bytes.toString('ascii', offset + 4, offset + 8));
          const size = bytes.readUInt32BE(offset);
          const length = size === 1 ? Number(bytes.readBigUInt64BE(offset + 8)) : size;
          expect(length).toBeGreaterThan(0);
          offset += length;
          expect(offset).toBeLessThanOrEqual(bytes.length);
        }
        expect(boxes.indexOf('moov')).toBeLessThan(boxes.indexOf('mdat'));
        const decoded = (path: string) =>
          execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-map', '0', '-f', 'framemd5', '-'], {
            encoding: 'utf8',
          });
        expect(decoded(result.filePath)).toBe(decoded(baseline.filePath));
      } finally {
        await f.close();
      }
    });
  }
  it('resumes downloading and restores completed in-place output offline', async () => {
    const f = await fixture();
    const node = new HlsDownloader({ adapter: NodeAdapter });
    const filename = output();
    const options = {
      url: f.url,
      filename,
      maxRetry: 1,
      downloadConcurrency: 1,
      finalizationStrategy: 'in-place' as const,
      headerReserveBytes: 0,
      resume: { directory: join(dir, 'in-place-resume') },
    };
    try {
      f.fail(true);
      await expect(node.download(options)).rejects.toBeDefined();
      await expect(node.download({ ...options, headerReserveBytes: 8 })).rejects.toMatchObject({
        code: 'RESUME_CONFLICT',
      });
      f.fail(false);
      const result = await node.download(options);
      expect(existsSync(result.filePath + '.hls-partial.in-place')).toBe(false);
      await f.close();
      const restored = await node.download(options);
      expect(restored.report?.bytesWritten).toBe(result.report?.bytesWritten);
    } finally {
      await f.close();
    }
  });
  it('refuses an incomplete in-place checkpoint once finalization is marked', async () => {
    const f = await fixture();
    const node = new HlsDownloader({ adapter: NodeAdapter });
    const filename = output();
    const options = {
      url: f.url,
      filename,
      maxRetry: 1,
      downloadConcurrency: 1,
      finalizationStrategy: 'in-place' as const,
      resume: { directory: join(dir, 'in-place-marked') },
    };
    try {
      f.fail(true);
      await expect(node.download(options)).rejects.toBeDefined();
      const partial = filename + '.hls-partial';
      const before = readFileSync(partial);
      writeFileSync(partial + '.in-place', '');
      f.fail(false);
      await expect(node.download(options)).rejects.toMatchObject({ code: 'RESUME_CONFLICT' });
      expect(readFileSync(partial).equals(before)).toBe(true);
      expect(existsSync(filename)).toBe(false);
    } finally {
      rmSync(filename + '.hls-partial.in-place', { force: true });
      await f.close();
    }
  });
  it('finalizes each multi-track split file in place', async () => {
    const source = timelineCases.find((c) => c.name === 'config-split')!;
    const server = await startFixtureServer(timelineRoutes(source));
    const paths: string[] = [];
    try {
      await new HlsDownloader({ adapter: NodeAdapter }).downloadMultiTrack({
        url: server.origin + '/master.m3u8',
        embeddedAudio: 'keep',
        timeline: { changePolicy: 'split' },
        output: {
          type: 'files',
          finalizationStrategy: 'in-place',
          headerReserveBytes: 0,
          acquire: async () => {
            const path = output();
            paths.push(path);
            return path;
          },
        },
      });
      expect(paths).toHaveLength(2);
      for (const path of paths) {
        const bytes = readFileSync(path);
        expect(bytes.indexOf(Buffer.from('moov'))).toBeLessThan(bytes.indexOf(Buffer.from('mdat')));
        execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', path, '-f', 'null', '-']);
      }
    } finally {
      await server.close();
    }
  });
  it('rejects invalid reservations before downloading', async () => {
    const node = new HlsDownloader({ adapter: NodeAdapter });
    for (const headerReserveBytes of [-1, 1, 7, 8.5, 2 ** 32, NaN, Infinity]) {
      await expect(
        node.download({
          url: 'http://invalid.test/media.m3u8',
          filename: output(),
          finalizationStrategy: 'in-place',
          headerReserveBytes,
        }),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_OUTPUT' });
    }
  });
});
