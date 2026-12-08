//! The schedule presets (revision 1) and `GET /v1/companies/{company_id}/routine-presets`.
//!
//! A preset is product content, not tenant data: a named way to write a five-field cron
//! expression from a few parameters. The expression a preset yields is what 19b previews,
//! approves and stores; the preset id, revision and parameters are recorded as provenance.
use super::{Problem, RequestId, scope};
use crate::{App, http::Entity, tenants::issue};
use axum::{
    extract::{Extension, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value, json};

/// The revision of the preset catalog below. A change to what a preset yields is a new revision.
pub(super) const REVISION: i64 = 1;

pub(super) struct Preset {
    pub id: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub params: &'static [&'static str],
}

pub(super) const PRESETS: [Preset; 5] = [
    Preset {
        id: "hourly",
        title: "Every hour",
        description: "At a set minute past each hour.",
        params: &["minute"],
    },
    Preset {
        id: "daily",
        title: "Every day",
        description: "Once a day at a set time.",
        params: &["time"],
    },
    Preset {
        id: "weekdays",
        title: "Weekdays",
        description: "Monday to Friday at a set time.",
        params: &["time"],
    },
    Preset {
        id: "weekly",
        title: "Weekly",
        description: "One weekday at a set time.",
        params: &["weekday", "time"],
    },
    Preset {
        id: "custom",
        title: "Custom",
        description: "A five-field cron expression.",
        params: &["expression"],
    },
];

/// The chosen preset with its normalized parameters and the cron expression it yields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Chosen {
    pub id: &'static str,
    pub title: &'static str,
    pub params: Value,
    pub expression: String,
}

impl Chosen {
    pub(super) fn json(&self) -> Value {
        json!({"id": self.id, "revision": REVISION, "title": self.title,
               "params": self.params, "expression": self.expression})
    }
}

pub(super) fn catalog_json() -> Value {
    json!(
        PRESETS
            .iter()
            .map(
                |p| json!({"id": p.id, "revision": REVISION, "title": p.title,
                            "description": p.description, "parameters": p.params})
            )
            .collect::<Vec<_>>()
    )
}

/// `HH:MM` (24-hour) as (hour, minute).
fn time(v: Option<&Value>) -> Option<(u32, u32)> {
    let s = v?.as_str()?;
    let (h, m) = s.split_once(':')?;
    if h.len() != 2 || m.len() != 2 || !h.bytes().chain(m.bytes()).all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (h < 24 && m < 60).then_some((h, m))
}

fn small(v: Option<&Value>, max: u64) -> Option<u64> {
    let v = v?;
    v.as_u64().filter(|n| *n <= max && v.is_u64())
}

