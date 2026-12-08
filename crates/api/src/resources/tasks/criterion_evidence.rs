//! Cowork 22a (reuses ADR-0214): one acceptance criterion and one piece of evidence beside it.
//!
//! A live selection (`taskVersion`) proposes evidence from the task's admissible citation set for a
//! criterion of the version under review. A historical one (`transitionId`) reads the criterion and
//! evidence an acceptance receipt recorded, from the receipt's own snapshot. Either way the bytes
//! are resolved only through the evidence's recorded source (an artifact, or the immutable run-file
//! write that artifact holds), reauthorized in the same transaction, and checked against the digest
//! the evidence recorded. Reading never writes; acceptance stays on the transition handler.
use super::*;
use crate::{resources::input, tenants::issue};

/// Most characters of text returned; a longer text is truncated.
const TEXT_CHARS: usize = 65_536;
/// Most decoded width or height of a previewed PNG.
const PNG_SIDE: u32 = 8_192;
/// Every artifact is at most 5 MiB (schema); a PNG larger than this is not previewed.
const PNG_BYTES: usize = 5_242_880;

pub(in crate::resources) struct Selection {
    pub(in crate::resources) position: usize,
    pub(in crate::resources) criterion: String,
    pub(in crate::resources) version: Option<i64>,
    pub(in crate::resources) transition: Option<String>,
    pub(in crate::resources) evidence: Option<String>,
    pub(in crate::resources) sha: Option<String>,
}

pub(in crate::resources) fn parse(raw: &str, png: bool) -> Result<Selection, Problem> {
    let fields = super::super::query::fields(raw);
    let mut errors = Vec::new();
    let position = if fields.contains_key("position") {
        super::super::query::integer(&fields, "position", 0, 0, Some(99), &mut errors)
    } else {
        errors.push(issue(
            "position",
            "Invalid input: expected number, received NaN",
        ));
        0
    };
    let criterion = match fields.get("criterion") {
        Some(Value::String(s)) => {
            let n = s.encode_utf16().count();
            if n == 0 {
                errors.push(issue(
                    "criterion",
                    "Too small: expected string to have >=1 characters",
                ));
            } else if n > 2000 {
                errors.push(issue(
                    "criterion",
                    "Too big: expected string to have <=2000 characters",
                ));
            }
            s.clone()
        }
        Some(_) => {
            errors.push(issue(
                "criterion",
                "Invalid input: expected string, received array",
            ));
            String::new()
        }
        None => {
            errors.push(issue(
                "criterion",
                "Invalid input: expected string, received undefined",
            ));
            String::new()
        }
    };
    let version = fields.contains_key("taskVersion").then(|| {
        super::super::query::integer(
            &fields,
            "taskVersion",
            1,
            1,
            Some(i64::from(i32::MAX)),
            &mut errors,
        )
    });
    let uuid = |name: &str, errors: &mut Vec<Value>| {
        fields
            .contains_key(name)
            .then(|| super::super::query::uuid(&fields, name, errors).map(str::to_owned))
            .flatten()
    };
    let transition = uuid("transitionId", &mut errors);
    let evidence = uuid("evidenceId", &mut errors);
    if fields.contains_key("taskVersion") == fields.contains_key("transitionId") {
        errors.push(issue(
            "taskVersion",
            "Give exactly one of taskVersion or transitionId.",
        ));
    }
    if !fields.contains_key("evidenceId") && (png || fields.contains_key("taskVersion")) {
        errors.push(issue(
            "evidenceId",
            "Invalid input: expected string, received undefined",
        ));
    }
    let sha = if png {
        match fields.get("sha256").and_then(Value::as_str) {
            Some(s) if input::content_digest(s) => Some(s.to_owned()),
            _ => {
                errors.push(issue("sha256", "Invalid string: must match pattern"));
                None
            }
        }
    } else {
        None
    };
    let mut allowed = vec![
        "position",
        "criterion",
        "taskVersion",
        "transitionId",
        "evidenceId",
    ];
    if png {
        allowed.push("sha256");
    }
    input::check_keys(&fields, &allowed, &mut errors);
    if !errors.is_empty() {
        return Err(input::invalid(errors));
    }
    Ok(Selection {
        position: position as usize,
        criterion,
        version,
        transition,
        evidence,
        sha,
    })
}

