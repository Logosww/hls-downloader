# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [4.6.0] - 2026-12-13

### Added

- BrowserAdapter can resume finite VOD downloads with `downloadToStorage()`, reopen completed fMP4 files offline and discard tasks with `removeStoredDownload()`. Use `inspect()` to check media and browser storage support.
- Downloads and recordings support opt-in adaptive concurrency, per-operation rate limits and live window updates through `onDownloadControl`. Progress and reports expose the target window.

### Changed

- Retryable requests honor readable `Retry-After` headers. The attempt limit still includes the first request.

### Fixed

- Streams and recordings now honor the global `maxRetry` setting when the operation omits it.

## [4.5.0] - 2026-12-13

### Added

- Downloads and recordings support `onProgress` and `progressIntervalMs` for transfer, input and output progress. Engine reports and recording events expose per-input byte counts, and reports include the prefetch buffer peak.
- `inspect()` reads playlists by default. Use `probe: 'minimal'` to verify tracks and codecs within a budget and check output compatibility.

## [4.4.0] - 2026-11-25

### Added

- Node adds `nodeRequestPolicy` to restrict request destinations. Use the built-in downloader for restricted or credentialed requests.
- Node limits playlist and poster requests to 4 MiB per manifest and 16 MiB per poster segment.

### Changed

- Raise the minimum supported Node.js version to 22.19.0.
- Upgrade the Node adapter’s bundled FFmpeg to v9.1.

### Fixed

- Node playlist and poster requests now honor `signal` for cancellation.
- Node playlist and poster caches are isolated by downloader instance and request context. `clearCache()` clears both for the current instance.
- Both adapters send explicit `Authorization` and `Cookie` headers only to the entry origin and to origins in `trustedCredentialOrigins`.

## [4.3.0] - 2026-11-15

### Added

- Node file downloads, multi-track exports and recordings support optional `finalizationStrategy: 'in-place'` and `headerReserveBytes` for fast-start MP4 without a second full media file. Copy remains the default; in-place recovery supports interrupted downloads but cannot resume interrupted finalization.

### Fixed

- Node transcoding, including aria2 downloads, uses bundled native FFmpeg and no longer requires an FFmpeg executable on PATH; existing presets remain supported.
- Node poster extraction tries lightweight decoding when available before falling back to native FFmpeg.

## [4.2.0] - 2026-11-14

### Added

- Support bounded concurrent media downloads across Node and Browser download, streaming, multi-track and recording APIs. Configure `downloadConcurrency` (or global `download.concurrency`) and `downloadBufferBytes` (64 MiB by default).

## [4.1.1] - 2026-11-12

### Fixed

- Reuse the original VOD playlist and track selection during automatic AAC repair retries, avoiding false resource-change errors when servers rotate session URLs.

## [4.1.0] - 2026-11-09

### Added

- Automatically retry finite single-file/Blob VOD downloads on recognized MPEG-TS AAC-LC overlaps, reusing cached segments. Strict remains the first pass; `timeline.aacOverlapRepair` configures the repair limit (50 ms by default) or disables fallback. Expose AAC diagnostics and repair statistics.

### Fixed

- Fix BrowserAdapter `downloadToWritable()` and `downloadToStream()` ignoring instance-level `download.maxRetry` for playlist and media requests; per-call `maxRetry` still takes precedence and counts the initial attempt.

## [4.0.0] - 2026-10-27

### Added

- Support AES-128 WebVTT segments and MAPs with key rotation in finite exports and multi-track download/recording. Subtitle exports accept `decryption` and `maxBytes` (16 MiB by default).
- Add continuous WebVTT sidecars with acknowledged Writable outputs on both runtimes, optional embedding, commit events, and Node fixed-file schema-2 recovery including split outputs.