/// Strict `{presetId, presetRevision, …parameters}`; every issue is pushed to `errors`.
pub(super) fn parse(v: Option<&Value>, errors: &mut Vec<Value>) -> Option<Chosen> {
    let Some(o) = v.and_then(Value::as_object) else {
        errors.push(issue(
            "preset",
            "Expected {presetId, presetRevision, …parameters}",
        ));
        return None;
    };
    let Some(p) = o
        .get("presetId")
        .and_then(Value::as_str)
        .and_then(|id| PRESETS.iter().find(|p| p.id == id))
    else {
        errors.push(issue(
            "preset.presetId",
            "Expected one of hourly, daily, weekdays, weekly, custom",
        ));
        return None;
    };
    if o.get("presetRevision").and_then(Value::as_i64) != Some(REVISION) {
        errors.push(issue(
            "preset.presetRevision",
            &format!("The preset catalog is at revision {REVISION}; reload the presets"),
        ));
        return None;
    }
    let keys: Vec<&str> = ["presetId", "presetRevision"]
        .iter()
        .chain(p.params)
        .copied()
        .collect();
    let extra: Vec<&String> = o.keys().filter(|k| !keys.contains(&k.as_str())).collect();
    if !extra.is_empty() {
        errors.push(issue(
            "preset",
            &format!(
                "Unrecognized key for {}: {}",
                p.id,
                extra
                    .iter()
                    .map(|k| k.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        ));
        return None;
    }
    let at = |errors: &mut Vec<Value>| {
        let t = time(o.get("time"));
        if t.is_none() {
            errors.push(issue("preset.time", "Expected a 24-hour time as HH:MM"));
        }
        t
    };
    let mut params = Map::new();
    let expression = match p.id {
        "hourly" => {
            let Some(m) = small(o.get("minute"), 59) else {
                errors.push(issue(
                    "preset.minute",
                    "Expected a whole minute from 0 to 59",
                ));
                return None;
            };
            params.insert("minute".into(), json!(m));
            format!("{m} * * * *")
        }
        "daily" | "weekdays" => {
            let (h, m) = at(errors)?;
            params.insert("time".into(), json!(format!("{h:02}:{m:02}")));
            let days = if p.id == "weekdays" { "1-5" } else { "*" };
            format!("{m} {h} * * {days}")
        }
        "weekly" => {
            let day = small(o.get("weekday"), 6);
            if day.is_none() {
                errors.push(issue(
                    "preset.weekday",
                    "Expected a weekday from 0 (Sunday) to 6 (Saturday)",
                ));
            }
            let (h, m) = at(errors)?;
            let d = day?;
            params.insert("weekday".into(), json!(d));
            params.insert("time".into(), json!(format!("{h:02}:{m:02}")));
            format!("{m} {h} * * {d}")
        }
        _ => {
            let Some(e) = o.get("expression").and_then(Value::as_str) else {
                errors.push(issue("preset.expression", "Expected a cron expression"));
                return None;
            };
            params.insert("expression".into(), json!(e));
            e.to_owned()
        }
    };
    Some(Chosen {
        id: p.id,
        title: p.title,
        params: Value::Object(params),
        expression,
    })
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "company.read").await?;
        let company = super::super::oneshot::company(&mut ctx.tx, &raw).await?;
        ctx.tx.commit().await?;
        Ok::<_, Problem>(
            Entity(json!({"companyId": company, "revision": REVISION, "items": catalog_json()}))
                .into_response(),
        )
    }
    .await
    .unwrap_or_else(|e| e.response(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chosen(v: Value) -> Result<Chosen, Vec<Value>> {
        let mut errors = vec![];
        parse(Some(&v), &mut errors).ok_or(errors)
    }

    #[test]
    fn each_preset_yields_one_cron_expression() {
        let h = chosen(json!({"presetId":"hourly","presetRevision":1,"minute":15})).unwrap();
        assert_eq!(h.expression, "15 * * * *");
        let d = chosen(json!({"presetId":"daily","presetRevision":1,"time":"07:30"})).unwrap();
        assert_eq!(d.expression, "30 7 * * *");
        let w = chosen(json!({"presetId":"weekdays","presetRevision":1,"time":"18:05"})).unwrap();
        assert_eq!(w.expression, "5 18 * * 1-5");
        let k = chosen(json!({"presetId":"weekly","presetRevision":1,"weekday":1,"time":"09:00"}))
            .unwrap();
        assert_eq!(k.expression, "0 9 * * 1");
        assert_eq!(k.params, json!({"weekday":1,"time":"09:00"}));
        let c = chosen(json!({"presetId":"custom","presetRevision":1,"expression":"0 */2 * * *"}))
            .unwrap();
        assert_eq!(c.expression, "0 */2 * * *");
        assert_eq!(c.json()["revision"], json!(1));
    }

    #[test]
    fn presets_are_strict() {
        for bad in [
            json!({"presetId":"hourly","presetRevision":1,"minute":60}),
            json!({"presetId":"hourly","presetRevision":1,"minute":1.5}),
            json!({"presetId":"daily","presetRevision":1,"time":"7:30"}),
            json!({"presetId":"daily","presetRevision":1,"time":"24:00"}),
            json!({"presetId":"weekly","presetRevision":1,"weekday":7,"time":"09:00"}),
            json!({"presetId":"daily","presetRevision":2,"time":"09:00"}),
            json!({"presetId":"daily","presetRevision":1,"time":"09:00","minute":3}),
            json!({"presetId":"manual","presetRevision":1}),
            json!({"presetId":"custom","presetRevision":1}),
            json!("daily"),
        ] {
            assert!(chosen(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_catalog_lists_every_preset_at_its_revision() {
        let c = catalog_json();
        let ids: Vec<_> = c
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["hourly", "daily", "weekdays", "weekly", "custom"]);
        assert!(
            c.as_array()
                .unwrap()
                .iter()
                .all(|p| p["revision"] == json!(1))
        );
    }
}
