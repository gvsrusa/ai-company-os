//! From bounded entries to one attributable result per candidate package (ADR-0223 addendum).
//!
//! A candidate is a folder whose root holds `SKILL.md`: the upload itself (a folder, a ZIP of one
//! package, one SKILL.md) or each first-level folder of a parent upload. Its `SKILL.md` front
//! matter (`name`, `description`, optional `key`, `version`, `required-tools`) is the derived
//! metadata a reviewer checks; the publisher is the uploader's claim. An accepted candidate is
//! normalized into `aicos.skill/v1` (exact file bytes, sorted paths, each file's digest) and
//! passed through the same manifest verifier as a pasted package. A rejected candidate carries
//! content-free issues and none of its bytes.
use super::archive::{Entry, Kind, Limits, Refusal};
use crate::resources::skills::versions::manifest::{self, Package};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) const INSTRUCTIONS: &str = "SKILL.md";
pub(crate) const DEFAULT_VERSION: &str = "1.0.0";

/// The publisher an uploader claims for every package of one intake.
#[derive(Clone, Debug)]
pub(crate) struct Claim {
    pub kind: String, // company | thirdParty
    pub name: String,
    pub source_ref: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mode {
    /// The upload is one package.
    Single,
    /// Each first-level folder is a package; loose files beside them are ignored.
    Parent,
    /// A ZIP: one package when SKILL.md is at its root, otherwise a parent.
    Detect,
}

#[derive(Clone, Debug)]
pub(crate) struct Candidate {
    pub root: String,
    pub issues: Vec<Value>,
    pub package: Option<Package>,
    pub file_count: usize,
    pub total_bytes: usize,
}

#[derive(Clone, Debug)]
pub(crate) struct Outcome {
    pub candidates: Vec<Candidate>,
    pub ignored: Vec<String>,
}

fn issue(path: &str, code: &str, message: impl Into<String>) -> Value {
    json!({"path": path, "code": code, "message": message.into()})
}

/// Path segments with empty and `.` segments removed. `None` when the path leaves the upload
/// (a `..` segment, an absolute or drive path, a backslash or a NUL).
fn segments(path: &str) -> (Vec<String>, bool) {
    let escapes = path.starts_with('/')
        || path.contains('\\')
        || path.contains('\0')
        || path
            .split('/')
            .next()
            .is_some_and(|s| s.len() == 2 && s.ends_with(':'));
    let segs: Vec<String> = path
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .map(str::to_owned)
        .collect();
    let escapes = escapes || segs.iter().any(|s| s == "..");
    (segs, escapes)
}

/// Extensions of program files: a skill package holds reviewed instructions and data only.
const PROGRAMS: &[&str] = &[
    "sh", "bash", "zsh", "fish", "ksh", "csh", "ps1", "psm1", "bat", "cmd", "com", "exe", "dll",
    "so", "dylib", "bin", "msi", "app", "jar", "class", "py", "pyc", "pl", "rb", "php", "js",
    "mjs", "cjs", "ts", "tsx", "jsx", "lua", "vbs", "wasm", "apk", "deb", "rpm",
];

fn executable(e: &Entry, name: &str) -> bool {
    let ext = name
        .rsplit_once('.')
        .map(|(_, x)| x.to_ascii_lowercase())
        .unwrap_or_default();
    e.executable
        || PROGRAMS.contains(&ext.as_str())
        || e.bytes.starts_with(b"#!")
        || e.bytes.starts_with(b"\x7fELF")
        || e.bytes.starts_with(b"MZ")
        || e.bytes.starts_with(b"\0asm")
        || [
            [0xfe, 0xed, 0xfa, 0xcf],
            [0xcf, 0xfa, 0xed, 0xfe],
            [0xca, 0xfe, 0xba, 0xbe],
        ]
        .iter()
        .any(|m| e.bytes.starts_with(m))
}

/// One entry inside its candidate: relative segments, whether it escapes, the entry.
type Item<'a> = (Vec<String>, bool, &'a Entry);

