import { createProgress } from './progress';
import type {
  HlsInspectOptions,
  HlsInspection,
  HlsMultiTrackOptions,
  HlsMultiTrackResult,
  HlsMultiTrackSession,
  HlsMultiTrackHost,
} from '@hls-downloader/shared';
import { createRecording, awaitRecordingInit } from './recording';
import type { HlsRecordingOptions, HlsRecordingSession } from '@hls-downloader/shared';
import { createOutputManager } from './outputs';
import type {
  HlsDownloaderOutputsOptions,
  HlsOutputFactory,
  HlsOutputsResult,
  HlsDownloaderSubtitleOutputsOptions,
  HlsSidecar,
} from '@hls-downloader/shared';
import type { HlsDecryptionOptions, HlsMediaPlaylist } from '@hls-downloader/shared';
import {
  getInternalAdapter,
  injectContext,
  isRegisteredAdapter,
  HlsDownloaderErrorCode,
  HlsDownloaderEvent,
  normalizeHlsError,
  HlsDownloaderError,
  ParseHlsResult,
} from '@hls-downloader/shared';

import type {
  DownloaderContext,
  AdapterCapabilities,
  HlsDownloaderAdapter,
  HlsDownloaderAdapterInternal,
  HlsDownloaderGlobalDownloadOptions,
  HlsDownloaderFetchOptions,
  HlsDownloaderDownloadOptions,
  HlsDownloaderStreamResult,
  HlsDownloaderSubtitleOptions,
  HlsDownloaderSubtitleResult,
  HlsDownloaderWritableOptions,
  HlsStorageDownloadOptions,
  HlsStorageDownloadResult,
  HlsDownloaderTranscodeOptions,
  HlsDownloaderEventPayload,
} from '@hls-downloader/shared';

export { HlsDownloaderEvent } from '@hls-downloader/shared';

type HlsDownloaderConfigFactory<T> =
  T extends HlsDownloaderAdapterInternal<
    infer AdditionalOptions,
    infer DownloadResult,
    infer DownloadOnlyOptions,
    infer RequestOptions,
    infer RecordingOutput
  >
    ? {
        additionalOptions: AdditionalOptions;
        downloadResult: DownloadResult;
        downloadOnlyOptions: DownloadOnlyOptions;
        requestOptions: RequestOptions;
        recordingOutput: RecordingOutput;
      }
    : never;

export type GlobalOptions<T extends HlsDownloaderAdapter> = {
  trustedCredentialOrigins?: readonly string[];
  nodeRequestPolicy?: 'aria2' extends keyof HlsDownloaderConfigFactory<T>['additionalOptions']
    ? import('@hls-downloader/shared').NodeRequestPolicy
    : never;
  download?: HlsDownloaderGlobalDownloadOptions;
  transcode?: HlsDownloaderTranscodeOptions;
} & HlsDownloaderConfigFactory<T>['additionalOptions'];

function pickInitOptions<T extends HlsDownloaderAdapter>(
  options: GlobalOptions<T> | null,
): HlsDownloaderConfigFactory<T>['additionalOptions'] | undefined {
  if (!options) return undefined;

  const { download: _download, transcode: _transcode, ...initOptions } = options;
  return Object.keys(initOptions).length > 0
    ? (initOptions as HlsDownloaderConfigFactory<T>['additionalOptions'])
    : undefined;
}

