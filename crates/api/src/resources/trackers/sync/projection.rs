use super::*;

pub(super) enum Decision {
    Matched,
    Push,
    Pull {
        title: Option<String>,
        description: Option<String>,
        cancel: bool,
    },
    Conflict(&'static str),
}
pub(super) fn clip(s: &str, limit: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(limit).collect::<Vec<_>>())
}
pub(super) fn project(p: &Prepared, i: &Issue) -> Decision {
    let title = clip(i.title.trim_matches(input::js_whitespace), 300);
    let title = (!title.is_empty() && title != p.title).then_some(title);
    let description = clip(&i.body, 10000);
    let description = (description != p.description).then_some(description);
    if matches!(p.state.as_str(), "accepted" | "cancelled") {
        return if i.state == "open" || title.is_some() || description.is_some() {
            Decision::Conflict("task_closed")
        } else {
            Decision::Matched
        };
    }
    let cancel = i.state == "closed";
    if cancel && p.state == "in_review" {
        return Decision::Conflict("closed_in_review");
    }
    if cancel
        && !matches!(
            p.state.as_str(),
            "proposed" | "ready" | "blocked" | "failed"
        )
    {
        return Decision::Conflict("closed_not_cancellable");
    }
    if !cancel && title.is_none() && description.is_none() {
        Decision::Matched
    } else {
        Decision::Pull {
            title,
            description,
            cancel,
        }
    }
}
pub(super) fn decide(p: &Prepared, i: &Issue) -> Decision {
    let local = p.link["localVersionSynced"]
        .as_i64()
        .is_none_or(|n| i64::from(p.version) > n);
    let external = p.link["externalUpdatedAt"]
        .as_str()
        .is_none_or(|s| i.updated_at.as_str() > s);
    match (local, external) {
        (false, false) => Decision::Matched,
        (true, false) => Decision::Push,
        (false, true) => project(p, i),
        (true, true) => match project(p, i) {
            Decision::Matched => Decision::Matched,
            _ if p.link["conflictPolicy"] == "manual" => Decision::Conflict("both_changed"),
            _ if p.link["conflictPolicy"] == "platform_wins" => Decision::Push,
            decision => decision,
        },
    }
}
pub(super) async fn push(
    p: &Prepared,
    tracker: &Tracker,
    issue: &mut Issue,
) -> Result<Vec<&'static str>, github::ReadError> {
    let mut labels: Vec<String> = issue
        .labels
        .iter()
        .filter(|s| !s.starts_with("aicos:source:"))
        .cloned()
        .collect();
    labels.push(format!("aicos:source:{}", p.source));
    let reason = match p.state.as_str() {
        "accepted" => Some("completed"),
        "cancelled" => Some("not_planned"),
        _ => None,
    };
    let state = if reason.is_some() { "closed" } else { "open" };
    let mut fields = vec![];
    if p.title != issue.title {
        fields.push("title");
    }
    if p.description != issue.body {
        fields.push("body");
    }
    if state != issue.state {
        fields.push("state");
    }
    let mut old = issue.labels.clone();
    let mut new = labels.clone();
    old.sort();
    new.sort();
    if old.join("\n") != new.join("\n") {
        fields.push("labels");
    }
    if !fields.is_empty() {
        let mut body = json!({"title":p.title,"body":p.description,"state":state,"labels":labels});
        if let Some(reason) = reason {
            body["state_reason"] = json!(reason);
        }
        *issue = tracker
            .issue(Method::PATCH, Some(p.number), Some(&body))
            .await?;
    }
    Ok(fields)
}
