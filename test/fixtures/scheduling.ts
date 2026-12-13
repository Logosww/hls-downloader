import { readFileSync } from 'node:fs';
import { shiftTsTimestamps } from './continuous-ts.ts';

export const url = 'https://test.invalid/index.m3u8';
export function scheduledMedia(count: number) {
  const original = readFileSync(new URL('./media/ts/segment-00.ts', import.meta.url));
  const parts = Array.from({ length: count }, (_, i) => shiftTsTimestamps(original, i * 2));
  const manifest =
    '#EXTM3U\n#EXT-X-TARGETDURATION:2\n' +
    parts.map((_, i) => `#EXTINF:2,\n${i}.ts\n`).join('') +
    '#EXT-X-ENDLIST\n';
  return {
    bytes: original.length,
    transport(before: (index: number) => Promise<Response | void>) {
      return async (input: string) => {
        const request = new URL(input);
        if (request.protocol === 'file:' && request.href.endsWith('.wasm'))
          return new Response(
            readFileSync(
              new URL(
                '../../packages/adapters/src/browser/generated/hls_transmux_browser_wasm_bg.wasm',
                import.meta.url,
              ),
            ),
            { headers: { 'Content-Type': 'application/wasm' } },
          );
        if (request.href === url) return new Response(manifest);
        const index = parseInt(request.pathname.slice(1), 10);
        if (!parts[index]) throw Error('Unexpected resource');
        return (await before(index)) ?? new Response(parts[index] as Uint8Array<ArrayBuffer>);
      };
    },
  };
}
