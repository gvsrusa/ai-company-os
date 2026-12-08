//! cowork-file-batch: a real controlled root beside a sibling worktree, staged, published,
//! interrupted and reconciled on disk.
use super::*;
use std::os::unix::fs::{MetadataExt, symlink};

struct World {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    sibling: PathBuf,
    state: PathBuf,
    roots: Vec<Root>,
}

fn world() -> World {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("root");
    let sibling = tmp.path().join("root-sibling");
    for dir in [&root, &sibling] {
        fs::create_dir_all(dir.join("folder/old")).unwrap();
        fs::write(dir.join("folder/a.csv"), "a,1\n").unwrap();
        fs::write(dir.join("folder/b.csv"), "b,2\n").unwrap();
        fs::write(dir.join("folder/c.csv"), "c,3\n").unwrap();
        fs::write(dir.join("folder/d.csv"), "d,4\n").unwrap();
        fs::write(dir.join("folder/old/a.csv"), "old a\n").unwrap();
        fs::write(dir.join("folder/orders.csv"), "orders v4\n").unwrap();
        fs::write(dir.join("unrelated.txt"), "leave me\n").unwrap();
    }
    fs::write(tmp.path().join("outside.txt"), "outside\n").unwrap();
    symlink(tmp.path().join("outside.txt"), root.join("folder/link.csv")).unwrap();
    symlink(&sibling, root.join("escape")).unwrap();
    let state = tmp.path().join("state");
    let roots = vec![Root {
        handle: uuid::Uuid::new_v4().to_string(),
        label: "Customer files".into(),
        path: root.clone(),
        generation: 1,
        write: true,
    }];
    World {
        _tmp: tmp,
        root,
        sibling,
        state,
        roots,
    }
}

/// Every file, folder and link under `dir`, byte for byte, without following links.
fn tree(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    let mut out = BTreeMap::new();
    let mut stack = vec![dir.to_owned()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d).unwrap().flatten() {
            let p = e.path();
            let rel = p.strip_prefix(dir).unwrap().to_string_lossy().into_owned();
            let meta = fs::symlink_metadata(&p).unwrap();
            if meta.file_type().is_symlink() {
                out.insert(
                    rel,
                    fs::read_link(&p)
                        .unwrap()
                        .into_os_string()
                        .into_encoded_bytes(),
                );
            } else if meta.is_dir() {
                out.insert(rel + "/", vec![]);
                stack.push(p);
            } else {
                out.insert(rel, fs::read(&p).unwrap());
            }
        }
    }
    out
}

const BATCH: &str = "5d2f1a5e-1b7c-4e65-9a77-0f2b9b5e7c01";

fn op(id: u8, kind: &str, sources: &[&str], destination: Option<&str>) -> Value {
    json!({
        "operationId": format!("00000000-0000-4000-8000-0000000000{id:02}"),
        "kind": kind,
        "sources": sources,
        "destination": destination,
    })
}

fn stage_input(w: &World, ops: Vec<Value>) -> Value {
    json!({"kind": "stage", "batchId": BATCH, "handle": w.roots[0].handle, "generation": 1,
           "operations": ops})
}

fn staged(w: &World, ops: Vec<Value>) -> Value {
    match stage(&w.roots, &w.state, &stage_input(w, ops)) {
        Finish::Result(v) => v,
        Finish::Fail(r) => panic!("stage refused: {r}"),
    }
}

