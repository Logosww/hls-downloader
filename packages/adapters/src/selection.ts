import {
  HlsDownloaderError,
  HlsDownloaderErrorCode as Code,
  selectBestVariant,
  type HlsDownloaderAdapterInternal,
  type HlsMediaPlaylist,
  type HlsMultiTrackOptions,
  type HlsTrackMetadata,
  type Rendition,
  type HlsInspection,
} from '@hls-downloader/shared';
import { parseManifest, selectAudio, type RequestOptions } from './renditions';
import { readBoundedResource, type RequestBudget } from './bounded';
import { assertActive, cancellable } from './browser/request';

export type Snapshot = { url: string; text: string; metadata: HlsMediaPlaylist };
export function declaredMediaBytes(snapshots: [string, Snapshot][]): bigint | undefined {
  let total = 0n;
  for (const [, { metadata }] of snapshots) {
    for (const segment of metadata.segments) {
      if (segment.gap) continue;
      if (!segment.range) return;
      total += BigInt(segment.range.length);
    }
  }
  return total;
}
export type PreparedInputs = {
  snapshots: [string, Snapshot][];
  subtitleSnapshots: [string, Snapshot][];
  audioSelections: { id: string; url: string; metadata: HlsTrackMetadata }[];
  subtitleSelections: {
    id: string;
    url: string;
    timelineInputId: string;
    metadata: HlsTrackMetadata;
  }[];
  vod: boolean;
  primary: Snapshot;
};

/** Shared manifest checks. Codec and replay validation belong to the engine. */
export function portableRejection(
  { snapshots }: PreparedInputs,
  decryption: RequestOptions['decryption'],
  embeddedAudio: 'keep' | 'exclude',
): string | undefined {
  if (snapshots.length > 2 || (snapshots.length === 2 && embeddedAudio !== 'exclude'))
    return 'TrackSelection';
  if (decryption?.experimentalGcm) return 'UnsupportedEncryption';
  for (const [, { metadata }] of snapshots) {
    if (!metadata.endList || metadata.playlistType === 'Event' || metadata.iframeOnly)
      return 'FiniteVodRequired';
    for (const s of metadata.segments) {
      if (s.gap || s.range || s.map?.range) return 'WholeResourcesRequired';
      for (const key of [...s.keys, ...(s.map?.keys ?? [])]) {
        if (key.method !== 'AES-128') return 'UnsupportedEncryption';
        if (!decryption?.keyResolver) return 'StableKeyVersionRequired';
      }
    }
  }
}

