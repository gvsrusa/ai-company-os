//! Add, remove, reorder, enable or disable the references of one endpoint's key group as a new
//! revision (owner/admin, `policy.manage`). Only company-scoped vault references are accepted; a
//! value never passes through here. A stale `expectedRevision` is 412 and changes nothing.
use super::*;

struct Input {
    expected: i32,
    members: Vec<(String, bool)>,
}

fn reference_ok(s: &str) -> bool {
    s.strip_prefix("vault:").is_some_and(|n| {
        (3..=64).contains(&n.len())
            && n.as_bytes()[0].is_ascii_uppercase()
            && n.bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    })
}

fn input_data(req: &Request) -> Result<Input, Problem> {
    let obj = super::super::input::object(req)?;
    let mut errors = Vec::new();
    let expected = match obj.get("expectedRevision") {
        Some(v)
            if v.as_i64()
                .is_some_and(|n| (0..=i64::from(i32::MAX - 1)).contains(&n)) =>
        {
            v.as_i64().unwrap_or(0) as i32
        }
        other => {
            errors.push(issue(
                "expectedRevision",
                &format!(
                    "Invalid input: expected an integer >= 0 (0 when the endpoint has no group yet), received {}",
                    type_name(other)
                ),
            ));
            0
        }
    };
    let mut members: Vec<(String, bool)> = Vec::new();
    match obj.get("members").and_then(Value::as_array) {
        Some(items) if (1..=key_group::MAX_MEMBERS).contains(&items.len()) => {
            for (i, m) in items.iter().enumerate() {
                let Some(o) = m.as_object() else {
                    errors.push(issue(
                        &format!("members.{i}"),
                        "Invalid input: expected object",
                    ));
                    continue;
                };
                if let Some(k) = o
                    .keys()
                    .find(|k| !["credentialRef", "enabled"].contains(&k.as_str()))
                {
                    errors.push(issue(
                        &format!("members.{i}"),
                        &format!("Unrecognized key: \"{k}\""),
                    ));
                }
                let reference = o.get("credentialRef").and_then(Value::as_str);
                match reference {
                    Some(r) if reference_ok(r) => {
                        if members.iter().any(|(x, _)| x == r) {
                            errors.push(issue(
                                &format!("members.{i}.credentialRef"),
                                "each reference may appear once",
                            ));
                        }
                    }
                    _ => errors.push(issue(
                        &format!("members.{i}.credentialRef"),
                        "must be a company vault reference, vault:NAME (an environment reference or a value is not accepted)",
                    )),
                }
                let enabled = o.get("enabled").and_then(Value::as_bool);
                if enabled.is_none() {
                    errors.push(issue(
                        &format!("members.{i}.enabled"),
                        "Invalid input: expected boolean",
                    ));
                }
                if let (Some(r), Some(e)) = (reference, enabled) {
                    members.push((r.to_owned(), e));
                }
            }
        }
        _ => errors.push(issue(
            "members",
            &format!(
                "must be an ordered array of 1 to {} references",
                key_group::MAX_MEMBERS
            ),
        )),
    }
    super::super::input::check_keys(obj, &["expectedRevision", "members"], &mut errors);
    if !errors.is_empty() {
        return Err(super::super::input::invalid(errors));
    }
    Ok(Input { expected, members })
}

pub(super) async fn put(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path((company, endpoint)): Path<(String, String)>,
    req: Request,
) -> Response {
    save(&app, &id, &company, &endpoint, req)
        .await
        .unwrap_or_else(|e| e.response(&id))
}

