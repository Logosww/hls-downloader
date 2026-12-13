import { HlsDownloader } from '../packages/core/src/index';
import { BrowserAdapter } from '../packages/adapters/src/browser';
import { NodeAdapter } from '../packages/adapters/src/node';
const browser = new HlsDownloader({ adapter: BrowserAdapter });
const node = new HlsDownloader({ adapter: NodeAdapter });
const blob = browser.startRecording({
  url: 'https://example.test/live.m3u8',
  output: { type: 'blob', maxBytes: 1024 },
  progressIntervalMs: 100,
  adaptiveConcurrency: true,
  maxDownloadBytesPerSecond: 1024 * 1024,
  async onDownloadControl(control) {
    const { revision, overTarget } = await control.setDownloadWindow({
      concurrency: 2,
      bufferBytes: 33554432,
    });
    const bytes: string | undefined = (await control.metrics()).downloadWindow?.bufferBytes;
    BigInt(revision);
    void [overTarget, bytes];
    // @ts-expect-error Each update requires the complete pair.
    await control.setDownloadWindow({ concurrency: 2 });
  },
  onProgress(p) {
    const received: string = p.receivedBytes;
    const slots: number | undefined = p.engine?.downloads.inFlight;
    // @ts-expect-error Byte counts retain precision across the JS bridge.
    const committed: number = p.committedBytes;
    void [received, slots, committed];
  },
  onEvent(event) {
    if (event.type === 'progress') BigInt(event.input.downloadedBytes);
  },
});
blob.result.then((r) => {
  const b: Blob = r.blob;
  void b;
});
const file = node.startRecording({
  url: 'https://example.test/live.m3u8',
  output: { type: 'file', path: 'capture.mp4' },
});
file.result.then((r) => {
  BigInt(r.report.downloads.peakBufferedBytes);
  BigInt(r.report.inputs[0]!.mapBytes);
  const path: string = r.filePath;
  void path;
});
// @ts-expect-error bounded memory requires an explicit capacity
browser.startRecording({ url: 'https://example.test/live.m3u8', output: { type: 'blob' } });
node.startRecording({
  url: 'https://example.test/live.m3u8',
  // @ts-expect-error recording does not transcode
  transcode: { preset: 'h264' },
  output: { type: 'file', path: 'capture.mp4' },
});
// @ts-expect-error wide generation must be lossless
blob.restartInput('primary', { generation: 1 });
blob.restartInput('primary', { generation: '9007199254740993' });
// @ts-expect-error state is read only
blob.state = 'paused';

browser.startRecording({
  url: 'https://example.test/a',
  // @ts-expect-error Browser cannot publish native files
  output: { type: 'file', path: 'capture.mp4' },
});
// @ts-expect-error Node recording does not expose Browser Blob output
node.startRecording({ url: 'https://example.test/a', output: { type: 'blob', maxBytes: 1024 } });
browser
  .inspect({
    url: 'https://example.test/live.m3u8',
    probe: 'minimal',
    browserRequest: { credentials: 'include' },
    probeLimits: { maxResourceReads: 2 },
  })
  .then((result) => {
    const count: string | undefined = result.probe?.usage.mediaBytes;
    const decision: boolean | undefined = result.plan.capability?.supported;
    void [count, decision];
  });
// @ts-expect-error Inspection has no output writer or download progress.
node.inspect({ url: 'https://example.test/live.m3u8', onProgress: () => {} });

const stored = { url: 'https://example.test/vod.m3u8', taskId: 'demo', mode: 'create' } as const;
browser.downloadToStorage(stored).then(({ file, report }) => {
  const output: File = file;
  void [output.stream(), report.downloadWindow];
});
browser.removeStoredDownload(stored.taskId);
browser.inspect({ url: stored.url, output: 'store-fmp4' }).then(({ plan }) => {
  const usage: string | undefined = plan.storage?.usageBytes;
  void [usage, plan.resumeReason];
});
// @ts-expect-error Storage recovery is a browser-only operation.
node.downloadToStorage(stored);
// @ts-expect-error A create/resume decision is required.
browser.downloadToStorage({ url: stored.url, taskId: 'demo' });
// @ts-expect-error Portable recovery excludes transcoding.
browser.downloadToStorage({ ...stored, transcode: { preset: 'h264' } });
// @ts-expect-error The portable profile covers the entire presentation.
browser.downloadToStorage({ ...stored, timeline: {} });