/// Splits bounded entries into candidates and evaluates each.
pub(crate) fn candidates(
    entries: &[Entry],
    mode: Mode,
    claim: &Claim,
    limits: &Limits,
) -> Result<Outcome, Refusal> {
    // Strip one folder that wraps everything (a picked folder, a ZIP of a folder).
    let parsed: Vec<(Vec<String>, bool, &Entry)> = entries
        .iter()
        .map(|e| {
            let (s, esc) = segments(&e.path);
            (s, esc, e)
        })
        .collect();
    let firsts: BTreeSet<&str> = parsed
        .iter()
        .filter_map(|(s, _, _)| s.first().map(String::as_str))
        .collect();
    let wraps = firsts.len() == 1
        && firsts.iter().all(|f| *f != "..")
        && parsed
            .iter()
            .all(|(s, _, e)| s.len() > 1 || e.kind == Kind::Directory)
        && !parsed
            .iter()
            .any(|(s, _, _)| s.len() == 1 && s[0] == INSTRUCTIONS);
    let stripped: Vec<(Vec<String>, bool, &Entry)> = parsed
        .into_iter()
        .map(|(s, esc, e)| (if wraps { s[1..].to_vec() } else { s }, esc, e))
        .filter(|(s, _, _)| !s.is_empty())
        .collect();
    let single = match mode {
        Mode::Single => true,
        Mode::Parent => false,
        Mode::Detect => stripped
            .iter()
            .any(|(s, _, e)| s.len() == 1 && s[0] == INSTRUCTIONS && e.kind == Kind::File),
    };
    let mut groups: BTreeMap<String, Vec<Item<'_>>> = BTreeMap::new();
    let mut ignored = vec![];
    for (s, esc, e) in stripped {
        if single {
            groups.entry(String::new()).or_default().push((s, esc, e));
        } else if s[0] == ".." || (s.len() == 1 && e.kind != Kind::Directory) {
            if s[0] == ".." {
                return Err(Refusal::Unreadable(format!(
                    "{} leaves the uploaded folder. Nothing was imported.",
                    e.path
                )));
            }
            ignored.push(s.join("/"));
        } else {
            let root = s[0].clone();
            groups
                .entry(root)
                .or_default()
                .push((s[1..].to_vec(), esc, e));
        }
    }
    if single && groups.is_empty() {
        groups.insert(String::new(), vec![]);
    }
    if groups.len() > limits.packages {
        return Err(Refusal::TooLarge(format!(
            "The upload holds {} candidate packages; one intake accepts at most {}. Nothing was imported.",
            groups.len(),
            limits.packages
        )));
    }
    let candidates = groups
        .into_iter()
        .map(|(root, items)| evaluate(&root, &items, claim))
        .collect();
    Ok(Outcome {
        candidates,
        ignored,
    })
}