fn checks(m: &Value) -> Vec<String> {
    m["operations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["check"].as_str().unwrap().to_owned())
        .collect()
}

fn publication(w: &World, manifest: &Value, picks: &[(u8, Option<&str>)]) -> Value {
    let digest = manifest["manifestDigest"].as_str().unwrap();
    let sel: Vec<(String, Option<String>)> = picks
        .iter()
        .map(|(id, c)| {
            (
                format!("00000000-0000-4000-8000-0000000000{id:02}"),
                c.map(str::to_owned),
            )
        })
        .collect();
    json!({
        "kind": "publish", "batchId": BATCH, "handle": w.roots[0].handle, "generation": 1,
        "manifestDigest": digest,
        "selectionDigest": selection_digest(BATCH, digest, &sel),
        "operations": sel.iter().map(|(id, c)| json!({"operationId": id, "confirmation": c})).collect::<Vec<_>>(),
    })
}

fn run(w: &World, input: &Value) -> (Finish, Vec<Receipt>) {
    let mut got = Vec::new();
    let f = answer(&w.roots, &w.state, input, &mut |r| {
        got.push(r.clone());
        true
    });
    (f, got)
}

fn statuses(r: &[Receipt]) -> Vec<&'static str> {
    r.iter().map(|r| r.status).collect()
}

#[test]
fn staging_reports_every_check_and_leaves_the_root_unchanged() {
    let w = world();
    let before = tree(&w.root);
    let sibling = tree(&w.sibling);
    let m = staged(
        &w,
        vec![
            op(1, "move", &["folder/a.csv"], Some("folder/2026/a.csv")),
            op(2, "move", &["folder/old/a.csv"], Some("folder/2026/a.csv")),
            op(
                3,
                "merge",
                &["folder/c.csv", "folder/d.csv"],
                Some("folder/orders.csv"),
            ),
            op(4, "delete", &["folder/b.csv"], None),
            op(5, "move", &["folder/missing.csv"], Some("folder/x.csv")),
            op(6, "move", &["folder/link.csv"], Some("folder/y.csv")),
            op(7, "move", &["escape/folder/a.csv"], Some("folder/z.csv")),
            op(8, "move", &["../outside.txt"], Some("folder/w.csv")),
            op(9, "move", &["unrelated.txt"], Some("FOLDER/A.CSV")),
        ],
    );
    assert_eq!(
        checks(&m),
        [
            "collision",
            "collision",
            "overwrite",
            "delete",
            "source_missing",
            "refused",
            "refused",
            "refused",
            "collision"
        ]
    );
    let merged = &m["operations"][2];
    assert_eq!(merged["output"]["digest"], sha(b"c,3\nd,4\n"));
    assert_eq!(merged["destinationBefore"], sha(b"orders v4\n"));
    assert_eq!(tree(&w.root), before, "staging changed the root");
    assert_eq!(tree(&w.sibling), sibling);
    // The manifest names digests and relative paths, never the host path.
    assert!(!m.to_string().contains(w.root.to_str().unwrap()));
}

#[test]
fn a_name_differing_only_by_case_from_an_existing_file_is_a_collision() {
    let w = world();
    let m = staged(
        &w,
        vec![op(1, "move", &["folder/c.csv"], Some("folder/A.csv"))],
    );
    assert_eq!(checks(&m), ["collision"]);
}

