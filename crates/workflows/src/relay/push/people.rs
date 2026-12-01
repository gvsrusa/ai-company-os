use super::*;

pub(super) async fn roles(
    tx: &mut Tx,
    action: &str,
    allowed_roles: &[&str],
    except: Option<&str>,
) -> Result<Vec<String>> {
    let members = sqlx::query_as::<_, (String, String)>(
        "SELECT user_id::text,role FROM memberships
         WHERE tenant_id=auth.current_tenant_id() AND state='active'
           AND ($1::text IS NULL OR user_id<>$1::text::uuid) AND role=ANY($2::text[])",
    )
    .bind(except)
    .bind(allowed_roles)
    .fetch_all(&mut **tx)
    .await?;
    Ok(members
        .into_iter()
        .filter_map(|(user, role)| aicos_authz::can(&role, action).then_some(user))
        .collect())
}

pub(super) async fn suspended(tx: &mut Tx, ev: &Event) -> Result<Vec<Candidate>> {
    let (Some(user), Some(suspension)) = (payload_id(ev, "id"), payload_id(ev, "suspensionId"))
    else {
        return Ok(vec![]);
    };
    let role: Option<String> = sqlx::query_scalar(
        "SELECT m.role FROM membership_suspensions s JOIN memberships m
          ON m.tenant_id=s.tenant_id AND m.user_id=s.user_id
         WHERE s.id=$1::text::uuid AND s.user_id=$2::text::uuid AND m.state='suspended'
          AND NOT EXISTS (SELECT 1 FROM membership_reinstatements r
              WHERE r.tenant_id=s.tenant_id AND r.suspension_id=s.id)",
    )
    .bind(&suspension)
    .bind(&user)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(role) = role else {
        return Ok(vec![]);
    };
    let mut candidates = questions(tx, Some(&user), Some(&suspension), None).await?;
    if aicos_authz::can(&role, "task.review") {
        let tasks = sqlx::query_as::<_, Candidate>(
            "SELECT CASE WHEN t.state='failed' THEN 'failed_run' ELSE 'blocked_task' END,'task',
                 t.id::text,t.company_id::text,'takeover:'||$2::text||':task:'||t.id||':'
                    ||COALESCE(x.id::text,'v'||t.version),NULL::text[]
             FROM tasks t
             LEFT JOIN LATERAL (
                SELECT id,actor_id,actor_type FROM task_transitions WHERE task_id=t.id AND to_state=t.state
                ORDER BY created_at DESC,id DESC LIMIT 1
             ) x ON true
             LEFT JOIN LATERAL (
                SELECT initiated_by FROM agent_runs WHERE task_id=t.id
                ORDER BY created_at DESC,id DESC LIMIT 1
             ) r ON t.state='failed'
             WHERE (t.state='failed' AND COALESCE(r.initiated_by,t.created_by)=$1::text::uuid)
                OR (t.state='blocked' AND x.id IS NOT NULL AND
                   CASE WHEN x.actor_type='human' THEN x.actor_id ELSE t.created_by END=$1::text::uuid)",
        ).bind(&user).bind(&suspension).fetch_all(&mut **tx).await?;
        candidates.extend(tasks);
    }
    if aicos_authz::can(&role, "task.write") {
        let managers = roles(tx, "task.write", &["owner", "admin"], Some(&user)).await?;
        if !managers.is_empty() {
            let plans: Vec<Candidate> = sqlx::query_as(
                "SELECT 'plan_ready','plan_draft',d.id::text,d.company_id::text,
                     'takeover:'||$2::text||':plan:'||d.id||':'||d.planning_run_id||
                     COALESCE(':review:'||a.id::text,''),$3::text[]
                  FROM plan_drafts d LEFT JOIN LATERAL (
                     SELECT id,assignee_id FROM plan_review_assignments
                      WHERE tenant_id=d.tenant_id AND draft_id=d.id ORDER BY revision DESC LIMIT 1
                  ) a ON true
                  WHERE d.status='ready' AND COALESCE(a.assignee_id,d.created_by)=$1::text::uuid
                  ORDER BY d.created_at,d.id",
            )
            .bind(&user)
            .bind(&suspension)
            .bind(managers)
            .fetch_all(&mut **tx)
            .await?;
            candidates.extend(plans);
        }
    }
    Ok(candidates)
}

