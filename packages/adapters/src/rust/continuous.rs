//! Continuous bridge: bounded ordered events and independently callable controls.
use super::multitrack::{Selection, report};
use super::timeline::{OutputFuture, OutputHost};
use super::*;
use std::{
    collections::VecDeque,
    task::{Context, Poll},
};
use tokio::io::AsyncWrite;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Budgets {
    queued_descriptors: Option<usize>,
    queued_metadata_bytes: Option<usize>,
    history_entries: Option<usize>,
    samples: Option<usize>,
    sample_bytes: Option<usize>,
    probe_segments: Option<usize>,
    max_skew: Option<MediaTime>,
    input_timeout_ms: Option<u64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Anchor {
    input_id: String,
    generation: String,
    epoch: String,
    source: MediaTime,
    presentation: MediaTime,
}
#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case", deny_unknown_fields)]
enum AacPolicy {
    Strict,
    RepairOverlaps {
        #[serde(rename = "maxShiftMs")]
        max_shift_ms: Option<u64>,
    },
}
impl AacPolicy {
    fn engine(&self) -> std::result::Result<AacTimestampPolicy, Value> {
        match self {
            Self::Strict => Ok(AacTimestampPolicy::Strict),
            Self::RepairOverlaps { max_shift_ms } => {
                let ms = max_shift_ms.unwrap_or(50);
                if ms == 0 || ms > u64::MAX / 1_000_000 {
                    return Err(invalid());
                }
                Ok(AacTimestampPolicy::RepairOverlaps {
                    max_shift: std::time::Duration::from_millis(ms),
                })
            }
        }
    }
}
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Timeline {
    aac_timestamp_policy: Option<AacPolicy>,
    range: Option<PresentationRange>,
    gap_policy: Option<String>,
    change_policy: Option<String>,
    tail_duration: Option<MediaTime>,
    #[serde(default)]
    anchors: Vec<Anchor>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    bridge_version: u32,
    #[serde(flatten)]
    keyed: super::Request,
    recording: Options,
    multitrack: Option<Selection>,
    #[cfg(target_arch = "wasm32")]
    #[serde(default)]
    portable_inputs: Vec<(String, Snapshot)>,
    #[cfg(not(target_arch = "wasm32"))]
    recovery: Option<super::recovery::Config>,
    #[cfg(not(target_arch = "wasm32"))]
    #[serde(default)]
    recovery_snapshots: Vec<Value>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Options {
    vod: bool,
    download_concurrency: Option<u32>,
    download_buffer_bytes: Option<u64>,
    output_type: String,
    format: String,
    #[cfg(not(target_arch = "wasm32"))]
    finalization_strategy: Option<String>,
    #[cfg(not(target_arch = "wasm32"))]
    header_reserve_bytes: Option<u32>,
    max_bytes: Option<usize>,
    duration_limit: Option<MediaTime>,
    missing_segments: Option<String>,
    #[serde(default)]
    limits: Budgets,
    #[serde(default)]
    timeline: Timeline,
}
pub fn failure(e: EngineError) -> Value {
    if let Some((stage, reason)) = e.store_error() {
        let code = match reason {
            StoreError::Unsupported => "UNSUPPORTED_OUTPUT",
            StoreError::Conflict => "RESUME_CONFLICT",
            StoreError::Corruption => "RESUME_INVALID",
            StoreError::Cancelled => "ABORTED",
            _ => "RESUME_IO_FAILED",
        };
        return json!({"error":{"code":code,"phase":format!("{stage:?}"),"reason":format!("{reason:?}")}});
    }
    let code = if e.kind() == EngineErrorKind::ResumeConflict {
        "RESUME_CONFLICT"
    } else if e.kind() == EngineErrorKind::ResumeCorruption {
        "RESUME_INVALID"
    } else if e.kind() == EngineErrorKind::ReplayRequired {
        "RESUME_REPLAY_REQUIRED"
    } else if e.kind() == EngineErrorKind::AuthenticationFailed {
        "AUTHENTICATION_FAILED"
    } else if let Some(e) = e.sample_error() {
        timeline::sample_code(e)
    } else if let Some(e) = e.resource_error() {
        timeline::resource_code(e)
    } else {
        match e.kind() {
            EngineErrorKind::AuthenticationFailed => "AUTHENTICATION_FAILED",
            EngineErrorKind::ResumeConflict => "RESUME_CONFLICT",
            EngineErrorKind::ResumeCorruption => "RESUME_INVALID",
            EngineErrorKind::ReplayRequired => "RESUME_REPLAY_REQUIRED",
            EngineErrorKind::Cancelled => "ABORTED",
            EngineErrorKind::Output | EngineErrorKind::SubtitleOutput => "OUTPUT_WRITE_FAILED",
            EngineErrorKind::BudgetExceeded | EngineErrorKind::QueueLimit => {
                "RESOURCE_LIMIT_EXCEEDED"
            }
            EngineErrorKind::InputRewrite => "RESOURCE_CHANGED",
            EngineErrorKind::Media => "MEDIA_INVALID",
            EngineErrorKind::UnsupportedPlaylist => "MANIFEST_INVALID",
            EngineErrorKind::AacTimestampOverlap
            | EngineErrorKind::AacTimestampRepairLimitExceeded
            | EngineErrorKind::TimelineAmbiguous
            | EngineErrorKind::MissingRandomAccess
            | EngineErrorKind::MissingTailDuration
            | EngineErrorKind::ConfigurationChanged
            | EngineErrorKind::TimeOverflow => "TIMELINE_FAILED",
            EngineErrorKind::InvalidSubtitle | EngineErrorKind::MissingSubtitleMapping => {
                "SUBTITLE_INVALID"
            }
            EngineErrorKind::UnsupportedSubtitleProfile => "UNSUPPORTED_RENDITION",
            _ => "RECORDING_FAILED",
        }
    };
    json!({"error":{"code":code,"reason":format!("{:?}",e.kind()),"phase":"recording",
        "aacOverlap":e.aac_overlap_error(),"aacRepair":e.aac_timestamp_error().map(|d|json!({"position":d.position,"maxShiftMs":d.max_shift.as_millis() as u64})),
        "resourceKind":e.resource().map(|r|format!("{:?}",r.kind()).to_lowercase()),"scheme":e.sample_error().and_then(|s|s.scheme()),"generation":e.generation().map(|n|n.to_string()),"trackId":e.source_track_id(),"sampleIndex":e.sample_index().map(|n|n.to_string()),"inputId":e.slot().map(|s|s.input_id().as_str()),"epoch":e.slot().map(|s|s.epoch().to_string()),
        "originalSequence":e.slot().map(|s|s.sequence().to_string()),"completedRecordingOutputs":e.completed_outputs()}})
}
fn invalid() -> Value {
    error("RECORDING_FAILED", "InvalidOptions")
}
fn uint(s: &str) -> std::result::Result<u64, Value> {
    let n = s.parse::<u64>().map_err(|_| invalid())?;
    if n.to_string() != s {
        return Err(invalid());
    }
    Ok(n)
}
fn event(e: EngineEvent) -> Value {
    match e {
        EngineEvent::AacTimestampRepaired {
            slot,
            corrected_frames,
            max_shift,
        } => {
            json!({"type":"aacTimestampRepaired","slot":slot,"correctedFrames":corrected_frames.to_string(),"maxShift":max_shift})
        }
        EngineEvent::State(s) => {
            json!({"type":"state","state":format!("{s:?}").to_lowercase()})
        }
        EngineEvent::Mapping(m) => json!({"type":"mapping","mapping":m}),
        EngineEvent::Gap {
            slot,
            presentation_start,
            duration,
        } => {
            json!({"type":"gap","slot":slot,"presentationStart":presentation_start,"duration":duration})
        }
        EngineEvent::Committed { input, bytes } => {
            json!({"type":"progress","input":input,"bytesWritten":bytes.to_string()})
        }
        EngineEvent::Output(output) => json!({"type":"output","output":output}),
        _ => Value::Null,
    }
}
struct Events {
    queue: VecDeque<Value>,
    overflow: bool,
    playback_error: Option<Value>,
}
#[derive(Clone)]
struct Outputs {
    host: Arc<dyn OutputHost>,
    events: Arc<Mutex<Events>>,
    limit: usize,
    notify: Arc<tokio::sync::Notify>,
    drain_lock: Arc<tokio::sync::Mutex<()>>,
}
impl Outputs {
    async fn drain(&self) -> std::io::Result<()> {
        let _guard = self.drain_lock.lock().await;
        loop {
            let next = {
                let mut e = self.events.lock().unwrap();
                if e.overflow || e.playback_error.is_some() {
                    return Err(std::io::Error::other("recording event budget exceeded"));
                }
                e.queue.pop_front()
            };
            let Some(e) = next else { return Ok(()) };
            self.host
                .control(json!({"action":"event","event":e}).to_string())
                .await?;
        }
    }
    async fn acquire_output(&self, request: EngineOutputRequest) -> EngineResult<String> {
        self.drain()
            .await
            .map_err(|e| EngineError::output(e.into()))?;
        let output = json!({"index":request.index().to_string(),"tracks":request.tracks().iter().map(|t|json!({"codec":format!("{:?}",t.codec),"timescale":t.timescale,"duration":t.duration.to_string(),"sampleCount":t.sample_count.to_string()})).collect::<Vec<_>>()});
        self.host
            .control(json!({"action":"acquire","output":output}).to_string())
            .await
            .map_err(|e| EngineError::output(e.into()))
    }
}
struct Writer {
    output: Outputs,
    index: String,
    pending: Option<OutputFuture<usize>>,
}
impl AsyncWrite for Writer {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        if self.pending.is_none() {
            let o = self.output.clone();
            let index = self.index.clone();
            let bytes = bytes.to_vec();
            let len = bytes.len();
            self.pending = Some(Box::pin(async move {
                o.drain().await?;
                o.host.write(index, bytes).await?;
                Ok(len)
            }));
        }
        let r = self.pending.as_mut().unwrap().as_mut().poll(cx);
        if r.is_ready() {
            self.pending = None;
        }
        r
    }
    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }
    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}
