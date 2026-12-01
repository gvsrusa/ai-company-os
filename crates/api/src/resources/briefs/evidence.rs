use super::*;
use crate::resources::integration_input;
use aicos_render::Token;
use serde_json::Map;
use std::sync::LazyLock;

pub(super) static RENDERER_ID: LazyLock<String> = LazyLock::new(|| {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../../apps/api/package.json"))
            .expect("API package manifest");
    let deps = &manifest["dependencies"];
    format!(
        "chromium-headless@playwright-core-{}+axe-core-{}",
        deps["playwright-core"].as_str().expect("pinned Playwright"),
        deps["axe-core"].as_str().expect("pinned axe-core")
    )
});

/// ADR-0204: the renderer identity with the browser build that rendered `views`.
pub(super) fn renderer_id(views: &[aicos_render::Render]) -> String {
    match views.first() {
        Some(v) => format!("{}+chromium-{}", *RENDERER_ID, v.browser),
        None => RENDERER_ID.clone(),
    }
}

/// ADR-0204: browser versions the operator retired, with the reason; a render on one of them
/// is refused before any prototype is loaded.
pub(super) async fn retired_browsers(
    app: &crate::App,
) -> Result<Vec<(String, String)>, crate::http::Problem> {
    Ok(sqlx::query_as(
        "SELECT version, reason FROM runtime_retirements WHERE kind='browser' AND unretired_at IS NULL",
    )
    .fetch_all(&app.db)
    .await?)
}

pub(super) fn html<'a>(body: &'a Map<String, Value>, errors: &mut Vec<Value>) -> Option<&'a str> {
    let s = integration_input::string("html", body.get("html"), errors)?;
    let length = s.chars().count();
    if length < 20 {
        errors.push(issue(
            "html",
            "Too small: expected string to have >=20 characters",
        ));
    }
    if length > 200_000 {
        errors.push(issue(
            "html",
            "Too big: expected string to have <=200000 characters",
        ));
    }
    Some(s)
}

pub(super) fn tokens(stored: Option<&str>) -> anyhow::Result<Vec<Token>> {
    let Some(raw) = stored else {
        return Ok(Vec::new());
    };
    let tree = serde_json::from_str(raw)?;
    let parsed = aicos_api_core::design_tokens::flatten(&tree);
    anyhow::ensure!(parsed.errors.is_empty(), "stored design tokens are invalid");
    parsed
        .properties
        .into_iter()
        .map(|v| {
            Ok(Token {
                name: v["name"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("missing token name"))?
                    .to_owned(),
                value: v["css"]
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("missing CSS value"))?
                    .to_owned(),
            })
        })
        .collect()
}

/// Resume the authenticated tenant scope after the expensive browser work releases its DB connection.
pub(super) async fn transaction(app: &App, user: &str, tenant: &str) -> Result<Tx, Problem> {
    let mut tx = crate::identity::user_tx(app, user).await?;
    sqlx::query("SELECT set_config('app.tenant_id',$1,true)")
        .bind(tenant)
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

pub(super) enum Artifact {
    Html,
    Screenshot,
}

pub(super) async fn artifact(
    tx: &mut Tx,
    tenant: &str,
    company: &str,
    kind: Artifact,
    bytes: &[u8],
) -> Result<String, Problem> {
    let (kind, mime) = match kind {
        Artifact::Html => ("prototype", "text/html; charset=utf-8"),
        Artifact::Screenshot => ("screenshot", "image/png"),
    };
    Ok(sqlx::query_scalar(
        "INSERT INTO artifacts
        (tenant_id,company_id,kind,content_type,sha256,size_bytes,bytes)
        VALUES ($1::text::uuid,$2::text::uuid,$3,$4,$5,$6,$7) RETURNING id::text",
    )
    .bind(tenant)
    .bind(company)
    .bind(kind)
    .bind(mime)
    .bind(aicos_workspace::revision(bytes))
    .bind(i32::try_from(bytes.len()).map_err(|_| Problem::Internal)?)
    .bind(bytes)
    .fetch_one(&mut **tx)
    .await?)
}
