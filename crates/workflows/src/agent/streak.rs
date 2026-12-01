use super::policy::s;
use serde_json::{Value, json};
#[derive(Default)]
pub(super) struct Streaks {
    refusal: Repeated,
    read: Repeated,
    cycle: Vec<Batch>,
}
#[derive(Default)]
pub(super) struct Decision {
    pub corrections: Vec<String>,
    pub failure: Option<Value>,
}
#[derive(Clone)]
struct Batch {
    signature: String,
    items: Vec<Value>,
    seqs: Vec<i64>,
}
impl Batch {
    fn from(batch: &[(i64, Value)], field: &str) -> Option<Self> {
        let items = batch
            .iter()
            .map(|(_, r)| r.get(field).filter(|v| !v.is_null()).cloned())
            .collect::<Option<Vec<_>>>()?;
        if items.is_empty() {
            return None;
        }
        let mut keys = items.iter().map(|v| s(v, "key")).collect::<Vec<_>>();
        if field == "refusal" {
            keys.sort_unstable();
            keys.dedup()
        }
        Some(Self {
            signature: keys.join("|"),
            seqs: batch.iter().map(|(i, _)| *i).collect(),
            items,
        })
    }
    fn page(&self) -> String {
        let head = &self.items[0];
        format!(
            "{} bytes {}-{}",
            s(head, "path"),
            head["start"],
            head["end"]
        )
    }
    fn others(&self, prefix: &str) -> String {
        let more = self.items.len() - 1;
        if more == 0 {
            String::new()
        } else {
            format!(
                " ({prefix} {more} other read{} in the same turn)",
                if more == 1 { "" } else { "s" }
            )
        }
    }
    fn name(&self) -> String {
        format!("{}{}", self.page(), self.others("with"))
    }
    fn continuation(&self, cycle: bool) -> String {
        if let Some(cursor) = self.items[0]["nextCursor"]
            .as_str()
            .filter(|v| !v.is_empty())
        {
            let lead = if cycle {
                format!("After {}, the", self.page())
            } else {
                "The".into()
            };
            format!(
                "{lead} next page continues with cursor {cursor} (call workspace_read with the same path and that cursor)."
            )
        } else if cycle {
            format!("{} reaches the end of the file.", self.page())
        } else {
            "This page reaches the end of the file, so there is nothing further to read in it."
                .into()
        }
    }
}
#[derive(Default)]
struct Repeated {
    signature: Option<String>,
    count: usize,
    seqs: Vec<i64>,
}
impl Repeated {
    fn update(&mut self, b: Option<&Batch>) {
        let Some(b) = b else {
            *self = Self::default();
            return;
        };
        if self.signature.as_ref() != Some(&b.signature) {
            *self = Self {
                signature: Some(b.signature.clone()),
                ..Default::default()
            }
        }
        self.count += 1;
        self.seqs.extend_from_slice(&b.seqs);
    }
}
fn at(seqs: &[i64]) -> String {
    seqs.iter()
        .map(|v| format!("#{v}"))
        .collect::<Vec<_>>()
        .join(", ")
}
impl Streaks {
    pub fn observe(
        &mut self,
        batch: &[(i64, Value)],
        refusals: bool,
        reads: bool,
        cycles: bool,
    ) -> Decision {
        let mut d = Decision::default();
        if refusals {
            let b = Batch::from(batch, "refusal");
            self.refusal.update(b.as_ref());
            if let Some(b) = b {
                let r = &b.items[0];
                let tool = s(r, "tool");
                let code = s(r, "code");
                if self.refusal.count >= 3 {
                    let message = String::from_utf16_lossy(
                        &s(r, "message").encode_utf16().take(300).collect::<Vec<_>>(),
                    );
                    let reason = format!(
                        "repeated_tool_refusal: the agent repeated the same refused {tool} call after one correction ({code}: {message}); refused at events {}. Nothing was published.",
                        at(&self.refusal.seqs)
                    );
                    d.failure = Some(
                        json!({"reason":reason,"repeatedRefusal":{"tool":tool,"code":code,"seqs":self.refusal.seqs}}),
                    );
                    return d;
                }
                if self.refusal.count == 2 {
                    d.corrections.push(format!("[Platform note] Your last 2 turns made the same {tool} call with the same arguments, and it was refused the same way each time ({code}) while the working copy stayed unchanged. Repeating it cannot succeed. Read the refusal in the tool result above, then change the call (for example a different path or smaller content) or continue without it. If your next turn repeats only this refused call, the run ends."))
                }
            }
        }
        let reading = Batch::from(batch, "read");
        if reads {
            self.read.update(reading.as_ref());
            if let Some(b) = &reading {
                let h = &b.items[0];
                let path = s(h, "path");
                let more = b.others("and");
                if self.read.count >= 3 {
                    let reason = format!(
                        "repeated_workspace_read: the agent repeated the same workspace_read of {path} (bytes {}-{}){more} after one correction while the file stayed unchanged; read at events {}.",
                        h["start"],
                        h["end"],
                        at(&self.read.seqs)
                    );
                    d.failure = Some(
                        json!({"reason":reason,"repeatedRead":{"tool":"workspace_read","path":path,"seqs":self.read.seqs}}),
                    );
                    return d;
                }
                if self.read.count == 2 {
                    d.corrections.push(format!("[Platform note] Your last 2 turns read the same unchanged page of {}{more} and got the same content each time; reading it again returns the same content. {} Use what the page says: change a file, run the tests, read something else or give your final answer. If your next turn repeats only these reads, the run ends.",b.page(),b.continuation(false)))
                }
            }
        }
        if cycles {
            let Some(b) = reading else {
                self.cycle.clear();
                return d;
            };
            let len = self.cycle.len();
            if self
                .cycle
                .last()
                .is_some_and(|x| x.signature == b.signature)
            {
                self.cycle.clear()
            } else if len > 1 && self.cycle[len - 2].signature != b.signature {
                self.cycle.drain(..len - 1);
            }
            self.cycle.push(b);
            let len = self.cycle.len();
            if len < 4 {
                return d;
            }
            let (a, b) = (&self.cycle[len - 2], &self.cycle[len - 1]);
            let pair = format!("{} and {}", a.name(), b.name());
            if len == 4 {
                d.corrections.push(format!("[Platform note] Your last 4 turns alternated between the same two unchanged pages, {pair}, and got the same content each time; reading them again returns the same content. {} {} Use what the pages say: change a file, run the tests, read something else or give your final answer. If your next two turns read these two pages again, the run ends.",a.continuation(true),b.continuation(true)))
            }
            if len >= 6 {
                let seqs = self
                    .cycle
                    .iter()
                    .flat_map(|x| x.seqs.iter().copied())
                    .collect::<Vec<_>>();
                let mut paths = vec![];
                for read in a.items.iter().chain(&b.items) {
                    let p = s(read, "path");
                    if !paths.contains(&p) {
                        paths.push(p)
                    }
                }
                let reason = format!(
                    "repeated_workspace_read: the agent kept alternating between the same workspace_read of {pair} after one correction while the files stayed unchanged; read at events {}.",
                    at(&seqs)
                );
                d.failure = Some(
                    json!({"reason":reason,"repeatedRead":{"tool":"workspace_read","path":paths.join(", "),"seqs":seqs}}),
                );
            }
        }
        d
    }
}