impl EngineWriterProvider for Outputs {
    type Writer = Writer;
    fn acquire<'a>(
        &'a mut self,
        r: EngineOutputRequest,
    ) -> Pin<Box<dyn Future<Output = EngineResult<Writer>> + 'a>> {
        Box::pin(async move {
            let index = r.index().to_string();
            self.acquire_output(r).await?;
            Ok(Writer {
                output: self.clone(),
                index,
                pending: None,
            })
        })
    }
}
#[cfg(not(target_arch = "wasm32"))]
impl EngineFileProvider for Outputs {
    fn acquire<'a>(
        &'a mut self,
        r: EngineOutputRequest,
    ) -> Pin<Box<dyn Future<Output = EngineResult<std::path::PathBuf>> + 'a>> {
        Box::pin(async move { Ok(self.acquire_output(r).await?.into()) })
    }
}
struct Waiter {
    #[cfg(target_arch = "wasm32")]
    host: Arc<dyn OutputHost>,
}
impl EngineWait for Waiter {
    #[cfg(not(target_arch = "wasm32"))]
    fn wait(&self, d: std::time::Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(tokio::time::sleep(d))
    }
    #[cfg(target_arch = "wasm32")]
    fn wait(&self, d: std::time::Duration) -> Pin<Box<dyn Future<Output = ()> + '_>> {
        Box::pin(async move {
            let _ = self
                .host
                .control(json!({"action":"wait","ms":d.as_millis().to_string()}).to_string())
                .await;
        })
    }
}
pub struct Bridge {
    pub handle: EngineHandle,
    session: Mutex<Option<EngineSession>>,
    source: Arc<dyn Source>,
    subtitle_samples: usize,
    subtitle_bytes: usize,
    output: Outputs,
    #[cfg(target_arch = "wasm32")]
    store: Option<js_sys::Function>,
    kind: String,
    format: OutputFormat,
    #[cfg(not(target_arch = "wasm32"))]
    finalization_strategy: FileFinalizationStrategy,
    #[cfg(not(target_arch = "wasm32"))]
    header_reserve_bytes: u32,
    capacity: usize,
    #[cfg(not(target_arch = "wasm32"))]
    recovery: Option<Arc<super::recovery::Store>>,
    #[cfg(not(target_arch = "wasm32"))]
    recovery_snapshots: Vec<Value>,
    wake: Mutex<Option<std::task::Waker>>,
    hold: std::sync::atomic::AtomicBool,
}
impl Bridge {
    pub fn new(
        text: &str,
        host: Arc<dyn Host>,
        output: Arc<dyn OutputHost>,
        #[cfg(target_arch = "wasm32")] store: Option<js_sys::Function>,
        #[cfg(target_arch = "wasm32")] archive: Option<Vec<u8>>,
    ) -> std::result::Result<Self, Value> {
        let envelope: Value = serde_json::from_str(text).map_err(|_| invalid())?;
        if envelope["bridgeVersion"] != 4 || envelope["wireVersion"] != 4 {
            return Err(error("BRIDGE_VERSION_MISMATCH", "wireVersion"));
        }
        let r: Request = serde_json::from_value(envelope).map_err(|_| invalid())?;
        if r.bridge_version != 4 || r.keyed.wire_version != 4 {
            return Err(error("BRIDGE_VERSION_MISMATCH", "wireVersion"));
        }
        let k = &r.keyed;
        let o = &r.recording;
        let b = &o.limits;
        let outputs = Outputs {
            host: output,
            events: Arc::new(Mutex::new(Events {
                queue: VecDeque::new(),
                overflow: false,
                playback_error: None,
            })),
            limit: b
                .history_entries
                .unwrap_or(128)
                .saturating_mul(4)
                .saturating_add(16),
            notify: Arc::new(tokio::sync::Notify::new()),
            drain_lock: Arc::new(tokio::sync::Mutex::new(())),
        };
        #[cfg(not(target_arch = "wasm32"))]
        let recovery_events: Arc<Mutex<Option<Arc<super::recovery::Store>>>> =
            Arc::new(Mutex::new(None));
        #[cfg(not(target_arch = "wasm32"))]
        let recovery_listener = recovery_events.clone();
        let event_output = outputs.clone();
        let playback = r.multitrack.clone();
        let playback_kind = o.output_type.clone();
        let playback_format = o.format.clone();
        let playback_capacity = o.max_bytes;
        let playback_preserves_gaps = o.timeline.gap_policy.as_deref() != Some("collapse");
        let mut options = EngineOptions::default()
            .with_download_concurrency(o.download_concurrency.unwrap_or(4) as usize)
            .with_aac_timestamp_policy(
                o.timeline
                    .aac_timestamp_policy
                    .as_ref()
                    .unwrap_or(&AacPolicy::Strict)
                    .engine()?,
            )
            .with_mode(if o.vod {
                EngineMode::Vod
            } else {
                EngineMode::Open
            })
            .with_limits(
                EngineLimits::default()
                    .with_download_buffer_bytes(o.download_buffer_bytes.unwrap_or(64 * 1024 * 1024))
                    .with_queue(
                        b.queued_descriptors.unwrap_or(128),
                        b.queued_metadata_bytes.unwrap_or(4 * 1024 * 1024),
                    )
                    .with_history(b.history_entries.unwrap_or(128))
                    .with_samples(
                        b.samples.unwrap_or(65536),
                        b.sample_bytes.unwrap_or(64 * 1024 * 1024),
                    )
                    .with_probe_segments(b.probe_segments.unwrap_or(2))
                    .with_max_skew(b.max_skew.unwrap_or(MediaTime::new(30, 1).unwrap())),
            )
            .with_resources(k.resources())
            .with_experimental_gcm(k.experimental_gcm)
            .with_missing_segments(match o.missing_segments.as_deref().unwrap_or("fail") {
                "fail" => MissingSegmentPolicy::Fail,
                "skip" => MissingSegmentPolicy::Skip,
                "split" => MissingSegmentPolicy::Split,
                _ => return Err(invalid()),
            })
            .with_gap_policy(
                match o.timeline.gap_policy.as_deref().unwrap_or("preserve") {
                    "preserve" => GapPolicy::Preserve,
                    "collapse" => GapPolicy::Collapse,
                    _ => return Err(invalid()),
                },
            )
            .with_change_policy(
                match o.timeline.change_policy.as_deref().unwrap_or("fail") {
                    "fail" => TimelineChangePolicy::Fail,
                    "split" => TimelineChangePolicy::Split,
                    _ => return Err(invalid()),
                },
            )
            .with_on_event(Arc::new(move |e| {
                #[cfg(not(target_arch = "wasm32"))]
                if let EngineEvent::Committed { ref input, .. } = e {
                    if let Some(store) = recovery_listener.lock().unwrap().as_ref() {
                        store.note_commit(input);
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                if let EngineEvent::Output(ref output) = e {
                    if let Some(store) = recovery_listener.lock().unwrap().as_ref() {
                        store.note_output(json!(output));
                    }
                }
                if let Some(error) = playback
                    .as_ref()
                    .filter(|_| playback_preserves_gaps && matches!(&e, EngineEvent::Gap { .. }))
                    .and_then(|selection| {
                        selection
                            .check_playback(
                                &playback_kind,
                                &playback_format,
                                playback_capacity,
                                true,
                            )
                            .err()
                    })
                {
                    event_output.events.lock().unwrap().playback_error = Some(error);
                }
                let value = event(e);
                if value.is_null() {
                    return;
                }
                let mut q = event_output.events.lock().unwrap();
                if q.queue.len() >= event_output.limit {
                    q.overflow = true;
                } else {
                    q.queue.push_back(value);
                }
                event_output.notify.notify_one();
            }));
        if let Some(t) = o.duration_limit {
            options = options.with_duration_limit(t);
        }
        if let Some(t) = o.timeline.range {
            options = options.with_range(t);
        }
        if let Some(t) = o.timeline.tail_duration {
            options = options.with_tail_policy(TailDurationPolicy::Explicit(t));
        }
        for a in &o.timeline.anchors {
            options = options.with_anchor(EngineAnchor::new(
                InputId::new(&a.input_id).map_err(|_| invalid())?,
                uint(&a.generation)?,
                uint(&a.epoch)?,
                a.source,
                a.presentation,
            ));
        }
        options = options.with_waiter(
            Arc::new(Waiter {
                #[cfg(target_arch = "wasm32")]
                host: outputs.host.clone(),
            }),
            std::time::Duration::from_millis(b.input_timeout_ms.unwrap_or(30000)),
        );
        let next = Arc::new(AtomicU32::new(1));
        let source = |subtitle| {
            Arc::new(SourceHost {
                host: host.clone(),
                cap: k.limits.resource_bytes,
                ids: Mutex::new(Vec::new()),
                next: next.clone(),
                subtitle,
            })
        };
        let subtitle_source = source(true);
        let source = source(false);
        let keys = k.keys(host)?;
        let selection = r.multitrack.as_ref().ok_or_else(invalid)?;
        selection.check_playback(&o.output_type, &o.format, o.max_bytes, false)?;
        let inputs = selection.inputs(source)?;
        #[cfg(not(target_arch = "wasm32"))]
        let recovery = r
            .recovery
            .as_ref()
            .map(|c| {
                super::recovery::Store::open(
                    c,
                    serde_json::from_str(text).unwrap(),
                    b.queued_metadata_bytes.unwrap_or(4 * 1024 * 1024),
                )
            })
            .transpose()?;
        #[cfg(not(target_arch = "wasm32"))]
        let checkpoint = recovery.as_ref().and_then(|s| s.checkpoint());
        #[cfg(not(target_arch = "wasm32"))]
        {
            *recovery_events.lock().unwrap() = recovery.clone();
        }
        #[cfg(not(target_arch = "wasm32"))]
        let session = if let Some(c) = checkpoint {
            EngineSession::restore(inputs, keys, options, c)
        } else {
            EngineSession::new(inputs, keys, options)
        }
        .map_err(failure)?;
        #[cfg(target_arch = "wasm32")]
        let session = {
            if (o.output_type == "store-fmp4") != store.is_some()
                || (store.is_none() && archive.is_some())
                || (store.is_some() && o.format != "fmp4")
            {
                return Err(invalid());
            }
            let session = if let Some(bytes) = archive {
                let cp = PortableCheckpoint::from_bytes(&bytes).map_err(failure)?;
                EngineSession::restore_portable(inputs, keys, options, cp)
            } else {
                EngineSession::new(inputs, keys, options)
            }
            .map_err(failure)?;
            // The portable writer freezes the VOD queues on its very first poll.
            if store.is_some() {
                for (id, snapshot) in &r.portable_inputs {
                    let input = InputId::new(id).map_err(|_| invalid())?;
                    session
                        .handle()
                        .accept_snapshot(&input, &parse(snapshot, id)?)
                        .map_err(failure)?;
                }
            }
            session
        };
        let mut session = session;
        if selection
            .subtitle_tracks
            .iter()
            .any(|t| t.sidecar.is_some())
        {
            #[cfg(not(target_arch = "wasm32"))]
            if recovery.is_some() {
                let destinations = selection
                    .subtitle_tracks
                    .iter()
                    .map(|t| {
                        let path = t
                            .sidecar
                            .as_ref()
                            .filter(|v| v["type"] == "file")
                            .and_then(|v| v["path"].as_str())
                            .ok_or_else(|| {
                                error("UNSUPPORTED_OUTPUT", "RecoverableSubtitleFilesRequired")
                            })?;
                        Ok(SubtitleDestination::new(InputId::new(&t.id).unwrap(), path))
                    })
                    .collect::<std::result::Result<Vec<_>, Value>>()?;
                session = session.with_recoverable_subtitle_sink(Arc::new(
                    super::subtitle::files::Files {
                        destinations,
                        host: super::subtitle::HostSink(outputs.host.clone()),
                    },
                ));
            } else {
                session =
                    session.with_subtitle_sink(Arc::new(super::subtitle::OrdinaryFiles::new(
                        selection,
                        serde_json::from_str::<Value>(text)
                            .ok()
                            .as_ref()
                            .and_then(|v| v["identity"]["output"]["path"].as_str()),
                        outputs.host.clone(),
                    )?));
            }
            #[cfg(target_arch = "wasm32")]
            {
                session = session
                    .with_subtitle_sink(Arc::new(super::subtitle::HostSink(outputs.host.clone())));
            }
        }
        let format = match o.format.as_str() {
            "mp4" => OutputFormat::Mp4,
            "fmp4" => OutputFormat::FragmentedMp4,
            _ => return Err(invalid()),
        };
        let handle = session.handle();
        Ok(Self {
            handle,
            source: subtitle_source,
            subtitle_samples: b.samples.unwrap_or(65536),
            subtitle_bytes: b.sample_bytes.unwrap_or(64 * 1024 * 1024),
            session: Mutex::new(Some(session)),
            output: outputs,
            #[cfg(target_arch = "wasm32")]
            store,
            kind: o.output_type.clone(),
            format,
            #[cfg(not(target_arch = "wasm32"))]
            finalization_strategy: match o.finalization_strategy.as_deref().unwrap_or("copy") {
                "copy" => FileFinalizationStrategy::Copy,
                "in-place" => FileFinalizationStrategy::InPlace,
                _ => return Err(invalid()),
            },
            #[cfg(not(target_arch = "wasm32"))]
            header_reserve_bytes: o.header_reserve_bytes.unwrap_or(1024 * 1024),
            capacity: o.max_bytes.unwrap_or(0),
            #[cfg(not(target_arch = "wasm32"))]
            recovery,
            #[cfg(not(target_arch = "wasm32"))]
            recovery_snapshots: r.recovery_snapshots,
            wake: Mutex::new(None),
            hold: std::sync::atomic::AtomicBool::new(false),
        })
    }
    pub async fn text_command(&self, v: Value, replay: bool) -> Value {
        let recoverable = {
            #[cfg(not(target_arch = "wasm32"))]
            {
                self.recovery.is_some()
            }
            #[cfg(target_arch = "wasm32")]
            {
                false
            }
        };
        let (cues, journal) = match super::subtitle::prepare(
            &self.handle,
            self.source.clone(),
            self.output.host.as_ref(),
            &v,
            recoverable,
            self.subtitle_samples,
            self.subtitle_bytes,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => return e,
        };
        loop {
            let apply = || super::subtitle::admit(&self.handle, &v, &cues);
            #[cfg(not(target_arch = "wasm32"))]
            let result = if let Some(store) = self.recovery.as_ref().filter(|_| !replay) {
                store.admit(journal.clone(), apply)
            } else {
                apply()
            };
            #[cfg(target_arch = "wasm32")]
            let result = {
                let _ = (&journal, replay);
                apply()
            };
            if result.get("wouldBlock").is_none() || v["action"] == "tryText" {
                return result;
            }
            if replay {
                return error("RESUME_REPLAY_REQUIRED", "ReplayCapacity");
            }
            if v["action"] == "initialText" {
                return error("RESOURCE_LIMIT_EXCEEDED", "InitialSubtitleBudget");
            }
            if let Err(e) = self.handle.wait_capacity().await {
                return failure(e);
            }
        }
    }
    pub async fn command(&self, text: &str) -> Value {
        let action = serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|v| v["action"].as_str().map(str::to_owned));
        // A snapshot must not wake the writer or enter the recovery journal.
        if action.as_deref() == Some("metrics") {
            return json!(self.handle.metrics());
        }
        // Runtime policy is session-local and never enters the recovery journal.
        if action.as_deref() == Some("setDownloadWindow") {
            #[derive(Deserialize)]
            struct Update {
                target: DownloadWindow,
            }
            let Ok(update) = serde_json::from_str::<Update>(text) else {
                return error("RESOURCE_LIMIT_EXCEEDED", "InvalidOptions");
            };
            return match self.handle.set_download_window(update.target) {
                Ok(status) => json!(status),
                Err(e) if e.kind() == EngineErrorKind::InvalidOptions => {
                    error("RESOURCE_LIMIT_EXCEEDED", "InvalidOptions")
                }
                Err(e) => failure(e),
            };
        }
        if action.as_deref() == Some("subtitleResource") {
            return super::subtitle::read_text(
                &self.handle,
                self.source.clone(),
                &serde_json::from_str(text).unwrap(),
            )
            .await;
        }
        if matches!(action.as_deref(), Some("initialText" | "tryText" | "text")) {
            return self
                .text_command(serde_json::from_str(text).unwrap(), false)
                .await;
        }
        if action.as_deref() == Some("pause") {
            self.hold.store(true, Ordering::SeqCst);
        }
        if matches!(action.as_deref(), Some("resume" | "stop" | "cancel")) {
            self.hold.store(false, Ordering::SeqCst);
        }
        #[cfg(not(target_arch = "wasm32"))]
        if matches!(
            action.as_deref(),
            Some(
                "accept" | "cues" | "initialCues" | "tryCues" | "endSubtitles" | "end" | "restart"
            )
        ) {
            if let Some(store) = &self.recovery {
                let v: Value = match serde_json::from_str(text) {
                    Ok(v) => v,
                    Err(_) => return invalid(),
                };
                loop {
                    let result =
                        store.admit(v.clone(), || super::recovery::try_command(&self.handle, &v));
                    if result.get("wouldBlock").is_none() || action.as_deref() == Some("tryCues") {
                        return result;
                    }
                    if action.as_deref() == Some("initialCues") {
                        return error("RESOURCE_LIMIT_EXCEEDED", "InitialSubtitleBudget");
                    }
                    if let Err(e) = self.handle.wait_capacity().await {
                        return failure(e);
                    }
                }
            }
        }
        let result = super::multitrack::command(&self.handle, text).await;
        if result.get("error").is_some() && action.as_deref() == Some("pause") {
            self.hold.store(false, Ordering::SeqCst);
        }
        if let Some(w) = self.wake.lock().unwrap().take() {
            w.wake();
        }
        result
    }
    pub async fn run(&self) -> Value {
        let mut result = self.run_writer().await;
        // Native removes the handle as soon as run returns. Preserve final
        // counters on failure without synthesizing a successful media report.
        if result.get("error").is_some() {
            result["metrics"] = json!(self.handle.metrics());
        }
        result
    }
    async fn run_writer(&self) -> Value {
        let session = self.session.lock().unwrap().take();
        let Some(session) = session else {
            return error("RECORDING_FAILED", "Closed");
        };
        let mut output = self.output.clone();
        let result = {
            let run = async {
                #[cfg(not(target_arch = "wasm32"))]
                if let Some(store) = &self.recovery {
                    if !store.terminal() {
                        let replaced = |v: &Value| {
                            self.recovery_snapshots
                                .iter()
                                .any(|fresh| fresh["inputId"] == v["inputId"])
                                && matches!(
                                    v["action"].as_str(),
                                    Some("accept" | "end" | "restart")
                                )
                        };
                        for command in store
                            .journal()
                            .into_iter()
                            .filter(|v| !replaced(v))
                            .chain(self.recovery_snapshots.clone())
                        {
                            let r = if matches!(
                                command["action"].as_str(),
                                Some("initialText" | "tryText" | "text")
                            ) {
                                self.text_command(command.clone(), true).await
                            } else if self.recovery_snapshots.contains(&command) {
                                store.admit(command.clone(), || {
                                    super::recovery::try_command(&self.handle, &command)
                                })
                            } else {
                                super::recovery::try_command(&self.handle, &command)
                            };
                            if r.get("wouldBlock").is_some() {
                                return Err(error("RESUME_REPLAY_REQUIRED", "ReplayCapacity"));
                            }
                            if r.get("error").is_some() {
                                return Err(r);
                            }
                        }
                        // Fresh polling must not overtake asynchronous subtitle replay.
                        self.output
                            .host
                            .control(json!({"action":"recoveryReady"}).to_string())
                            .await
                            .map_err(|_| error("OUTPUT_WRITE_FAILED", "recoveryReady"))?;
                    }
                    let saved = store.clone();
                    let recovery = RecoveryOptions::new(Arc::new(move |c| saved.commit(c)))
                        .with_finalization_strategy(self.finalization_strategy)
                        .with_header_reserve_bytes(self.header_reserve_bytes)
                        .with_durability(if store.synced {
                            CheckpointDurability::SyncAll
                        } else {
                            CheckpointDurability::Flush
                        })
                        .with_output_format(if self.format == OutputFormat::FragmentedMp4 {
                            OutputFormat::FragmentedMp4
                        } else {
                            OutputFormat::StreamingMp4
                        });
                    let mut result = session
                        .write_recoverable_to_file(&store.path, recovery)
                        .await
                        .map(report)
                        .map_err(failure);
                    match &mut result {
                        Ok(report) => store.finish(report)?,
                        Err(error) => {
                            let mut published =
                                json!({"outputs":error["error"]["completedRecordingOutputs"]});
                            store.merge_outputs(&mut published);
                            error["error"]["completedRecordingOutputs"] =
                                published["outputs"].clone();
                        }
                    }
                    return result;
                }
                #[cfg(target_arch = "wasm32")]
                if let Some(store) = &self.store {
                    return session
                        .write_recoverable_to_store(
                            &mut crate::portable::Lease(store.clone()),
                            CheckpointDurability::Flush,
                        )
                        .await
                        .map(report)
                        .map_err(failure);
                }
                if self.kind == "blob" {
                    let (bytes, report) = session
                        .into_bytes(self.capacity, self.format)
                        .await
                        .map_err(failure)?;
                    output
                        .host
                        .write("0".into(), bytes)
                        .await
                        .map_err(|_| error("OUTPUT_WRITE_FAILED", "write"))?;
                    return Ok(super::multitrack::report(report));
                }
                #[cfg(not(target_arch = "wasm32"))]
                if self.kind == "file" || self.kind == "files" {
                    return session
                        .write_to_files(
                            &mut output,
                            FileOutputOptions::default()
                                .with_format(self.format)
                                .with_finalization_strategy(self.finalization_strategy)
                                .with_header_reserve_bytes(self.header_reserve_bytes),
                        )
                        .await
                        .map(report)
                        .map_err(failure);
                }
                session
                    .write_to_outputs(&mut output)
                    .await
                    .map(report)
                    .map_err(failure)
            };
            let pump = async {
                loop {
                    self.output.notify.notified().await;
                    self.output.drain().await?;
                }
                #[allow(unreachable_code)]
                Ok::<(), std::io::Error>(())
            };
            tokio::pin!(run);
            // The paused boundary self-wakes its watch receiver. After its
            // acknowledgement, poll media again only when a control releases it.
            // Keep the independent event pump running while media is paused.
            let gated = std::future::poll_fn(|cx| {
                let mut wake = self.wake.lock().unwrap();
                *wake = Some(cx.waker().clone());
                if self.hold.load(Ordering::SeqCst) && self.handle.state() == EngineState::Paused {
                    return Poll::Pending;
                }
                drop(wake);
                run.as_mut().poll(cx)
            });
            tokio::pin!(gated);
            tokio::select! {
                r=&mut gated=>r,
                _=pump=>{self.handle.cancel();Err(error("OUTPUT_WRITE_FAILED","event"))}
            }
        };
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(mut e) = self
            .recovery
            .as_ref()
            .and_then(|s| s.failure.lock().unwrap().clone())
        {
            if let Err(ref failure) = result {
                e["error"]["completedRecordingOutputs"] =
                    failure["error"]["completedRecordingOutputs"].clone();
            }
            return e;
        }
        if let Some(error) = self.output.events.lock().unwrap().playback_error.clone() {
            return error;
        }
        if self.output.events.lock().unwrap().overflow {
            return error("RESOURCE_LIMIT_EXCEEDED", "EventQueueLimit");
        }
        let close = self.output.drain().await;
        match result {
            Ok(mut report) if close.is_ok() => {
                report["download_window"] = json!(self.handle.metrics().download_window());
                json!({"report":report,"totalSegments":0})
            }
            Ok(_) => error("OUTPUT_WRITE_FAILED", "close"),
            Err(e) => e,
        }
    }
}
pub async fn command(handle: &EngineHandle, text: &str) -> Value {
    let run = async {
        let v: Value = serde_json::from_str(text).map_err(|_| invalid())?;
        let id = || InputId::new(v["inputId"].as_str().unwrap_or("")).map_err(|_| invalid());
        match v["action"].as_str().unwrap_or("") {
            "stop" => handle.stop(),
            "cancel" => handle.cancel(),
            "pause" => {
                handle.pause().map_err(failure)?;
                handle.wait_paused().await.map_err(failure)?;
            }
            "resume" => handle.resume().map_err(failure)?,
            "end" => handle.end_input(&id()?).map_err(failure)?,
            "restart" => handle
                .restart(&id()?, uint(v["generation"].as_str().unwrap_or(""))?)
                .map_err(failure)?,
            "accept" => {
                let input = id()?;
                let snapshot = parse_playlist_snapshot(
                    &TextResource {
                        content: v["text"].as_str().unwrap_or("").into(),
                        location: SourceLocation::Url(
                            url::Url::parse(v["url"].as_str().unwrap_or(""))
                                .map_err(|_| invalid())?,
                        ),
                    },
                    PlaylistContext::new(
                        input.clone(),
                        uint(v["generation"].as_str().unwrap_or(""))?,
                    )
                    .with_revision(uint(v["revision"].as_str().unwrap_or(""))?),
                )
                .map_err(|_| error("MANIFEST_INVALID", "playlist"))?;
                handle
                    .accept_when_ready(&input, &snapshot)
                    .await
                    .map_err(failure)?;
            }
            _ => return Err(invalid()),
        };
        Ok(json!({}))
    }
    .await;
    run.unwrap_or_else(|e| e)
}