/// Evaluates one candidate: every finding is recorded, then a clean one is normalized and verified.
fn evaluate(root: &str, items: &[(Vec<String>, bool, &Entry)], claim: &Claim) -> Candidate {
    let mut issues = vec![];
    let mut files: BTreeMap<String, String> = BTreeMap::new();
    let mut folded: BTreeSet<String> = BTreeSet::new();
    let mut total = 0usize;
    for (segs, escapes, e) in items {
        let rel = segs.join("/");
        let shown = if rel.is_empty() {
            e.path.clone()
        } else {
            rel.clone()
        };
        if *escapes {
            issues.push(issue(&shown, "traversal", "leaves the package folder"));
            continue;
        }
        match e.kind {
            Kind::Directory => continue,
            Kind::Symlink => {
                issues.push(issue(&shown, "link", "is a link; packages hold files only"));
                continue;
            }
            Kind::Special => {
                issues.push(issue(
                    &shown,
                    "specialFile",
                    "is a device, pipe or socket; packages hold files only",
                ));
                continue;
            }
            Kind::File => {}
        }
        if executable(e, segs.last().map_or("", String::as_str)) {
            issues.push(issue(
                &shown,
                "executable",
                "is a program or executable; a skill package holds reviewed instructions and data only",
            ));
            continue;
        }
        if !folded.insert(rel.to_lowercase()) {
            issues.push(issue(
                &shown,
                "duplicatePath",
                "appears twice once paths are normalized",
            ));
            continue;
        }
        let Ok(text) = std::str::from_utf8(&e.bytes) else {
            issues.push(issue(&shown, "notText", "is not UTF-8 text"));
            continue;
        };
        if segs.len() > 5 || !manifest_path(&rel) {
            issues.push(issue(
                &shown,
                "invalidPath",
                "must be a relative path of letters, digits, '.', '_', '-' at most 5 folders deep",
            ));
            continue;
        }
        if e.bytes.len() > manifest::FILE_BYTES_MAX {
            issues.push(issue(
                &shown,
                "fileTooLarge",
                format!(
                    "is {} bytes; a skill file holds at most {} bytes",
                    e.bytes.len(),
                    manifest::FILE_BYTES_MAX
                ),
            ));
        }
        total += e.bytes.len();
        files.insert(rel, text.to_owned());
    }
    let file_count = files.len();
    if file_count > manifest::FILES_MAX {
        issues.push(issue(
            "",
            "tooManyFiles",
            format!(
                "holds {file_count} files; a package holds at most {}",
                manifest::FILES_MAX
            ),
        ));
    }
    if total > manifest::PACKAGE_BYTES_MAX {
        issues.push(issue(
            "",
            "packageTooLarge",
            format!(
                "holds {total} bytes; a package holds at most {}",
                manifest::PACKAGE_BYTES_MAX
            ),
        ));
    }
    let Some(instructions) = files.get(INSTRUCTIONS).cloned() else {
        issues.push(issue(
            INSTRUCTIONS,
            "missingInstructions",
            "a package has SKILL.md at its root",
        ));
        return rejected(root, issues, file_count, total);
    };
    let meta = front_matter(&instructions);
    let folder = root.rsplit('/').next().unwrap_or("");
    let name = meta
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::to_owned)
        .or_else(|| (!folder.is_empty()).then(|| folder.to_owned()))
        .unwrap_or_default();
    if name.is_empty() || name.chars().count() > 120 {
        issues.push(issue(
            INSTRUCTIONS,
            "metadata",
            "front matter needs a name of 1-120 characters",
        ));
    }
    let description = meta
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    if description.is_empty() || description.encode_utf16().count() > 1000 {
        issues.push(issue(
            INSTRUCTIONS,
            "metadata",
            "front matter needs a description of 1-1000 characters",
        ));
    }
    let key = meta
        .get("key")
        .and_then(|v| v.as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| slug(&name));
    if !manifest::valid_key(&key) {
        issues.push(issue(
            INSTRUCTIONS,
            "metadata",
            format!("the skill key \"{key}\" is not 2-63 lowercase letters, digits or hyphens starting with a letter; add a key to the front matter"),
        ));
    }
    let version = meta
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or(DEFAULT_VERSION)
        .to_owned();
    if !semver(&version) {
        issues.push(issue(
            INSTRUCTIONS,
            "metadata",
            "the version must be MAJOR.MINOR.PATCH",
        ));
    }
    let tools: Vec<String> = meta
        .get("required-tools")
        .or_else(|| meta.get("requiredTools"))
        .map(manifest::strings)
        .unwrap_or_default();
    for t in &tools {
        if !manifest::valid_tool(t) {
            issues.push(issue(
                INSTRUCTIONS,
                "metadata",
                format!("required tool \"{t}\" is not a built-in tool, http:<alias> or mcp:<alias>:<tool>"),
            ));
        }
    }
    if !issues.is_empty() {
        return rejected(root, issues, file_count, total);
    }
    let source_ref = claim.source_ref.as_ref().map(|r| {
        let full = if root.is_empty() {
            r.clone()
        } else {
            format!("{r}#{root}")
        };
        if full.chars().count() <= 500 {
            full
        } else {
            r.clone()
        }
    });
    let listed: Vec<(&str, &str, &str)> = files
        .iter()
        .map(|(p, c)| {
            (
                p.as_str(),
                if p == INSTRUCTIONS {
                    "instructions"
                } else {
                    "data"
                },
                c.as_str(),
            )
        })
        .collect();
    let package = json!({
        "manifest": {
            "schema": manifest::SCHEMA, "key": key, "name": name, "version": version,
            "description": description,
            "publisher": {"kind": claim.kind, "name": claim.name},
            "source": {"kind": claim.kind, "ref": source_ref},
            "requiredTools": tools, "inputs": [], "outputs": [],
            "compatibility": {"runtime": manifest::RUNTIME},
            "files": manifest::manifest_files(&listed),
        },
        "files": files.iter().map(|(p, c)| json!({"path": p, "content": c})).collect::<Vec<_>>(),
    });
    match manifest::parse(Some(&package), &claim.kind) {
        Ok(p) => Candidate {
            root: root.to_owned(),
            issues: vec![],
            package: Some(p),
            file_count,
            total_bytes: total,
        },
        Err(problem) => {
            let (_, _, detail) = problem.description();
            let mut issues = vec![issue("", "verification", detail)];
            if let crate::http::Problem::InvalidInput(_, errors) = &problem {
                for e in errors.as_array().into_iter().flatten().take(16) {
                    issues.push(issue(
                        e["path"].as_str().unwrap_or(""),
                        "verification",
                        e["message"].as_str().unwrap_or(""),
                    ));
                }
            }
            rejected(root, issues, file_count, total)
        }
    }
}