#[test]
fn publication_changes_only_confirmed_paths() {
    let w = world();
    let sibling = tree(&w.sibling);
    let m = staged(
        &w,
        vec![
            op(1, "move", &["folder/a.csv"], Some("folder/2026/a.csv")),
            op(
                2,
                "merge",
                &["folder/c.csv", "folder/d.csv"],
                Some("folder/orders.csv"),
            ),
            op(3, "delete", &["folder/b.csv"], None),
        ],
    );
    assert_eq!(checks(&m), ["ready", "overwrite", "delete"]);
    // An overwrite or delete without its exact name changes nothing.
    let before = tree(&w.root);
    let (f, r) = run(&w, &publication(&w, &m, &[(1, None), (2, Some("orders"))]));
    assert!(matches!(f, Finish::Fail(_)));
    assert!(r.is_empty());
    assert_eq!(tree(&w.root), before);
    // A tampered selection digest changes nothing.
    let mut forged = publication(&w, &m, &[(1, None)]);
    forged["operations"] =
        json!([{"operationId": "00000000-0000-4000-8000-000000000003", "confirmation": "b.csv"}]);
    assert!(matches!(run(&w, &forged).0, Finish::Fail(_)));
    assert_eq!(tree(&w.root), before);
    // Publish the move and the confirmed overwrite; leave the delete out.
    let (f, r) = run(
        &w,
        &publication(&w, &m, &[(1, None), (2, Some("orders.csv"))]),
    );
    assert_eq!(f, Finish::Result(json!({})));
    assert_eq!(statuses(&r), ["applied", "applied"]);
    assert_eq!(
        fs::read(w.root.join("folder/2026/a.csv")).unwrap(),
        b"a,1\n"
    );
    assert!(!w.root.join("folder/a.csv").exists());
    assert_eq!(
        fs::read(w.root.join("folder/orders.csv")).unwrap(),
        b"c,3\nd,4\n"
    );
    assert_eq!(
        r[1].destination_after.as_deref(),
        Some(sha(b"c,3\nd,4\n").as_str())
    );
    assert_eq!(fs::read(w.root.join("folder/b.csv")).unwrap(), b"b,2\n");
    assert_eq!(
        fs::read(w.root.join("unrelated.txt")).unwrap(),
        b"leave me\n"
    );
    assert_eq!(tree(&w.sibling), sibling, "the sibling worktree changed");
    // Publishing again applies nothing twice.
    let ino = fs::metadata(w.root.join("folder/orders.csv"))
        .unwrap()
        .ino();
    let (_, r) = run(
        &w,
        &publication(&w, &m, &[(1, None), (2, Some("orders.csv"))]),
    );
    assert_eq!(statuses(&r), ["applied", "applied"]);
    assert_eq!(
        fs::metadata(w.root.join("folder/orders.csv"))
            .unwrap()
            .ino(),
        ino
    );
}

#[test]
fn changed_sources_and_new_destinations_are_not_overwritten() {
    let w = world();
    let m = staged(
        &w,
        vec![
            op(1, "move", &["folder/a.csv"], Some("folder/2026/a.csv")),
            op(2, "move", &["folder/c.csv"], Some("folder/new.csv")),
        ],
    );
    // Same name, changed bytes; and a destination created after staging.
    fs::write(w.root.join("folder/a.csv"), "a,1 edited\n").unwrap();
    fs::write(w.root.join("folder/new.csv"), "someone else\n").unwrap();
    let (_, r) = run(&w, &publication(&w, &m, &[(1, None), (2, None)]));
    assert_eq!(statuses(&r), ["changed_source", "changed_destination"]);
    assert_eq!(
        fs::read(w.root.join("folder/a.csv")).unwrap(),
        b"a,1 edited\n"
    );
    assert_eq!(
        fs::read(w.root.join("folder/new.csv")).unwrap(),
        b"someone else\n"
    );
    assert_eq!(fs::read(w.root.join("folder/c.csv")).unwrap(), b"c,3\n");
    assert!(!w.root.join("folder/2026").exists());
}

#[test]
fn a_crash_after_one_change_is_recovered_from_the_journal_without_reapplying() {
    let w = world();
    let sibling = tree(&w.sibling);
    let m = staged(
        &w,
        vec![
            op(1, "move", &["folder/a.csv"], Some("folder/2026/a.csv")),
            op(
                2,
                "move",
                &["folder/b.csv"],
                Some("folder/2026/b-orders.csv"),
            ),
        ],
    );
    let input = publication(&w, &m, &[(1, None), (2, None)]);
    let mut reported = Vec::new();
    // Die after the first change is on disk, before it is journaled or acknowledged.
    let crashed = publish_with(
        &w.roots,
        &w.state,
        &input,
        &mut |r| {
            reported.push(r.clone());
            true
        },
        &mut |_| Err(Crash),
    );
    assert!(crashed.is_err());
    assert!(reported.is_empty());
    let moved = w.root.join("folder/2026/a.csv");
    assert_eq!(fs::read(&moved).unwrap(), b"a,1\n");
    assert!(w.root.join("folder/b.csv").exists());
    let ino = fs::metadata(&moved).unwrap().ino();
    // Reconciliation reports what landed and what did not, changing nothing.
    let mut rec = input.clone();
    rec["kind"] = json!("reconcile");
    let before = tree(&w.root);
    let (_, r) = run(&w, &rec);
    assert_eq!(statuses(&r), ["applied", "untouched"]);
    assert_eq!(tree(&w.root), before);
    // The retry continues from the journal: the first change is not applied again.
    let (f, r) = run(&w, &input);
    assert_eq!(f, Finish::Result(json!({})));
    assert_eq!(statuses(&r), ["applied", "applied"]);
    assert_eq!(fs::metadata(&moved).unwrap().ino(), ino);
    assert_eq!(
        fs::read(w.root.join("folder/2026/b-orders.csv")).unwrap(),
        b"b,2\n"
    );
    assert_eq!(
        fs::read(w.root.join("unrelated.txt")).unwrap(),
        b"leave me\n"
    );
    assert_eq!(tree(&w.sibling), sibling);
}

