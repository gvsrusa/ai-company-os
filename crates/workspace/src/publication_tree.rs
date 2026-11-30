//! Reconstruct the tree Git would publish without creating any objects on the provider.
use ring::digest::{Context, SHA1_FOR_LEGACY_USE_ONLY};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Clone)]
struct Entry {
    mode: String,
    tree: bool,
    sha: Vec<u8>,
}
type Directory = HashMap<String, Entry>;
fn object_id(kind: &str, bytes: &[u8]) -> Vec<u8> {
    let mut digest = Context::new(&SHA1_FOR_LEGACY_USE_ONLY);
    digest.update(format!("{kind} {}\0", bytes.len()).as_bytes());
    digest.update(bytes);
    digest.finish().as_ref().into()
}
fn tree_id(entries: &Directory) -> Vec<u8> {
    let mut ordered: Vec<_> = entries.iter().collect();
    ordered.sort_by_cached_key(|(name, e)| {
        if e.tree {
            format!("{name}/")
        } else {
            (*name).clone()
        }
    });
    let mut bytes = Vec::new();
    for (name, entry) in ordered {
        bytes.extend_from_slice(if entry.tree {
            b"40000"
        } else {
            entry.mode.as_bytes()
        });
        bytes.push(b' ');
        bytes.extend_from_slice(name.as_bytes());
        bytes.push(0);
        bytes.extend_from_slice(&entry.sha);
    }
    object_id("tree", &bytes)
}
fn parts(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

pub fn with_changes(
    base: &str,
    entries: &[Value],
    changes: &serde_json::Map<String, Value>,
) -> Option<String> {
    let mut dirs = HashMap::from([(String::new(), Directory::new())]);
    for entry in entries {
        if entry["type"] == "tree" {
            dirs.entry(entry["path"].as_str()?.to_owned()).or_default();
        }
    }
    for e in entries {
        let path = e["path"].as_str()?;
        let mode = e["mode"].as_str()?;
        let sha = hex::decode(e["sha"].as_str()?).ok()?;
        if path.split('/').any(str::is_empty)
            || !matches!(
                mode,
                "100644" | "100755" | "120000" | "160000" | "040000" | "40000"
            )
            || sha.len() != 20
        {
            return None;
        }
        let (parent, name) = parts(path);
        dirs.get_mut(parent)?.insert(
            name.into(),
            Entry {
                mode: mode.into(),
                tree: e["type"] == "tree",
                sha,
            },
        );
    }
    // Validate nested listings too. Rehashing a dirty directory must never trust omitted siblings.
    for (path, children) in &dirs {
        let expected = if path.is_empty() {
            hex::decode(base).ok()?
        } else {
            let (parent, name) = parts(path);
            dirs.get(parent)?.get(name)?.sha.clone()
        };
        if tree_id(children) != expected {
            return None;
        }
    }
    let mut dirty = HashSet::from([String::new()]);
    for (path, content) in changes {
        let mut segments = path.split('/').peekable();
        let mut parent = String::new();
        while let Some(seg) = segments.next() {
            if matches!(seg, "" | "." | "..") {
                return None;
            }
            let dir = dirs.get_mut(&parent)?;
            if segments.peek().is_none() {
                if dir.get(seg).is_some_and(|e| e.tree) {
                    return None;
                }
                if content.is_null() {
                    dir.remove(seg);
                } else {
                    dir.insert(
                        seg.into(),
                        Entry {
                            mode: "100644".into(),
                            tree: false,
                            sha: object_id("blob", content.as_str()?.as_bytes()),
                        },
                    );
                }
            } else {
                if !dir
                    .entry(seg.into())
                    .or_insert_with(|| Entry {
                        mode: "40000".into(),
                        tree: true,
                        sha: vec![],
                    })
                    .tree
                {
                    return None;
                }
                if !parent.is_empty() {
                    parent.push('/');
                }
                parent.push_str(seg);
                dirs.entry(parent.clone()).or_default();
                dirty.insert(parent.clone());
            }
        }
    }
    let mut paths: Vec<_> = dirty.into_iter().collect();
    paths.sort_by_key(|d| std::cmp::Reverse(d.len()));
    for path in paths {
        let children = dirs.remove(&path)?;
        let sha = tree_id(&children);
        if path.is_empty() {
            return Some(hex::encode(sha));
        }
        let (parent, name) = parts(&path);
        let parent = dirs.get_mut(parent)?;
        if children.is_empty() {
            parent.remove(name);
        } else {
            parent.get_mut(name)?.sha = sha;
        }
    }
    None
}
