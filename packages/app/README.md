# Web / Bun 应用

Web 和 Bun 均可在下载前探测媒体。预检与下载各自发起请求，探测不创建下载任务或输出文件，也不计入后续下载进度。

## Web

### 媒体探测

每次打开下载确认窗口，应用会自动提取一次封面，并自动探测一次媒体。探测沿用请求头和当时的选轨，展示清单声明和起始样本的实测容器、编码、视频尺寸、音频采样率及声道数。

修改任何下载选项都不会重新读取分片。画质、音轨、保存方式等设置变更后，窗口保留上次结果。点击「重新探测」可按当前设置再次检查。遇到需要密钥的媒体时，可选择「允许本次读取密钥并重试」。

可以随时取消探测。探测结果只用于辅助判断，不阻止后续下载，也不能保证全片、字幕、裁剪、转码或播放成功。预估输入大小按媒体字节范围或清单带宽计算，实际输出大小可能不同。

### 下载进度

普通下载、转码、大文件直存、时间轴及多轨下载均显示当前速度、已下载量与预估总大小，以及下载进度。速度和进度按引擎有序消费的媒体字节计算。总大小未知时，进度条保持不定状态，不显示百分比。封装、转码和写入完成后才会显示「待保存」或「已保存」。

### 时间轴下载

解析链接后，在确认窗口选择「时间轴下载」。

- 起止时间填写非负秒数，最多 9 位小数，范围为 `[start,end)`；同时留空表示整个媒体。实际范围会扩展到可解码边界，结果列表展示请求和实际范围，并可保存完整 JSON 报告。
- 缺口默认保留，可选择压缩；配置变化默认失败，可选择拆分独立文件。普通下载产生 MP4 Blob，每个输出单独保存。大文件直存输出 fMP4，拆分时先选择文件夹，再按 `basename.001.mp4`、`basename.002.mp4` 写入。
- 高级 JSON 只接受 `epochAnchors`、`limits`、`tailDuration`，直接遵循本库契约。例如 `{"limits":{"samples":500000,"resources":2000}}`。时间使用 `{"ticks":"90000","timescale":90000}`；锚点指定 `inputId`、`epoch`、`source`、`presentation`。
- 可选择当前质量对应的 WebVTT 字幕组；章节每行填写 `0.2 --> 30 | 标题`。完成媒体后依据同一报告导出各输出的 WebVTT，独立保存。字幕同步证据不足或导出失败时，媒体仍可保存。
- 第二输出失败或取消后，已关闭的文件保留并继续显示；未完成的新建文件清理，已有目标文件由浏览器 writable 的 abort 保持原内容。移除任务释放应用持有的 Blob URL，不删除已保存文件。

浏览器须在安全上下文支持 File System Access API 才能直存；拆分直存另需目录选择器。扫描会增加首写延迟；规划预算不是内存上限，普通下载仍保留完整媒体于内存。时间轴下载不支持转码或当前「直接播放」路径：合流 fMP4 不能承诺直接追加到单个 MSE SourceBuffer。

## Bun HTTP API

### 预检

`POST /inspect` 直接返回 `{ successful, data, msg }`，其中 `data` 为 `HlsInspection`。仅传 `url` 时只读取清单。下例同时检查首批音视频样本及流式输出兼容性。

```json
{
  "url": "https://example.test/master.m3u8",
  "audio": { "language": "en" },
  "probe": "minimal",
  "probeLimits": { "maxResourceReads": 4, "maxTotalBytes": 8388608 },
  "output": "writable",
  "timeoutMs": 10000
}
```