#[test]
fn an_externally_changed_partial_result_stays_unresolved() {
    let w = world();
    let m = staged(
        &w,
        vec![op(1, "move", &["folder/a.csv"], Some("folder/2026/a.csv"))],
    );
    let input = publication(&w, &m, &[(1, None)]);
    assert_eq!(statuses(&run(&w, &input).1), ["applied"]);
    fs::write(w.root.join("folder/2026/a.csv"), "edited by hand\n").unwrap();
    let mut rec = input.clone();
    rec["kind"] = json!("reconcile");
    assert_eq!(statuses(&run(&w, &rec).1), ["needs_inspection"]);
    // A retry never writes over it either.
    assert_eq!(statuses(&run(&w, &input).1), ["needs_inspection"]);
    assert_eq!(
        fs::read(w.root.join("folder/2026/a.csv")).unwrap(),
        b"edited by hand\n"
    );
}

#[test]
fn a_stop_signal_ends_publication_before_the_next_change() {
    let w = world();
    let m = staged(
        &w,
        vec![
            op(1, "move", &["folder/a.csv"], Some("folder/x/a.csv")),
            op(2, "move", &["folder/b.csv"], Some("folder/x/b.csv")),
        ],
    );
    let mut got = Vec::new();
    publish(
        &w.roots,
        &w.state,
        &publication(&w, &m, &[(1, None), (2, None)]),
        &mut |r| {
            got.push(r.clone());
            false // the grant was revoked: stop
        },
    );
    assert_eq!(statuses(&got), ["applied"]);
    assert!(w.root.join("folder/b.csv").exists());
}

#[test]
fn read_only_roots_and_unknown_manifests_are_refused() {
    let mut w = world();
    let m = staged(
        &w,
        vec![op(1, "move", &["folder/a.csv"], Some("folder/z.csv"))],
    );
    let mut other = publication(&w, &m, &[(1, None)]);
    other["manifestDigest"] = json!(sha(b"another manifest"));
    assert!(matches!(run(&w, &other).0, Finish::Fail(_)));
    w.roots[0].write = false;
    assert!(matches!(
        stage(&w.roots, &w.state, &stage_input(&w, vec![])),
        Finish::Fail(_)
    ));
    assert!(matches!(
        run(&w, &publication(&w, &m, &[(1, None)])).0,
        Finish::Fail(_)
    ));
    assert!(w.root.join("folder/a.csv").exists());
}

#[test]
fn the_manifest_digest_is_the_canonical_text() {
    let ops = vec![Staged {
        operation_id: "00000000-0000-4000-8000-000000000001".into(),
        kind: "merge".into(),
        sources: vec![
            Source {
                path: "a b.csv".into(),
                digest: Some(sha(b"x")),
            },
            Source {
                path: "c.csv".into(),
                digest: None,
            },
        ],
        destination: Some("out.csv".into()),
        destination_before: Some("absent".into()),
        output: None,
        check: "source_missing".into(),
        reason: Some("gone".into()),
        intake: None,
        from: None,
    }];
    let text = format!(
        "aicos file batch manifest v1\n{BATCH}\nh\n3\nop 00000000-0000-4000-8000-000000000001 merge source_missing\nsrc {} a b.csv\nsrc - c.csv\ndst absent out.csv\nout - -\n",
        sha(b"x")
    );
    assert_eq!(manifest_digest(BATCH, "h", 3, &ops), sha(text.as_bytes()));
}

