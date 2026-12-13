import { describe, expect, it } from 'vitest';
import { BrowserAdapter } from '../packages/adapters/src/browser/index';
import { getInternalAdapter } from '@hls-downloader/shared';

const evidence = {
  BrowserAdapter: {
    browserRecovery: 'browser/engine-smoke: OPFS, IndexedDB, Web Locks and WASM replay',
    liveRecording:
      'recording.integration: open encrypted inputs, controls, backpressure and native/Chrome parity',
    aes128: 'keyed.integration: independent decode, offset timelines, all output modes',
    writableOutput: 'writable-output.integration: real WASM, backpressure and ffprobe',
    alternateAudio: 'renditions.integration: both containers and all three outputs',
    subtitleExport: 'renditions.integration: prepared timeline and WebVTT export',
    download: 'hls-http.integration: BYTERANGE download',
    stream: 'hls-http.integration: EXT-X-MAP stream',
    configurableRetry: 'hls-http.integration: transient segment retry',
    byteRange: 'hls-http.integration: real Range requests',
    transcodePresets:
      'transcode-selected.integration + browser/transcode-smoke: selected encrypted media, actual codecs, bounds and cancellation',
  },
} as const;

describe('capability evidence', () => {
  it('maps every enabled BrowserAdapter capability to an automated test', () => {
    const capabilities = getInternalAdapter(BrowserAdapter).capabilities;
    const mapped = evidence.BrowserAdapter;
    for (const key of [
      'liveRecording',
      'browserRecovery',
      'aes128',
      'download',
      'stream',
      'configurableRetry',
      'byteRange',
      'writableOutput',
      'alternateAudio',
      'subtitleExport',
    ] as const) {
      if (capabilities[key] === true) expect(mapped[key]).toBeTruthy();
    }
    for (const preset of capabilities.transcodePresets) {
      expect(mapped.transcodePresets, preset).toBeTruthy();
    }
    expect(capabilities.aes128).toBe(true);
    expect(capabilities.decryption).toMatchObject({
      methods: ['AES-128', 'SAMPLE-AES', 'SAMPLE-AES-CTR'],
      containers: ['ts', 'fmp4', 'packed-aac'],
      codecs: ['avc', 'hevc', 'aac-lc'],
      finite: true,
      externalAudio: true,
      resume: false,
    });
    expect(Object.isFrozen(capabilities.decryption)).toBe(true);
    expect(Object.isFrozen(capabilities.decryption!.methods)).toBe(true);
    expect(capabilities.decryption?.profiles).toHaveLength(7);
    expect(capabilities.timeline).toEqual({
      finite: true,
      ranges: true,
      epochs: true,
      split: true,
      resume: false,
    });
    expect(capabilities.liveRecording).toBe(true);
    expect(capabilities.recording).toMatchObject({
      pause: 'vod',
      resume: false,
      startPosition: 'window-start',
      outputs: ['writable', 'writables', 'blob'],
    });
    expect(Object.isFrozen(capabilities.recording)).toBe(true);
  });
});
