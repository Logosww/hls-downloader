import { afterAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HlsDownloader } from '../packages/core/src/index';
import { NodeAdapter } from '../packages/adapters/src/node/index';
import { BrowserAdapter } from '../packages/adapters/src/browser/index';
import type { HlsDownloadProgress } from '@hls-downloader/shared';
import { startFixtureServer, sendBytes, sendText } from './fixtures/http-server';
import { encryptedRoutes, key, sequence } from './fixtures/encrypted';
import { canonicalMp4 } from './fixtures/mp4';
import {
  multiTrackRoutes,
  multiTrackSelection,
  packedRoutes,
  packedKey,
} from './fixtures/multitrack';

const original = globalThis.fetch;
globalThis.fetch = async (input, init) =>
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
    : original(input, init);
afterAll(() => {
  globalThis.fetch = original;
});
const media = (file: string) => readFileSync(resolve(import.meta.dirname, 'fixtures/media', file));
const first = media('ts/segment-00.ts'),
  second = media('ts/segment-01.ts');
const playlist = media('ts/media.m3u8')
  .toString()
  .replace('segment-00.ts', 'disguise.aac?token=hidden');
const minimal = { probe: 'minimal' } as const;
const routes = () =>
  startFixtureServer({
    '/list': (_, res) => sendText(res, playlist),
    '/disguise.aac': (_, res) => sendBytes(res, first),
    '/segment-01.ts': (_, res) => sendBytes(res, second),
  });
for (const adapter of [NodeAdapter, BrowserAdapter]) {
  describe(adapter.name, () => {
    const client = new HlsDownloader({ adapter });
    it('keeps manifests, selected evidence and download accounting separate', async ({
      onTestFinished,
    }) => {
      const f = await routes();
      onTestFinished(() => f.close());
      const onEvent = vi.fn();
      const client = new HlsDownloader({ adapter, onEvent });
      const url = f.origin + '/list?secret=hidden';
      const download = async () => {
        const samples: HlsDownloadProgress[] = [];
        const chunks: Uint8Array[] = [];
        await client.downloadToWritable(
          { url, onProgress: (p) => samples.push(p) },
          new WritableStream({
            write(chunk) {
              chunks.push(chunk);
            },
          }),
        );
        expect(samples[0]!.downloadedBytes).toBe('0');
        expect(samples.at(-1)).toMatchObject({
          receivedBytes: String(first.length + second.length),
          committedBytes: String(first.length + second.length),
        });
        return canonicalMp4(Buffer.concat(chunks));
      };
      const baseline = await download();
      onEvent.mockClear();
      f.requests.length = 0;
      const manifest = await client.inspect({ url });
      expect(manifest.inputs).toMatchObject([{ segmentCount: 2, durationSeconds: 2, mode: 'vod' }]);
      expect(manifest.plan.capability).toBeNull();
      expect(manifest.probe).toBeUndefined();
      expect(f.requests.map((r) => r.path)).toEqual(['/list']);
      const result = await client.inspect({
        url,
        ...minimal,
        headers: { Authorization: 'private' },
        output: 'writable',
      });
      expect(result.probe).toMatchObject({
        status: 'complete',
        usage: { resourceReads: 1, mediaBytes: String(first.length) },
        inputs: [{ container: 'ts', stopReason: 'evidence_ready' }],
      });
      expect(result.probe!.inputs[0]!.tracks.map((t) => t.codec)).toEqual(['avc', 'aac-lc']);
      expect(result.plan.capability?.supported).toBe(true);
      expect(result.transport).toMatchObject({
        requestCount: 2,
        receivedBytes: String(first.length + Buffer.byteLength(playlist)),
      });
      expect(f.requests.at(-1)?.headers.authorization).toBe('private');
      expect(JSON.stringify(result)).not.toMatch(/hidden|private|disguise|http:/);
      expect(onEvent).not.toHaveBeenCalled();
      expect(await download()).toEqual(baseline);
      onEvent.mockClear();
      await expect(client.inspect({ url, ...minimal, maxRequests: 1 })).rejects.toMatchObject({
        code: 'RESOURCE_LIMIT_EXCEEDED',
        reason: 'maxRequests',
      });
      expect(onEvent).not.toHaveBeenCalled();
      expect(await download()).toEqual(baseline);
    });
    it('handles unknown-length source limits separately from host byte limits', async ({
      onTestFinished,
    }) => {
      const f = await routes();
      onTestFinished(() => f.close());
      const url = f.origin + '/list';
      const result = await client.inspect({
        url,
        ...minimal,
        probeLimits: { maxTotalBytes: first.length - 1 },
      });
      expect(result.probe).toMatchObject({
        status: 'partial',
        inputs: [{ stopReason: 'byte_limit' }],
        usage: { resourceReads: 1, mediaBytes: '0' },
      });
      expect(result.plan.capability).toBeNull();
      await expect(
        client.inspect({
          url,
          ...minimal,
          maxReceivedBytes: playlist.length + 5,
          probeLimits: { maxTotalBytes: 100 },
        }),
      ).rejects.toMatchObject({ reason: 'maxReceivedBytes' });
    });
    it('requires explicit key authorization and preserves wide sequences', async ({
      onTestFinished,
    }) => {
      const f = await startFixtureServer(encryptedRoutes());
      onTestFinished(() => f.close());
      const url = f.origin + '/video/media.m3u8';
      const keyResolver = vi.fn(async () => ({ key }));
      const locked = await client.inspect({ url, ...minimal, decryption: { keyResolver } });
      expect(locked.probe?.inputs[0]?.stopReason).toBe('key_required');
      expect(keyResolver).not.toHaveBeenCalled();
      expect(f.requests).toHaveLength(1);
      const result = await client.inspect({
        url,
        ...minimal,
        allowKeyResolution: true,
        decryption: { keyResolver },
      });
      expect(result.probe?.inputs[0]?.positions[0]).toMatchObject({
        slot: { sequence: String(sequence) },
        mediaEncryption: 'AES-128',
        mediaValidated: true,
      });
      expect(keyResolver).toHaveBeenCalledTimes(1);
      expect(result.plan.capability?.supported).toBe(true);
      expect(JSON.stringify(result)).not.toContain('/key');
    });
    it('retains unexamined external inputs and selects the same audio as download', async ({
      onTestFinished,
    }) => {
      const f = await startFixtureServer(
        multiTrackRoutes('', { primary: 'ts', audio: 'audio-ts' }),
      );
      onTestFinished(() => f.close());
      const url = f.origin + '/master.m3u8';
      const result = await client.inspect({
        url,
        ...minimal,
        probeLimits: { maxResourceReads: 1 },
      });
      expect(result.probe).toMatchObject({
        status: 'partial',
        inputs: [{ status: 'complete' }, { inputId: 'audio', stopReason: 'read_limit' }],
      });
      expect(result.masters[0]?.renditions).toHaveLength(4);
      expect(JSON.stringify(result)).not.toContain('http:');
      expect(result.plan.capability).toBeNull();
      const all = await client.inspect({
        url,
        ...minimal,
        audioTracks: multiTrackSelection.audioTracks,
      });
      expect(all.probe?.status).toEqual('complete');
      expect(all.probe!.inputs.map((i) => i.inputId)).toEqual(['primary', 'english', 'japanese']);
      expect(all.probe!.inputs[1]!.tracks[0]).toMatchObject({
        kind: 'audio',
        codec: 'aac-lc',
        sampleObserved: true,
      });
      expect(f.requests.some((r) => r.path.includes('cc-'))).toBe(false);
    });
  });
}

