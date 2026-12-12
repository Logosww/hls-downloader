import { useEffect, useEffectEvent, useState } from 'react';
import { useWatch, type UseFormReturn } from 'react-hook-form';
import { AudioLinesIcon, ClapperboardIcon, Loader2Icon, ScanSearchIcon } from 'lucide-react';
import {
  HlsDownloaderError,
  type HlsInspection,
  type HlsProbeStopReason,
  type HlsProbeTrack,
} from '@hls-downloader/shared';
import { Button } from '@/components/ui/button';
import { formatBytes, formatDuration } from '@/lib/media-stats';
import type { ConfirmFormValues } from './confirm-modal';

export type InspectSelection = (
  values: ConfirmFormValues,
  signal: AbortSignal,
  allowKeyResolution: boolean,
) => Promise<HlsInspection>;
type Props = { form: UseFormReturn<ConfirmFormValues>; inspect: InspectSelection };

const reasons: Record<HlsProbeStopReason, string> = {
  evidence_ready: '已确认',
  segment_limit: '已达分片探测上限',
  descriptor_limit: '已达清单扫描上限',
  read_limit: '已达资源读取上限',
  byte_limit: '已达探测字节上限',
  snapshot_exhausted: '当前清单缺少可验证的样本',
  key_required: '需要授权读取密钥',
  epoch_boundary: '遇到时间轴断点',
  configuration_changed: '媒体配置发生变化',
  unsupported_playlist: '暂不支持该清单',
  unsupported_encryption: '暂不支持该加密方式',
  unsupported_media: '暂不支持该媒体格式',
};

function describeTrack(track: HlsProbeTrack) {
  const codec = track.codec?.toUpperCase() ?? '编码未知';
  const details =
    track.kind === 'video'
      ? [track.width && track.height ? `${track.width} × ${track.height}` : null]
      : [
          track.sampleRate && `${track.sampleRate / 1000} kHz`,
          track.channelCount && `${track.channelCount} 声道`,
        ];
  return [codec, ...details, !track.sampleObserved && '未验证样本'].filter(Boolean).join(' · ');
}

function ProbeResult({
  result,
  showCapability,
}: {
  result: HlsInspection;
  showCapability: boolean;
}) {
  const { probe, inputs, plan, transport, estimatedTotalBytes, estimateBasis } = result;
  if (!probe) return null;
  const primary = inputs[0];
  const open = inputs.some((i) => !i.endList);
  const declared = result.masters.at(-1);
  const codecs = declared?.variants[declared.selectedIndex]?.codecs;
  const output = plan.output === 'blob' ? '普通 MP4' : '分片 MP4';
  return (
    <div className="grid gap-2 text-xs leading-5">
      <div className="flex flex-wrap gap-x-3 text-muted-foreground tabular-nums">
        <span>
          {primary.mode.toUpperCase()} · {formatDuration(primary.durationSeconds)} ·{' '}
          {primary.segmentCount} 个分片
        </span>
        {estimatedTotalBytes && (
          <span>
            预计输入 {formatBytes(estimatedTotalBytes)}（按
            {estimateBasis === 'media-byte-ranges' ? '字节范围' : '带宽'}）
          </span>
        )}
      </div>
      {codecs && <p className="break-all text-muted-foreground">清单声明 {codecs}</p>}
      {probe.inputs.map((input, index) => {
        const methods = inputs[index]?.encryptionMethods ?? [];
        return (
          <div key={input.inputId} className="grid gap-1 border-t pt-2">
            <div className="flex flex-wrap items-center gap-2 font-medium">
              {input.role === 'primary' ? '主媒体' : `外部音频 · ${input.inputId}`}
              {input.container && (
                <span className="rounded bg-accent px-1.5 text-accent-foreground">
                  {input.container.toUpperCase()}
                </span>
              )}
              {methods.length > 0 && <span>{methods.join(' / ')}</span>}
              {input.status !== 'complete' && (
                <span className="text-muted-foreground">{reasons[input.stopReason]}</span>
              )}
            </div>
            {input.tracks
              .filter((track) => track.selected)
              .map((track) => {
                const Icon = track.kind === 'video' ? ClapperboardIcon : AudioLinesIcon;
                return (
                  <div key={track.id} className="flex items-center gap-2 tabular-nums">
                    <Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    {describeTrack(track)}
                  </div>
                );
              })}
          </div>
        );
      })}
      {open ? (
        <p>清单仍在更新，本应用的下载需要所有选中媒体均已结束。</p>
      ) : (
        showCapability &&
        plan.capability && (
          <p>
            {plan.capability.supported
              ? `已探测的音视频可转封装为${output}`
              : `${output} 暂不支持当前组合（${plan.capability.rejections.map((r) => r.dimension).join('、')}）`}
          </p>
        )
      )}
      <p className="text-muted-foreground">
        取样{' '}
        {formatBytes((BigInt(probe.usage.mediaBytes) + BigInt(probe.usage.mapBytes)).toString())} ·{' '}
        {transport.requestCount} 次请求 · 接收 {formatBytes(transport.receivedBytes)}
      </p>
      <p className="text-muted-foreground">仅检查起始样本，不验证全片、字幕、裁剪或转码。</p>
    </div>
  );
}

