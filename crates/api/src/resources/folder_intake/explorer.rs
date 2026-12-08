//! The multi-root explorer: every root granted to a project with its state, and a bounded search
//! by name across the listings already fetched from those roots' installations. A search cursor
//! is bound to the set of roots the caller may see; a change of that set makes it stale.
use super::*;
use axum::{
    extract::{Path, Query, State},
    response::Response,
};
use base64::Engine;
use std::collections::HashMap as Params;

const PAGE: i64 = 50;
/// At most this many matches are ever paged through for one query.
const SCAN: i64 = 2000;

fn roots_digest(active: &[(String, i32, i32)]) -> String {
    let mut sorted = active.to_vec();
    sorted.sort();
    let text: String = sorted
        .iter()
        .map(|(h, g, v)| format!("{h}:{g}:{v}\n"))
        .collect();
    sha(format!("aicos folder explorer roots v1\n{text}").as_bytes())
}

fn encode_cursor(digest: &str, offset: i64) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!("{}:{offset}", &digest[7..31]))
}

/// The offset a cursor names, provided it was issued for the same set of roots.
fn decode_cursor(cursor: &str, digest: &str) -> Result<i64, Problem> {
    let text = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cursor)
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .ok_or(Problem::Cursor)?;
    let (bound, offset) = text.split_once(':').ok_or(Problem::Cursor)?;
    let offset: i64 = offset
        .parse()
        .ok()
        .filter(|o| (1..SCAN).contains(o))
        .ok_or(Problem::Cursor)?;
    if bound != &digest[7..31] {
        return Err(coded(
            "folder_cursor_stale",
            "The folders you may see changed since this search began (a grant, folder or installation changed); search again.",
        ));
    }
    Ok(offset)
}

fn state(granted: bool, root_status: &str, installation_status: &str) -> &'static str {
    match (granted, root_status, installation_status) {
        (false, _, _) => "revoked",
        (_, "replaced", _) => "replaced",
        (_, _, "revoked") => "installation_revoked",
        _ => "active",
    }
}

