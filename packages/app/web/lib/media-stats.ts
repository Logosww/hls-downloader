import type { HlsDownloadProgress } from '@hls-downloader/shared';

export function formatBytes(value: string | number): string {
  const bytes = BigInt(typeof value === 'number' ? Math.round(value) : value);
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
  let scale = BigInt(1);
  let unit = 0;
  while (unit < units.length - 1 && bytes >= scale * BigInt(1024)) {
    scale *= BigInt(1024);
    unit++;
  }
  if (!unit) return `${bytes} B`;
  const tenths = (bytes * BigInt(10) + scale / BigInt(2)) / scale;
  return `${tenths / BigInt(10)}.${tenths % BigInt(10)} ${units[unit]}`;
}

export function formatDuration(seconds: number): string {
  const total = Math.ceil(seconds);
  const minutes = Math.floor(total / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${minutes >= 60 ? Math.floor(minutes / 60) + ':' : ''}${pad(minutes % 60)}:${pad(total % 60)}`;
}

/** Use ordered media bytes on both sides. Network retries and MAPs do not advance this ratio. */
export function downloadPercent(p?: HlsDownloadProgress): number | undefined {
  if (!p?.estimatedTotalBytes || p.phase !== 'downloading') return;
  const total = BigInt(p.estimatedTotalBytes);
  if (total > BigInt(0))
    return Math.min(99, Number((BigInt(p.downloadedBytes) * BigInt(100)) / total));
}