fn rejected(root: &str, mut issues: Vec<Value>, file_count: usize, total: usize) -> Candidate {
    issues.truncate(64);
    Candidate {
        root: root.to_owned(),
        issues,
        package: None,
        file_count,
        total_bytes: total,
    }
}

fn manifest_path(p: &str) -> bool {
    !p.is_empty()
        && p.split('/').all(|s| {
            let b = s.as_bytes();
            !b.is_empty()
                && b.len() <= 100
                && (b[0].is_ascii_alphanumeric() || b[0] == b'_')
                && b.iter()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(c))
        })
}

fn semver(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| {
            !p.is_empty()
                && p.len() <= 6
                && p.bytes().all(|b| b.is_ascii_digit())
                && (p == &"0" || !p.starts_with('0'))
        })
}

/// A skill key from a name: lowercase letters and digits, other runs become one hyphen.
pub(crate) fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-');
    out.chars()
        .take(63)
        .collect::<String>()
        .trim_end_matches('-')
        .to_owned()
}

fn unquote(s: &str) -> String {
    let s = s.trim();
    if s.len() >= 2
        && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')))
    {
        s[1..s.len() - 1].to_owned()
    } else {
        s.to_owned()
    }
}

/// The `---` front matter of a SKILL.md as flat key → string or list of strings. A small YAML
/// subset: `key: value`, quoted values, `[a, b]` and `- item` lists, `>`/`|` blocks.
pub(crate) fn front_matter(text: &str) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    let mut lines = text.lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return out;
    }
    let body: Vec<&str> = lines.take_while(|l| l.trim_end() != "---").collect();
    let mut i = 0;
    while i < body.len() {
        let line = body[i];
        i += 1;
        if line.starts_with([' ', '\t', '#']) || line.trim().is_empty() {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim().to_owned();
        let v = v.trim();
        let indented = |l: &&str| l.starts_with([' ', '\t']) || l.trim().is_empty();
        let value = if v.is_empty() {
            let mut items = vec![];
            while i < body.len() && indented(&body[i]) {
                if let Some(item) = body[i].trim().strip_prefix("- ") {
                    items.push(Value::String(unquote(item)));
                }
                i += 1;
            }
            Value::Array(items)
        } else if matches!(v, ">" | ">-" | "|" | "|-") {
            let mut parts = vec![];
            while i < body.len() && indented(&body[i]) {
                parts.push(body[i].trim());
                i += 1;
            }
            let joined = parts.join(if v.starts_with('>') { " " } else { "\n" });
            Value::String(joined.trim().to_owned())
        } else if let Some(inner) = v.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            Value::Array(
                inner
                    .split(',')
                    .map(unquote)
                    .filter(|s| !s.is_empty())
                    .map(Value::String)
                    .collect(),
            )
        } else {
            Value::String(unquote(v))
        };
        out.insert(key, value);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resources::skills::intake::archive::LIMITS;

    fn file(path: &str, text: &str) -> Entry {
        Entry {
            path: path.into(),
            kind: Kind::File,
            executable: false,
            bytes: text.as_bytes().to_vec(),
        }
    }
    fn claim() -> Claim {
        Claim {
            kind: "thirdParty".into(),
            name: "Example Labs".into(),
            source_ref: Some("https://skills.example.test/pack".into()),
        }
    }
    const MD: &str = "---\nname: Release Notes\ndescription: >\n  Writes release notes\n  from merged changes.\nrequired-tools: [task_details]\n---\n# Release notes\nList each change.\n";

    #[test]
    fn front_matter_reads_the_subset() {
        let m = front_matter(MD);
        assert_eq!(m["name"], json!("Release Notes"));
        assert_eq!(
            m["description"],
            json!("Writes release notes from merged changes.")
        );
        assert_eq!(m["required-tools"], json!(["task_details"]));
        let list = front_matter(
            "---\nname: 'x'\nrequired-tools:\n  - task_details\n  - workspace_read\n---\n",
        );
        assert_eq!(
            list["required-tools"],
            json!(["task_details", "workspace_read"])
        );
        assert!(front_matter("no front matter").is_empty());
        assert_eq!(slug("Release Notes v2!"), "release-notes-v2");
    }

    #[test]
    fn a_wrapped_folder_is_one_package_normalized_and_verified() {
        let o = candidates(
            &[
                file("notes/SKILL.md", MD),
                file("notes/data/terms.csv", "a,b\n"),
            ],
            Mode::Single,
            &claim(),
            &LIMITS,
        )
        .unwrap();
        assert_eq!(o.candidates.len(), 1);
        let c = &o.candidates[0];
        assert!(c.issues.is_empty(), "{:?}", c.issues);
        let p = c.package.as_ref().unwrap();
        assert_eq!(p.key(), "release-notes");
        assert_eq!(p.version(), "1.0.0");
        assert_eq!(p.publisher(), ("thirdParty", "Example Labs"));
        assert_eq!(p.files.len(), 2);
        assert_eq!(p.digest, manifest::package_digest(&p.manifest));
        assert_eq!(
            p.manifest["source"]["ref"],
            json!("https://skills.example.test/pack")
        );
    }

    #[test]
    fn a_parent_returns_a_result_for_each_sibling() {
        let o = candidates(
            &[
                file("pack/README.md", "about"),
                file("pack/one/SKILL.md", MD),
                file(
                    "pack/two/SKILL.md",
                    &MD.replace("Release Notes", "Second Skill"),
                ),
                file("pack/bad/SKILL.md", "---\nname: Bad\n---\nno description"),
                file("pack/bad/run.sh", "echo hi"),
                Entry {
                    kind: Kind::Symlink,
                    ..file("pack/bad/link", "../../etc")
                },
                file("pack/bad/Data.txt", "x"),
                file("pack/bad/data.txt", "y"),
            ],
            Mode::Parent,
            &claim(),
            &LIMITS,
        )
        .unwrap();
        assert_eq!(o.ignored, vec!["README.md".to_owned()]);
        let roots: Vec<_> = o
            .candidates
            .iter()
            .map(|c| (c.root.as_str(), c.package.is_some()))
            .collect();
        assert_eq!(roots, vec![("bad", false), ("one", true), ("two", true)]);
        let codes: BTreeSet<&str> = o.candidates[0]
            .issues
            .iter()
            .map(|i| i["code"].as_str().unwrap())
            .collect();
        assert_eq!(
            codes,
            ["duplicatePath", "executable", "link", "metadata"]
                .into_iter()
                .collect()
        );
        assert_eq!(
            o.candidates[1].package.as_ref().unwrap().key(),
            "release-notes"
        );
        assert_eq!(
            o.candidates[1].package.as_ref().unwrap().manifest["source"]["ref"],
            json!("https://skills.example.test/pack#one")
        );
    }

    #[test]
    fn traversal_executables_and_size_are_attributed_to_their_package() {
        let o = candidates(
            &[
                file("a/SKILL.md", MD),
                file("a/../../etc/passwd", "root"),
                file("b/SKILL.md", MD),
                file("b/big.txt", &"x".repeat(manifest::FILE_BYTES_MAX + 1)),
                file("c/SKILL.md", MD),
                Entry {
                    executable: true,
                    ..file("c/tool", "data")
                },
                file("d/SKILL.md", MD),
                file("d/elf.dat", "\x7fELF...."),
            ],
            Mode::Parent,
            &claim(),
            &LIMITS,
        )
        .unwrap();
        let codes: Vec<Vec<&str>> = o
            .candidates
            .iter()
            .map(|c| {
                c.issues
                    .iter()
                    .map(|i| i["code"].as_str().unwrap())
                    .collect()
            })
            .collect();
        assert_eq!(
            codes,
            vec![
                vec!["traversal"],
                vec!["fileTooLarge"],
                vec!["executable"],
                vec!["executable"]
            ]
        );
        // A path that escapes before naming any package refuses the whole upload.
        assert!(candidates(&[file("../SKILL.md", MD)], Mode::Parent, &claim(), &LIMITS).is_err());
        let many: Vec<Entry> = (0..17)
            .map(|i| file(&format!("p{i}/SKILL.md"), MD))
            .collect();
        assert!(matches!(
            candidates(&many, Mode::Parent, &claim(), &LIMITS),
            Err(Refusal::TooLarge(_))
        ));
    }

    #[test]
    fn a_zip_is_one_package_or_a_parent_by_where_skill_md_is() {
        let single = candidates(&[file("SKILL.md", MD)], Mode::Detect, &claim(), &LIMITS).unwrap();
        assert_eq!(single.candidates.len(), 1);
        assert_eq!(single.candidates[0].root, "");
        let parent = candidates(
            &[file("x/SKILL.md", MD), file("y/SKILL.md", MD)],
            Mode::Detect,
            &claim(),
            &LIMITS,
        )
        .unwrap();
        assert_eq!(parent.candidates.len(), 2);
        let empty = candidates(&[file("README.md", "x")], Mode::Single, &claim(), &LIMITS).unwrap();
        assert_eq!(
            empty.candidates[0].issues[0]["code"],
            json!("missingInstructions")
        );
    }
}