/// The criterion at `position` of `criteria` must read exactly `text`.
fn check_criterion(criteria: &Value, sel: &Selection, version: &Value) -> Result<(), Problem> {
    let list = criteria.as_array().ok_or(Problem::Internal)?;
    let n = sel.position + 1;
    let Some(found) = list.get(sel.position) else {
        return Err(Problem::ValidationDetail(
            format!(
                "Version {version} has {} acceptance criteria; there is no criterion {n}.",
                list.len()
            ),
            json!([issue("position", "No criterion at this position.")]),
        ));
    };
    if found.as_str() != Some(sel.criterion.as_str()) {
        return Err(Problem::ValidationDetail(
            format!("Criterion {n} of version {version} reads differently. Reload the task."),
            json!([issue(
                "criterion",
                "Does not match the criterion at this position."
            )]),
        ));
    }
    Ok(())
}

fn preview(disposition: &str) -> Value {
    json!({"disposition":disposition,"observedMime":null,"observedSha256":null,"bytes":null,
        "truncated":false,"text":null,"comparison":null,"png":null})
}
fn no_source() -> Value {
    json!({"kind":"none","artifactId":null,"runId":null,"seq":null,"path":null,"newerSeq":null})
}

/// Width and height from a PNG's IHDR, read before anything is decoded.
fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 33 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let at = |i: usize| u32::from_be_bytes(bytes[i..i + 4].try_into().expect("4 bytes"));
    Some((at(16), at(20)))
}

/// A PNG is previewed only when it is within the byte and side bounds and decodes completely.
pub(in crate::resources) fn valid_png(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() > PNG_BYTES {
        return None;
    }
    let (w, h) = png_size(bytes)?;
    if w == 0 || h == 0 || w > PNG_SIDE || h > PNG_SIDE {
        return None;
    }
    let image = aicos_api_core::png::decode(bytes).ok()?;
    (image.width == w && image.height == h).then_some((w, h))
}

/// Inert text: UTF-8 without NUL, bounded to TEXT_CHARS characters.
pub(in crate::resources) fn inert_text(bytes: &[u8]) -> Option<(String, bool)> {
    let text = std::str::from_utf8(bytes).ok()?;
    if text.contains('\0') {
        return None;
    }
    let text = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    match text.char_indices().nth(TEXT_CHARS) {
        Some((cut, _)) => Some((text[..cut].to_owned(), true)),
        None => Some((text.to_owned(), false)),
    }
}

/// content_type, kind, stored sha256, size, run, computed sha256, bytes.
type ArtifactRow = (String, String, String, i32, Option<String>, String, Vec<u8>);
/// evidence_type, origin, artifact_uri, content_sha256, observed_at, as the receipt froze them.
type Snapshot = (
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
);

struct Resolved {
    source: Value,
    preview: Value,
    png: Option<Vec<u8>>,
}