#[test]
fn import_and_copy_add_their_lines_only() {
    let base = Staged {
        operation_id: "00000000-0000-4000-8000-000000000001".into(),
        kind: "import".into(),
        sources: vec![Source {
            path: "n.txt".into(),
            digest: Some(sha(b"x")),
        }],
        destination: Some("in/n.txt".into()),
        destination_before: Some("absent".into()),
        output: Some(Output {
            digest: sha(b"x"),
            size_bytes: 1,
        }),
        check: "ready".into(),
        reason: None,
        intake: Some("i1".into()),
        from: None,
    };
    let mut copy = base.clone();
    copy.kind = "copy".into();
    copy.intake = None;
    copy.from = Some(("h2".into(), 4));
    let body = format!(
        "src {x} n.txt\ndst absent in/n.txt\nout {x} 1\n",
        x = sha(b"x")
    );
    let head = format!("aicos file batch manifest v1\n{BATCH}\nh\n3\n");
    let import =
        format!("{head}op 00000000-0000-4000-8000-000000000001 import ready\nintake i1\n{body}");
    let copied =
        format!("{head}op 00000000-0000-4000-8000-000000000001 copy ready\nfrom h2 4\n{body}");
    assert_eq!(
        manifest_digest(BATCH, "h", 3, &[base]),
        sha(import.as_bytes())
    );
    assert_eq!(
        manifest_digest(BATCH, "h", 3, &[copy]),
        sha(copied.as_bytes())
    );
}

#[test]
fn an_import_places_only_the_pinned_bytes_and_a_copy_keeps_its_source() {
    let mut w = world();
    let other = w._tmp.path().join("other");
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join("notes.txt"), "from the other root\n").unwrap();
    let other_handle = uuid::Uuid::new_v4().to_string();
    w.roots.push(Root {
        handle: other_handle.clone(),
        label: "Read-only notes".into(),
        path: other.clone(),
        generation: 2,
        write: false,
    });
    let item = uuid::Uuid::new_v4().to_string();
    let sent = b"sent by a person\n";
    crate::folder_intake::pin(
        &w.state,
        &w.roots[0].handle,
        &item,
        sent.len() as u64,
        &sha(sent),
        sent,
    )
    .unwrap();
    let missing = uuid::Uuid::new_v4().to_string();
    let mut import = op(1, "import", &["report.txt"], Some("folder/report.txt"));
    import["intakeItemId"] = json!(item);
    import["intakeDigest"] = json!(sha(sent));
    let mut gone = op(2, "import", &["gone.txt"], Some("folder/gone.txt"));
    gone["intakeItemId"] = json!(missing);
    gone["intakeDigest"] = json!(sha(b"never sent"));
    let mut cross = op(3, "copy", &["notes.txt"], Some("folder/notes.txt"));
    cross["sourceHandle"] = json!(other_handle);
    cross["sourceGeneration"] = json!(2);
    let same = op(4, "copy", &["folder/a.csv"], Some("folder/copy-of-a.csv"));
    let mut stale = op(5, "copy", &["notes.txt"], Some("folder/stale.txt"));
    stale["sourceHandle"] = json!(other_handle);
    stale["sourceGeneration"] = json!(1);
    let before_other = tree(&other);
    let m = staged(&w, vec![import, gone, cross, same, stale]);
    assert_eq!(
        checks(&m),
        ["ready", "source_missing", "ready", "ready", "refused"]
    );
    let (f, r) = run(&w, &publication(&w, &m, &[(1, None), (3, None), (4, None)]));
    assert_eq!(f, Finish::Result(json!({})));
    assert_eq!(statuses(&r), ["applied", "applied", "applied"]);
    assert_eq!(fs::read(w.root.join("folder/report.txt")).unwrap(), sent);
    assert_eq!(
        fs::read_to_string(w.root.join("folder/notes.txt")).unwrap(),
        "from the other root\n"
    );
    assert_eq!(
        fs::read_to_string(w.root.join("folder/copy-of-a.csv")).unwrap(),
        "a,1\n"
    );
    // A copy never removes its source, and the read-only root is untouched.
    assert!(w.root.join("folder/a.csv").exists());
    assert_eq!(tree(&other), before_other);
}