export class HlsDownloader<T extends HlsDownloaderAdapter> {
  #isInit: boolean = false;
  #initPromise: Promise<void> | null = null;
  #globalOptions: GlobalOptions<T> | null = null;
  readonly #adapterProxy: T;
  readonly #adapter: HlsDownloaderAdapterInternal;
  readonly #context: DownloaderContext;
  readonly #onEvent?: HlsDownloaderAdapter['onEvent'];
  get isInit(): boolean {
    return this.#isInit;
  }
  queryCapability(
    query: import('@hls-downloader/shared').HlsCapabilityQuery,
  ): Promise<import('@hls-downloader/shared').HlsCapabilityDecision> {
    return this.#adapter.queryCapability(query);
  }
  get capabilities(): AdapterCapabilities {
    return this.#adapter.capabilities;
  }
  constructor({
    adapter,
    options,
    onEvent,
  }: {
    adapter: T;
    options?: GlobalOptions<T>;
    onEvent?: HlsDownloaderAdapter['onEvent'];
  }) {
    if (!isRegisteredAdapter(adapter)) {
      throw new TypeError(
        'Invalid adapter: expected an adapter exported from @hls-downloader/adapters',
      );
    }

    this.#adapterProxy = adapter;
    this.#globalOptions = options ?? null;
    this.#adapter = getInternalAdapter(adapter);
    this.#onEvent = onEvent;
    this.#context = {
      internal: this.#adapter,
      cacheOwner: {},
      getGlobalOptions: () => this.globalOptions,
    };
  }
  #snapshotContext(): DownloaderContext {
    const globalOptions = this.#globalOptions;
    const snapshot = globalOptions
      ? {
          ...globalOptions,
          trustedCredentialOrigins: globalOptions.trustedCredentialOrigins?.slice(),
          nodeRequestPolicy: globalOptions.nodeRequestPolicy && {
            ...globalOptions.nodeRequestPolicy,
            allowedOrigins: globalOptions.nodeRequestPolicy.allowedOrigins?.slice(),
          },
          download: globalOptions.download
            ? {
                ...globalOptions.download,
                headers: globalOptions.download.headers
                  ? { ...globalOptions.download.headers }
                  : undefined,
              }
            : undefined,
          ...('browserRequest' in globalOptions
            ? { browserRequest: { ...(globalOptions.browserRequest as object) } }
            : {}),
        }
      : null;
    return {
      ...this.#context,
      getGlobalOptions: () => snapshot,
    };
  }
  #createOperationContext(
    operationId: string,
    progress?: DownloaderContext['progress'],
    snapshot = this.#snapshotContext(),
  ): DownloaderContext {
    return {
      ...snapshot,
      progress,
      operationId,
      emit: <E extends import('@hls-downloader/shared').HlsDownloaderEvent>(
        event: E,
        payload?: Omit<HlsDownloaderEventPayload<E>, 'operationId'>,
      ) => {
        this.#onEvent?.(event, { operationId, ...payload } as HlsDownloaderEventPayload<E>);
      },
    };
  }
  async init(): Promise<void> {
    if (this.#isInit) return;
    if (!this.#initPromise) {
      this.#initPromise = this.#adapter
        .init(injectContext(null, this.#context))
        .then(() => {
          this.#isInit = true;
        })
        .catch((err) => {
          this.#initPromise = null;
          throw err;
        });
    }
    return this.#initPromise;
  }
  setOptions(options: GlobalOptions<T>): void {
    this.#globalOptions = options;
  }
  get globalOptions(): GlobalOptions<T> | null {
    if (!isRegisteredAdapter(this.#adapterProxy)) return null;
    return this.#globalOptions;
  }
  #snapshotRequestOptions<O extends HlsDownloaderFetchOptions>(options: O): O {
    const request = (options as O & { browserRequest?: object }).browserRequest;
    const decryption = (options as O & { decryption?: HlsDecryptionOptions }).decryption;
    return {
      ...options,
      ...('timeline' in options && options.timeline
        ? { timeline: structuredClone(options.timeline) }
        : {}),
      ...('timelineMap' in options && options.timelineMap
        ? { timelineMap: structuredClone(options.timelineMap) }
        : {}),
      ...('track' in options && options.track ? { track: { ...(options.track as object) } } : {}),
      ...(decryption
        ? {
            decryption: {
              ...decryption,
              limits: decryption.limits && { ...decryption.limits },
              keyFormats: decryption.keyFormats?.map((f) => ({ ...f, versions: [...f.versions] })),
            },
          }
        : {}),
      ...(options.headers ? { headers: { ...options.headers } } : {}),
      ...('audio' in options && options.audio ? { audio: { ...(options.audio as object) } } : {}),
      ...('subtitle' in options && options.subtitle
        ? { subtitle: { ...(options.subtitle as object) } }
        : {}),
      ...(request ? { browserRequest: { ...request } } : {}),
    };
  }
  async inspect(
    options: HlsInspectOptions & HlsDownloaderConfigFactory<T>['requestOptions'],
  ): Promise<HlsInspection> {
    if (!this.#adapter.inspect)
      throw new HlsDownloaderError(
        HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
        'Inspection is unavailable',
      );
    const snapshot = this.#snapshotRequestOptions(options);
    return this.#adapter.inspect(
      injectContext(
        {
          ...snapshot,
          variant: structuredClone(snapshot.variant),
          audioTracks: structuredClone(snapshot.audioTracks),
          probeLimits: snapshot.probeLimits && { ...snapshot.probeLimits },
        },
        this.#snapshotContext(),
      ),
    );
  }
  async parseMediaPlaylist(text: string, url: string): Promise<HlsMediaPlaylist> {
    if (!this.#adapter.parseMediaPlaylist)
      throw new HlsDownloaderError(
        HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
        'Structured playlist parsing is unavailable',
      );
    return this.#adapter.parseMediaPlaylist(text, url);
  }
  async parseHls(
    options: HlsDownloaderFetchOptions & HlsDownloaderConfigFactory<T>['requestOptions'],
  ): Promise<ParseHlsResult> {
    return await this.#adapter.parseHls(
      injectContext(this.#snapshotRequestOptions(options), this.#snapshotContext()),
    );
  }
  async download(
    options: HlsDownloaderFetchOptions &
      HlsDownloaderDownloadOptions &
      Partial<HlsDownloaderConfigFactory<T>['additionalOptions']> &
      Partial<HlsDownloaderConfigFactory<T>['downloadOnlyOptions']> &
      HlsDownloaderConfigFactory<T>['requestOptions'],
  ): Promise<HlsDownloaderConfigFactory<T>['downloadResult'] & { operationId: string }> {
    options = this.#snapshotRequestOptions(options);
    const operationId = options.operationId ?? globalThis.crypto.randomUUID();
    options = { ...options, operationId };
    const context = this.#createOperationContext(operationId, createProgress(operationId, options));
    await this.init();
    try {
      if (
        (options as Record<string, unknown>).resume !== undefined &&
        !this.capabilities.resumableDownload
      ) {
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
          'Recovery is not supported by this adapter',
        );
      }
      if ((this.#globalOptions as Record<string, unknown> | null)?.resume !== undefined) {
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
          'Recovery is a per-download option',
        );
      }
      const result = await this.#adapter.download(injectContext(options, context));
      context.progress?.finish();
      return {
        ...(result as object),
        operationId,
      } as HlsDownloaderConfigFactory<T>['downloadResult'] & {
        operationId: string;
      };
    } catch (cause) {
      const error = normalizeHlsError(
        cause,
        options.transcode
          ? HlsDownloaderErrorCode.TRANSCODE_FAILED
          : HlsDownloaderErrorCode.TRANSMUX_FAILED,
        { adapter: this.#adapter.name, url: options.url },
      );
      context.progress?.finish(error);
      context.emit?.(HlsDownloaderEvent.ERROR, { error });
      throw error;
    }
  }
  async getPosterUrl(
    options: HlsDownloaderFetchOptions & HlsDownloaderConfigFactory<T>['requestOptions'],
  ): Promise<string | undefined> {
    return await this.#adapter.getPosterUrl(
      injectContext(this.#snapshotRequestOptions(options), this.#snapshotContext()),
    );
  }
  async downloadToStream(
    options: HlsDownloaderFetchOptions &
      HlsDownloaderDownloadOptions &
      HlsDownloaderConfigFactory<T>['requestOptions'],
    onChunk: (bytes: Uint8Array) => void,
  ): Promise<HlsDownloaderStreamResult> {
    options = this.#snapshotRequestOptions(options);
    const operationId = options.operationId ?? globalThis.crypto.randomUUID();
    options = { ...options, operationId };
    const context = this.#createOperationContext(operationId, createProgress(operationId, options));
    await this.init();
    try {
      if ((options as Record<string, unknown>).resume !== undefined) {
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
          'Recovery is not supported for streaming output',
        );
      }
      const result = await this.#adapter.downloadToStream(injectContext(options, context), onChunk);
      context.progress?.finish();
      return { ...result, operationId };
    } catch (cause) {
      const error = normalizeHlsError(cause, HlsDownloaderErrorCode.TRANSMUX_FAILED, {
        adapter: this.#adapter.name,
        url: options.url,
      });
      context.progress?.finish(error);
      context.emit?.(HlsDownloaderEvent.ERROR, { error });
      throw error;
    }
  }
  async downloadSubtitles(
    options: HlsDownloaderSubtitleOptions & HlsDownloaderConfigFactory<T>['requestOptions'],
  ): Promise<HlsDownloaderSubtitleResult> {
    options = this.#snapshotRequestOptions(options);
    const operationId = options.operationId ?? globalThis.crypto.randomUUID();
    options = { ...options, operationId };
    const context = this.#createOperationContext(operationId);
    try {
      if (!this.capabilities.subtitleExport || !this.#adapter.downloadSubtitles)
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
          'Subtitle export is unavailable',
        );
      await this.init();
      return {
        ...(await this.#adapter.downloadSubtitles(injectContext(options, context))),
        operationId,
      };
    } catch (cause) {
      const error = normalizeHlsError(cause, HlsDownloaderErrorCode.SUBTITLE_INVALID, {
        adapter: this.#adapter.name,
        url: options.url,
      });
      context.emit?.(HlsDownloaderEvent.ERROR, { error });
      throw error;
    }
  }
  /** Create or reopen a private browser VOD task. Returns a verified fMP4 file. */
  async downloadToStorage(
    this: 'browserRequest' extends keyof HlsDownloaderConfigFactory<T>['requestOptions']
      ? HlsDownloader<T>
      : never,
    options: HlsStorageDownloadOptions & HlsDownloaderConfigFactory<T>['requestOptions'],
  ): Promise<HlsStorageDownloadResult> {
    if (!globalThis.isSecureContext && !globalThis.crypto?.randomUUID)
      throw new HlsDownloaderError(
        HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
        'Secure context required',
        { reason: 'SecureContextRequired' },
      );
    const operationId = options.operationId ?? globalThis.crypto.randomUUID();
    const snapshot = this.#snapshotRequestOptions({
      ...options,
      operationId,
      variant: structuredClone(options.variant),
    });
    const context = this.#createOperationContext(
      operationId,
      createProgress(operationId, snapshot),
    );
    try {
      if (!this.#adapter.downloadToStorage)
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
          'Browser storage unavailable',
        );
      await this.init();
      const result = await this.#adapter.downloadToStorage(injectContext(snapshot, context));
      context.emit?.(HlsDownloaderEvent.READY_FOR_DOWNLOAD);
      context.progress?.finish();
      return { ...result, operationId };
    } catch (cause) {
      const error = normalizeHlsError(cause, HlsDownloaderErrorCode.RESUME_IO_FAILED);
      context.progress?.finish(error);
      context.emit?.(HlsDownloaderEvent.ERROR, { error });
      throw error;
    }
  }
  /** Discard a private task after export or explicit abandonment. */
  async removeStoredDownload(
    this: 'browserRequest' extends keyof HlsDownloaderConfigFactory<T>['requestOptions']
      ? HlsDownloader<T>
      : never,
    taskId: string,
  ): Promise<void> {
    if (!this.#adapter.removeStoredDownload)
      throw new HlsDownloaderError(
        HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
        'Browser storage unavailable',
      );
    await this.#adapter.removeStoredDownload(taskId);
  }
  /** Write fMP4 with backpressure. Owns the writer until close, failure or cancellation. */
  async downloadToWritable(
    options: HlsDownloaderWritableOptions & HlsDownloaderConfigFactory<T>['requestOptions'],
    writable: WritableStream<Uint8Array>,
  ): Promise<HlsDownloaderStreamResult> {
    options = this.#snapshotRequestOptions(options);
    const operationId = options.operationId ?? globalThis.crypto.randomUUID();
    options = { ...options, operationId };
    const context = this.#createOperationContext(operationId, createProgress(operationId, options));
    const controller = new AbortController();
    const aborted = () =>
      new HlsDownloaderError(HlsDownloaderErrorCode.ABORTED, 'Operation aborted');
    const onAbort = () => controller.abort(aborted());
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
    const wait = async <R>(promise: Promise<R>): Promise<R> => {
      const signal = controller.signal;
      let listener: (() => void) | undefined;
      const cancellation = new Promise<never>((_, reject) => {
        listener = () => reject(signal.reason);
        signal.addEventListener('abort', listener, { once: true });
        if (signal.aborted) listener();
      });
      try {
        return await Promise.race([promise, cancellation]);
      } finally {
        if (listener) signal.removeEventListener('abort', listener);
      }
    };
    const output = async (action: () => Promise<void>) => {
      try {
        await wait(action());
      } catch (cause) {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.OUTPUT_WRITE_FAILED,
          'Writable output failed',
          { cause, adapter: this.#adapter.name },
        );
      }
    };
    try {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (
        !this.capabilities.writableOutput ||
        !this.#adapter.downloadToWritable ||
        options.transcode !== undefined ||
        (options as Record<string, unknown>).resume !== undefined
      ) {
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
          'This output requires a writable-capable adapter and does not support transcoding',
        );
      }
      const acquire = () => {
        if (writer) return;
        try {
          writer = writable.getWriter();
        } catch (cause) {
          throw new HlsDownloaderError(
            HlsDownloaderErrorCode.OUTPUT_WRITE_FAILED,
            'Cannot acquire output writer',
            { cause },
          );
        }
        // Observe asynchronous sink failures even while waiting for a network request.
        void writer.closed.catch((cause) => {
          if (!controller.signal.aborted)
            controller.abort(
              new HlsDownloaderError(
                HlsDownloaderErrorCode.OUTPUT_WRITE_FAILED,
                'Writable output failed',
                { cause },
              ),
            );
        });
      };
      if (!options.timeline) acquire();
      await wait(this.init());
      const result = await this.#adapter.downloadToWritable(
        injectContext({ ...options, signal: controller.signal }, context),
        (bytes) => {
          acquire();
          return output(() => writer!.write(bytes));
        },
      );
      acquire();
      await output(() => writer!.close());
      context.emit?.(HlsDownloaderEvent.READY_FOR_DOWNLOAD);
      context.progress?.finish();
      return { ...result, operationId };
    } catch (cause) {
      const error = normalizeHlsError(cause, HlsDownloaderErrorCode.TRANSMUX_FAILED, {
        adapter: this.#adapter.name,
        url: options.url,
      });
      controller.abort(error);
      // A user sink may never settle its in-flight write. Do not make cancellation
      // depend on that sink; observe abort rejection without delaying cleanup.
      if (writer) void writer.abort(error).catch(() => {});
      context.progress?.finish(error);
      context.emit?.(HlsDownloaderEvent.ERROR, { error });
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      writer?.releaseLock();
    }
  }

  downloadMultiTrack<O extends HlsDownloaderConfigFactory<T>['recordingOutput']>(
    options: HlsMultiTrackOptions<O> & HlsDownloaderConfigFactory<T>['requestOptions'],
  ): Promise<HlsMultiTrackResult<O>> {
    return this.#startMultiTrack(options, true).result;
  }

  startMultiTrackRecording<O extends HlsDownloaderConfigFactory<T>['recordingOutput']>(
    options: HlsMultiTrackOptions<O> & HlsDownloaderConfigFactory<T>['requestOptions'],
  ): HlsMultiTrackSession<O> {
    return this.#startMultiTrack(options, false);
  }

  #startMultiTrack<O extends HlsDownloaderConfigFactory<T>['recordingOutput']>(
    options: HlsMultiTrackOptions<O> & HlsDownloaderConfigFactory<T>['requestOptions'],
    finite: boolean,
  ): HlsMultiTrackSession<O> {
    const snapshot = this.#snapshotRequestOptions({
      ...this.#globalOptions?.download,
      ...options,
      output: { ...options.output },
      primaryAudio: options.primaryAudio && { ...options.primaryAudio },
      audioTracks: options.audioTracks && structuredClone(options.audioTracks),
      subtitleTracks: options.subtitleTracks?.map((t) => ({
        ...t,
        selector: { ...t.selector },
        metadata: t.metadata && { ...t.metadata },
        sidecar: t.sidecar && { ...t.sidecar },
      })),
      limits: options.limits && structuredClone(options.limits),
      durationLimit: options.durationLimit && { ...options.durationLimit },
    });
    // The lifecycle owns only output/state fields. The driver owns the distinct
    // multi-track options, report and arbitrary input IDs; no legacy engine runs.
    const context = this.#snapshotContext();
    const session = createRecording(
      snapshot as unknown as HlsRecordingOptions<O>,
      async (request, host, progress) => {
        if (
          !this.#adapter.runMultiTrack ||
          !this.capabilities.multiTrack?.outputs.includes(request.output.type)
        )
          throw new HlsDownloaderError(
            HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
            'Multi-track output unavailable',
          );
        await awaitRecordingInit(this.init(), request.signal!);
        return this.#adapter.runMultiTrack(
          injectContext(
            request as unknown as HlsMultiTrackOptions,
            this.#createOperationContext(request.operationId!, progress, context),
          ),
          host as HlsMultiTrackHost,
          finite,
        );
      },
      this.#adapter.name,
    );
    const result = session.result.catch((error: unknown) => {
      const e = normalizeHlsError(error, HlsDownloaderErrorCode.MULTITRACK_FAILED);
      throw new HlsDownloaderError(
        e.code === HlsDownloaderErrorCode.RECORDING_FAILED
          ? HlsDownloaderErrorCode.MULTITRACK_FAILED
          : e.code,
        e.message,
        {
          ...e,
          completedMultiTrackOutputs: e.completedRecordingOutputs,
          multiTrackHistoryTruncated: e.recordingHistoryTruncated,
        },
      );
    });
    return {
      ...session,
      get state() {
        return session.state;
      },
      result,
    } as unknown as HlsMultiTrackSession<O>;
  }

  startRecording<O extends HlsDownloaderConfigFactory<T>['recordingOutput']>(
    options: HlsRecordingOptions<O> & HlsDownloaderConfigFactory<T>['requestOptions'],
  ): HlsRecordingSession<O> {
    const globals = this.#globalOptions?.download;
    const snapshot = this.#snapshotRequestOptions({
      ...globals,
      ...options,
      output: { ...options.output },
      limits: options.limits && structuredClone(options.limits),
      durationLimit: options.durationLimit && { ...options.durationLimit },
    });
    const context = this.#snapshotContext();
    return createRecording(
      snapshot,
      async (request, host, progress) => {
        if (
          !this.#adapter.runRecording ||
          !this.capabilities.recording?.outputs.includes(request.output.type)
        )
          throw new HlsDownloaderError(
            HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
            'Recording output unavailable',
          );
        await awaitRecordingInit(this.init(), request.signal!);
        return this.#adapter.runRecording(
          injectContext(
            request,
            this.#createOperationContext(request.operationId!, progress, context),
          ),
          host,
        );
      },
      this.#adapter.name,
    );
  }
  async downloadOutputs(
    options: HlsDownloaderOutputsOptions &
      Partial<HlsDownloaderConfigFactory<T>['additionalOptions']> &
      HlsDownloaderConfigFactory<T>['requestOptions'],
  ): Promise<HlsOutputsResult<HlsDownloaderConfigFactory<T>['downloadResult']>> {
    options = this.#snapshotRequestOptions(options);
    const operationId = options.operationId ?? globalThis.crypto.randomUUID();
    const context = this.#createOperationContext(operationId, createProgress(operationId, options));
    try {
      if (!this.#adapter.downloadOutputs || !this.capabilities.timeline)
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
          'Multiple outputs unavailable',
        );
      await this.init();
      const result = await this.#adapter.downloadOutputs(
        injectContext({ ...options, operationId }, context),
      );
      context.progress?.finish();
      return { ...result, operationId } as HlsOutputsResult<
        HlsDownloaderConfigFactory<T>['downloadResult']
      >;
    } catch (cause) {
      const error = normalizeHlsError(cause, HlsDownloaderErrorCode.TIMELINE_FAILED, {
        adapter: this.#adapter.name,
        url: options.url,
      });
      context.progress?.finish(error);
      context.emit?.(HlsDownloaderEvent.ERROR, { error });
      throw error;
    }
  }
  async downloadToWritables(
    options: HlsDownloaderOutputsOptions & HlsDownloaderConfigFactory<T>['requestOptions'],
    outputFactory: HlsOutputFactory,
  ): Promise<
    HlsDownloaderStreamResult & {
      report: import('@hls-downloader/shared').HlsEngineReport;
    }
  > {
    options = this.#snapshotRequestOptions(options);
    const operationId = options.operationId ?? globalThis.crypto.randomUUID();
    const context = this.#createOperationContext(operationId, createProgress(operationId, options));
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    const manager = createOutputManager(outputFactory, controller.signal, () => controller.abort());
    try {
      if (!this.#adapter.downloadToWritables || !this.capabilities.timeline)
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
          'Multiple writable outputs unavailable',
        );
      await this.init();
      const result = await this.#adapter.downloadToWritables(
        injectContext({ ...options, operationId, signal: controller.signal }, context),
        manager.write,
        manager.control,
      );
      if (controller.signal.aborted)
        throw new HlsDownloaderError(HlsDownloaderErrorCode.ABORTED, 'Operation aborted');
      context.emit?.(HlsDownloaderEvent.READY_FOR_DOWNLOAD);
      context.progress?.finish();
      return { ...result, operationId };
    } catch (cause) {
      const error = manager.error(cause);
      controller.abort();
      context.progress?.finish(error);
      context.emit?.(HlsDownloaderEvent.ERROR, { error });
      throw error;
    } finally {
      manager.dispose();
      options.signal?.removeEventListener('abort', abort);
    }
  }
  async downloadSubtitleOutputs(
    options: HlsDownloaderSubtitleOutputsOptions & HlsDownloaderConfigFactory<T>['requestOptions'],
  ): Promise<{ operationId: string; outputs: HlsSidecar[]; totalSegments: number }> {
    options = this.#snapshotRequestOptions(options);
    const operationId = options.operationId ?? globalThis.crypto.randomUUID();
    const context = this.#createOperationContext(operationId);
    try {
      if (!this.#adapter.downloadSubtitleOutputs)
        throw new HlsDownloaderError(
          HlsDownloaderErrorCode.UNSUPPORTED_OUTPUT,
          'Timeline subtitles unavailable',
        );
      await this.init();
      const result = await this.#adapter.downloadSubtitleOutputs(
        injectContext({ ...options, operationId }, context),
      );
      context.emit?.(HlsDownloaderEvent.READY_FOR_DOWNLOAD);
      return { ...result, operationId };
    } catch (cause) {
      const error = normalizeHlsError(cause, HlsDownloaderErrorCode.SUBTITLE_INVALID, {
        adapter: this.#adapter.name,
        url: options.url,
      });
      context.emit?.(HlsDownloaderEvent.ERROR, { error });
      throw error;
    }
  }
  /** 清空 adapter 内部的 parseHls / poster 缓存。adapter 未实现时为 no-op。 */
  clearCache(): void {
    this.#adapter.clearCache?.(this.#context.cacheOwner!);
  }
}

export default HlsDownloader;
