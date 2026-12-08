//! The WaveDrom viewer (`wavedrom-v1`): WaveJSON timing diagrams into explicit lanes of runs.
//!
//! WaveJSON is read by a bounded parser of the relaxed JSON WaveDrom documents use (unquoted
//! keys, single quotes, comments, trailing commas). Qualified: `signal` lanes with `name`,
//! `wave` (`0 1 x z u d = 2–9 p P n N h H l L . |`), `data` labels and an integer `period`;
//! groups (`["Group", …]`) and spacers (`{}`); `head.text`, `foot.text` and `config.hscale`.
//! Arrows (`edge`, `node`) and `phase` are ignored and reported. Every lane becomes runs of one
//! state with a length in cycles; the browser draws them as lines. Nothing in a document is a URL
//! or markup, and nothing in one is executed.
use super::{Rendered, clip, fallback};
use serde_json::{Map, Value, json};

pub(in crate::resources) const BUILD: &str = "aicos-viewer-wavedrom@2026.12.1";
pub(in crate::resources) const PROFILE: &str = "wavedrom-v1";

const CHARS_MAX: usize = 20_000;
const LANES_MAX: usize = 64;
const CYCLES_MAX: usize = 256;
const NAME_MAX: usize = 64;
const DEPTH_MAX: usize = 16;
const ITEMS_MAX: usize = 5_000;

pub(super) fn bounds() -> Value {
    json!({"documentChars":CHARS_MAX,"lanes":LANES_MAX,"cycles":CYCLES_MAX,"nameChars":NAME_MAX,
        "depth":DEPTH_MAX})
}

pub(super) struct Fail(&'static str, Option<String>);

/// Relaxed JSON (the subset WaveDrom documents use), bounded in depth and items.
struct J<'a> {
    s: &'a [u8],
    at: usize,
    items: usize,
}

