//! The flat XML of WeCom callbacks (Cowork 21b): `<xml><Name>value</Name>…</xml>`, values plain
//! or in one or more CDATA sections. Elements are read **in order**, so text inside one value
//! (a person's message, say) can never be read as another element. A repeated element, an
//! unterminated value or trailing content refuses the whole document. A value with nested
//! elements is kept as unreadable (`None`): no field this adapter uses has any.
use std::collections::BTreeMap;

const MAX: usize = 64 * 1024;

pub(super) fn fields(doc: &str) -> Option<BTreeMap<String, Option<String>>> {
    if doc.len() > MAX {
        return None;
    }
    let mut rest = doc.trim().strip_prefix("<xml>")?.strip_suffix("</xml>")?;
    let mut out = BTreeMap::new();
    loop {
        rest = rest.trim_start();
        if rest.is_empty() {
            return Some(out);
        }
        let name_end = rest.strip_prefix('<')?.find('>')? + 1;
        let name = &rest[1..name_end];
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            return None;
        }
        let close = format!("</{name}>");
        let mut body = &rest[name_end + 1..];
        let value = if body.starts_with("<![CDATA[") {
            let mut v = String::new();
            while let Some(after) = body.strip_prefix("<![CDATA[") {
                let end = after.find("]]>")?;
                v.push_str(&after[..end]);
                body = &after[end + 3..];
            }
            body = body.strip_prefix(close.as_str())?;
            Some(v)
        } else {
            let end = body.find(close.as_str())?;
            let raw = &body[..end];
            body = &body[end + close.len()..];
            (!raw.contains('<')).then(|| unescape(raw))
        };
        if out.insert(name.to_owned(), value).is_some() {
            return None;
        }
        rest = body;
    }
}

fn unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_flat_fields_in_order() {
        let f = fields(
            "<xml><ToUserName><![CDATA[ww1]]></ToUserName><CreateTime>1348831860</CreateTime>\
             <Content><![CDATA[a]]]]><![CDATA[>b <AgentID>9</AgentID>]]></Content>\
             <AgentID>1</AgentID></xml>",
        )
        .unwrap();
        assert_eq!(f["ToUserName"].as_deref(), Some("ww1"));
        assert_eq!(f["CreateTime"].as_deref(), Some("1348831860"));
        assert_eq!(f["Content"].as_deref(), Some("a]]>b <AgentID>9</AgentID>"));
        // The element, not the text inside Content.
        assert_eq!(f["AgentID"].as_deref(), Some("1"));
    }

    #[test]
    fn refuses_duplicates_and_broken_documents() {
        assert!(fields("<xml><A>1</A><A>2</A></xml>").is_none());
        assert!(fields("<xml><A>1</xml>").is_none());
        assert!(fields("<xml><A><![CDATA[1</A></xml>").is_none());
        assert!(fields("<A>1</A>").is_none());
        assert!(fields("<xml><A b=\"c\">1</A></xml>").is_none());
        let nested = fields("<xml><Info><X>1</X></Info><B>2</B></xml>").unwrap();
        assert_eq!(nested["Info"], None);
        assert_eq!(nested["B"].as_deref(), Some("2"));
    }
}
