//! The pinned Playwright driver uses length-prefixed JSON on private stdin/stdout pipes.
//! Only the initial document navigation receives HTML. Every other intercepted request is denied.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

pub(super) const ORIGIN: &str = "https://prototype.invalid/";
const CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) fn guid<'a>(object: &'a Value, key: &str) -> Result<&'a str> {
    object[key]["guid"]
        .as_str()
        .context("browser driver returned no channel")
}

pub(super) struct Driver {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    sequence: u64,
    objects: HashMap<String, Value>,
    pub browser: String,
    /// ADR-0204: the browser build as the browser itself reports it.
    pub version: String,
}

impl Driver {
    pub async fn launch(node: &Path, script: &Path) -> Result<Self> {
        let mut child = Command::new(node)
            .arg(script)
            .arg("run-driver")
            .env_remove("NODE_DEBUG")
            .env_remove("DEBUG")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("the Playwright driver could not be started")?;
        let input = child.stdin.take().context("driver stdin missing")?;
        let output = BufReader::new(child.stdout.take().context("driver stdout missing")?);
        let mut driver = Self {
            child,
            input,
            output,
            sequence: 0,
            objects: HashMap::new(),
            browser: String::new(),
            version: String::new(),
        };
        let result = driver
            .call("", "initialize", json!({"sdkLanguage":"javascript"}), "")
            .await?;
        let pw = guid(&result, "playwright")?;
        let chromium = guid(driver.initializer(pw)?, "chromium")?.to_owned();
        let result = driver
            .call(
                &chromium,
                "launch",
                json!({"headless":true,"args":["--disable-gpu","--no-first-run"]}),
                "",
            )
            .await?;
        driver.browser = guid(&result, "browser")?.to_owned();
        driver.version = driver
            .objects
            .get(&driver.browser)
            .and_then(|b| b["version"].as_str())
            .map(|v| v.chars().filter(|c| !c.is_control()).take(300).collect())
            .filter(|v: &String| !v.is_empty())
            .context("the browser did not report its version")?;
        driver.objects.clear();
        Ok(driver)
    }

    pub fn initializer(&self, guid: &str) -> Result<&Value> {
        self.objects
            .get(guid)
            .context("browser driver did not initialize the channel")
    }

    async fn send(&mut self, guid: &str, method: &str, params: Value) -> Result<u64> {
        self.sequence += 1;
        let bytes = serde_json::to_vec(
            &json!({"id":self.sequence,"guid":guid,"method":method,"params":params,"metadata":{"timeout":15000}}),
        )?;
        self.input.write_u32_le(u32::try_from(bytes.len())?).await?;
        self.input.write_all(&bytes).await?;
        self.input.flush().await?;
        Ok(self.sequence)
    }

    async fn receive(&mut self) -> Result<Value> {
        let len = self.output.read_u32_le().await? as usize;
        ensure!(
            len <= 128 * 1024 * 1024,
            "browser driver response exceeded the frame limit"
        );
        let mut buf = vec![0; len];
        self.output.read_exact(&mut buf).await?;
        Ok(serde_json::from_slice(&buf)?)
    }

    async fn event(&mut self, message: &Value, html: &str) -> Result<()> {
        let p = &message["params"];
        match message["method"].as_str() {
            Some("__create__") => {
                let init = &p["initializer"];
                let state = match p["type"].as_str() {
                    Some("Playwright") => json!({"chromium": init["chromium"]}),
                    Some("Page") => json!({"mainFrame": init["mainFrame"]}),
                    Some("Browser") => json!({"version": init["version"]}),
                    Some("Request") => {
                        json!(init["url"] == ORIGIN && init["isNavigationRequest"] == true)
                    }
                    Some("Route") => json!({"request": init["request"]}),
                    _ => return Ok(()),
                };
                let key = p["guid"].as_str().context("invalid channel id")?;
                self.objects.insert(key.into(), state);
            }
            Some("__dispose__") => {
                if let Some(key) = message["guid"].as_str() {
                    self.objects.remove(key);
                }
            }
            Some("route") => {
                let route = guid(p, "route")?;
                let request = guid(self.initializer(route)?, "request")?;
                if self.initializer(request)?.as_bool() == Some(true) {
                    let headers = json!([
                        {"name": "content-type", "value": "text/html; charset=utf-8"},
                        {"name": "content-security-policy", "value": CSP}
                    ]);
                    let response =
                        json!({"status": 200, "headers": headers, "body": html, "isBase64": false});
                    self.send(route, "fulfill", response).await?;
                } else {
                    self.send(route, "abort", json!({})).await?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub async fn call(
        &mut self,
        guid: &str,
        method: &str,
        params: Value,
        html: &str,
    ) -> Result<Value> {
        tokio::time::timeout(CALL_TIMEOUT, async {
            let id = self.send(guid, method, params).await?;
            loop {
                let message = self.receive().await?;
                if let Some(reply) = message["id"].as_u64() {
                    if reply != id {
                        continue;
                    }
                    if let Some(e) = message.get("error") {
                        bail!(
                            "{}",
                            e["error"]["message"]
                                .as_str()
                                .or(e["message"].as_str())
                                .unwrap_or("browser operation failed")
                        );
                    }
                    return Ok(message["result"].clone());
                }
                self.event(&message, html).await?;
            }
        })
        .await
        .map_err(|_| anyhow::anyhow!("the prototype did not finish rendering in time"))?
    }

    pub async fn close(mut self) {
        // The driver's EOF handler closes every Chromium process it launched.
        let _ = self.input.shutdown().await;
        drop(self.input);
        if tokio::time::timeout(Duration::from_secs(10), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }

    pub fn clear_context(&mut self) {
        self.objects.clear();
    }
}
