use napi::{Error, Result, bindgen_prelude::Buffer};
use napi_derive::napi;

#[napi(object)]
pub struct PrototypeView {
    pub viewport: String,
    pub width: u32,
    pub height: u32,
    pub png: Buffer,
    pub violations: serde_json::Value,
    pub critical: u32,
    pub serious: u32,
    pub css_vars: serde_json::Value,
}
#[napi]
pub struct NativePrototypeRenderer(aicos_render::Renderer);
#[napi]
impl NativePrototypeRenderer {
    #[napi(constructor)]
    pub fn new(node: String, script: String, axe: String) -> Self {
        Self(aicos_render::Renderer::new(
            node.into(),
            script.into(),
            axe.into(),
        ))
    }
    #[napi]
    pub async fn render(&self, html: String, tokens: String) -> Result<Vec<PrototypeView>> {
        let tokens = serde_json::from_str::<Vec<aicos_render::Token>>(&tokens)
            .map_err(|_| Error::from_reason("invalid design tokens"))?;
        let views = self
            .0
            .render(&html, &tokens, &[])
            .await
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(views
            .into_iter()
            .map(|v| PrototypeView {
                viewport: v.viewport.into(),
                width: v.width,
                height: v.height,
                png: v.png.into(),
                violations: serde_json::json!(v.violations),
                critical: v.critical,
                serious: v.serious,
                css_vars: serde_json::json!(v.css_vars),
            })
            .collect())
    }
    #[napi]
    pub async fn close(&self) {
        self.0.close().await;
    }
}