impl J<'_> {
    fn err(&self, what: &str) -> Fail {
        Fail(
            "invalid_wavejson",
            Some(format!("{what} at character {}", self.at)),
        )
    }
    fn ws(&mut self) {
        loop {
            while self.at < self.s.len() && self.s[self.at].is_ascii_whitespace() {
                self.at += 1;
            }
            if self.s[self.at..].starts_with(b"//") {
                while self.at < self.s.len() && self.s[self.at] != b'\n' {
                    self.at += 1;
                }
            } else if self.s[self.at..].starts_with(b"/*") {
                match self.s[self.at + 2..].windows(2).position(|w| w == b"*/") {
                    Some(p) => self.at += p + 4,
                    None => self.at = self.s.len(),
                }
            } else {
                return;
            }
        }
    }
    fn value(&mut self, depth: usize) -> Result<Value, Fail> {
        if depth > DEPTH_MAX {
            return Err(Fail("exceeds_limits", Some("depth".into())));
        }
        self.items += 1;
        if self.items > ITEMS_MAX {
            return Err(Fail("exceeds_limits", Some("items".into())));
        }
        self.ws();
        match self.s.get(self.at) {
            Some(b'{') => {
                self.at += 1;
                let mut m = Map::new();
                loop {
                    self.ws();
                    if self.s.get(self.at) == Some(&b'}') {
                        self.at += 1;
                        return Ok(Value::Object(m));
                    }
                    let key = match self.s.get(self.at) {
                        Some(b'"' | b'\'') => self.string()?,
                        Some(c) if c.is_ascii_alphabetic() || *c == b'_' || *c == b'$' => {
                            let start = self.at;
                            while self.at < self.s.len()
                                && (self.s[self.at].is_ascii_alphanumeric()
                                    || matches!(self.s[self.at], b'_' | b'$'))
                            {
                                self.at += 1;
                            }
                            String::from_utf8_lossy(&self.s[start..self.at]).into_owned()
                        }
                        _ => return Err(self.err("expected a key")),
                    };
                    self.ws();
                    if self.s.get(self.at) != Some(&b':') {
                        return Err(self.err("expected :"));
                    }
                    self.at += 1;
                    let v = self.value(depth + 1)?;
                    m.insert(key, v);
                    self.ws();
                    match self.s.get(self.at) {
                        Some(b',') => self.at += 1,
                        Some(b'}') => {}
                        _ => return Err(self.err("expected , or }")),
                    }
                }
            }
            Some(b'[') => {
                self.at += 1;
                let mut a = Vec::new();
                loop {
                    self.ws();
                    if self.s.get(self.at) == Some(&b']') {
                        self.at += 1;
                        return Ok(Value::Array(a));
                    }
                    a.push(self.value(depth + 1)?);
                    self.ws();
                    match self.s.get(self.at) {
                        Some(b',') => self.at += 1,
                        Some(b']') => {}
                        _ => return Err(self.err("expected , or ]")),
                    }
                }
            }
            Some(b'"' | b'\'') => Ok(Value::String(self.string()?)),
            Some(c) if c.is_ascii_digit() || *c == b'-' || *c == b'+' || *c == b'.' => {
                let start = self.at;
                self.at += 1;
                while self.at < self.s.len()
                    && (self.s[self.at].is_ascii_alphanumeric() || self.s[self.at] == b'.')
                {
                    self.at += 1;
                }
                let t = String::from_utf8_lossy(&self.s[start..self.at]).into_owned();
                t.parse::<f64>()
                    .ok()
                    .filter(|f| f.is_finite())
                    .and_then(|f| serde_json::Number::from_f64(f).map(Value::Number))
                    .ok_or_else(|| self.err("invalid number"))
            }
            Some(_) => {
                for (word, v) in [
                    ("true", Value::Bool(true)),
                    ("false", Value::Bool(false)),
                    ("null", Value::Null),
                ] {
                    if self.s[self.at..].starts_with(word.as_bytes()) {
                        self.at += word.len();
                        return Ok(v);
                    }
                }
                Err(self.err("unexpected character"))
            }
            None => Err(self.err("unexpected end")),
        }
    }
    fn string(&mut self) -> Result<String, Fail> {
        let quote = self.s[self.at];
        self.at += 1;
        let mut out = Vec::new();
        while let Some(&c) = self.s.get(self.at) {
            self.at += 1;
            if c == quote {
                return String::from_utf8(out).map_err(|_| self.err("invalid text"));
            }
            if c == b'\\' {
                let Some(&e) = self.s.get(self.at) else { break };
                self.at += 1;
                match e {
                    b'n' => out.push(b'\n'),
                    b't' => out.push(b'\t'),
                    b'u' => {
                        let hex = self
                            .s
                            .get(self.at..self.at + 4)
                            .and_then(|h| std::str::from_utf8(h).ok())
                            .and_then(|h| u32::from_str_radix(h, 16).ok())
                            .and_then(char::from_u32)
                            .ok_or_else(|| self.err("invalid escape"))?;
                        self.at += 4;
                        let mut b = [0u8; 4];
                        out.extend_from_slice(hex.encode_utf8(&mut b).as_bytes());
                    }
                    other => out.push(other),
                }
            } else {
                out.push(c);
            }
        }
        Err(self.err("unterminated string"))
    }
}

pub(super) fn parse(src: &str) -> Result<Value, Fail> {
    let mut j = J {
        s: src.as_bytes(),
        at: 0,
        items: 0,
    };
    let v = j.value(0)?;
    j.ws();
    if j.at != j.s.len() {
        return Err(j.err("trailing content"));
    }
    Ok(v)
}

/// Text of a head/foot `text` value (a string, or WaveDrom's rich-text arrays flattened).
fn flat_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Array(a) => a
            .iter()
            .filter(|x| !x.is_object())
            .skip(usize::from(a.first().is_some_and(|x| {
                x.as_str()
                    .is_some_and(|s| matches!(s, "tspan" | "tt" | "b" | "i"))
            })))
            .map(flat_text)
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