/// Resolve the evidence's bytes through its recorded source, in the caller's transaction.
async fn resolve(
    ctx: &mut TenantScope,
    uri: Option<&str>,
    expected: Option<&str>,
) -> Result<Resolved, Problem> {
    let mut source = no_source();
    let Some(uri) = uri.filter(|u| !u.is_empty()) else {
        return Ok(Resolved {
            source,
            preview: preview("missing_bytes"),
            png: None,
        });
    };
    let Some(artifact) = uri
        .strip_prefix("artifact:")
        .and_then(crate::http::parsed_uuid)
        .map(|u| u.to_string())
    else {
        // A link outside the platform: nothing remote is fetched.
        source["kind"] = json!("external");
        return Ok(Resolved {
            source,
            preview: preview("unsupported_format"),
            png: None,
        });
    };
    source["kind"] = json!("artifact");
    source["artifactId"] = json!(artifact);
    let row: Option<ArtifactRow> = sqlx::query_as(
        "SELECT content_type,kind,sha256,size_bytes,run_id::text,'sha256:'||encode(sha256(bytes),'hex'),bytes
           FROM artifacts WHERE id=$1::text::uuid AND tenant_id=$2::text::uuid",
    )
    .bind(&artifact)
    .bind(&ctx.tenant)
    .fetch_optional(&mut *ctx.tx)
    .await?;
    let Some((mime, kind, stored, size, run, computed, bytes)) = row else {
        return Ok(Resolved {
            source,
            preview: preview("missing_bytes"),
            png: None,
        });
    };
    // The same restriction the artifact read applies: exports are for owners and admins.
    if kind == "data_export" && !privileged(&ctx.role) {
        return Ok(Resolved {
            source,
            preview: preview("access_lost"),
            png: None,
        });
    }
    if let Some(run) = &run {
        source["runId"] = json!(run);
        let visible = sqlx::query("SELECT 1 FROM agent_runs WHERE id=$1::text::uuid")
            .bind(run)
            .fetch_optional(&mut *ctx.tx)
            .await?
            .is_some();
        if !visible || !aicos_authz::can(&ctx.role, "run.read") {
            return Ok(Resolved {
                source,
                preview: preview("access_lost"),
                png: None,
            });
        }
    }
    let mut out = preview("digest_mismatch");
    out["observedMime"] = json!(mime);
    out["observedSha256"] = json!(computed);
    out["bytes"] = json!(size);
    if expected.is_none() || expected != Some(computed.as_str()) || stored != computed {
        return Ok(Resolved {
            source,
            preview: out,
            png: None,
        });
    }
    // One immutable write of a run file: the diff against the path's previous write, as of it.
    if let Some(run) = &run {
        let write: Option<(i32, String)> = sqlx::query_as(
            "SELECT seq,payload->>'path' FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid
               AND type='TOOL_SUCCEEDED' AND payload->>'tool' IN ('workspace_write','workspace_edit')
               AND payload->>'artifactId'=$3 AND coalesce(payload->>'path','')<>'' ORDER BY seq LIMIT 1",
        )
        .bind(&ctx.tenant)
        .bind(run)
        .bind(&artifact)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        if let Some((seq, path)) = write {
            let newer: Option<i32> = sqlx::query_scalar(
                "SELECT min(seq) FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid
                   AND type='TOOL_SUCCEEDED' AND payload->>'tool' IN ('workspace_write','workspace_edit','workspace_delete')
                   AND payload->>'path'=$3 AND seq>$4",
            )
            .bind(&ctx.tenant)
            .bind(run)
            .bind(&path)
            .bind(seq)
            .fetch_one(&mut *ctx.tx)
            .await?;
            let raw = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("path", &path)
                .append_pair("seq", &seq.to_string())
                .append_pair("upTo", &seq.to_string())
                .finish();
            let query = super::super::runs::files::Query::parse(&raw, true)?;
            let comparison = super::super::runs::files::view(ctx, run, query).await?;
            source["kind"] = json!("run_file");
            source["seq"] = json!(seq);
            source["path"] = json!(path);
            source["newerSeq"] = json!(newer);
            out["disposition"] = json!("diff");
            out["truncated"] = json!(comparison["diff"]["truncated"] == true);
            out["comparison"] = comparison;
            return Ok(Resolved {
                source,
                preview: out,
                png: None,
            });
        }
    }
    match mime.as_str() {
        "image/png" => match valid_png(&bytes) {
            Some((w, h)) => {
                out["disposition"] = json!("png");
                out["png"] = json!({"width":w,"height":h});
                return Ok(Resolved {
                    source,
                    preview: out,
                    png: Some(bytes),
                });
            }
            None => out["disposition"] = json!("unsupported_format"),
        },
        "text/plain; charset=utf-8" | "text/csv; charset=utf-8" => match inert_text(&bytes) {
            Some((text, truncated)) => {
                out["disposition"] = json!("text");
                out["text"] = json!(text);
                out["truncated"] = json!(truncated);
            }
            None => out["disposition"] = json!("unsupported_format"),
        },
        // HTML and anything else is active or unknown content: never rendered.
        _ => out["disposition"] = json!("unsupported_format"),
    }
    Ok(Resolved {
        source,
        preview: out,
        png: None,
    })
}