- 支持 `headers`、`variant` 和 `audio`，也可用 `audioTracks` 和 `embeddedAudio` 选择多轨。输出可选 `file-mp4`、`file-fmp4` 或 `writable`，还可指定 `playbackTarget`、`resume`。探测默认不取钥，显式传入 `allowKeyResolution: true` 可使用内置 HTTP 密钥解析。
- `data.probe.status` 可为 `complete`、`partial` 或 `unsupported`。查看各输入的 `stopReason` 和 `tracks` 了解原因及已验证的轨道。证据不足时 `data.plan.capability` 为 `null`。逻辑读取量见 `probe.usage`，实际请求统计见 `transport`。
- 宿主预算上限为 32 次请求、64 MiB 响应体和 30 秒，分别用 `maxRequests`、`maxReceivedBytes`、`timeoutMs` 调低。`probeLimits` 也可调低 SDK 默认预算。断开连接会取消探测。超时返回 408，参数无效或资源处理失败返回 422。执行错误可查看 `errorCode`、`reason` 和可选的 `probeFailure`。

### 下载任务

`POST /download` 新增可选 `timeline`，接受本库的范围、gap、锚点、预算、尾帧和 `changePolicy`。例如：

```json
{
  "url": "https://example.test/master.m3u8",
  "filename": "movie",
  "timeline": {
    "range": {
      "start": { "ticks": "200", "timescale": 1000 },
      "end": { "ticks": "4200", "timescale": 1000 }
    },
    "gapPolicy": "preserve",
    "changePolicy": "split"
  }
}
```

保留原 `variant`、`audio`、`headers` 和任务操作。时间轴与转码组合、`stream: true` 与 `changePolicy: "split"` 在创建任务前返回 422；单输出 stream 可使用时间轴且固定 fail。有限文件下载使用任务唯一 basename，完成后移动至 TaskManager 的 `outputDirectory`，响应不暴露磁盘路径。

| 接口                              | 行为                                                                                                                              |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `GET /downloads/:id`              | 原任务字段，加 `timeline`、`timelineMap`、有序 `outputs: [{index,filename}]`、`errorCode`、取消时的 `settling`                    |
| `GET /downloads/:id/report`       | 取得成功完成的时间轴报告；未完成或无报告为 409，到期为 410                                                                        |
| `GET /downloads/:id/files/:index` | 下载指定已完成文件，index 是报告中的字符串；即使后续失败或取消仍可访问；不存在为 404，到期为 410                                  |
| `GET /downloads/:id/file`         | 原单文件入口；多个输出时为 409，提示选择输出                                                                                      |
| `POST /downloads/:id/subtitles`   | 使用任务保存的源 URL、选择和请求头，接收 `{subtitle:{groupId,name},track?,filename?}`，返回 `{operationId,totalSegments,outputs}` |
| `POST /downloads/:id/chapters`    | 接收 `{chapters:[{range,title,id?}],track?,filename?}`，返回 WebVTT sidecar 列表                                                  |

字幕和章节接口要求成功完成的同一任务报告，`track` 可指定 `{inputId,trackId}`；导出失败为 422，不改变媒体任务状态。旧 `POST /subtitles` 返回形状不变。SSE 的取消事件在 `settling: true` 时继续等待，在收尾完成后发送含已完成输出的最终事件。输出 TTL 从收尾完成开始，统一过期和清理。

## 解密与边界

两个应用在正式下载时通过清单自动使用 identity HTTP key provider，无需时间轴配置。继续传递已有请求头，支持 TS SAMPLE-AES（AVC/AAC-LC）及 fMP4 cbcs/cenc（AVC/HEVC/AAC-LC），以及一条关联外置音轨。非 identity 的自定义 key resolver 仍由本库调用方接入，应用没有新增密钥输入控件。CBC/CTR 无认证，不能保证识别全部错误密钥。

## 验证

```sh
pnpm test:app-bun
pnpm test:unit
pnpm --filter @hls-downloader/app-web run build
node test/browser/app-web-smoke.ts
```

Web 冒烟测试使用 Playwright Chromium，也可通过 `HLS_TEST_CHROMIUM_PATH` 指定本机 Chrome。覆盖自动提取封面、自动探测、普通和多轨下载、密钥授权、进度估算、取消及移动端布局。直存测试通过模拟文件选择器延迟关闭写入流，检查保存完成的显示时机。

Bun 测试使用真实 native 与独立加密 fixture，媒体验收需 FFmpeg / FFprobe，覆盖范围、拆分、自动 sample 解密、字幕/章节、规划预算、第二输出失败、取消及迟到 Promise。
