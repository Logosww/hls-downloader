# Runtime download scheduling validation

Native and WASM both pin the crates.io release of `hls-engine` 1.6.0.
Both lockfiles record SHA-256
`8538eaecefa5a21b6c23d89558f1a19f9e3c8d9124f321da14c43e314b343508`.

```sh
cargo tree --locked --manifest-path packages/adapters/src/node/Cargo.toml -i hls-engine --depth 0
cargo tree --locked --manifest-path packages/adapters/src/browser/crates/hls-transmux-wasm/Cargo.toml --target wasm32-unknown-unknown -i hls-engine --depth 0
pnpm --dir packages/shared run build
pnpm --dir packages/core run build
pnpm --dir packages/adapters run build
pnpm run build:root
pnpm run test:engine
pnpm run test:types:recording
pnpm run test:browser:engine
cargo test --locked --manifest-path packages/adapters/src/node/crates/core/Cargo.toml --test engine_upstream
node test/engine-scheduling-bench.mjs
node test/engine-window-admission.mjs
```

## Measurements

The measurements below compare two pre-release archives with the same version.
The updated RC used for the scheduling measurements had SHA-256
`5b74ced268a183e543166a69d04dad2f022f2846cd8309ac2fc7d5a57aae0209`.
The original RC had SHA-256
`2d0f13d3cbe13d8c70d23e0659cc233f81ac58bcf4f177c5ff2f61ca884ea7cc`.

macOS arm64, Node 26.15.0, 2026-12-13. Both adapters ran in Node with a mock
Fetch transport and a real fMP4 writable. Run the full benchmark above or use
`node test/engine-scheduling-bench.mjs native persistent` to select one adapter
and profile. Each JSON line records elapsed time, retries, peak ready bytes,
maximum simultaneous requests accepted by the server, sampled window changes,
final target, revision count and output SHA-256. Progress sampling can miss
intermediate revisions.

Each operation uses timestamp-shifted 31,772-byte TS segments, 64 MiB of
reservations and at most two attempts per segment (six in the three server
capacity tests). Each process warms up its adapter and rotates mode order over
three runs. Times are medians in milliseconds. The two original RC columns
separate host policy changes from engine changes. Fixed 4, current adaptive
(ceiling 4) and the known-capacity reference fixed 2 use the updated RC.
Retry and peak columns compare fixed 4 and current adaptive, with previous
policy retries included for reference. All 114 updated RC runs matched the
original output hashes. Differences of a few percent are inconclusive with
three samples.

| Adapter | Profile | Fixed 4 | Original RC, previous policy | Original RC, tuned | Updated RC, tuned | Fixed 2 | Retries fixed 4 / previous / tuned | Peak ready bytes fixed 4 / tuned |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | steady | 848 | 1366 | 820 | 835 | — | 0 / 0 / 0 | 95316 / 95316 |
| Native | jitter | 1494 | 1867 | 1477 | 1477 | — | 0 / 0 / 0 | 127088 / 127088 |
| Native | limited | 1884 | 3044 | 1957 | 1983 | — | 1 / 1 / 1 | 127088 / 95316 |
| Native | slow | 1227 | 3126 | 1225 | 1222 | — | 0 / 0 / 0 | 95316 / 95316 |
| Native | long | 4359 | 5061 | 4434 | 4355 | — | 0 / 0 / 0 | 127088 / 95316 |
| Native | persistent | 3461 | 2372 | 1970 | 1926 | 1528 | 22 / 1 / 3 | 127088 / 63544 |
| Native | persistentRetryAfter | 22767 | 8530 | 6282 | 6274 | 4349 | 42 / 3 / 3 | 127088 / 63544 |
| Native | recovery | 4594 | 3973 | 2699 | 2724 | 2781 | 26 / 1 / 3 | 127088 / 95316 |
| WASM | steady | 835 | 1369 | 821 | 833 | — | 0 / 0 / 0 | 31772 / 31772 |
| WASM | jitter | 1543 | 1835 | 1493 | 1494 | — | 0 / 0 / 0 | 127088 / 127088 |
| WASM | limited | 1884 | 3056 | 1961 | 2001 | — | 1 / 1 / 1 | 127088 / 127088 |
| WASM | slow | 1223 | 3137 | 1229 | 1226 | — | 0 / 0 / 0 | 95316 / 95316 |
| WASM | long | 4352 | 5072 | 4444 | 4371 | — | 0 / 0 / 0 | 31772 / 31772 |
| WASM | persistent | 3440 | 2375 | 2006 | 1992 | 1543 | 22 / 1 / 3 | 127088 / 63544 |
| WASM | persistentRetryAfter | 22715 | 8477 | 6367 | 6328 | 4352 | 42 / 3 / 3 | 95316 / 63544 |
| WASM | recovery | 4614 | 3712 | 2726 | 2727 | 2796 | 26 / 1 / 3 | 127088 / 63544 |

