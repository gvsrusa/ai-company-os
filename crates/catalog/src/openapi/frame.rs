//! Render the two-space JSON source excerpts exposed in validation errors. Column numbers
//! use UTF-16 units so a property following a supplementary Unicode character lines up.
use super::map_entries;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Default)]
struct Position {
    line: usize,
    column: usize,
}
#[derive(Clone, Copy, Default)]
struct Span {
    start: Position,
    end: Position,
}
#[derive(Default)]
struct Location {
    key: Option<Span>,
    value: Span,
}
pub(super) fn pointer(path: &str, key: &str) -> String {
    format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"))
}
pub(super) struct Source {
    lines: Vec<String>,
    column: usize,
    locations: HashMap<String, Location>,
}
impl Source {
    pub(super) fn new(doc: &Value, wanted: &HashSet<&str>) -> Self {
        let mut out = Self {
            lines: vec![String::new()],
            column: 0,
            locations: HashMap::new(),
        };
        out.write(doc, "", 0, None, wanted);
        out
    }
    fn pos(&self) -> Position {
        Position {
            line: self.lines.len() - 1,
            column: self.column,
        }
    }
    fn push(&mut self, s: &str) {
        self.lines.last_mut().unwrap().push_str(s);
        self.column += s.encode_utf16().count();
    }
    fn line(&mut self, depth: usize) {
        let indent = "  ".repeat(depth);
        self.column = indent.len();
        self.lines.push(indent);
    }
    fn write(
        &mut self,
        v: &Value,
        path: &str,
        depth: usize,
        key: Option<Span>,
        wanted: &HashSet<&str>,
    ) {
        let start = self.pos();
        match v {
            Value::Object(m) => {
                self.push("{");
                for (i, (k, c)) in map_entries(Some(v)).into_iter().enumerate() {
                    if i != 0 {
                        self.push(",");
                    }
                    self.line(depth + 1);
                    let from = self.pos();
                    self.push(&serde_json::to_string(k).unwrap());
                    let to = self.pos();
                    self.push(": ");
                    self.write(
                        c,
                        &pointer(path, k),
                        depth + 1,
                        Some(Span {
                            start: from,
                            end: to,
                        }),
                        wanted,
                    );
                }
                if !m.is_empty() {
                    self.line(depth);
                }
                self.push("}");
            }
            Value::Array(a) => {
                self.push("[");
                for (i, c) in a.iter().enumerate() {
                    if i != 0 {
                        self.push(",");
                    }
                    self.line(depth + 1);
                    self.write(c, &format!("{path}/{i}"), depth + 1, None, wanted);
                }
                if !a.is_empty() {
                    self.line(depth);
                }
                self.push("]");
            }
            _ => self.push(&aicos_js_json::stringify::ordinary(v)),
        }
        if wanted.contains(path) {
            self.locations.insert(
                path.into(),
                Location {
                    key,
                    value: Span {
                        start,
                        end: self.pos(),
                    },
                },
            );
        }
    }
    pub(super) fn frame(
        &self,
        path: &str,
        key: bool,
        range: bool,
        message: &str,
    ) -> Result<String, String> {
        let loc = self.locations.get(path).ok_or_else(|| {
            format!(
                "Couldn't find property {} of {path}",
                path.rsplit('/').next().unwrap_or("")
            )
        })?;
        let span = if key {
            loc.key.unwrap_or(loc.value)
        } else {
            loc.value
        };
        let begin = span.start;
        let end = if range { span.end } else { begin };
        let end_line = (end.line + 4).min(self.lines.len());
        let width = end_line.to_string().len();
        let mut rows = vec![];
        for i in begin.line.saturating_sub(2)..end_line {
            let marked = (begin.line..=end.line).contains(&i);
            rows.push(format!(
                "{} {:>width$} | {}",
                if marked { '>' } else { ' ' },
                i + 1,
                self.lines[i]
            ));
            if marked {
                let start = if i == begin.line { begin.column } else { 0 };
                let stop = if i == end.line {
                    end.column + usize::from(i != begin.line)
                } else if i != begin.line {
                    self.lines[begin.line + 1].encode_utf16().count()
                } else {
                    self.lines[i].encode_utf16().count()
                };
                let carets = "^".repeat(stop.saturating_sub(start).max(1));
                let mut row = format!("{}| {}{carets}", " ".repeat(width + 3), " ".repeat(start));
                if i == end.line {
                    row.push(' ');
                    row.push_str(message);
                }
                rows.push(row);
            }
        }
        Ok(rows.join("\n"))
    }
}
