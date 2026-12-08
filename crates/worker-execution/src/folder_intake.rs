//! ADR-0219 addendum (09b): files a person sends to this installation are pinned in its own
//! state (`<state>/folder-intake/<handle>/<item>/<hex>`), never in a granted root, until a
//! reviewed import batch places them. A pin is kept only when its bytes are exactly the declared
//! size and digest, and read back only when they still are.
use crate::{folder_batches::persist, folder_roots::sha};
use std::{
    fs,
    path::{Path, PathBuf},
};

/// At most this many bytes are pinned for one file.
pub const ITEM_BYTES: u64 = 16 * 1024 * 1024;

fn pin_path(state: &Path, handle: &str, item: &str, digest: &str) -> Option<PathBuf> {
    let handle = handle.parse::<uuid::Uuid>().ok()?.hyphenated().to_string();
    let item = item.parse::<uuid::Uuid>().ok()?.hyphenated().to_string();
    let hex = digest.strip_prefix("sha256:")?;
    (hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))).then(|| {
        state
            .join("folder-intake")
            .join(handle)
            .join(item)
            .join(hex)
    })
}

/// Pin `bytes` for an intake item, or the reason it is refused (nothing is kept then).
pub fn pin(
    state: &Path,
    handle: &str,
    item: &str,
    size: u64,
    digest: &str,
    bytes: &[u8],
) -> Result<(), &'static str> {
    let path = pin_path(state, handle, item, digest).ok_or("The transfer is malformed.")?;
    if size > ITEM_BYTES || bytes.len() as u64 != size || sha(bytes) != digest {
        return Err("The bytes are not the declared size and digest; nothing was kept.");
    }
    persist(&path, bytes).map_err(|_| "The installation could not keep the file.")
}

/// The pinned bytes of an item, only while they are still exactly `digest`.
pub fn read(state: &Path, handle: &str, item: &str, digest: &str) -> Option<Vec<u8>> {
    let path = pin_path(state, handle, item, digest)?;
    let bytes = fs::read(path).ok()?;
    (bytes.len() as u64 <= ITEM_BYTES && sha(&bytes) == digest).then_some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pins_only_the_declared_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let (h, i) = (
            uuid::Uuid::new_v4().to_string(),
            uuid::Uuid::new_v4().to_string(),
        );
        let d = sha(b"hello");
        assert!(pin(dir.path(), &h, &i, 5, &d, b"hellO").is_err());
        assert!(pin(dir.path(), &h, &i, 4, &d, b"hello").is_err());
        assert!(pin(dir.path(), "../x", &i, 5, &d, b"hello").is_err());
        assert_eq!(read(dir.path(), &h, &i, &d), None);
        pin(dir.path(), &h, &i, 5, &d, b"hello").unwrap();
        assert_eq!(read(dir.path(), &h, &i, &d).as_deref(), Some(&b"hello"[..]));
        // A pin altered on disk is not read back.
        let hex = d.trim_start_matches("sha256:");
        fs::write(
            dir.path().join("folder-intake").join(&h).join(&i).join(hex),
            b"other",
        )
        .unwrap();
        assert_eq!(read(dir.path(), &h, &i, &d), None);
    }
}