// ------------------------------------------------------------------ 10b: survivor guard

fn dup_world() -> (World, SurvivorGuard) {
    let w = world();
    fs::write(w.root.join("keep.csv"), "same\n").unwrap();
    fs::write(w.root.join("folder/copy one.csv"), "same\n").unwrap();
    fs::write(w.root.join("folder/copy two.csv"), "same\n").unwrap();
    // Same name as the survivor, different bytes: never a duplicate.
    fs::write(w.root.join("folder/keep.csv"), "other\n").unwrap();
    fs::hard_link(w.root.join("keep.csv"), w.root.join("folder/alias.csv")).unwrap();
    let g = SurvivorGuard {
        handle: w.roots[0].handle.clone(),
        generation: 1,
        path: "keep.csv".into(),
        digest: sha(b"same\n"),
        size_bytes: 5,
    };
    (w, g)
}

fn guarded_stage(w: &World, g: &SurvivorGuard, ops: Vec<Value>) -> Finish {
    let mut input = stage_input(w, ops);
    input["survivorGuard"] = json!(g);
    stage(&w.roots, &w.state, &input)
}

fn guarded_publication(w: &World, g: &SurvivorGuard, m: &Value, picks: &[(u8, &str)]) -> Value {
    let digest = m["manifestDigest"].as_str().unwrap();
    let sel: Vec<(String, Option<String>)> = picks
        .iter()
        .map(|(id, c)| {
            (
                format!("00000000-0000-4000-8000-0000000000{id:02}"),
                Some((*c).to_owned()),
            )
        })
        .collect();
    json!({
        "kind": "publish", "batchId": BATCH, "handle": w.roots[0].handle, "generation": 1,
        "manifestDigest": digest, "survivorGuard": g,
        "selectionDigest": reviewed_ops::guarded_selection_digest(BATCH, digest, g, &sel),
        "operations": sel.iter().map(|(id, c)| json!({"operationId": id, "confirmation": c})).collect::<Vec<_>>(),
    })
}

fn dup_ops() -> Vec<Value> {
    vec![
        op(1, "delete", &["folder/copy one.csv"], None),
        op(2, "delete", &["folder/copy two.csv"], None),
        op(3, "delete", &["folder/keep.csv"], None),
        op(4, "delete", &["folder/alias.csv"], None),
        op(5, "delete", &["keep.csv"], None),
    ]
}

fn staged_guarded(w: &World, g: &SurvivorGuard) -> Value {
    match guarded_stage(w, g, dup_ops()) {
        Finish::Result(m) => m,
        Finish::Fail(r) => panic!("stage refused: {r}"),
    }
}

#[test]
fn a_guarded_stage_admits_only_true_copies_of_a_holding_survivor() {
    let (w, g) = dup_world();
    let before = tree(&w.root);
    let m = staged_guarded(&w, &g);
    // Identical bytes under other names are removable; same name with other bytes, a hard
    // link of the survivor and the survivor itself are refused.
    assert_eq!(
        checks(&m),
        ["delete", "delete", "refused", "refused", "refused"]
    );
    assert_eq!(tree(&w.root), before);
    // A guarded cleanup only removes.
    let refused = guarded_stage(
        &w,
        &g,
        vec![op(1, "move", &["folder/a.csv"], Some("folder/z.csv"))],
    );
    assert!(matches!(refused, Finish::Fail(_)));
    // A changed survivor at stage time leaves nothing removable.
    fs::write(w.root.join("keep.csv"), "edited\n").unwrap();
    let m = staged_guarded(&w, &g);
    assert!(checks(&m).iter().all(|c| c == "refused"));
}

