use super::*;
use std::collections::HashMap;
pub(super) struct Index<'a> {
    cited: Vec<&'a Evidence>,
    uncited: Vec<&'a Evidence>,
    refs: HashMap<&'a str, String>,
}
struct Text {
    shortened: bool,
}
impl Text {
    fn cut(&mut self, s: &str, max: usize) -> String {
        if s.len() > max && s.chars().nth(max).is_some() {
            self.shortened = true;
            return s.chars().take(max.saturating_sub(1)).chain(['…']).collect();
        }
        s.to_owned()
    }
    fn describe(&mut self, e: &Evidence, detail: Detail, uri_limit: usize) -> String {
        let id = format!("[evidence {}]", e.id);
        if detail == Detail::Reference {
            return id;
        }
        let mut label = format!("{} from {}", e.evidence_type, e.origin);
        if detail == Detail::Full {
            if let Some(uri) = e.artifact_uri.as_ref().filter(|s| !s.is_empty()) {
                label.push_str(&format!(" ({})", self.cut(uri, uri_limit)));
            }
            if let Some(hash) = e.content_sha256.as_ref().filter(|s| !s.is_empty()) {
                label.push(' ');
                label.push_str(hash);
            }
            label.push_str(", observed ");
            label.push_str(&e.observed_at);
        }
        format!("{label} {id}")
    }
}
impl<'a> Index<'a> {
    pub(super) fn new(x: &'a Input) -> Self {
        let (cited, uncited): (Vec<_>, _) =
            x.evidence.iter().partition(|e| x.cited.contains(&e.id));
        let refs = cited
            .iter()
            .enumerate()
            .map(|(i, e)| (e.id.as_str(), format!("E{}", i + 1)))
            .collect();
        Self {
            cited,
            uncited,
            refs,
        }
    }
    fn criteria(&self, x: &Input, text: &mut Text, max: usize, lines: &mut Vec<String>) {
        if x.criteria.is_empty() {
            return;
        }
        lines.push(String::new());
        let ver = x.criteria_version;
        let Some(assessed) = &x.assessed else {
            lines.push(format!("Acceptance criteria (version {ver}; no per-criterion assessment was recorded, so the cited evidence below supports the acceptance as a whole, not a named criterion):"));
            lines.extend(x.criteria.iter().map(|c| format!("- {}", text.cut(c, max))));
            return;
        };
        let count = |status: &str| {
            (0..x.criteria.len())
                .filter(|i| assessed.get(i).is_some_and(|a| a.assessment == status))
                .count()
        };
        let supported = count("supported");
        let unassessed = count("unassessed");
        let missing = (0..x.criteria.len())
            .filter(|i| !assessed.contains_key(i))
            .count();
        let suffix = if missing > 0 {
            format!(", {missing} with no assessment recorded")
        } else {
            String::new()
        };
        lines.push(format!("Acceptance criteria (version {ver}; {supported} supported by cited evidence, {unassessed} explicitly unassessed{suffix}):"));
        for (i, c) in x.criteria.iter().enumerate() {
            lines.push(format!("{}. {}", i + 1, text.cut(c, max)));
            lines.push(match assessed.get(&i) {
                None => "   No assessment recorded for this criterion.".into(),
                Some(a) if a.assessment == "unassessed" => {
                    "   Unassessed: the reviewer recorded that they did not assess it.".into()
                }
                Some(a) => {
                    let refs = a
                        .evidence_ids
                        .iter()
                        .map(|id| {
                            self.refs
                                .get(id.as_str())
                                .cloned()
                                .unwrap_or_else(|| format!("[evidence {id}]"))
                        })
                        .collect::<Vec<_>>();
                    format!("   Supported by cited evidence: {}", refs.join(", "))
                }
            });
        }
    }
    pub(super) fn render(
        &self,
        x: &Input,
        limits: Limits,
        uncited: usize,
        detail: Detail,
        max_bytes: usize,
    ) -> String {
        let mut text = Text { shortened: false };
        let mut lines = vec![
            format!(
                "Task \"{}\" was accepted on {}.",
                text.cut(&x.title, limits.title),
                x.accepted_at
            ),
            format!("Acceptance reason: {}", text.cut(&x.reason, limits.reason)),
            match &x.receipt {
                Some(r) => format!(
                    "Decision: acceptance {} of version {}, receipt at {}",
                    r.transition_id, r.task_version, x.decision_link
                ),
                None => format!("Decision: {}", x.decision_link),
            },
        ];
        if let Some(r) = &x.rebuilt {
            lines.push(format!("Rebuilt on {} from the acceptance's recorded receipt, assessments and citations, after ingestion failure {}.",r.rebuilt_at,r.failure_id));
            lines.extend(r.omitted.iter().map(|s| format!("Not included: {s}")));
        }
        if let Some(d) = x.description.as_deref().filter(|s| !s.is_empty()) {
            lines.extend([
                String::new(),
                "Description:".into(),
                text.cut(d, limits.description),
            ]);
        }
        self.criteria(x, &mut text, limits.criterion, &mut lines);
        let n = x.evidence.len();
        lines.push(String::new());
        if x.cited.is_empty() {
            lines.push(format!("Evidence ({n}; the reviewer cited none):"))
        } else {
            lines.push(format!(
                "Evidence ({n}; the reviewer cited {}):",
                x.cited.len()
            ))
        }
        let cited = self.cited.len().min(MAX_EVIDENCE);
        let room = self.uncited.len().min(MAX_EVIDENCE - cited);
        let listed = uncited.min(room);
        if cited > 0 {
            lines.push("Cited by the reviewer:".into());
            for e in &self.cited[..cited] {
                lines.push(format!(
                    "- [cited] {} ({})",
                    text.describe(e, detail, limits.uri),
                    self.refs[e.id.as_str()]
                ));
            }
        }
        if listed > 0 {
            if cited > 0 {
                lines.push(String::new());
            }
            lines.push("Linked to the task, not cited by the reviewer:".into());
            for e in &self.uncited[..listed] {
                lines.push(format!("- {}", text.describe(e, Detail::Full, limits.uri)));
            }
        }
        let omitted = n - cited - listed;
        if omitted > 0 {
            lines.push(format!("- …and {omitted} more linked evidence records"));
        }
        let mut why = vec![];
        if text.shortened {
            why.push("text marked … was shortened".into());
        }
        if cited > 0 && detail != Detail::Full {
            let label = if detail == Detail::Brief {
                "URIs, digests and times"
            } else {
                "descriptions"
            };
            why.push(format!("{label} of {cited} cited records were left out"));
        }
        if room > listed {
            why.push(format!("{} uncited records were not listed", room - listed));
        }
        if !why.is_empty() {
            lines.extend([
                String::new(),
                format!(
                    "To fit the {max_bytes}-byte knowledge limit, {}. Full detail: {}",
                    why.join("; "),
                    x.decision_link
                ),
            ]);
        }
        lines.join("\n")
    }
}
