use super::*;

pub(super) async fn findings(
    run: &Run<'_>,
    tx: &mut Tx,
    kind: &str,
    mut pending: Detections,
    evaluated: Option<&HashSet<String>>,
    gone: &HashSet<String>,
    counts: &mut Drift,
) -> Result<(), Problem> {
    let company = run.company();
    let subject_type = match kind {
        "api_spec_drift" => "interface",
        "stale_repository" => "repository",
        "stale_dependency" => "dependency_edge",
        "consumer_missing_version" => "access_grant",
        _ => return Err(Problem::Internal),
    };
    let detected: Vec<_> = pending.keys().cloned().collect();
    let open=sqlx::query_as::<_,(String,String,String)>("SELECT id::text,subject_id::text,fingerprint FROM drift_findings WHERE company_id=$1::text::uuid AND kind=$2 AND resolved_at IS NULL FOR UPDATE")
        .bind(company).bind(kind).fetch_all(&mut **tx).await?;
    for (id, subject, fingerprint) in open {
        let detection = pending.get(&subject);
        if let Some(d) = detection.filter(|d| d.fingerprint == fingerprint) {
            sqlx::query("UPDATE drift_findings SET last_seen_at=date_trunc('milliseconds',clock_timestamp()), details=$2::text::jsonb WHERE id=$1::text::uuid")
                .bind(&id).bind(d.details.to_string()).execute(&mut **tx).await?;
            counts.still_open += 1;
            pending.remove(&subject);
        } else if detection.is_some()
            || evaluated.is_none_or(|seen| seen.contains(&subject))
            || gone.contains(&subject)
        {
            let reason = if detection.is_some() {
                "Superseded by a newer discrepancy on the same subject."
            } else if gone.contains(&subject) {
                "The interface source is no longer registered in a verified repository; it cannot be compared."
            } else {
                "No longer detected by reconciliation."
            };
            sqlx::query("UPDATE drift_findings SET resolved_at=date_trunc('milliseconds',clock_timestamp()),resolved_by=$2::text::uuid,resolution='no_longer_detected',resolution_reason=$3 WHERE id=$1::text::uuid")
                .bind(&id).bind(run.change.user).bind(reason).execute(&mut **tx).await?;
            Change {
                key: &id,
                kind: "drift_finding",
                ..run.change
            }
            .record_as(
                tx,
                run.actor(),
                "drift.no_longer_detected",
                "DriftNoLongerDetected",
                json!({"kind":kind,"subjectId":subject}),
                json!({"findingId":id,"companyId":company,"kind":kind,"subjectId":subject}),
            )
            .await?;
            counts.no_longer_detected += 1;
        }
    }
    let evaluated = evaluated.map(|seen| seen.iter().cloned().collect::<Vec<_>>());
    sqlx::query("UPDATE drift_findings SET acknowledgement_lapsed_at=date_trunc('milliseconds',clock_timestamp())
        WHERE company_id=$1::text::uuid AND kind=$2 AND resolution='resolved' AND acknowledgement_lapsed_at IS NULL
        AND ($3::text[] IS NULL OR subject_id=ANY($3::text[]::uuid[])) AND NOT (subject_id=ANY($4::text[]::uuid[]))")
        .bind(company).bind(kind).bind(evaluated).bind(detected).execute(&mut **tx).await?;
    for (subject, d) in pending {
        let inserted:Option<String>=sqlx::query_scalar("INSERT INTO drift_findings(tenant_id,company_id,kind,subject_type,subject_id,fingerprint,details,detected_by)
            SELECT $1::text::uuid,$2::text::uuid,$3,$4,$5::text::uuid,$6,$7::text::jsonb,$8::text::uuid
            WHERE NOT EXISTS (SELECT 1 FROM drift_findings WHERE company_id=$2::text::uuid AND kind=$3 AND subject_id=$5::text::uuid
                              AND fingerprint=$6 AND resolution='resolved' AND acknowledgement_lapsed_at IS NULL)
            RETURNING id::text").bind(run.change.tenant).bind(company).bind(kind).bind(subject_type).bind(&subject)
            .bind(&d.fingerprint).bind(d.details.to_string()).bind(run.change.user).fetch_optional(&mut **tx).await?;
        let Some(id) = inserted else {
            continue;
        };
        let reason = &d.details["reason"];
        Change{key:&id,kind:"drift_finding",..run.change}.record_as(tx,run.actor(),"drift.detected","DriftDetected",
            json!({"kind":kind,"subjectId":subject,"reason":reason}),json!({"findingId":id,"companyId":company,"kind":kind,"subjectId":subject,"reason":reason})).await?;
        counts.new_findings += 1;
        if kind == "api_spec_drift"
            && (run.actor() != "service" || aicos_authz::can("service", "knowledge.ingest"))
        {
            let version = d.details["publishedVersionId"]
                .as_str()
                .ok_or(Problem::Internal)?;
            counts.knowledge_marked_stale +=
                mark_stale(run, tx, &subject, version, &id, reason).await?;
            let restricted: Option<i32> =
                sqlx::query_scalar("SELECT auth.restricted_api_spec_knowledge($1::text::uuid)")
                    .bind(&subject)
                    .fetch_one(&mut **tx)
                    .await?;
            counts.restricted_knowledge_not_marked += i64::from(restricted.unwrap_or_default());
        }
    }
    Ok(())
}

async fn mark_stale(
    run: &Run<'_>,
    tx: &mut Tx,
    interface: &str,
    version: &str,
    finding: &str,
    reason: &Value,
) -> Result<usize, Problem> {
    let company = run.company();
    sqlx::query("SAVEPOINT knowledge_ingest")
        .execute(&mut **tx)
        .await?;
    let mark=async{
        let items:Vec<String>=sqlx::query_scalar("UPDATE knowledge_items SET status='stale' WHERE company_id=$1::text::uuid
            AND source_type='api_spec' AND status='current' AND origin_interface_version_id IN
            (SELECT id FROM interface_versions WHERE interface_id=$2::text::uuid) RETURNING id::text")
            .bind(company).bind(interface).fetch_all(&mut **tx).await?;
        if !items.is_empty(){
            Change{key:interface,kind:"interface",..run.change}.write(tx,run.actor(),"knowledge.marked_stale","KnowledgeMarkedStale",
                json!({"findingId":finding,"reason":reason,"count":items.len(),"items":&items[..items.len().min(100)]}),json!({"interfaceId":interface,"companyId":company})).await?;
        }
        Ok::<_,sqlx::Error>(items.len())
    }.await;
    crate::resources::knowledge::ingest::finish_stale_as(
        tx,
        &Change {
            key: version,
            kind: "interface_version",
            ..run.change
        },
        company,
        run.actor(),
        mark,
    )
    .await
}
