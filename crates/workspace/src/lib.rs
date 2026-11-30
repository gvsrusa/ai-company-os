//! Revision-checked text changes shared by hosted execution, private pools and result verification.
pub mod archive;
pub mod diff;
pub mod file;
pub mod publication_tree;
use memchr::memmem::Finder;
use ring::digest::{SHA256, digest};

pub const MAX_FILE_BYTES: usize = 200_000;

pub fn revision(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(digest(&SHA256, bytes)))
}
/// Workspace state bound to a test report or a publication. Historical workers sort paths
/// by UTF-16 code units. A deleted path participates as the literal "absent".
pub fn tree_revision(base: &str, mut files: Vec<(&str, Option<&str>)>) -> String {
    files.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let mut hash = ring::digest::Context::new(&SHA256);
    hash.update(b"base ");
    hash.update(base.as_bytes());
    hash.update(b"\n");
    for (path, digest) in files {
        hash.update(path.as_bytes());
        hash.update(b"\0");
        let content = digest
            .map(|s| s.strip_prefix("sha256:").unwrap_or(s))
            .unwrap_or("absent");
        hash.update(content.as_bytes());
        hash.update(b"\n");
    }
    format!("sha256:{}", hex::encode(hash.finish()))
}

pub struct Edit<'a> {
    pub revision: &'a str,
    pub old_text: &'a str,
    pub new_text: &'a str,
    pub start: Option<f64>,
}
pub struct Edited {
    pub content: String,
    pub sha256: String,
    pub revision: String,
    pub start: usize,
    pub removed: usize,
    pub inserted: usize,
}
pub fn edit(
    before: &[u8],
    req: Edit<'_>,
    max_bytes: f64,
    max_serialized: Option<f64>,
) -> Result<Edited, String> {
    let limit = max_bytes.min(MAX_FILE_BYTES as f64);
    if before.len() as f64 > limit {
        return Err(format!(
            "the file is too large to edit ({} bytes, at most {limit}); nothing was changed",
            before.len()
        ));
    }
    let original = std::str::from_utf8(before)
        .map_err(|_| "the file is not UTF-8 text; workspace_edit changes text files only")?;
    if before.contains(&0) {
        return Err(
            "the file is not UTF-8 text (it holds NUL); workspace_edit changes text only".into(),
        );
    }
    let current = revision(before);
    if current != req.revision {
        let abbreviated: String = req.revision.chars().take(19).collect();
        return Err(format!(
            "the file changed since revision {abbreviated}… (its revision is now {current}); nothing was changed. Read the file again and edit its current text"
        ));
    }
    if req.old_text.is_empty() {
        return Err("oldText must be the exact existing text to replace (not empty)".into());
    }
    let start = if let Some(at) = req.start {
        if !at.is_finite() || at.fract() != 0.0 || at < 0.0 || at > 9_007_199_254_740_991.0 {
            return Err("start must be a whole byte offset of at least 0".into());
        }
        if at > before.len() as f64 {
            return Err(format!(
                "start {at} is past the end of the file ({} bytes); nothing was changed",
                before.len()
            ));
        }
        let start = at as usize;
        if !original.is_char_boundary(start) {
            return Err(format!(
                "start {start} falls inside a character (split character); give the byte offset where the text begins; nothing was changed"
            ));
        }
        if !before[start..].starts_with(req.old_text.as_bytes()) {
            return Err(format!(
                "the text at byte {start} is not oldText (text mismatch); nothing was changed. Read the file again and copy the text exactly"
            ));
        }
        start
    } else {
        let finder = Finder::new(req.old_text.as_bytes());
        let mut positions = vec![];
        let mut from = 0;
        while positions.len() < 6
            && let Some(i) = finder.find(&before[from..])
        {
            let pos = from + i;
            positions.push(pos);
            from = pos + 1;
        }
        match positions.as_slice(){
            []=>return Err("oldText does not occur in the file (text mismatch); nothing was changed. Read the file again and copy the text exactly, with its whitespace and line breaks".into()),
            [at]=>*at,
            many=>{
                let count=if many.len()>5{"more than 5".into()}else{many.len().to_string()};
                let mut offsets=many.iter().take(5).map(usize::to_string).collect::<Vec<_>>().join(", ");
                if many.len()>5{offsets.push_str(", …");}
                return Err(format!("oldText occurs {count} times in the file (at bytes {offsets}); set start to the byte offset of the one to replace; nothing was changed"));
            }
        }
    };
    let bytes = before.len() - req.old_text.len() + req.new_text.len();
    if bytes as f64 > limit {
        return Err(format!(
            "the edited file would be {bytes} bytes, more than the {limit} a written file may hold; nothing was changed"
        ));
    }
    let mut content = String::with_capacity(bytes);
    content.push_str(&original[..start]);
    content.push_str(req.new_text);
    content.push_str(&original[start + req.old_text.len()..]);
    if let Some(max) = max_serialized {
        let serialized = serde_json::to_string(&content).expect("UTF-8 string").len();
        if serialized as f64 > max {
            return Err(format!(
                "the edited file would take {serialized} serialized bytes in the run's private publication and rebuild jobs, more than the {} still available within the private worker job limit; nothing was changed. Make a smaller change, or finish with the changes already written",
                max.max(0.0)
            ));
        }
    }
    Ok(Edited {
        sha256: revision(content.as_bytes()),
        content,
        revision: current,
        start,
        removed: req.old_text.len(),
        inserted: req.new_text.len(),
    })
}