pub(super) async fn questions(
    tx: &mut Tx,
    user: Option<&str>,
    suspension: Option<&str>,
    request: Option<&str>,
) -> Result<Vec<Candidate>> {
    let rows = sqlx::query(
        "SELECT c.id::text AS request,c.company_id::text AS company,d.id::text AS decision,
                a.id::text AS assignment,COALESCE(a.assignee_id,c.requested_by)::text AS holder,
                m.role,m.state,s.id::text AS suspension
         FROM capability_requests c
         JOIN LATERAL (
           SELECT id FROM capability_decisions WHERE request_id=c.id AND to_state='needs_clarification'
           ORDER BY created_at DESC,id DESC LIMIT 1
         ) d ON true
         LEFT JOIN LATERAL (
           SELECT id,assignee_id FROM capability_question_assignments WHERE decision_id=d.id
           ORDER BY created_at DESC,id DESC LIMIT 1
         ) a ON true
         LEFT JOIN memberships m ON m.tenant_id=c.tenant_id AND m.user_id=COALESCE(a.assignee_id,c.requested_by)
         LEFT JOIN LATERAL (
           SELECT id FROM membership_suspensions s WHERE s.tenant_id=m.tenant_id AND s.user_id=m.user_id
            AND NOT EXISTS (SELECT 1 FROM membership_reinstatements r WHERE r.suspension_id=s.id AND r.tenant_id=s.tenant_id)
           ORDER BY created_at DESC,id DESC LIMIT 1
         ) s ON m.state='suspended'
         WHERE c.state='needs_clarification'
            AND ($1::text IS NULL OR c.id=$1::text::uuid)
            AND ($2::text IS NULL OR COALESCE(a.assignee_id,c.requested_by)=$2::text::uuid)",
    ).bind(request).bind(user).fetch_all(&mut **tx).await?;
    let mut candidates = Vec::new();
    for row in rows {
        let request: String = row.try_get("request")?;
        let company: String = row.try_get("company")?;
        let decision: &str = row.try_get("decision")?;
        let assignment: Option<&str> = row.try_get("assignment")?;
        let holder: String = row.try_get("holder")?;
        let role: Option<&str> = row.try_get("role")?;
        let state: Option<&str> = row.try_get("state")?;
        let open_suspension: Option<&str> = row.try_get("suspension")?;
        let assignment = assignment.unwrap_or("requester");
        let cause = match (role, state) {
            (None | Some("service"), _) => Some("not_a_member"),
            (_, Some("suspended")) => match open_suspension {
                Some(id) => Some(id),
                None => continue,
            },
            (_, Some("active")) if aicos_authz::can(role.unwrap_or_default(), "catalog.write") => {
                None
            }
            (_, Some("active")) => Some("role_cannot_answer"),
            _ => Some("invited"),
        };
        let (episode, recipients) = match (cause, suspension) {
            (None, None) => (format!("question:{}:{assignment}", decision), vec![holder]),
            (Some(cause), required) if required.is_none_or(|id| open_suspension == Some(id)) => {
                let owners = roles(tx, "tenant.read", &["owner"], Some(&holder)).await?;
                (
                    format!("stranded:{}:{assignment}:{cause}", decision),
                    owners,
                )
            }
            _ => continue,
        };
        if !recipients.is_empty() {
            candidates.push((
                "capability_question".into(),
                "capability_request".into(),
                request,
                company,
                episode,
                Some(recipients),
            ));
        }
    }
    Ok(candidates)
}