- The first four profiles use 48 segments each. `steady` waits 65 ms per request. `jitter` cycles through 120, 15, 80 and
  45 ms. `limited` injects one unconditional 429 on zero-based segment 6
  with a one-second Retry-After. `slow` blocks the third write for 400 ms.
  The latter two otherwise use steady timings. `long` uses 512 segments at 32 ms each.
- The capacity tests allow two simultaneous requests. Excess requests receive
  429 after 5 ms without occupying a service slot. `persistent` uses 64 segments at 45 ms per
  accepted request. `persistentRetryAfter` uses 128 segments at 65 ms and sets Retry-After to
  one second on each rejection. `recovery` uses 160 segments at 32 ms and lifts the limit after
  the first 80 segment indices. Fixed 2 had zero retries in all three.
- Each segment was served successfully once, commit counts matched and the
  SHA-256 of the output after normalizing MP4 clocks matched across builds and
  adapters per profile. Peak ready bytes exclude reservations, active transfers
  and output buffers. These workloads model concurrency limits and sink delays.
  They do not measure a production CDN or browser networking.

## Policy decisions

The previous policy opened two slots and needed two samples of at least 400 ms
for each increase. The first increase alone took nearly as long as the entire
fixed steady run. A single refusal or slow write could cut two slots to one
and add a second of cooldown before sampling again. A failed probe from three
slots also cut the target to one on a server that could serve two.

The tuned policy opens up to four slots within the user ceiling. A refusal
removes one slot. Correlated refusals within 200 ms can remove up to half the
original window, and consecutive timeouts halve the window. A failed probe
increases the next delay from 500 ms up to 8 seconds. Retry-After always sets a
lower bound. Multiple refusals with a server delay allow additional time for
retries to drain. With fresh, stable 100 ms throughput samples and occupied
slots, the policy can probe one slot at a time. A write pending for 250 ms
temporarily reduces prefetch. The next fast write restores the current network
estimate, preserving any intervening network cuts.

Keep fixed concurrency as the default. Stable workloads have little room for
improvement at the same ceiling. A single unavoidable 429 still costs about
5–6% extra with adaptation. Starting faster also costs two additional rejections
over the old policy in the two capacity tests without Retry-After. For an
unknown changing limit, tuned adaptive cut retries from 26 to 3 and returned
to four slots in all recovery runs. For a known permanent limit, configure
that ceiling directly to avoid the initial rejects and later probes.

## Expansion while the first read is pending

Run `node test/engine-window-admission.mjs`. Four requests last 250, 25, 250
and 25 ms. The second request triggers a manual increase from two to four
slots with a constant 64 MiB budget. No retries or adaptive policy are involved.
Times are three-run medians in ms from operation start.

| Adapter and build | Fixed 2 total | Fixed 4 total | Grow before start total | Grow while pending total | Target acknowledged | Third request starts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Native original RC | 511 | 259 | 260 | 510 | 1 | 255 |
| Native updated RC | 510 | 259 | 259 | 256 | 1 | 1 |
| WASM original RC | 512 | 258 | 260 | 511 | 2 | 254 |
| WASM updated RC | 512 | 262 | 262 | 260 | 2 | 2 |

With the original RC, the first read had to finish before the extra requests
started. A previous isolated WASM experiment rechecked capacity on the next
natural wake, starting the third request at 29 ms and completing at 285 ms.
The updated upstream engine wakes the writer on eligible growth. Both adapters
now start the third request before either pending read completes. This roughly
halved total time in the stalled-head case. The broader workloads above show
little change from the same tuned policy with the original engine.

The Rust test `window_admission_while_head_pending` requires the next writer
poll to start all four reads and verifies that the setter starts none itself.
Native and WASM integration tests hold all reads behind a gate until raising
only concurrency or only the byte budget admits more work. The Chrome test
keeps the first encrypted TS segment pending until a larger byte budget lets
the second request start. These checks avoid timing thresholds. A successful
update still only acknowledges the target. Pause, backpressure, serial reads
and reservation limits can delay new requests.

## Recovery coverage

The Node recovery test fails an acquisition with speculative work already in
flight, appends an uncommitted tail, then restores with a different initial window
and changes it twice during reads. It checks fresh revisions, session input bytes,
commit count and equivalence to an uninterrupted serial output. The Chrome test
reloads the page after closing the fourth OPFS write and before committing its
checkpoint. It verifies read-only rejection of changed manifests and missing
replay data, then reopens with two slots, shrinks to one and grows to three.
It checks the fresh revision, segment and byte counts, unique reads and the
SHA-256 against an uninterrupted serial Writable. See `test/browser/storage.ts`.