/// One lane's runs: `(start, length, state, label)`; `.` extends, `|` marks a gap.
fn runs(wave: &str, period: usize, data: &[String]) -> Result<(Vec<Value>, usize), Fail> {
    let mut out: Vec<Value> = Vec::new();
    let mut gaps: Vec<usize> = Vec::new();
    let mut cycle = 0usize;
    let mut label_at = 0usize;
    for c in wave.chars() {
        let state = match c {
            '0' | '1' | 'x' | 'z' | 'u' | 'd' | 'p' | 'P' | 'n' | 'N' | 'h' | 'H' | 'l' | 'L' => {
                c.to_string()
            }
            '=' | '2'..='9' => c.to_string(),
            '.' | '|' => {
                if c == '|' {
                    gaps.push(cycle);
                }
                let Some(last) = out.last_mut() else {
                    // A wave may start with `.`: an unknown level.
                    out.push(json!({"start":cycle,"len":period,"state":"x","label":null}));
                    cycle += period;
                    continue;
                };
                last["len"] = json!(last["len"].as_u64().unwrap_or(0) as usize + period);
                cycle += period;
                if cycle > CYCLES_MAX {
                    return Err(Fail("exceeds_limits", Some("cycles".into())));
                }
                continue;
            }
            ' ' => continue,
            other => {
                return Err(Fail(
                    "invalid_wavejson",
                    Some(format!("wave character {other:?}")),
                ));
            }
        };
        let label = if state == "=" || state.chars().all(|c| c.is_ascii_digit()) {
            let l = data.get(label_at).cloned();
            label_at += 1;
            l
        } else {
            None
        };
        out.push(json!({"start":cycle,"len":period,"state":state,"label":label}));
        cycle += period;
        if cycle > CYCLES_MAX {
            return Err(Fail("exceeds_limits", Some("cycles".into())));
        }
    }
    for g in gaps {
        if let Some(r) = out
            .iter_mut()
            .rev()
            .find(|r| r["start"].as_u64().unwrap_or(0) as usize <= g)
        {
            let gaps = r.get("gaps").cloned().unwrap_or(json!([]));
            let mut gaps: Vec<Value> = gaps.as_array().cloned().unwrap_or_default();
            gaps.push(json!(g));
            r["gaps"] = json!(gaps);
        }
    }
    Ok((out, cycle))
}

struct Out {
    lanes: Vec<Value>,
    cycles: usize,
    lost: Vec<&'static str>,
}

fn lost(o: &mut Out, l: &'static str) {
    if !o.lost.contains(&l) {
        o.lost.push(l);
    }
}

fn lanes(items: &[Value], group: &[String], o: &mut Out, depth: usize) -> Result<(), Fail> {
    if depth > 3 {
        return Err(Fail("exceeds_limits", Some("groups".into())));
    }
    for item in items {
        if o.lanes.len() > LANES_MAX {
            return Err(Fail("exceeds_limits", Some("lanes".into())));
        }
        match item {
            Value::Array(a) => {
                let (name, rest) = match a.first() {
                    Some(Value::String(s)) => (clip(s, NAME_MAX).0, &a[1..]),
                    _ => (String::new(), &a[..]),
                };
                let mut g = group.to_vec();
                g.push(name);
                lanes(rest, &g, o, depth + 1)?;
            }
            Value::Object(m) if m.is_empty() => {
                o.lanes
                    .push(json!({"name":"","group":group,"runs":[],"spacer":true}));
            }
            Value::Object(m) => {
                let name = clip(&flat_text(m.get("name").unwrap_or(&Value::Null)), NAME_MAX).0;
                let wave = m.get("wave").and_then(Value::as_str).unwrap_or("");
                let period = match m.get("period") {
                    None => 1,
                    Some(p) => p
                        .as_f64()
                        .filter(|p| *p >= 1.0 && p.fract() == 0.0 && *p <= CYCLES_MAX as f64)
                        .map(|p| p as usize)
                        .ok_or_else(|| {
                            Fail(
                                "invalid_wavejson",
                                Some("period must be a whole number".into()),
                            )
                        })?,
                };
                if m.contains_key("phase") {
                    lost(o, "phase_ignored");
                }
                if m.contains_key("node") {
                    lost(o, "edges_ignored");
                }
                let data: Vec<String> = match m.get("data") {
                    Some(Value::String(s)) => {
                        s.split_whitespace().map(|d| clip(d, NAME_MAX).0).collect()
                    }
                    Some(Value::Array(a)) => {
                        a.iter().map(|d| clip(&flat_text(d), NAME_MAX).0).collect()
                    }
                    _ => Vec::new(),
                };
                let (r, cycles) = runs(wave, period, &data)?;
                o.cycles = o.cycles.max(cycles);
                o.lanes
                    .push(json!({"name":name,"group":group,"runs":r,"spacer":false}));
            }
            _ => return Err(Fail("invalid_wavejson", Some("signal item".into()))),
        }
    }
    Ok(())
}