for (const adapter of [NodeAdapter, BrowserAdapter]) {
  describe(adapter.name + ' budgets', () => {
    const client = new HlsDownloader({ adapter });
    it('bounds MAP and media separately, including 200 range fallback and retries', async ({
      onTestFinished,
    }) => {
      const map = media('fmp4/init.mp4'),
        segment = media('fmp4/segment-00.m4s');
      const body = Buffer.concat([map, segment]);
      const text = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:1
#EXT-X-MAP:URI="asset",BYTERANGE="${map.length}@0"
#EXTINF:1,
#EXT-X-BYTERANGE:${segment.length}@${map.length}
asset
#EXT-X-ENDLIST
`;
      const f = await startFixtureServer({
        '/list': (_, res) => sendText(res, text),
        '/asset': (r, res) =>
          r.attempt === 1 ? sendText(res, 'retry', 503) : sendBytes(res, body, 5),
      });
      onTestFinished(() => f.close());
      const url = f.origin + '/list';
      const partial = await client.inspect({
        url,
        ...minimal,
        maxRetry: 2,
        probeLimits: { maxTotalBytes: body.length - 1 },
      });
      expect(partial.probe).toMatchObject({
        status: 'partial',
        usage: { mapBytes: String(map.length), mediaBytes: '0', resourceReads: 1 },
        inputs: [{ stopReason: 'byte_limit' }],
      });
      expect(partial.transport).toMatchObject({
        requestCount: 3,
        retryCount: 1,
        receivedBytes: String(text.length + body.length),
      });
      expect(f.requests.at(-1)?.headers.range).toBe('bytes=0-' + (map.length - 1));
      const full = await client.inspect({
        url,
        ...minimal,
        probeLimits: { maxTotalBytes: body.length },
      });
      expect(full).toMatchObject({
        estimateBasis: 'media-byte-ranges',
        estimatedTotalBytes: String(segment.length),
        probe: {
          status: 'complete',
          usage: {
            resourceReads: 2,
            mapBytes: String(map.length),
            mediaBytes: String(segment.length),
          },
        },
        transport: { requestCount: 3, receivedBytes: String(text.length + body.length * 2) },
      });
      expect(
        full.probe!.inputs[0]!.tracks.every((t) => t.configurationFromMap && t.sampleObserved),
      ).toBe(true);
    });
    it('validates before I/O, handles open snapshots and skips GAPs without polling', async ({
      onTestFinished,
    }) => {
      const base = '#EXTM3U\n#EXT-X-TARGETDURATION:1\n';
      const f = await startFixtureServer({
        '/live': (_, res) => sendText(res, base),
        '/event': (_, res) =>
          sendText(
            res,
            base + '#EXT-X-PLAYLIST-TYPE:EVENT\n' + '#EXTINF:1,\n#EXT-X-GAP\nmissing\n'.repeat(4),
          ),
        '/unsupported': (_, res) =>
          sendText(res, base + '#EXT-X-I-FRAMES-ONLY\n#EXTINF:1,\nmissing\n'),
      });
      onTestFinished(() => f.close());
      const url = f.origin + '/live';
      await expect(
        client.inspect({ url, ...minimal, probeLimits: { maxResourceReads: 0 } }),
      ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT_EXCEEDED' });
      await expect(
        client.inspect({ url, ...minimal, signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ code: 'ABORTED' });
      expect(f.requests).toHaveLength(0);
      expect(await client.inspect({ url, ...minimal })).toMatchObject({
        inputs: [{ mode: 'live' }],
        probe: { inputs: [{ stopReason: 'snapshot_exhausted' }] },
      });
      expect(
        await client.inspect({
          url: f.origin + '/event',
          ...minimal,
          probeLimits: { maxDescriptorsPerInput: 2 },
        }),
      ).toMatchObject({
        inputs: [{ mode: 'event', gapCount: 4 }],
        probe: {
          usage: { resourceReads: 0, descriptorsExamined: 2 },
          inputs: [{ stopReason: 'descriptor_limit' }],
        },
      });
      expect(await client.inspect({ url: f.origin + '/unsupported', ...minimal })).toMatchObject({
        probe: { status: 'unsupported' },
        plan: { capability: null },
      });
      expect(f.requests).toHaveLength(3);
    });
    it('cancels key waits and discards late replies independently of a concurrent probe', async ({
      onTestFinished,
    }) => {
      const f = await startFixtureServer(encryptedRoutes('fmp4'));
      onTestFinished(() => f.close());
      const options = { url: f.origin + '/video/media.m3u8', ...minimal, allowKeyResolution: true };
      const started = Promise.withResolvers<AbortSignal>(),
        pending = Promise.withResolvers<{ key: Uint8Array }>();
      const controller = new AbortController();
      const stalled = client.inspect({
        ...options,
        signal: controller.signal,
        decryption: {
          keyResolver: async ({ signal }) => {
            started.resolve(signal);
            return pending.promise;
          },
        },
      });
      const signal = await started.promise;
      const concurrent = client.inspect(options);
      controller.abort();
      await expect(stalled).rejects.toMatchObject({ code: 'ABORTED' });
      expect(signal.aborted).toBe(true);
      pending.resolve({ key });
      const result = await concurrent;
      expect(result.probe?.status).toBe('complete');
      expect(f.attempts.get('/video/segment-00.m4s')).toBe(1);
      await expect(
        client.inspect({
          ...options,
          timeoutMs: 50,
          decryption: { keyResolver: () => new Promise(() => {}) },
        }),
      ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT_EXCEEDED', reason: 'timeoutMs' });
      await expect(
        client.inspect({ ...options, decryption: { keyResolver: async () => null } }),
      ).rejects.toMatchObject({
        code: 'KEY_UNAVAILABLE',
        phase: 'map',
        inputId: 'primary',
        originalSequence: String(sequence),
      });
    });
    it('probes protected Packed AAC and reports sanitized errors for malformed ranges', async ({
      onTestFinished,
    }) => {
      const f = await startFixtureServer({
        ...packedRoutes('sample_aes'),
        '/bad': (_, res) => sendText(res, media('byterange/media.m3u8').toString()),
        '/media.ts': (_, res) => {
          res.writeHead(206, { 'content-range': 'bytes 0-3/20' }).end('oops');
        },
      });
      onTestFinished(() => f.close());
      const packed = await client.inspect({
        url: f.origin + '/input.m3u8',
        ...minimal,
        allowKeyResolution: true,
        decryption: { keyResolver: async ({ uri }) => ({ key: packedKey(uri) }) },
      });
      expect(packed.probe).toMatchObject({
        status: 'complete',
        inputs: [{ container: 'packed-aac', tracks: [{ kind: 'audio', codec: 'aac-lc' }] }],
      });
      const error = await client
        .inspect({ url: f.origin + '/bad?token=secret', ...minimal })
        .catch((e) => e);
      expect(error).toMatchObject({
        code: 'SEGMENT_FETCH_FAILED',
        phase: 'media',
        probeFailure: { resource: 'read' },
      });
      expect(JSON.stringify(error)).not.toMatch(/secret|http:|media\.ts/);
    });
  });
}

it('matches the Node and WASM evidence, respects scoped fetch and times out a stalled transport', async ({
  onTestFinished,
}) => {
  const f = await routes();
  onTestFinished(() => f.close());
  const options = { url: f.origin + '/list', ...minimal, output: 'writable' as const };
  const browser = new HlsDownloader({ adapter: BrowserAdapter });
  const node = new HlsDownloader({ adapter: NodeAdapter });
  const transport = vi.fn(original);
  const result = await browser.inspect({
    ...options,
    browserRequest: { fetch: transport, credentials: 'include' },
  });
  expect(transport.mock.calls.every(([, init]) => init?.credentials === 'include')).toBe(true);
  const native = await node.inspect(options);
  expect(native.probe).toEqual(result.probe);
  expect(native.plan).toEqual(result.plan);
  const stalled = vi.fn(async (url: string) =>
    url.endsWith('/list') ? new Response(playlist) : new Promise<Response>(() => {}),
  );
  await expect(
    browser.inspect({ ...options, timeoutMs: 50, browserRequest: { fetch: stalled } }),
  ).rejects.toMatchObject({ reason: 'timeoutMs' });
  expect(stalled).toHaveBeenCalledTimes(2);
});

it('charges redirects to the Node request budget and scopes credentials at the final URL', async ({
  onTestFinished,
}) => {
  const target = await routes();
  onTestFinished(() => target.close());
  const entry = await startFixtureServer({
    '/start': (_, res) => {
      res.writeHead(302, { location: target.origin + '/list' }).end();
    },
  });
  onTestFinished(() => entry.close());
  const client = new HlsDownloader({ adapter: NodeAdapter });
  const options = {
    url: entry.origin + '/start',
    ...minimal,
    headers: { Authorization: 'secret' },
  };
  await expect(client.inspect({ ...options, maxRequests: 1 })).rejects.toMatchObject({
    reason: 'maxRequests',
  });
  expect(target.requests).toHaveLength(0);
  const result = await client.inspect(options);
  expect(result.transport.requestCount).toBe(3);
  expect(target.requests.map((r) => r.path)).toEqual(['/list', '/disguise.aac']);
  expect(target.requests.every((r) => !r.headers.authorization)).toBe(true);
  client.setOptions({ nodeRequestPolicy: { allowedOrigins: [entry.origin] } });
  await expect(client.inspect(options)).rejects.toMatchObject({ code: 'REQUEST_POLICY_DENIED' });
  expect(target.requests).toHaveLength(2);
});

it('keeps large byte ranges lossless and distinguishes declarations from observed HEVC and playback constraints', async ({
  onTestFinished,
}) => {
  const f = await startFixtureServer({
    '/large': (_, res) =>
      sendText(
        res,
        `#EXTM3U
#EXT-X-TARGETDURATION:1
#EXTINF:1,
#EXT-X-BYTERANGE:9007199254740993@0
large.ts
#EXT-X-ENDLIST
`,
      ),
    '/master': (_, res) =>
      sendText(
        res,
        `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=100000,CODECS="avc1.4d401e,mp4a.40.2"
list
#EXT-X-STREAM-INF:BANDWIDTH=200000
other
`,
      ),
    '/list': (_, res) => sendText(res, media('hevc-ts/media.m3u8').toString()),
    '/segment-00.ts': (_, res) => sendBytes(res, media('hevc-ts/segment-00.ts')),
  });
  onTestFinished(() => f.close());
  const client = new HlsDownloader({ adapter: NodeAdapter });
  expect((await client.inspect({ url: f.origin + '/large' })).estimatedTotalBytes).toBe(
    '9007199254740993',
  );
  const result = await client.inspect({
    url: f.origin + '/master',
    ...minimal,
    variant: { maxBandwidth: 120000 },
    playbackTarget: 'direct-browser',
  });
  expect(result.masters[0]?.selectedIndex).toBe(0);
  expect(result.masters[0]?.variants[0]?.codecs).toContain('avc1');
  expect(result.estimateBasis).toBe('variant-bandwidth');
  expect(result.probe?.inputs[0]?.tracks.some((t) => t.codec === 'hevc')).toBe(true);
  expect(result.plan.capability).toMatchObject({
    supported: false,
    playbackSupported: false,
    playbackRejection: 'BrowserTrackSelection',
  });
});