#[test]
fn a_guarded_publication_rechecks_the_survivor_before_each_removal() {
    let (w, g) = dup_world();
    let m = staged_guarded(&w, &g);
    let input = guarded_publication(&w, &g, &m, &[(1, "copy one.csv"), (2, "copy two.csv")]);
    // The survivor changes after the first removal: the second is refused, not forced.
    let mut got = Vec::new();
    let f = answer(&w.roots, &w.state, &input, &mut |r| {
        got.push(r.clone());
        if got.len() == 1 {
            fs::write(w.root.join("keep.csv"), "edited\n").unwrap();
        }
        true
    });
    assert_eq!(f, Finish::Result(json!({})));
    assert_eq!(statuses(&got), ["applied", "refused"]);
    assert!(!w.root.join("folder/copy one.csv").exists());
    assert_eq!(
        fs::read(w.root.join("folder/copy two.csv")).unwrap(),
        b"same\n"
    );
}

#[test]
fn a_changed_target_is_not_removed() {
    let (w, g) = dup_world();
    let m = staged_guarded(&w, &g);
    fs::write(w.root.join("folder/copy one.csv"), "replaced\n").unwrap();
    let (_, r) = run(&w, &guarded_publication(&w, &g, &m, &[(1, "copy one.csv")]));
    assert_eq!(statuses(&r), ["changed_source"]);
    assert_eq!(
        fs::read(w.root.join("folder/copy one.csv")).unwrap(),
        b"replaced\n"
    );
}

#[test]
fn a_guarded_batch_is_never_published_without_its_guard() {
    let (w, g) = dup_world();
    let before = tree(&w.root);
    let m = staged_guarded(&w, &g);
    // A direct, unguarded publish request.
    let (f, r) = run(&w, &publication(&w, &m, &[(1, Some("copy one.csv"))]));
    assert!(matches!(f, Finish::Fail(_)) && r.is_empty());
    // Another survivor than the one staged.
    let mut other = g.clone();
    other.path = "folder/copy two.csv".into();
    let (f, _) = run(
        &w,
        &guarded_publication(&w, &other, &m, &[(1, "copy one.csv")]),
    );
    assert!(matches!(f, Finish::Fail(_)));
    // The guard's v2 selection digest under a v1 check (an older worker) never matches.
    let input = guarded_publication(&w, &g, &m, &[(1, "copy one.csv")]);
    let sel = vec![(
        "00000000-0000-4000-8000-000000000001".to_owned(),
        Some("copy one.csv".to_owned()),
    )];
    assert_ne!(
        input["selectionDigest"].as_str().unwrap(),
        selection_digest(BATCH, m["manifestDigest"].as_str().unwrap(), &sel)
    );
    // A missing kept guard (journal lost) blocks publication.
    let dir = batch_dir(&w.state, &w.roots[0], BATCH).unwrap();
    fs::remove_file(dir.join("survivor.json")).unwrap();
    let (f, r) = run(&w, &input);
    assert!(matches!(f, Finish::Fail(_)) && r.is_empty());
    assert_eq!(tree(&w.root), before);
}

#[test]
fn a_crash_after_one_removal_reconciles_without_removing_again() {
    let (w, g) = dup_world();
    let m = staged_guarded(&w, &g);
    let input = guarded_publication(&w, &g, &m, &[(1, "copy one.csv"), (2, "copy two.csv")]);
    let crashed = publish_with(&w.roots, &w.state, &input, &mut |_| true, &mut |_| {
        Err(Crash)
    });
    assert!(crashed.is_err());
    assert!(!w.root.join("folder/copy one.csv").exists());
    let mut rec = input.clone();
    rec["kind"] = json!("reconcile");
    let (_, r) = run(&w, &rec);
    assert_eq!(statuses(&r), ["applied", "untouched"]);
    let (f, r) = run(&w, &input);
    assert_eq!(f, Finish::Result(json!({})));
    assert_eq!(statuses(&r), ["applied", "applied"]);
    assert_eq!(fs::read(w.root.join("keep.csv")).unwrap(), b"same\n");
}