- Support default or selected single-audio VOD transcoding with existing presets, decryption and decodable ranges on Browser and Node. Browser rejects unsupported selected tracks and bounds encoded output with `maxBytes`; Node preserves existing destinations.
- Add multi-track downloads and recording with selected audio tracks, embedded WebVTT, Packed AAC, bounded history, pause, stop/drain and cancellation.
- Add asynchronous `queryCapability()` to distinguish container support, playback support, rejection reasons and recovery requirements without fetching media.
- Add opt-in experimental draft-22 `AES-256-GCM` with 32-byte keys and `AUTHENTICATION_FAILED` diagnostics.
- Support schema-2 recovery for Node deterministic file downloads and recordings, including ranges, split outputs and encrypted inputs with stable key versions. Add `durability` (default `sync-all`) and `RESUME_REPLAY_REQUIRED`.

### Changed

- **Breaking:** Remux and recording operations return unified `HlsEngineReport` through `report`; remove `timelineReport` and its full index contract. Sidecar and chapter exports now require a complete `HlsTimelineMap`.
- **Breaking:** Reject schema-1 recovery directories with `RESUME_INVALID` without modifying their contents.
- Browser `download()` now accepts `maxBytes`, defaulting to 256 MiB; Blob recording requires an explicit capacity. Writable completion waits for destination closure.
- Preserve exact decimal protocol integers, structured resource/sample error context and already published outputs on failure.

### Fixed

- Finite downloads no longer fail with `QueueLimit` solely because a playlist exceeds 128 segments; explicit queue limits and metadata budgets remain enforced.
- Avoid spurious `RESOURCE_CHANGED` errors when encrypted WebVTT playlists slide, while continuing to reject rewrites of overlapping subtitle resources.
- Preserve decoded AAC samples across audio gaps in classic MP4 output.
- Consistently report `RESUME_REPLAY_REQUIRED` for missing snapshot replay before modifying recovered output.

## [3.7.0] - 2026-10-04

### Added

- **BrowserAdapter / NodeAdapter**: Discover alternate audio and subtitle renditions. Select one audio track with `audio` for file, callback stream, and writable downloads; omitted selection uses the default track.
- **NodeAdapter**: Add `downloadToWritable()` with asynchronous backpressure, cancellation, and completion after the destination closes.
- Add `downloadSubtitles()` to export one WebVTT rendition aligned with the selected media, plus `alternateAudio` / `subtitleExport` capabilities and `RENDITION_NOT_FOUND`, `UNSUPPORTED_RENDITION`, and `SUBTITLE_INVALID` errors.

### Changed

- **BrowserAdapter**: Callback streaming now downloads media incrementally. Callback promises remain unawaited; use writable output for asynchronous destination backpressure.
- Alternate audio downloads support VOD TS/fMP4 with AVC/HEVC and AAC-LC. Recovery, transcoding, and aria2 combinations are rejected; existing single-input paths remain available.

## [3.6.0] - 2026-10-03

### Added

- **BrowserAdapter**: Add instance and per-operation `browserRequest` transport and credentials options for all media requests, including posters and transcoding. WASM loading remains independent.
- **NodeAdapter**: Add `resume: { directory }` to resume interrupted VOD downloads across processes. Supports plain file downloads without transcoding or aria2.
- Add `NodeAdapterResumeOptions`, `capabilities.resumableDownload`, and structured `RESUME_CONFLICT`, `RESUME_INVALID`, and `RESUME_IO_FAILED` errors.

### Changed

- **BrowserAdapter**: Playlist and poster results are no longer cached across operations, so subsequent calls use the current login context; `clearCache()` remains available as a no-op.
- **BrowserAdapter**: Poster network failures now expose structured errors; media body failures retry without publishing partial content, and cancellation discards late responses.

## [3.5.1] - 2026-10-02

### Changed

- **Universal**: Browser and Node transmuxing now reject unsupported TS timestamp resets instead of producing an inconsistent timeline. TS fragment boundary durations use the next segment's timestamps when available.

### Fixed

- **NodeAdapter**: Ensure Node streaming completion waits for all chunk callbacks to execute, preventing empty or incomplete output from short streams.

## [3.5.0] - 2026-09-25

### Added