async fn save(
    app: &App,
    id: &RequestId,
    company: &str,
    endpoint: &str,
    req: Request,
) -> Result<Response, Problem> {
    let mut ctx = scope(app, req.headers(), None, "policy.manage").await?;
    let company = uuid_param("companyId", company)?;
    let endpoint = uuid_param("endpointId", endpoint)?;
    let input = input_data(&req)?;
    ensure_company(&mut ctx.tx, &company).await?;
    if endpoints(&mut ctx.tx, &company, Some(&endpoint))
        .await?
        .is_empty()
    {
        return Err(Problem::Missing);
    }
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("model-key-group:{endpoint}"))
        .execute(&mut *ctx.tx)
        .await?;
    let current = group(&mut ctx.tx, &company, &endpoint).await?;
    let from = current.as_ref().map_or(0, |g| g.revision);
    if from != input.expected {
        return Err(Problem::PreconditionFailed(
            "The key group changed since you reviewed it. Reload and review the references again.",
            Some(from),
        ));
    }
    let refs: Vec<String> = input.members.iter().map(|(r, _)| r.clone()).collect();
    let found = references(&mut ctx.tx, &company, &refs).await?;
    let missing: Vec<Value> = refs
        .iter()
        .enumerate()
        .filter(|(_, r)| !found.contains_key(*r))
        .map(|(i, _)| {
            issue(
                &format!("members.{i}.credentialRef"),
                "not a secret of this company",
            )
        })
        .collect();
    if !missing.is_empty() {
        return Err(Problem::ValidationDetail(
            "Each reference must name a secret stored in this company's vault.".into(),
            Value::Array(missing),
        ));
    }
    let revision = from + 1;
    let group_id: String = match &current {
        None => {
            sqlx::query_scalar(
                "INSERT INTO model_key_groups(tenant_id,company_id,endpoint_id,created_by,updated_by)
                 VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$4::text::uuid) RETURNING id::text",
            )
            .bind(&ctx.tenant)
            .bind(&company)
            .bind(&endpoint)
            .bind(&ctx.user)
            .fetch_one(&mut *ctx.tx)
            .await?
        }
        Some(g) => {
            sqlx::query(
                "UPDATE model_key_groups SET revision=$2,updated_by=$3::text::uuid,updated_at=now()
                 WHERE id=$1::text::uuid",
            )
            .bind(&g.id)
            .bind(revision)
            .bind(&ctx.user)
            .execute(&mut *ctx.tx)
            .await?;
            g.id.clone()
        }
    };
    for (i, (reference, enabled)) in input.members.iter().enumerate() {
        sqlx::query(
            "INSERT INTO model_key_group_members(tenant_id,company_id,group_id,group_revision,position,credential_ref,enabled)
             VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7)",
        )
        .bind(&ctx.tenant)
        .bind(&company)
        .bind(&group_id)
        .bind(revision)
        .bind(i as i16 + 1)
        .bind(reference)
        .bind(enabled)
        .execute(&mut *ctx.tx)
        .await?;
    }
    let saved = group(&mut ctx.tx, &company, &endpoint)
        .await?
        .ok_or(Problem::Internal)?;
    let body = saved.body(&company, &endpoint);
    change::Change {
        tenant: &ctx.tenant,
        user: &ctx.user,
        id,
        key: &group_id,
        kind: "model_key_group",
        version: revision,
    }
    .record(
        &mut ctx.tx,
        "model_key_group.saved",
        "ModelKeyGroupSaved",
        // References and order only: never a secret value.
        json!({"companyId":company,"endpointId":endpoint,"fromRevision":from,"toRevision":revision,
            "members":body["members"]}),
        json!({"companyId":company,"endpointId":endpoint,"groupId":group_id,"revision":revision}),
    )
    .await?;
    ctx.tx.commit().await?;
    Ok(Entity(body).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_vault_references() {
        assert!(reference_ok("vault:OPENAI_KEY_1"));
        assert!(!reference_ok("env:OPENAI_KEY"));
        assert!(!reference_ok("vault:lower"));
        assert!(!reference_ok("vault:AB"));
        assert!(!reference_ok("sk-live-abcdef"));
        assert!(!reference_ok(&format!("vault:A{}", "B".repeat(64))));
    }
}