pub(in crate::resources) async fn project(
    ctx: &mut TenantScope,
    task_key: &str,
    sel: &Selection,
) -> Result<(Value, Option<Vec<u8>>), Problem> {
    let task = view(&mut ctx.tx, task_key, false).await?;
    let current = task["version"].clone();
    let mut dto = json!({"taskId":task_key,"currentTaskVersion":current,"position":sel.position,
        "criterion":sel.criterion,"transitionId":null,"assessment":null,"recordedEvidenceIds":null,
        "evidence":null,"source":no_source()});
    let (uri, expected) = if let Some(version) = sel.version {
        // Live: a proposed citation from the task's admissible evidence.
        dto["citation"] = json!("proposed");
        dto["taskVersion"] = json!(version);
        let id = sel.evidence.as_deref().ok_or(Problem::Internal)?;
        let rows = sqlx::query(include_str!("transition/citations.sql"))
            .bind(task_key)
            .bind(vec![id.to_owned()])
            .fetch_all(&mut *ctx.tx)
            .await?;
        let row = rows.first().ok_or(Problem::Missing)?;
        let uri: Option<String> = row.try_get("artifact_uri")?;
        let sha: Option<String> = row.try_get("content_sha256")?;
        dto["evidence"] = json!({"evidenceId":id,"evidenceType":row.try_get::<&str,_>("evidence_type")?,
            "origin":row.try_get::<&str,_>("origin")?,"artifactUri":uri,"expectedSha256":sha,
            "observedAt":row.try_get::<Option<&str>,_>("observed")?});
        if current.as_i64() != Some(version) {
            dto["preview"] = preview("stale_selection");
            return Ok((dto, None));
        }
        check_criterion(&task["acceptanceCriteria"], sel, &current)?;
        (uri, sha)
    } else {
        // Historical: the receipt's frozen criteria and its own evidence snapshot.
        let transition = sel.transition.as_deref().ok_or(Problem::Internal)?;
        dto["citation"] = json!("recorded");
        dto["transitionId"] = json!(transition);
        let receipt: Option<(i32, String)> = sqlx::query_as(
            "SELECT r.task_version,r.acceptance_criteria::text FROM task_acceptance_receipts r
               JOIN task_transitions t ON t.id=r.transition_id AND t.task_id=r.task_id AND t.to_state='accepted'
              WHERE r.transition_id=$1::text::uuid AND r.task_id=$2::text::uuid",
        )
        .bind(transition)
        .bind(task_key)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (version, criteria) = receipt.ok_or(Problem::Missing)?;
        let criteria: Value = serde_json::from_str(&criteria).map_err(|_| Problem::Internal)?;
        dto["taskVersion"] = json!(version);
        check_criterion(&criteria, sel, &json!(version))?;
        let assessed: Option<(String, String)> = sqlx::query_as(
            "SELECT assessment,criterion FROM task_acceptance_criterion_assessments
              WHERE transition_id=$1::text::uuid AND position=$2",
        )
        .bind(transition)
        .bind(sel.position as i32)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let recorded: Vec<String> = sqlx::query_scalar(
            "SELECT evidence_id::text FROM task_acceptance_criterion_evidence
              WHERE transition_id=$1::text::uuid AND position=$2 ORDER BY evidence_id",
        )
        .bind(transition)
        .bind(sel.position as i32)
        .fetch_all(&mut *ctx.tx)
        .await?;
        if let Some((assessment, text)) = &assessed {
            if *text != sel.criterion {
                return Err(Problem::ValidationDetail(
                    "The recorded assessment is for a different criterion.".into(),
                    json!([issue("criterion", "Does not match the assessed criterion.")]),
                ));
            }
            dto["assessment"] = json!(assessment);
        }
        dto["recordedEvidenceIds"] = json!(recorded);
        let Some(id) = sel.evidence.as_deref() else {
            if recorded.is_empty() {
                dto["preview"] = preview("none_recorded");
                return Ok((dto, None));
            }
            return Err(Problem::ValidationDetail(
                "Choose one of the evidence recorded for this criterion.".into(),
                json!([issue(
                    "evidenceId",
                    "Name evidence recorded for this criterion."
                )]),
            ));
        };
        // Evidence cited for a sibling criterion, or not at all, is not this criterion's.
        if !recorded.iter().any(|r| r == id) {
            return Err(Problem::Missing);
        }
        let snap: Option<Snapshot> = sqlx::query_as(
            "SELECT evidence_type,origin,artifact_uri,content_sha256,
                    to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
               FROM task_transition_evidence WHERE transition_id=$1::text::uuid AND evidence_id=$2::text::uuid",
        )
        .bind(transition)
        .bind(id)
        .fetch_optional(&mut *ctx.tx)
        .await?;
        let (kind, origin, uri, sha, observed) = snap.ok_or(Problem::Missing)?;
        dto["evidence"] = json!({"evidenceId":id,"evidenceType":kind,"origin":origin,"artifactUri":uri,
            "expectedSha256":sha,"observedAt":observed});
        (uri, sha)
    };
    let resolved = resolve(ctx, uri.as_deref(), expected.as_deref()).await?;
    dto["source"] = resolved.source;
    dto["preview"] = resolved.preview;
    Ok((dto, resolved.png))
}