pub(super) fn render(source: &str) -> Rendered {
    if source.chars().count() > CHARS_MAX {
        return fallback("exceeds_limits", Some("characters".to_owned()));
    }
    let doc = match parse(source) {
        Ok(d) => d,
        Err(Fail(r, d)) => return fallback(r, d),
    };
    let Some(signal) = doc.get("signal").and_then(Value::as_array) else {
        return fallback(
            "invalid_wavejson",
            Some("expected an object with a signal list".to_owned()),
        );
    };
    let mut o = Out {
        lanes: Vec::new(),
        cycles: 0,
        lost: Vec::new(),
    };
    if let Err(Fail(r, d)) = lanes(signal, &[], &mut o, 0) {
        return fallback(r, d);
    }
    if o.lanes.len() > LANES_MAX {
        return fallback("exceeds_limits", Some("lanes".to_owned()));
    }
    if o.lanes.is_empty() {
        return fallback("invalid_wavejson", Some("no signals".to_owned()));
    }
    if doc.get("edge").is_some() {
        lost(&mut o, "edges_ignored");
    }
    let text = |k: &str| {
        doc.get(k)
            .and_then(|h| h.get("text"))
            .map(|t| clip(&flat_text(t), 200).0)
            .filter(|t| !t.is_empty())
    };
    let hscale = doc
        .get("config")
        .and_then(|c| c.get("hscale"))
        .and_then(Value::as_f64)
        .map(|h| h.clamp(1.0, 4.0).round() as u64)
        .unwrap_or(1);
    let names: Vec<String> = o
        .lanes
        .iter()
        .filter_map(|l| {
            l["name"]
                .as_str()
                .filter(|n| !n.is_empty())
                .map(str::to_owned)
        })
        .collect();
    let alt = clip(
        &format!(
            "Timing diagram with {} signals over {} cycles: {}.",
            names.len(),
            o.cycles,
            names.join(", ")
        ),
        2_000,
    )
    .0;
    Rendered::Model {
        model: json!({"kind":"timing","cycles":o.cycles,"hscale":hscale,
            "head":text("head"),"foot":text("foot"),"lanes":o.lanes}),
        alt,
        fidelity: o.lost,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(src: &str) -> (Value, Vec<&'static str>) {
        match render(src) {
            Rendered::Model {
                model, fidelity, ..
            } => (model, fidelity),
            Rendered::Fallback { reason, detail } => panic!("{src}: {reason} {detail:?}"),
        }
    }
    fn refused(src: &str) -> (&'static str, Option<String>) {
        match render(src) {
            Rendered::Fallback { reason, detail } => (reason, detail),
            Rendered::Model { .. } => panic!("{src} rendered"),
        }
    }

    #[test]
    fn relaxed_json_is_read() {
        let v = parse("{a: 'x', \"b\": [1, 2,], // note\n c: /* c */ true, d: null,}").ok();
        assert_eq!(v, Some(json!({"a":"x","b":[1.0,2.0],"c":true,"d":null})));
        assert!(parse("{a: }").is_err());
        assert!(parse("{a: 1} x").is_err());
        assert!(parse("'open").is_err());
    }

    #[test]
    fn lanes_runs_labels_and_groups() {
        let (m, lost) = model(
            "{signal: [\n {name: 'clk', wave: 'p.....|...'},\n {name: 'dat', wave: 'x.345x|=.x', data: ['head', 'body', 'tail', 'data']},\n {},\n ['Bus', {name: 'req', wave: '0.1..0|1.0', period: 1}],\n], head: {text: 'Example'}, config: {hscale: 2}}",
        );
        assert_eq!(m["kind"], "timing");
        assert_eq!(m["cycles"], 10);
        assert_eq!(m["hscale"], 2);
        assert_eq!(m["head"], "Example");
        let lanes = m["lanes"].as_array().unwrap();
        assert_eq!(lanes.len(), 4);
        assert_eq!(
            lanes[0]["runs"][0],
            json!({"start":0,"len":10,"state":"p","label":null,"gaps":[6]})
        );
        let dat = lanes[1]["runs"].as_array().unwrap();
        assert_eq!(dat[1]["label"], "head");
        assert_eq!(dat[3]["label"], "tail");
        assert_eq!(dat[5]["label"], "data");
        assert_eq!(lanes[2]["spacer"], true);
        assert_eq!(lanes[3]["group"], json!(["Bus"]));
        assert!(lost.is_empty());
    }

    #[test]
    fn period_stretches_and_arrows_are_reported() {
        let (m, lost) = model("{signal:[{name:'a',wave:'01',period:3,node:'.a'}],edge:['a~>b']}");
        assert_eq!(m["cycles"], 6);
        assert_eq!(
            m["lanes"][0]["runs"][1],
            json!({"start":3,"len":3,"state":"1","label":null})
        );
        assert_eq!(lost, vec!["edges_ignored"]);
    }

    #[test]
    fn names_and_labels_are_text() {
        let (m, _) =
            model("{signal:[{name:'<img src=x onerror=alert(1)>',wave:'=',data:['<b>']}]}");
        assert_eq!(m["lanes"][0]["name"], "<img src=x onerror=alert(1)>");
        assert_eq!(m["lanes"][0]["runs"][0]["label"], "<b>");
    }

    #[test]
    fn invalid_and_exhausting_documents_fall_back() {
        assert_eq!(refused("{signal: [").0, "invalid_wavejson");
        assert_eq!(refused("{nosignal: []}").0, "invalid_wavejson");
        assert_eq!(refused("{signal: [{wave: '0q1'}]}").0, "invalid_wavejson");
        assert_eq!(
            refused("{signal: [{wave: '0', period: 0.5}]}").0,
            "invalid_wavejson"
        );
        let long = format!("{{signal:[{{wave:'{}'}}]}}", "0".repeat(CYCLES_MAX + 1));
        assert_eq!(refused(&long), ("exceeds_limits", Some("cycles".into())));
        let stretched = "{signal:[{wave:'0101',period:100}]}";
        assert_eq!(refused(stretched).0, "exceeds_limits");
        let many = format!("{{signal:[{}]}}", "{wave:'0'},".repeat(LANES_MAX + 2));
        assert_eq!(refused(&many), ("exceeds_limits", Some("lanes".into())));
        let deep = format!("{}{}", "[".repeat(40), "]".repeat(40));
        assert_eq!(refused(&format!("{{signal:{deep}}}")).0, "exceeds_limits");
        let huge = " ".repeat(CHARS_MAX + 1);
        assert_eq!(
            refused(&huge),
            ("exceeds_limits", Some("characters".into()))
        );
    }
}