/** Use the same master path, rendition policy and final response locations for probes and downloads. */
export function selectionReader(
  adapter: HlsDownloaderAdapterInternal,
  options: Pick<
    RequestOptions,
    'url' | 'headers' | 'maxRetry' | 'browserRequest' | 'variant' | 'decryption' | '__rejectAudio'
  > &
    Pick<
      HlsMultiTrackOptions,
      'audioTracks' | 'subtitleTracks' | 'primaryAudio' | 'embeddedAudio' | 'limits'
    >,
  signal: AbortSignal,
  finite: boolean,
  automaticAudio: boolean,
  budget?: RequestBudget,
  masters?: HlsInspection['masters'],
): {
  fetchSnapshot(url: string, signal: AbortSignal): Promise<Snapshot>;
  prepare(): Promise<PreparedInputs>;
} {
  const read = async (url: string, signal: AbortSignal) => {
    const resource = await readBoundedResource(
      { url },
      options.decryption?.limits?.manifestBytes ?? 4 * 1024 * 1024,
      options.headers,
      options.maxRetry ?? adapter.segmentRetryAttempts,
      signal,
      Code.MANIFEST_FETCH_FAILED,
      options.browserRequest,
      undefined,
      budget,
    );
    return { url: resource.url, text: new TextDecoder().decode(resource.bytes) };
  };
  const fetchSnapshot = async (url: string, signal: AbortSignal): Promise<Snapshot> => {
    const resource = await read(url, signal);
    return {
      ...resource,
      metadata: await cancellable(adapter.parseMediaPlaylist!(resource.text, resource.url), signal),
    };
  };
  const prepare = async (): Promise<PreparedInputs> => {
    let url = options.url;
    const audioSelections: { id: string; url: string; metadata: HlsTrackMetadata }[] = [];
    const subtitleSelections: {
      id: string;
      url: string;
      timelineInputId: string;
      metadata: HlsTrackMetadata;
    }[] = [];
    let primary!: Snapshot;
    const visited = new Set<string>();
    for (let depth = 0; depth <= 8; depth++) {
      assertActive(signal);
      if (visited.has(url))
        throw new HlsDownloaderError(Code.MANIFEST_INVALID, 'Master playlist cycle');
      visited.add(url);
      const resource = await read(url, signal);
      const { text } = resource;
      if (/^\s*#EXT-X-STREAM-INF:/m.test(text)) {
        const parsed = parseManifest(text, resource.url);
        if (parsed.type !== 'playlist')
          throw new HlsDownloaderError(Code.MANIFEST_INVALID, 'Invalid master');
        const variant = selectBestVariant(parsed.data, options.variant);
        if (!variant) throw new HlsDownloaderError(Code.NO_VARIANT, 'No variant available');
        if (masters)
          masters.push({
            variants: parsed.data.map(({ uri: _uri, ...variant }) => variant),
            selectedIndex: parsed.data.indexOf(variant),
            renditions: (parsed.renditions ?? []).map(({ uri: _uri, ...rendition }) => rendition),
          });
        if (variant.videoGroup)
          throw new HlsDownloaderError(Code.UNSUPPORTED_RENDITION, 'Alternate video unavailable');
        if (!audioSelections.length && !subtitleSelections.length) {
          const renditions = parsed.renditions ?? [];
          if (automaticAudio && !options.audioTracks?.length) {
            const rendition = selectAudio(renditions, variant.audioGroup);
            if (rendition?.uri)
              audioSelections.push({
                id: 'audio',
                url: rendition.uri,
                metadata: trackMetadata(rendition),
              });
          }
          for (const selection of options.audioTracks ?? []) {
            const rendition = selectAudio(renditions, variant.audioGroup, selection.selector);
            if (!rendition?.uri)
              throw new HlsDownloaderError(
                Code.UNSUPPORTED_RENDITION,
                'Use embeddedAudio for primary audio',
              );
            audioSelections.push({
              id: selection.id,
              url: rendition.uri,
              metadata: trackMetadata(rendition, selection.metadata),
            });
          }
          for (const selection of options.subtitleTracks ?? []) {
            const rendition = renditions.find(
              (r) =>
                r.type === 'subtitles' &&
                r.groupId === variant.subtitlesGroup &&
                r.groupId === selection.selector.groupId &&
                r.name === selection.selector.name,
            );
            if (!rendition?.uri)
              throw new HlsDownloaderError(
                Code.RENDITION_NOT_FOUND,
                'Selected subtitle rendition unavailable',
              );
            subtitleSelections.push({
              id: selection.id,
              url: rendition.uri,
              timelineInputId: selection.timelineInputId ?? 'primary',
              metadata: trackMetadata(rendition, selection.metadata),
            });
          }
        }
        if (options.__rejectAudio && audioSelections.length)
          throw new HlsDownloaderError(
            Code.UNSUPPORTED_OUTPUT,
            'Audio selection cannot be transcoded',
          );
        url = variant.uri;
        continue;
      }
      if (/^#EXT-X-MEDIA:/m.test(text) && !/^#EXTINF:/m.test(text))
        throw new HlsDownloaderError(Code.NO_VARIANT, 'No variant available');
      primary = {
        url: resource.url,
        text,
        metadata: await cancellable(adapter.parseMediaPlaylist!(text, resource.url), signal),
      };
      break;
    }
    if (!primary) throw new HlsDownloaderError(Code.MANIFEST_INVALID, 'Master recursion limit');
    if ((options.audioTracks?.length || options.subtitleTracks?.length) && visited.size === 1)
      throw new HlsDownloaderError(Code.RENDITION_NOT_FOUND, 'Track selection requires a master');
    const selected = [...audioSelections, ...subtitleSelections];
    if (
      new Set(selected.map((t) => t.url)).size !== selected.length ||
      selected.some((t) => t.url === primary.url)
    )
      throw new HlsDownloaderError(Code.UNSUPPORTED_RENDITION, 'Duplicate selected resource');
    for (const list of [
      [
        ...(options.embeddedAudio === 'keep' ? [options.primaryAudio ?? {}] : []),
        ...audioSelections.map((t) => t.metadata),
      ],
      subtitleSelections.map((t) => t.metadata),
    ])
      if (list.filter((t) => t.default).length > 1)
        throw new HlsDownloaderError(Code.UNSUPPORTED_RENDITION, 'Multiple default tracks');
    const snapshots: [string, Snapshot][] = [['primary', primary]];
    for (const audio of audioSelections)
      snapshots.push([audio.id, await fetchSnapshot(audio.url, signal)]);
    const subtitleSnapshots: [string, Snapshot][] = [];
    for (const subtitle of subtitleSelections)
      subtitleSnapshots.push([subtitle.id, await fetchSnapshot(subtitle.url, signal)]);

    const manifestBytes = [...snapshots, ...subtitleSnapshots].reduce(
      (sum, [, s]) => sum + new TextEncoder().encode(s.text).length,
      0,
    );
    if (manifestBytes > (options.limits?.queuedMetadataBytes ?? 4 * 1024 * 1024))
      throw new HlsDownloaderError(
        Code.RESOURCE_LIMIT_EXCEEDED,
        'Selected manifests exceed aggregate metadata budget',
      );
    if (finite && [...snapshots, ...subtitleSnapshots].some(([, s]) => !s.metadata.endList))
      throw new HlsDownloaderError(
        Code.UNSUPPORTED_RENDITION,
        'Multi-track download requires ENDLIST on every selected input',
      );
    const vod =
      finite ||
      [...snapshots, ...subtitleSnapshots].every(
        ([, s]) => s.metadata.endList && s.metadata.playlistType !== 'Event',
      );
    return { snapshots, subtitleSnapshots, audioSelections, subtitleSelections, vod, primary };
  };

  return { fetchSnapshot, prepare };
}
function trackMetadata(r: Rendition, override?: HlsTrackMetadata): HlsTrackMetadata {
  return { language: r.language ?? 'und', name: r.name, default: r.default, ...override };
}
export function validateSelection(
  options: Pick<
    HlsMultiTrackOptions,
    'audio' | 'embeddedAudio' | 'audioTracks' | 'subtitleTracks' | 'timeline' | 'playbackTarget'
  >,
): void {
  if (!['keep', 'exclude'].includes(options.embeddedAudio) || options.audio !== undefined)
    throw new HlsDownloaderError(
      Code.UNSUPPORTED_RENDITION,
      'Choose embeddedAudio explicitly; audio is not a multi-track option',
    );
  const audio = options.audioTracks ?? [],
    subtitles = options.subtitleTracks ?? [];
  if (
    !Array.isArray(audio) ||
    !Array.isArray(subtitles) ||
    audio.length > 31 ||
    subtitles.length > 32
  )
    throw new HlsDownloaderError(Code.RESOURCE_LIMIT_EXCEEDED, 'Multi-track input limit exceeded');
  const ids = new Set(['primary']);
  for (const t of [...audio, ...subtitles]) {
    if (typeof t.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(t.id) || ids.has(t.id))
      throw new HlsDownloaderError(
        Code.UNSUPPORTED_RENDITION,
        'Track IDs must be unique and nonempty',
      );
    ids.add(t.id);
    if (
      !t.selector ||
      !('language' in t.selector
        ? typeof t.selector.language === 'string' && t.selector.language.length
        : typeof t.selector.groupId === 'string' && typeof t.selector.name === 'string')
    )
      throw new HlsDownloaderError(Code.UNSUPPORTED_RENDITION, 'Invalid track selector');
  }
  const mediaIds = new Set(['primary', ...audio.map((t) => t.id)]);
  if (
    subtitles.some((t) => !mediaIds.has(t.timelineInputId ?? 'primary')) ||
    options.timeline?.anchors?.some((a) => !mediaIds.has(a.inputId))
  )
    throw new HlsDownloaderError(Code.SUBTITLE_INVALID, 'Unknown timeline input', {
      reason: 'MissingSubtitleMapping',
    });
  if (
    options.playbackTarget !== undefined &&
    !['container', 'direct-browser', 'avfoundation', 'vlc', 'iina', 'ffmpeg'].includes(
      options.playbackTarget,
    )
  )
    throw new HlsDownloaderError(Code.UNSUPPORTED_OUTPUT, 'Unknown playback target');
}