- Add Browser `downloadToWritable(options, writable)` for incremental fMP4 output with bounded media buffers, asynchronous backpressure, cancellation and caller-provided file streams. Completion waits for the destination to close.
- Add `HlsDownloaderWritableOptions`, optional `capabilities.writableOutput`, and structured `UNSUPPORTED_OUTPUT` / `OUTPUT_WRITE_FAILED` errors. Node does not support writable output; per-call transcoding is rejected and global transcode settings are ignored on this path.

## [3.4.0] - 2026-09-13

### Added

- Add `Playlist.hasAlternateRenditions` so consumers can detect master playlists that declare alternate tracks.

### Changed

- Browser `BYTERANGE` and `EXT-X-MAP` resources now use real range requests. Ranged responses are validated, while servers that return a full `200` response remain supported through local slicing.
- Browser and Node now fail with the existing structured errors before downloading media for unsupported encryption, live/event playlists, discontinuities, and alternate renditions.

### Fixed

- Treat different byte ranges of the same URL as independent Browser resources for caching and retries.
- Ensure `NodeAdapter.downloadToStream()` delivers all chunks before its promise resolves, including very short fMP4 streams.

## [3.3.0] - 2026-09-05

### Added

- **Universal**: Add `operationId` to download options, results, and lifecycle events. A UUID is generated automatically when callers do not provide one.
- **Universal**: Add `HlsDownloaderError` with stable error codes and sanitized diagnostic metadata for manifest, segment, encryption, transmux, transcode, and cancellation failures.
- **Universal**: Expose read-only `downloader.capabilities` so applications can inspect streaming, retry, byte-range, AES-128, transcode, and persistent-output support at runtime.

### Changed

- Align Browser and Node retry behavior. `maxRetry` is the total attempt count (minimum `1`); network errors, HTTP `408`, `425`, `429`, and `5xx` responses use cancellable exponential backoff from 250 ms up to 4 seconds.
- Isolate event handlers in per-download operation contexts, allowing concurrent `download()` and `downloadToStream()` calls to share an adapter safely.
- Web app downloads now use a three-worker queue with independent progress, cancellation, failure, completion, and saved states.
- Web saving falls back to `<a download>` when the File System Access API is unavailable and consistently revokes generated Blob URLs.

### Fixed

- Prevent lifecycle events from leaking between concurrent downloader instances or operations.
- Ensure cancellation interrupts both active requests and retry delays while preserving `name === 'AbortError'`.
- Normalize unknown failures at the core boundary and emit at most one structured `ERROR` event per failed operation.

## [3.2.0] - 2026-08-13

### Added

- **Universal**: `HlsDownloader.clearCache()` to invalidate the `parseHls` cache.
- **Universal**: `VariantSelectOptions` and `VariantSelector` type; `selectBestVariant` is now a replaceable strategy, steerable per-call via `download({ variant })` / `downloadToStream({ variant })`.
- Enrich `Playlist` with `resolution`, `codecs`, `frameRate`, `isAudioOnly`.

### Changed

- **Universal**: `parseHls` cache now keyed by URL + headers, bounded by TTL + LRU, and no longer caches errors.
- **Universal**: `selectBestVariant` filters audio-only variants and scores by codec preference → resolution → bandwidth.
- **NodeAdapter**: `downloadToStream` no longer issues a redundant `parseHls` call.

### Fixed

- **NodeAdapter**: Clean up the per-download temp directory on both success and failure.

## [3.1.1] - 2026-08-12

### Changed

- BrowserAdapter `init` method now dynamically loads `hls-transmux` WebAssembly module by default.
- Bump builtin `FFmpeg` to v9.0

## [3.1.0] - 2026-07-15

### Changed

- **Breaking**: BrowserAdapter now uses `hls-transmux` WebAssembly for classic MP4 downloads and fragmented MP4 streaming instead of Mediabunny remuxing (~5.0× faster transmux vs Mediabunny remux on the reference CPU micro-bench).
- **Breaking**: BrowserAdapter transcoding now uses Mediabunny WebCodecs, supports `h264`, `hevc`, and `vp9` presets with optional video/audio bitrates, and no longer accepts FFmpeg asset options or depends on `@ffmpeg/ffmpeg` (~2.2× faster H.264 vs multi-threaded `ffmpeg.wasm` on the reference CPU micro-bench).

