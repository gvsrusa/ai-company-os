//! Chromium screenshot and accessibility evidence for design concepts and implementation reviews.
pub mod browser;
mod driver;
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use driver::{Driver, ORIGIN, guid};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf};
use tokio::sync::{Mutex, OnceCell};

#[derive(Serialize, Deserialize)]
pub struct Token {
    pub name: String,
    pub value: String,
}

#[derive(Serialize, Deserialize)]
pub struct Violation {
    pub id: String,
    pub impact: Option<String>,
    pub help: String,
    pub nodes: u32,
}

pub struct Render {
    pub viewport: &'static str,
    pub width: u32,
    pub height: u32,
    pub png: Vec<u8>,
    pub violations: Vec<Violation>,
    pub critical: u32,
    pub serious: u32,
    pub css_vars: BTreeMap<String, String>,
    /// ADR-0204: the browser build that rendered this view.
    pub browser: String,
}

pub struct Renderer {
    node: PathBuf,
    script: PathBuf,
    axe: PathBuf,
    axe_source: OnceCell<String>,
    driver: Mutex<Option<Driver>>,
}

impl Renderer {
    pub fn new(node: PathBuf, script: PathBuf, axe: PathBuf) -> Self {
        Self {
            node,
            script,
            axe,
            axe_source: OnceCell::new(),
            driver: Mutex::new(None),
        }
    }

    pub async fn close(&self) {
        if let Some(driver) = self.driver.lock().await.take() {
            driver.close().await;
        }
    }

    /// Render `html` at each viewport. `retired` lists browser versions the operator retired,
    /// with the reason: a browser that reports one of them renders nothing (ADR-0204).
    pub async fn render(
        &self,
        html: &str,
        tokens: &[Token],
        retired: &[(String, String)],
    ) -> Result<Vec<Render>> {
        for t in tokens {
            let key = t.name.strip_prefix("--").unwrap_or("");
            let safe = (1..=250).contains(&key.len())
                && key
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                && (1..=600).contains(&t.value.len())
                && t.value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"#.,%() \"_-".contains(&c));
            ensure!(
                safe,
                "unsafe design token {}",
                serde_json::to_string(&t.name)?
            );
        }
        let mut guard = self.driver.lock().await;
        let axe = self
            .axe_source
            .get_or_try_init(|| tokio::fs::read_to_string(&self.axe))
            .await
            .context("could not load axe-core")?;
        let mut driver = match guard.take() {
            Some(driver) => driver,
            None => Driver::launch(&self.node, &self.script).await?,
        };
        if let Some((version, reason)) = retired.iter().find(|(v, _)| *v == driver.version) {
            *guard = Some(driver);
            bail!("runtime_retired: browser {version} is retired ({reason}); nothing was rendered");
        }
        let mut renders = Vec::new();
        for (viewport, width, height) in [("desktop", 1440, 900), ("narrow", 390, 844)] {
            match render_viewport(&mut driver, html, tokens, axe, viewport, width, height).await {
                Ok(view) => renders.push(view),
                Err(e) => {
                    driver.close().await;
                    return Err(e);
                }
            }
        }
        *guard = Some(driver);
        Ok(renders)
    }
}

async fn evaluate(driver: &mut Driver, frame: &str, expression: &str, html: &str) -> Result<Value> {
    let r = driver
        .call(
            frame,
            "evaluateExpression",
            json!({"expression":expression,"arg":{"value":{"v":"undefined"},"handles":[]}}),
            html,
        )
        .await?;
    Ok(r["value"].clone())
}

const APPLY: &str = r#"(list => {
  const root = document.documentElement;
  for (const t of list) root.style.setProperty(t.name,t.value);
  const cs = getComputedStyle(root);
  return JSON.stringify(Object.fromEntries(list.map(t=>[t.name,cs.getPropertyValue(t.name).trim()])));
})"#;
const AUDIT: &str = r#"axe.run({runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']}}).then(report=>JSON.stringify(report.violations.map(v=>({id:v.id,impact:v.impact,help:v.help,nodes:v.nodes.length}))))"#;

async fn render_viewport(
    driver: &mut Driver,
    html: &str,
    tokens: &[Token],
    axe: &str,
    viewport: &'static str,
    width: u32,
    height: u32,
) -> Result<Render> {
    let options = json!({
        "viewport": {"width": width, "height": height},
        "offline": true,
        "javaScriptEnabled": true,
        "acceptDownloads": "deny",
        "serviceWorkers": "block"
    });
    let r = driver
        .call(&driver.browser.clone(), "newContext", options, html)
        .await?;
    let context = guid(&r, "context")?;
    driver
        .call(
            context,
            "setNetworkInterceptionPatterns",
            json!({"patterns":[{"glob":"**/*"}]}),
            html,
        )
        .await?;
    let p = driver.call(context, "newPage", json!({}), html).await?;
    let page = guid(&p, "page")?;
    let frame = guid(driver.initializer(page)?, "mainFrame")?.to_owned();
    driver
        .call(
            &frame,
            "goto",
            json!({"url":ORIGIN,"waitUntil":"load"}),
            html,
        )
        .await?;
    let mut css_vars = BTreeMap::<String, String>::new();
    if !tokens.is_empty() {
        let result = evaluate(
            driver,
            &frame,
            &format!("{APPLY}({})", serde_json::to_string(tokens)?),
            html,
        )
        .await?;
        css_vars = serde_json::from_str(result["s"].as_str().context("invalid CSS result")?)?;
        let missing: Vec<_> = tokens
            .iter()
            .filter(|t| css_vars.get(&t.name).is_none_or(String::is_empty))
            .map(|t| t.name.as_str())
            .collect();
        if !missing.is_empty() {
            bail!("design tokens were not applied: {}", missing.join(", "));
        }
    }
    let full = evaluate(
        driver,
        &frame,
        "document.documentElement.scrollHeight",
        html,
    )
    .await?["n"]
        .as_u64()
        .context("invalid document height")?;
    let capture = if full <= 4000 {
        json!({"type":"png","fullPage":true})
    } else {
        json!({"type":"png","clip":{"x":0,"y":0,"width":width,"height":4000}})
    };
    let shot = driver.call(page, "screenshot", capture, html).await?;
    let png = STANDARD.decode(shot["binary"].as_str().context("missing screenshot")?)?;
    evaluate(driver, &frame, axe, html).await?;
    let report = evaluate(driver, &frame, AUDIT, html).await?;
    let violations: Vec<Violation> = serde_json::from_str(
        report["s"]
            .as_str()
            .context("invalid accessibility report")?,
    )?;
    let count = |level: &str| {
        violations
            .iter()
            .filter(|v| v.impact.as_deref() == Some(level))
            .count() as u32
    };
    driver.call(context, "close", json!({}), html).await?;
    driver.clear_context();
    Ok(Render {
        browser: driver.version.clone(),
        viewport,
        width,
        height,
        png,
        critical: count("critical"),
        serious: count("serious"),
        violations,
        css_vars,
    })
}
