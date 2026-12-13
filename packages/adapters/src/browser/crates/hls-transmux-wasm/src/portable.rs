//! Promise-backed OPFS/IndexedDB lease. Decimal offsets and revisions never pass through f64.
use hls_engine::*;
use js_sys::{Array, Function, Promise, Uint8Array};
use sha2::{Digest, Sha256};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

pub struct Lease(pub Function);
fn decode_error(value: JsValue) -> StoreError {
    match value.as_string().as_deref() {
        Some("conflict") => StoreError::Conflict,
        Some("quota") => StoreError::Quota,
        Some("corrupt") => StoreError::Corruption,
        Some("cancelled") => StoreError::Cancelled,
        Some("unsupported") => StoreError::Unsupported,
        Some("io") => StoreError::Io,
        _ => StoreError::Uncertain,
    }
}
fn decimal(value: JsValue) -> Result<u64, StoreError> {
    let s = value.as_string().ok_or(StoreError::Unsupported)?;
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(StoreError::Unsupported);
    }
    s.parse().map_err(|_| StoreError::Unsupported)
}
fn payload(value: JsValue, limit: usize) -> Result<Uint8Array, StoreError> {
    let data = value
        .dyn_into::<Uint8Array>()
        .map_err(|_| StoreError::Corruption)?;
    if data.length() as usize > limit {
        return Err(StoreError::Corruption);
    }
    Ok(data)
}
impl Lease {
    async fn call(&self, op: &str, n: u64, arg: JsValue) -> Result<JsValue, StoreError> {
        let result = self
            .0
            .call3(&JsValue::NULL, &op.into(), &n.to_string().into(), &arg)
            .map_err(decode_error)?;
        let promise = result
            .dyn_into::<Promise>()
            .map_err(|_| StoreError::Unsupported)?;
        JsFuture::from(promise).await.map_err(decode_error)
    }
}
impl RecoveryStore for Lease {
    fn inspect(&mut self, limit: usize) -> StoreFuture<'_, StoreStatus> {
        Box::pin(async move {
            let values = self
                .call("inspect", limit as u64, JsValue::NULL)
                .await?
                .dyn_into::<Array>()
                .map_err(|_| StoreError::Unsupported)?;
            let object = values.get(0).as_string().ok_or(StoreError::Unsupported)?;
            let length = values.get(1);
            let archive = values.get(2);
            let flag = |i| values.get(i).as_bool().ok_or(StoreError::Unsupported);
            Ok(StoreStatus {
                identity: StoreIdentity::new(b"hls-downloader/opfs-v1", object.as_bytes())
                    .map_err(|_| StoreError::Unsupported)?,
                length: if length.is_null() {
                    None
                } else {
                    Some(decimal(length)?)
                },
                archive: if archive.is_null() {
                    None
                } else {
                    Some(payload(archive, limit)?.to_vec())
                },
                sealed: flag(3)?,
                exclusive: true,
                readable: true,
                truncatable: true,
                atomic_checkpoints: true,
                exact_u64: true,
                durability: CheckpointDurability::Flush,
            })
        })
    }
    fn create(&mut self) -> StoreFuture<'_, ()> {
        Box::pin(async move { self.call("create", 0, JsValue::NULL).await.map(drop) })
    }
    fn read_at<'a>(&'a mut self, pos: u64, out: &'a mut [u8]) -> StoreFuture<'a, usize> {
        Box::pin(async move {
            let data = payload(
                self.call("read", pos, (out.len() as u32).into()).await?,
                out.len(),
            )?;
            let n = data.length() as usize;
            data.copy_to(&mut out[..n]);
            Ok(n)
        })
    }
    fn truncate(&mut self, n: u64) -> StoreFuture<'_, ()> {
        Box::pin(async move { self.call("truncate", n, JsValue::NULL).await.map(drop) })
    }
    fn append<'a>(&'a mut self, pos: u64, bytes: &'a [u8]) -> StoreFuture<'a, usize> {
        Box::pin(async move {
            let n = decimal(
                self.call("append", pos, Uint8Array::from(bytes).into())
                    .await?,
            )?;
            usize::try_from(n).map_err(|_| StoreError::Corruption)
        })
    }
    fn persist(&mut self, n: u64, _: CheckpointDurability) -> StoreFuture<'_, ()> {
        Box::pin(async move { self.call("persist", n, JsValue::NULL).await.map(drop) })
    }
    fn commit_checkpoint<'a>(
        &'a mut self,
        expected: u64,
        cp: &'a PortableCheckpoint,
    ) -> StoreFuture<'a, ()> {
        Box::pin(async move {
            self.call(
                "commit",
                expected,
                Uint8Array::from(cp.to_bytes().as_slice()).into(),
            )
            .await
            .map(drop)
        })
    }
    fn seal<'a>(&'a mut self, cp: &'a PortableCheckpoint) -> StoreFuture<'a, ()> {
        Box::pin(async move {
            // Verify the persisted bytes, independently of the writer's rolling digest.
            let mut hash = Sha256::new();
            let mut buf = vec![0; 256 * 1024];
            let mut offset = 0;
            while offset < cp.bytes_written() {
                let len = (cp.bytes_written() - offset).min(buf.len() as u64) as usize;
                let n = self.read_at(offset, &mut buf[..len]).await?;
                if n == 0 {
                    return Err(StoreError::Corruption);
                }
                hash.update(&buf[..n]);
                offset += n as u64;
            }
            if <[u8; 32]>::from(hash.finalize()) != *cp.prefix_sha256() {
                return Err(StoreError::Corruption);
            }
            self.call("seal", cp.bytes_written(), cp.revision().to_string().into())
                .await
                .map(drop)
        })
    }
}

#[wasm_bindgen]
pub fn inspect_portable_browser(archive: &[u8]) -> String {
    match PortableCheckpoint::from_bytes(archive) {
        Ok(cp) => serde_json::json!({
            "revision":cp.revision().to_string(),
            "terminal":cp.is_finalizing(),
            "completed":cp.is_completed(),
            "bytes":cp.bytes_written().to_string(),
        }),
        Err(e) => super::keyed::wire::continuous::failure(e),
    }
    .to_string()
}
