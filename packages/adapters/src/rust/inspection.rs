//! A single probe owns its source and optional key session. No writer or recording is created.
use super::*;

#[derive(Deserialize)]
struct Audio {
    id: String,
    #[serde(flatten)]
    snapshot: Snapshot,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Inspection {
    #[serde(flatten)]
    keyed: Request,
    primary: Snapshot,
    audio_tracks: Vec<Audio>,
    embedded_audio: String,
    allow_key_resolution: bool,
    probe_limits: Limits,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limits {
    max_segments_per_input: u32,
    max_descriptors_per_input: u32,
    max_resource_reads: u32,
    max_total_bytes: u64,
    max_samples: usize,
    max_sample_bytes: usize,
}
fn prepare(request: &str, host: Arc<dyn Host>) -> std::result::Result<ProbeRequest, Value> {
    let invalid = || error("MANIFEST_INVALID", "InvalidOptions");
    let r: Inspection = serde_json::from_str(request).map_err(|_| invalid())?;
    let k = r.keyed;
    if k.wire_version != 4 {
        return Err(error("BRIDGE_VERSION_MISMATCH", "version"));
    }
    let source = Arc::new(SourceHost {
        host: host.clone(),
        cap: k.limits.resource_bytes,
        ids: Mutex::new(Vec::new()),
        next: Arc::new(AtomicU32::new(1)),
        subtitle: false,
    });
    let input = |id: &str| {
        InputId::new(id)
            .map(|id| EngineInput::new(id, source.clone()))
            .map_err(|_| invalid())
    };
    let l = r.probe_limits;
    let mut req = ProbeRequest::new(input("primary")?, parse(&r.primary, "primary")?)
        .with_embedded_audio(match r.embedded_audio.as_str() {
            "keep" => EmbeddedAudio::Keep,
            "exclude" => EmbeddedAudio::Exclude,
            _ => return Err(invalid()),
        })
        .with_limits(ProbeLimits {
            max_segments_per_input: l.max_segments_per_input,
            max_descriptors_per_input: l.max_descriptors_per_input,
            max_resource_reads: l.max_resource_reads,
            max_total_bytes: l.max_total_bytes,
            max_samples: l.max_samples,
            max_sample_bytes: l.max_sample_bytes,
        })
        .with_resource_options(k.resources().with_experimental_gcm(k.experimental_gcm));
    for audio in r.audio_tracks {
        req = req.with_audio(input(&audio.id)?, parse(&audio.snapshot, &audio.id)?);
    }
    if r.allow_key_resolution {
        req = req.with_key_session(k.keys(host)?);
    }
    Ok(req)
}
pub async fn run(request: &str, host: Arc<dyn Host>) -> Value {
    let req = match prepare(request, host) {
        Ok(req) => req,
        Err(e) => return e,
    };
    match hls_engine::probe(req).await {
        Ok(report) => json!({"probe":report}),
        Err(e) => {
            let code = if let Some(key) = e.key {
                timeline::key_kind(key, e.provider)
            } else if let Some(sample) = e.sample {
                timeline::sample_kind(sample)
            } else if let Some(resource) = e.resource {
                timeline::resource_kind(resource)
            } else {
                match e.kind {
                    EngineErrorKind::Cancelled => "ABORTED",
                    EngineErrorKind::BudgetExceeded => "RESOURCE_LIMIT_EXCEEDED",
                    EngineErrorKind::InvalidOptions => "MANIFEST_INVALID",
                    _ => "MEDIA_INVALID",
                }
            };
            let slot = e.slot.as_ref();
            json!({"error":{"code":code,"phase":e.stage,"reason":e.kind,"probeFailure":e,
                "inputId":slot.map(|s|s.input_id().as_str()),"originalSequence":slot.map(|s|s.sequence().to_string()),
                "generation":slot.map(|s|s.generation().to_string()),"epoch":slot.map(|s|s.epoch().to_string())}})
        }
    }
}