const HEADERS: [(header::HeaderName, &str); 2] = [
    (header::CACHE_CONTROL, "no-store"),
    (
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; sandbox",
    ),
];

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let sel = parse(raw.as_deref().unwrap_or(""), false)?;
        let (dto, _) = project(&mut ctx, &key, &sel).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>((HEADERS, Entity(dto)).into_response())
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

/// The verified PNG bytes of one criterion's evidence, resolved and reauthorized afresh.
pub(super) async fn png(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("taskId", &key)?;
        let sel = parse(raw.as_deref().unwrap_or(""), true)?;
        let (dto, bytes) = project(&mut ctx, &key, &sel).await?;
        ctx.tx.commit().await?;
        let bytes = bytes
            .filter(|_| dto["preview"]["observedSha256"].as_str() == sel.sha.as_deref())
            .ok_or(Problem::Missing)?;
        Ok::<_, Problem>(
            (
                HEADERS,
                [
                    (header::CONTENT_TYPE, "image/png"),
                    (header::CONTENT_DISPOSITION, "inline"),
                ],
                bytes,
            )
                .into_response(),
        )
    }
    .await;
    result.unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 3×2 RGB PNG (8-bit, non-interlaced).
    const PNG: [u8; 73] = [
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x02, 0x08, 0x02, 0x00, 0x00, 0x00, 0x12,
        0x16, 0xf1, 0x4d, 0x00, 0x00, 0x00, 0x10, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xe0,
        0x12, 0x91, 0x83, 0x20, 0x06, 0x38, 0x0b, 0x00, 0x0d, 0xac, 0x01, 0x69, 0xf8, 0x51, 0x7e,
        0xdc, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];

    #[test]
    fn png_bounds() {
        assert_eq!(valid_png(&PNG), Some((3, 2)));
        let mut broken = PNG.to_vec();
        let n = broken.len();
        broken[n - 20] ^= 0xff;
        assert_eq!(valid_png(&broken), None);
        assert_eq!(valid_png(b"\x89PNG\r\n\x1a\n"), None);
        assert_eq!(valid_png(b"<svg/>"), None);
        // Declared sides beyond the bound are refused before anything is inflated.
        let mut huge = PNG.to_vec();
        huge[16..20].copy_from_slice(&(PNG_SIDE + 1).to_be_bytes());
        assert_eq!(valid_png(&huge), None);
    }

    #[test]
    fn text_is_inert_and_bounded() {
        assert_eq!(inert_text(b"a<b>"), Some(("a<b>".into(), false)));
        assert_eq!(inert_text(b"\xEF\xBB\xBFhi"), Some(("hi".into(), false)));
        assert_eq!(inert_text(b"a\0b"), None);
        assert_eq!(inert_text(&[0xff, 0xfe]), None);
        let long = "é".repeat(TEXT_CHARS + 5);
        let (cut, truncated) = inert_text(long.as_bytes()).unwrap();
        assert!(truncated);
        assert_eq!(cut.chars().count(), TEXT_CHARS);
    }

    #[test]
    fn query_needs_one_address() {
        assert!(parse("position=0&criterion=a&taskVersion=2&evidenceId=00000000-0000-4000-8000-000000000000", false).is_ok());
        assert!(
            parse(
                "position=0&criterion=a&transitionId=00000000-0000-4000-8000-000000000000",
                false
            )
            .is_ok()
        );
        assert!(parse("position=0&criterion=a&taskVersion=2", false).is_err());
        assert!(parse("position=0&criterion=a&taskVersion=2&transitionId=00000000-0000-4000-8000-000000000000&evidenceId=00000000-0000-4000-8000-000000000000", false).is_err());
        assert!(parse("position=0&criterion=a&taskVersion=2&evidenceId=00000000-0000-4000-8000-000000000000&extra=1", false).is_err());
        assert!(parse("position=0&criterion=a&taskVersion=2&evidenceId=00000000-0000-4000-8000-000000000000", true).is_err());
        assert!(parse(&format!("position=0&criterion=a&taskVersion=2&evidenceId=00000000-0000-4000-8000-000000000000&sha256=sha256:{}", "a".repeat(64)), true).is_ok());
    }
}
