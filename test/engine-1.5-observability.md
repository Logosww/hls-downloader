# hls-engine 1.5.0 observability and Probe validation

Tested on macOS arm64 with Node 26.15.0 on 2026-12-12. Both Cargo lockfiles pin the crates.io release of `hls-engine` 1.5.0 with SHA-256 `c96cd195fafc20953012c3c49938d18a20c585f4d4943b314089eb2b31855a28`.

## Reproduce with the published release

```sh
cargo tree --locked --manifest-path packages/adapters/src/node/Cargo.toml -i hls-engine
cargo tree --locked --manifest-path packages/adapters/src/browser/crates/hls-transmux-wasm/Cargo.toml --target wasm32-unknown-unknown -i hls-engine
pnpm --filter @hls-downloader/shared run build
pnpm --filter @hls-downloader/core run build
pnpm --filter @hls-downloader/adapters run build
pnpm run build:root
cargo test --locked --manifest-path packages/adapters/src/node/crates/core/Cargo.toml --test engine_upstream
pnpm run test:types:recording
pnpm run test:engine
pnpm --filter @hls-downloader/test exec vitest run
node --expose-gc test/engine-progress-bench.mjs
```

For an installed Chrome, set `HLS_TEST_CHROMIUM_PATH` to its executable. Run the browser comparisons after Vitest generates their reference reports.

```sh
cd test
node browser/engine-smoke.ts
node browser/recording-smoke.ts
node browser/multitrack-smoke.ts
node browser/timeline-smoke.ts
```

## Results

- Vitest passed 849 tests with five environment-gated cases skipped. All three native engine contract tests passed.
- Chrome passed encrypted TS, fMP4 and Packed AAC download and decoding, 13 recording comparisons, multi-track output parity, paused sampling, cancellation and 21 timeline comparisons. Exact buffer peaks depend on completion order. Tests check the budget and terminal occupancy separately from input and output parity.
- With the first segment blocked, both bridges showed one pending and one ready slot, zero consumed bytes and a 32 MiB reservation. The ready payload contributed to the peak. The serial window stayed at zero.
- A simulated interrupted 8 MiB body followed by a successful 10 MiB retry counted 18 MiB received. Full responses to two ranges yielded twice the received bytes of the selected media. AAC repair replayed the cache without increasing received bytes or double-counting the logical input.
- Offline completed recovery retained the output length with zero new input. Transcoding retained intermediate engine output accounting. Writable completion followed close, and cancellation and failure retained counters with no subsequent callbacks.

## Probe checks

The 19 downstream cases in `probe.integration.test.ts` include the following comparisons.

- Both bridges stopped after one 31,772-byte AVC/AAC TS segment with a misleading extension. Reports matched, including the selected tracks. Successful and failed inspections emitted no download events. Subsequent fMP4 output matched a direct download byte for byte.
- A ranged fMP4 input required 1,334 MAP bytes and 29,151 media bytes. A budget of 30,484 stopped before the media request. At 30,485 bytes both reads completed. With HTTP 200 fallback, the host read the 30,485-byte body twice plus the playlist. A retry increased the attempt count independently of logical reads.
- Coverage includes external audio, live and GAP snapshots, key authorization, cancellation during key resolution, transport timeouts, protected Packed AAC, oversized sequence numbers, redirects, policy denial, HEVC and playback rejection. Chrome also probes GCM inputs before downloading them and rejects a tampered resource.

## Local sampling cost

The benchmark uses 256 timestamp-shifted TS segments of 31,772 bytes each, an in-memory Fetch transport, and a discarded fMP4 stream. Slow runs delay every fourth write by 2 ms. Each row reports medians for three alternating pairs after warm-up. Sampling uses 50 ms intervals. RSS is sampled every 10 ms across the whole process, including the runtime and fixture. Both adapters execute in Node for this comparison.

| Adapter and sink | MiB/s off → on | Peak RSS MiB off → on | Progress callbacks on |
| ---------------- | -------------: | --------------------: | --------------------: |
| Native           | 99.77 → 101.03 |               79 → 79 |                     3 |
| Native slow      |  29.46 → 29.37 |               86 → 86 |                     7 |
| WASM             |  82.15 → 81.73 |             131 → 131 |                     2 |
| WASM slow        |  29.60 → 29.26 |             132 → 132 |                     7 |

Every run produced 256 existing segment events. Short runs can finish before a scheduled sample executes. These measurements compare callback settings on the same release. They do not establish production throughput or a performance difference from 1.4.0.