function message(error: unknown) {
  if (!(error instanceof HlsDownloaderError)) return '请检查所选轨道及下载设置后重试';
  if (error.code === 'RESOURCE_LIMIT_EXCEEDED')
    return error.reason === 'timeoutMs' ? '探测超时，请稍后重试' : '探测超出资源预算';
  if (error.code.startsWith('KEY_')) return '无法获取有效密钥，请检查请求头或访问权限';
  if (error.code === 'MEDIA_INVALID' || error.code === 'DECRYPT_FAILED')
    return '媒体样本损坏或无法解密';
  return '探测失败，请检查链接、请求头和跨域权限';
}

// These settings affect the meaning of a result, never the lifetime of a request.
const probeFields = [
  'quality',
  'trackMode',
  'embeddedAudio',
  'audioTracks',
  'defaultAudio',
  'outputMode',
  'timelineMode',
  'changePolicy',
  'memoryLimitMiB',
] as const;

export function MediaProbe({ form, inspect }: Props) {
  const selection = useWatch({ control: form.control, name: probeFields });
  const [inspection, setInspection] = useState<{
    result: HlsInspection;
    selection: string;
  }>();
  const changed = !!inspection && inspection.selection !== JSON.stringify(selection);
  const result = inspection?.result;
  const [error, setError] = useState<string>();
  const [request, setRequest] = useState<{ allowKeys: boolean } | null>({ allowKeys: false });
  const loading = !!request && !result && !error;
  const run = useEffectEvent(async (signal: AbortSignal, allowKeys: boolean) => {
    try {
      const values = form.getValues();
      const snapshot = JSON.stringify(probeFields.map((field) => values[field]));
      const report = await inspect(values, signal, allowKeys);
      if (!signal.aborted) setInspection({ result: report, selection: snapshot });
    } catch (e) {
      if (!signal.aborted) setError(message(e));
    }
  });
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    // Defer once so a development Strict Mode remount can cancel before any I/O.
    const timer = setTimeout(() => void run(controller.signal, request.allowKeys), 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request]);

  const retry = (allowKeys = false) => {
    setInspection(undefined);
    setError(undefined);
    setRequest({ allowKeys });
  };
  const status = result?.probe?.status;
  const needsKey = !changed && result?.probe?.inputs.some((i) => i.stopReason === 'key_required');
  return (
    <section aria-label="媒体探测" className="grid min-w-0 gap-3 rounded-xl border bg-muted/30 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-sm font-medium" role="status">
            <ScanSearchIcon className="size-4 text-primary" aria-hidden="true" />
            媒体探测
            {loading && <span className="text-xs text-muted-foreground">正在读取样本…</span>}
            {changed && <span className="text-xs text-muted-foreground">上次结果</span>}
            {!changed && status && (
              <span className="text-xs text-muted-foreground">
                {{ complete: '已确认', partial: '证据不足', unsupported: '暂不支持' }[status]}
              </span>
            )}
          </div>
          {!loading && !result && !error && (
            <p className="mt-1 text-xs text-muted-foreground">
              读取少量分片，确认编码与输出兼容性。
            </p>
          )}
        </div>
        <Button
          type="button"
          className="shrink-0"
          size="sm"
          intent="outline"
          onPress={() => (loading ? setRequest(null) : retry())}
        >
          {loading && <Loader2Icon className="animate-spin" />}
          {loading ? '取消探测' : result || error ? '重新探测' : '探测媒体'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {changed && (
        <p className="text-xs text-muted-foreground">
          设置已更改。点击「重新探测」可检查当前设置。
        </p>
      )}
      {result && <ProbeResult result={result} showCapability={!changed} />}
      {needsKey && (
        <Button size="sm" type="button" intent="secondary" onPress={() => retry(true)}>
          允许本次读取密钥并重试
        </Button>
      )}
    </section>
  );
}