pub(super) async fn explore(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(project): Path<String>,
    Query(q): Query<Params<String, String>>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let project = uuid_param("projectId", &project)?;
        let mut errors = Vec::new();
        for k in q.keys() {
            if k != "q" && k != "cursor" {
                errors.push(issue(k, "Unrecognized key"));
            }
        }
        let query = q.get("q").map(String::as_str);
        if query.is_some_and(|s| {
            !(1..=100).contains(&s.chars().count()) || s.chars().any(char::is_control)
        }) {
            errors.push(issue("q", "1-100 characters without control characters"));
        }
        if q.get("cursor").is_some_and(|c| c.len() > 200) || (q.contains_key("cursor") && query.is_none()) {
            errors.push(issue("cursor", "A cursor continues a search"));
        }
        if !errors.is_empty() {
            return Err(input::invalid(errors));
        }
        project_company(&mut ctx.tx, &project).await?;
        // Every grant of the project, newest decision first, with what each root is now. Roots
        // the caller cannot see (RLS) drop out.
        let rows = sqlx::query(concat!(
            "SELECT f.handle::text, f.label, f.generation, f.status AS root_status,
                    f.installation_id::text, i.status AS installation_status, g.version,
                    g.revoked_at IS NULL AS granted,
                    coalesce(i.last_seen_at > now() - interval '120 seconds', false) AS online,
                    coalesce(c.capabilities, '{}') AS caps,
                    EXISTS (SELECT 1 FROM project_folder_write_grants w
                             WHERE w.tenant_id = g.tenant_id AND w.project_id = g.project_id
                               AND w.root_id = g.root_id AND w.capability = 'stage'
                               AND public.file_batch_grant_current(w.tenant_id, w.id, w.version, 'stage')) AS stage,
                    (SELECT count(*) FROM folder_manifests m
                      WHERE m.tenant_id = f.tenant_id AND m.root_id = f.id
                        AND m.generation = f.generation
                        AND m.last_used_at >= now() - interval '30 days')::int AS listings,
                    (SELECT ",
            iso!("max(m.created_at)"),
            " FROM folder_manifests m
                      WHERE m.tenant_id = f.tenant_id AND m.root_id = f.id
                        AND m.generation = f.generation) AS listed
               FROM project_folder_grants g
               JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
               JOIN worker_installations i ON i.tenant_id = f.tenant_id AND i.id = f.installation_id
               LEFT JOIN folder_installation_capabilities c
                 ON c.tenant_id = i.tenant_id AND c.installation_id = i.id
              WHERE g.project_id = $1::text::uuid
              ORDER BY f.label, f.handle"
        ))
        .bind(&project)
        .fetch_all(&mut *ctx.tx)
        .await?;
        let mut active = Vec::new();
        let roots = rows
            .iter()
            .map(|r| {
                let s = state(
                    r.try_get("granted")?,
                    r.try_get("root_status")?,
                    r.try_get("installation_status")?,
                );
                let handle: String = r.try_get("handle")?;
                let generation: i32 = r.try_get("generation")?;
                let version: i32 = r.try_get("version")?;
                if s == "active" {
                    active.push((handle.clone(), generation, version));
                }
                let caps: Vec<String> = r.try_get("caps")?;
                Ok(json!({
                    "rootHandle": handle,
                    "label": r.try_get::<&str,_>("label")?,
                    "generation": generation,
                    "state": s,
                    "installationId": r.try_get::<&str,_>("installation_id")?,
                    "online": r.try_get::<bool,_>("online")?,
                    "grantVersion": version,
                    "intakeSupported": caps.iter().any(|c| c == "intake-v1"),
                    "batchOpsSupported": caps.iter().any(|c| c == "batch-ops-v2"),
                    "stagePermitted": s == "active" && r.try_get::<bool,_>("stage")?,
                    "listedAt": r.try_get::<Option<&str>,_>("listed")?,
                    "listings": r.try_get::<i32,_>("listings")?,
                }))
            })
            .collect::<Result<Vec<_>, Problem>>()?;
        let digest = roots_digest(&active);
        let offset = match q.get("cursor") {
            Some(c) => decode_cursor(c, &digest)?,
            None => 0,
        };
        let mut matches = Vec::new();
        let mut next = None;
        if let Some(needle) = query {
            // Only the latest listing of each directory of each active, granted root's current
            // generation; the predicates apply before the page is cut.
            let found = sqlx::query(
                "SELECT f.handle::text, f.label, m.id::text AS manifest, m.directory,
                        e.v->>'id' AS entry, e.v->>'name' AS name, e.v->>'kind' AS kind,
                        (e.v->>'sizeBytes')::bigint AS size
                   FROM project_folder_grants g
                   JOIN folder_roots f ON f.tenant_id = g.tenant_id AND f.id = g.root_id
                                      AND f.status = 'active'
                   JOIN worker_installations i ON i.tenant_id = f.tenant_id
                                              AND i.id = f.installation_id AND i.status = 'active'
                   CROSS JOIN LATERAL (
                     SELECT DISTINCT ON (x.directory) x.*
                       FROM folder_manifests x
                      WHERE x.tenant_id = f.tenant_id AND x.root_id = f.id
                        AND x.generation = f.generation
                        AND x.last_used_at >= now() - interval '30 days'
                      ORDER BY x.directory, x.created_at DESC, x.id) m
                   CROSS JOIN LATERAL jsonb_array_elements(m.entries) e(v)
                  WHERE g.project_id = $1::text::uuid AND g.revoked_at IS NULL
                    AND strpos(lower(e.v->>'name'), lower($2)) > 0
                  ORDER BY f.label, f.handle, m.directory, e.v->>'name', e.v->>'id'
                 OFFSET $3 LIMIT $4",
            )
            .bind(&project)
            .bind(needle)
            .bind(offset)
            .bind(PAGE + 1)
            .fetch_all(&mut *ctx.tx)
            .await?;
            for r in found.iter().take(PAGE as usize) {
                let directory: String = r.try_get("directory")?;
                let name: String = r.try_get("name")?;
                matches.push(json!({
                    "rootHandle": r.try_get::<&str,_>("handle")?,
                    "label": r.try_get::<&str,_>("label")?,
                    "manifestId": r.try_get::<&str,_>("manifest")?,
                    "entryId": r.try_get::<&str,_>("entry")?,
                    "path": join(&directory, &name),
                    "directory": directory,
                    "name": name,
                    "kind": r.try_get::<&str,_>("kind")?,
                    "sizeBytes": r.try_get::<Option<i64>,_>("size")?,
                }));
            }
            if found.len() as i64 > PAGE && offset + PAGE < SCAN {
                next = Some(encode_cursor(&digest, offset + PAGE));
            }
        }
        ctx.tx.commit().await?;
        Ok(ok_json(json!({
            "projectId": project,
            "roots": roots,
            "rootsDigest": digest,
            "delivery": delivery(),
            "writePermitted": aicos_authz::can(&ctx.role, "task.write"),
            "query": query,
            "matches": matches,
            "nextCursor": next,
        })))
    }
    .await;
    respond(&id, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursors_bind_to_the_visible_roots() {
        let a = roots_digest(&[("h1".into(), 1, 1), ("h2".into(), 2, 1)]);
        let b = roots_digest(&[("h2".into(), 2, 1), ("h1".into(), 1, 1)]);
        assert_eq!(a, b);
        let c = roots_digest(&[("h1".into(), 1, 2), ("h2".into(), 2, 1)]);
        assert_ne!(a, c);
        let cur = encode_cursor(&a, 50);
        assert_eq!(decode_cursor(&cur, &a).ok(), Some(50));
        assert!(decode_cursor(&cur, &c).is_err());
        assert!(decode_cursor("not a cursor", &a).is_err());
        assert!(decode_cursor(&encode_cursor(&a, 0), &a).is_err());
    }

    #[test]
    fn state_names_what_changed() {
        assert_eq!(state(true, "active", "active"), "active");
        assert_eq!(state(false, "active", "active"), "revoked");
        assert_eq!(state(true, "replaced", "active"), "replaced");
        assert_eq!(state(true, "active", "revoked"), "installation_revoked");
    }
}