## [3.0.1] - 2026-07-09

### Fixed

- Fix unexpected PES packets missing in some cases during `NodeAdapter` transmux.

## [3.0.0] - 2026-07-05

### Added

- Entirely refactor `NodeAdapter` transmux implementation for better performance and stability, and brings more efficient concurrent segments downloading.
- `NodeAdapter` now introduces `downloadToStream` method to support live streaming while downloading HLS.
- `BrowserAdapter` now supports `downloadToStream` — streams fragmented MP4 bytes via `onChunk`, suitable for real-time MSE playback in browsers.
- Both `BrowserAdapter` and `NodeAdapter` now accept `signal?: AbortSignal` in `download()` and `downloadToStream()` options for cooperative cancellation. Triggering abort rejects the download promise with an `AbortError`.

### Fixed

- Correct `STICHING_SEGMENTS` typo to `STITCHING_SEGMENTS` (both the enum name and its string value `'stitching-segments'`).

### Changed

- Remove development-time `fakeDelay` helper from `BrowserAdapter`.

### Removed

- **Breaking**: Remove the deprecated `WasmAdapter` and `RustAdapter` aliases, the `HlsDownloaderWasmAdapter` / `HlsDownloaderRustAdapter` / `RustAdapterAria2Options` type aliases, the `@hls-downloader/adapters/wasm` and `@hls-downloader/adapters/rust` subpaths, and the `adapters-wasm` / `adapters-rust` umbrella entrypoints. Use `BrowserAdapter` / `NodeAdapter` (and the `browser` / `node` subpaths) everywhere.

## [2.0.0] - 2026-05-26

### Added

- Add `BrowserAdapter` and `NodeAdapter` as the recommended adapter names.
- Add explicit FFmpeg trigger options: `transcode`, `videoCodec`, `audioCodec`, `format`, preset profiles (`h264`, `hevc`, `vp9`), and structured encoding options (`crf`, `videoBitrate`, `audioBitrate`, `speed`).

### Changed

- **Breaking**: Ordinary HLS downloads now use the pure transmux/remux path by default and keep source codecs; pass `transcode` to opt in to FFmpeg-based encoding.
- **Breaking**: Download output naming now treats `filename` as the basename only. The final extension is resolved internally from the output container (`mp4` by default, preset/format-aware for transcode).
- **Breaking**: Adapter `init()` is now lightweight; FFmpeg is loaded only when transcoding, poster extraction, or an FFmpeg-backed path is used.
- **Deprecated**: `WasmAdapter` and `RustAdapter` remain available as compatibility aliases, but new code should use `BrowserAdapter` and `NodeAdapter`.

## [1.2.0] - 2026-05-02

### Added

- **RustAdapter**: Introduce `aria2` option to support downloading segments via [aria2](https://aria2.github.io/).

### Changed

- **Breaking**: Rename constructor field `option` to `options`, `setOption` to `setOptions`, and pluralize option types.
- **Breaking** Rust adapter `download` method download and merge segments on disk and returns aboslute file path.

## [1.1.0] - 2026-04-13

### Added

- **RustAdapter**: Use seperated optional native packages tu reduce package bundle size.
- **WasmAdapter**: Support `useESM` option to load ffmpeg.wasm for vite user.

## [1.0.2] - 2026-04-08

### Added

- **WasmAdapter**: Auto-detect cross-origin isolation at runtime — when `crossOriginIsolated` or `SharedArrayBuffer` is unavailable, the adapter silently falls back to the single-threaded `@ffmpeg/core` build instead of hanging indefinitely.
- **Universal**: Cache hls poster。

### Fixed

- `WasmAdapter.init()` no longer hangs when multi-threaded FFmpeg cannot start due to missing `SharedArrayBuffer` support.
- `WasmAdapter.getPosterUrl()` works correctly.

## [1.0.1] - 2026-03-26

Initial public release.
