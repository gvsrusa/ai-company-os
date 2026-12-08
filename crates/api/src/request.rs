//! Public HTTP middleware shared by native routes. Express parses JSON before CORS and guards.
use crate::http::{Problem, RequestId};
use async_compression::tokio::bufread::{BrotliDecoder, GzipDecoder, ZlibDecoder};
use axum::{
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use futures_util::TryStreamExt;
use serde_json::Value;
use std::{io, sync::Arc};
use tokio::io::{AsyncRead, AsyncReadExt, BufReader};
use tokio_util::io::StreamReader;

#[derive(Clone)]
pub struct JsonBody(pub Value);

const LIMIT: u64 = 1024 * 1024;

#[derive(Clone)]
pub struct RawWebhookBody(pub axum::body::Bytes);

async fn read_bytes(headers: &HeaderMap, body: Body, limit: u64) -> Result<Vec<u8>, Problem> {
    let incoming = body.into_data_stream().map_err(io::Error::other);
    let reader = BufReader::new(StreamReader::new(incoming));
    let encoding = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("identity");
    let decoder: Box<dyn AsyncRead + Unpin + Send> = match encoding.to_ascii_lowercase().as_str() {
        "identity" => Box::new(reader),
        "gzip" => {
            let mut decoder = GzipDecoder::new(reader);
            decoder.multiple_members(true);
            Box::new(decoder)
        }
        "deflate" => Box::new(ZlibDecoder::new(reader)),
        "br" => Box::new(BrotliDecoder::new(reader)),
        _ => return Err(Problem::MediaType),
    };
    let mut bytes = Vec::new();
    decoder
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| Problem::MalformedBody)?;
    if bytes.len() as u64 > limit {
        return Err(Problem::LargeBody);
    }
    Ok(bytes)
}

fn parse(bytes: &[u8], charset: &str) -> Result<Value, Problem> {
    let charset = charset.to_ascii_lowercase();
    let codec = match charset.as_str() {
        "utf-8" => encoding_rs::UTF_8,
        "utf-16le" => encoding_rs::UTF_16LE,
        "utf-16be" => encoding_rs::UTF_16BE,
        "utf-16" if bytes.starts_with(&[0xfe, 0xff]) => encoding_rs::UTF_16BE,
        "utf-16" => encoding_rs::UTF_16LE,
        _ => return Err(Problem::MediaType),
    };
    let (text, _) = codec.decode_with_bom_removal(bytes);
    if text.is_empty() {
        return Ok(serde_json::json!({}));
    }
    let value: Value = serde_json::from_str(&text).map_err(|e| {
        // serde_json stops at 128 levels; say why, as the catalog's 64-level limit does.
        if e.to_string().starts_with("recursion limit exceeded") {
            let m = "request body is nested deeper than 64 levels";
            Problem::ValidationDetail(m.into(), serde_json::json!([{"path":"","message":m}]))
        } else {
            Problem::MalformedBody
        }
    })?;
    if value.is_array() || value.is_object() {
        Ok(value)
    } else {
        Err(Problem::MalformedBody)
    }
}

pub async fn json(req: Request, next: Next) -> Response {
    let (mut parts, body) = req.into_parts();
    let content_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<mime::Mime>().ok());
    let has_body = parts.headers.contains_key(header::TRANSFER_ENCODING)
        || parts.headers.contains_key(header::CONTENT_LENGTH);
    // Cowork 21b: WeCom callbacks are XML; only channel ingress keeps such a body (raw).
    let xml_ingress = |m: &mime::Mime| {
        parts.uri.path().starts_with("/v1/channel-ingress/")
            && ["text/xml", "application/xml"]
                .iter()
                .any(|e| m.essence_str().eq_ignore_ascii_case(e))
    };
    if let Some(mime) = content_type
        && (mime.essence_str().eq_ignore_ascii_case("application/json") || xml_ingress(&mime))
        && has_body
    {
        let charset = mime
            .get_param(mime::CHARSET)
            .map_or("utf-8", |v| v.as_str());
        let path = parts.uri.path();
        let signal = path == "/webhooks/signals" || path.starts_with("/webhooks/signals/");
        let webhook = signal
            || path == "/webhooks/github"
            || path.starts_with("/webhooks/github/")
            || path.starts_with("/v1/channel-ingress/");
        let limit = if signal { 256 * 1024 } else { LIMIT };
        let result = read_bytes(&parts.headers, body, limit)
            .await
            .and_then(|bytes| {
                if webhook {
                    parts.extensions.insert(RawWebhookBody(bytes.into()));
                } else {
                    parts.extensions.insert(JsonBody(parse(&bytes, charset)?));
                }
                Ok(())
            });
        if let Err(e) = result {
            return e.response(
                parts
                    .extensions
                    .get::<RequestId>()
                    .expect("request ID middleware"),
            );
        }
        next.run(Request::from_parts(parts, Body::empty())).await
    } else {
        next.run(Request::from_parts(parts, body)).await
    }
}

pub async fn cors(State(origins): State<Arc<Vec<String>>>, req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .filter(|o| origins.iter().any(|s| s.as_bytes() == o.as_bytes()))
        .cloned();
    let preflight = req.method() == Method::OPTIONS;
    let mut res = if preflight {
        let mut res = StatusCode::NO_CONTENT.into_response();
        let headers = res.headers_mut();
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET,HEAD,PUT,PATCH,POST,DELETE"),
        );
        if let Some(requested) = req
            .headers()
            .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
            .filter(|v| !v.is_empty())
        {
            headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, requested.clone());
        }
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("0"));
        res
    } else {
        next.run(req).await
    };
    let vary = if preflight {
        "Origin, Access-Control-Request-Headers"
    } else {
        "Origin"
    };
    res.headers_mut()
        .append(header::VARY, HeaderValue::from_static(vary));
    if let Some(o) = origin {
        res.headers_mut()
            .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, o);
    }
    res
}
