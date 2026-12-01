use super::*;
use sqlx::postgres::PgRow;
use zeroize::Zeroizing;

async fn token(
    run: &Run<'_>,
    ctx: &mut TenantScope,
    row: &PgRow,
) -> Result<Option<Zeroizing<String>>, Problem> {
    if row.try_get::<&str, _>("provider")? == "local_git" {
        return Ok(None);
    }
    let reference: Option<&str> = row.try_get("credential_ref")?;
    if row.try_get::<Option<&str>, _>("connection_provider")? != Some("github")
        || row.try_get::<Option<&str>, _>("status")? != Some("active")
        || reference.is_none()
    {
        return Err(Problem::ResourceConflict(
            "The repository has no active connection.",
        ));
    }
    secrets::credential(run.app, ctx, run.company(), reference, "the API").await
}

pub(super) async fn inspect(
    run: &Run<'_>,
    counts: &mut Drift,
) -> Result<(Detections, HashSet<String>), Problem> {
    let mut ctx = run.scope().await?;
    let mut rows=sqlx::query("SELECT i.id::text, i.name, i.source_path, r.id::text AS repository_id,
        r.owner_name,r.repo_name,r.source_uri,r.default_branch,r.provider,c.provider AS connection_provider,c.status,c.credential_ref,
        v.id::text AS version_id,v.contract_digest,v.semantic_version
        FROM interfaces i JOIN repositories r ON r.id=i.source_repository_id
        LEFT JOIN connections c ON c.id=r.connection_id AND c.company_id=r.company_id
        LEFT JOIN LATERAL (SELECT id,contract_digest,semantic_version FROM interface_versions WHERE interface_id=i.id
                           ORDER BY published_at DESC,id DESC LIMIT 1) v ON true
        WHERE i.company_id=$1::text::uuid AND i.source_path IS NOT NULL AND r.verification_status='verified' AND r.default_branch IS NOT NULL
        ORDER BY i.created_at,i.id LIMIT 501")
        .bind(run.company()).fetch_all(&mut *ctx.tx).await?;
    counts.interfaces_truncated = rows.len() > 500;
    rows.truncate(500);
    let mut tokens = HashMap::new();
    for row in &rows {
        let repository: &str = row.try_get("repository_id")?;
        if let std::collections::hash_map::Entry::Vacant(entry) =
            tokens.entry(repository.to_owned())
        {
            entry.insert(
                token(run, &mut ctx, row)
                    .await
                    .map_err(|e| e.description().2.to_owned()),
            );
        }
    }
    ctx.tx.commit().await?;
    let mut evaluated = HashSet::new();
    let mut detected = Detections::new();
    for row in rows {
        run.keep_lease().await?;
        let Some(version) = row.try_get::<Option<&str>, _>("version_id")? else {
            continue;
        };
        counts.interfaces_checked += 1;
        let id: &str = row.try_get("id")?;
        let repository: &str = row.try_get("repository_id")?;
        let token = match tokens.get(repository).ok_or(Problem::Internal)? {
            Ok(t) => t.as_ref().map(|v| v.as_str()),
            Err(e) => {
                counts.failed.push(failure(id, e));
                continue;
            }
        };
        let path: &str = row.try_get("source_path")?;
        let reference: &str = row.try_get("default_branch")?;
        let published: &str = row.try_get("contract_digest")?;
        let file = repositories::file::read(
            run.app,
            row.try_get("owner_name")?,
            row.try_get("repo_name")?,
            path,
            reference,
            token,
        )
        .await;
        let (reason, digest, sha) = match file {
            Ok(Some(file)) => {
                let digest = serde_json::from_str(&String::from_utf8_lossy(&file.content))
                    .ok()
                    .map(|v| aicos_catalog::digest(&v));
                let reason = match digest.as_deref() {
                    None => Some("unparseable"),
                    Some(d) if d != published => Some("content_differs"),
                    _ => None,
                };
                (reason, digest, Some(file.sha))
            }
            Ok(None) => (Some("missing"), None, None),
            Err(e) => {
                counts.failed.push(failure(id, &e));
                continue;
            }
        };
        evaluated.insert(id.to_owned());
        if let Some(reason) = reason {
            let identity = json!({"v":version,"digest":digest,"reason":reason});
            let details = json!({"reason":reason,"interfaceName":row.try_get::<&str,_>("name")?,"repositoryId":repository,
                "sourceUri":row.try_get::<&str,_>("source_uri")?,"path":path,"ref":reference,"blobSha":sha,
                "sourceDigest":digest,"publishedVersionId":version,"publishedVersion":row.try_get::<&str,_>("semantic_version")?,"publishedDigest":published});
            detected.insert(id.to_owned(), Detection::new(identity, details));
        }
    }
    Ok((detected, evaluated))
}
