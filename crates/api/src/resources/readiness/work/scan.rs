//! Bounded task/employee preview scan. Signed positions are shared with existing clients.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::digest::{SHA256, digest};
use std::collections::HashSet;

const MAX_TASKS: usize = 5;
const MAX_PREVIEWS: usize = 8;

#[derive(Clone, Serialize, Deserialize)]
struct Skip {
    a: String,
    i: usize,
}

#[derive(Serialize, Deserialize)]
struct Best {
    t: String,
    a: String,
    b: usize,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Position {
    v: u8,
    fp: String,
    next: usize,
    checked: usize,
    skip: Vec<Skip>,
    redo: Vec<Skip>,
    upto: usize,
    best: Option<Best>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nv: Option<usize>,
}
pub(super) fn open(app: &App, scope: &str, token: &str) -> Result<Position, Problem> {
    let raw = app.cursors.open(scope, token).ok_or(Problem::Cursor)?;
    let obj: Value = serde_json::from_str(&raw).map_err(|_| Problem::Cursor)?;
    let idx = |v: &Value| v.as_u64().is_some_and(|i| i <= 9_007_199_254_740_991);
    if !obj["fp"].is_string()
        || !idx(&obj["next"])
        || !idx(&obj["checked"])
        || !obj.get("best").is_some_and(|b| {
            b.is_null() || b["t"].is_string() && b["a"].is_string() && idx(&b["b"])
        })
    {
        return Err(Problem::Cursor);
    }
    if obj["v"] == 1 && obj["skip"].is_array() {
        return Ok(Position::default());
    }
    if obj["v"] != 2
        || !idx(&obj["upto"])
        || obj.get("nt").is_some_and(|v| !v.is_string())
        || obj.get("nv").is_some_and(|v| !idx(v))
        || ["skip", "redo"].iter().any(|k| {
            !obj[*k]
                .as_array()
                .is_some_and(|a| a.iter().all(|v| v["a"].is_string() && idx(&v["i"])))
        })
    {
        return Err(Problem::Cursor);
    }
    serde_json::from_value(obj).map_err(|_| Problem::Cursor)
}
#[derive(Clone, Copy)]
pub(super) struct Candidate<'a> {
    pub task: &'a Task,
    pub agent: &'a Agent,
}
#[derive(Clone)]
pub(super) struct Pair<'a> {
    pub member: Candidate<'a>,
    pub preview: Value,
    pub count: usize,
}
impl Pair<'_> {
    pub fn blocking(&self) -> Vec<&Value> {
        self.preview["reasons"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| r["blocking"] == true)
            .collect()
    }
}
impl<'a> Candidate<'a> {
    async fn preview(
        self,
        ctx: &mut TenantScope,
        pools: bool,
        coding: bool,
    ) -> Result<Pair<'a>, Problem> {
        let t = task_row(&mut ctx.tx, &self.task.id, false).await?;
        let a = employee(&mut ctx.tx, t.try_get("company_id")?, &self.agent.id, false)
            .await?
            .ok_or(Problem::MissingDetail(
                "The agent was not found in this company.",
            ))?;
        let preview = assess(ctx, &self.task.id, &t, &self.agent.id, &a, pools)
            .await?
            .preview;
        let mut pair = Pair {
            member: self,
            preview,
            count: 0,
        };
        pair.count = pair.blocking().len()
            + usize::from(coding && !includes(&pair.preview["effectiveTools"], "workspace_write"));
        Ok(pair)
    }
}
fn blocked_employee(pair: &Pair<'_>, coding: bool) -> bool {
    coding && !includes(&pair.preview["effectiveTools"], "workspace_write")
        || pair.blocking().iter().any(|r| {
            matches!(
                r["code"].as_str(),
                Some(
                    "agent_paused"
                        | "agent_retired"
                        | "no_model_route"
                        | "pools_disabled"
                        | "pool_revoked"
                        | "pool_offline"
                        | "pool_worker_outdated"
                        | "pool_paid_route_capped"
                        | "pool_paid_route_unbounded"
                        | "spend_limit_exhausted"
                )
            )
        })
}
fn blocked_task(pair: &Pair<'_>) -> bool {
    pair.blocking().iter().any(|r| {
        matches!(
            r["code"].as_str(),
            Some(
                "task_not_ready"
                    | "dependency_open"
                    | "repository_local_only"
                    | "repository_unverified"
                    | "repository_connection_inactive"
                    | "repository_credential_missing"
            )
        )
    })
}
#[derive(Default)]
pub(super) struct Scan<'a> {
    pub pair: Option<Pair<'a>>,
    pub found: Vec<Pair<'a>>,
    pub next: Option<Position>,
    pub recovered: Vec<&'a Agent>,
    pub candidates: usize,
    pub checked: usize,
    pub judged: usize,
    pub evaluated: usize,
    pub rechecked: usize,
    pub continued: bool,
    pub restarted: bool,
}
impl Scan<'_> {
    pub fn summary(&self, app: &App, scope: &str, show_rechecks: bool) -> Result<Value, Problem> {
        let cursor = self
            .next
            .as_ref()
            .map(|pos| serde_json::to_string(pos).map(|raw| app.cursors.seal(scope, &raw)))
            .transpose()
            .map_err(|_| Problem::Internal)?;
        let mut obj = json!({"candidates":self.candidates,"judged":self.judged,"checked":self.checked,"evaluated":self.evaluated,"complete":self.next.is_none(),"continued":self.continued,"restarted":self.restarted,"cursor":cursor});
        if show_rechecks {
            obj["rechecked"] = json!(self.rechecked);
            obj["recovered"] = json!(self.recovered.iter().map(|a| a.view()).collect::<Vec<_>>());
        }
        Ok(obj)
    }
}
// Preserve insertion order on the wire. Each entry names the preview at which a skip began.
fn remember(list: &mut Vec<Skip>, a: &str, i: usize) {
    if let Some(old) = list.iter_mut().find(|x| x.a == a) {
        old.i = i;
    } else {
        list.push(Skip { a: a.to_owned(), i });
    }
}
pub(super) struct Mode {
    pub collect: bool,
    pub coding: bool,
}

pub(super) async fn find<'a>(
    ctx: &mut TenantScope,
    pools: bool,
    flat: &[Candidate<'a>],
    resume: Option<Position>,
    basis: &str,
    mode: Mode,
) -> Result<Scan<'a>, Problem> {
    let ids = flat
        .iter()
        .map(|c| (&c.task.id, &c.agent.id))
        .collect::<Vec<_>>();
    let bytes = serde_json::to_vec(&(basis, ids)).map_err(|_| Problem::Internal)?;
    let fingerprint = URL_SAFE_NO_PAD.encode(digest(&SHA256, &bytes))[..22].to_owned();
    let had_resume = resume.is_some();
    let from = resume.filter(|p| p.fp == fingerprint && p.next <= flat.len());
    let continued = from.is_some();
    let pos = from.unwrap_or_default();
    if pos.upto > flat.len()
        || pos
            .skip
            .iter()
            .any(|s| s.i >= pos.next || flat.get(s.i).is_none_or(|c| c.agent.id != s.a))
        || pos.redo.iter().any(|s| s.i >= flat.len())
    {
        return Err(Problem::Cursor);
    }
    let mut scan = Scan {
        candidates: flat.len(),
        checked: pos.checked,
        continued,
        restarted: had_resume && !continued,
        ..Default::default()
    };
    let mut skip_agents = Vec::<Skip>::new();
    let mut redo = pos.redo;
    for x in &mut redo {
        x.i = x.i.max(pos.next);
    }
    let mut cached = HashMap::new();
    let mut unverified = Vec::new();
    for skip in pos.skip {
        if scan.rechecked >= MAX_PREVIEWS - 1 {
            unverified.push(skip.clone());
            skip_agents.push(skip);
            continue;
        }
        let c = flat[skip.i];
        let p = c.preview(ctx, pools, mode.coding).await?;
        scan.rechecked += 1;
        scan.evaluated += 1;
        if blocked_employee(&p, mode.coding) {
            skip_agents.push(skip);
        } else {
            cached.insert(skip.i, p);
            scan.recovered.push(c.agent);
            let start = redo
                .iter()
                .find(|x| x.a == skip.a)
                .map_or(skip.i, |x| x.i.min(skip.i));
            remember(&mut redo, &skip.a, start);
        }
    }
    let upto = pos.upto.max(pos.next);
    let mut i = redo
        .iter()
        .filter(|s| s.i < upto)
        .map(|s| s.i)
        .min()
        .unwrap_or(pos.next)
        .min(pos.next);
    let mut skip_tasks = HashSet::new();
    let mut previewed = HashSet::new();
    let mut best: Option<Pair<'_>> = None;
    while let Some(&c) = flat.get(i) {
        let t = c.task.id.as_str();
        let a = c.agent.id.as_str();
        if (i < upto && !redo.iter().any(|x| x.a == a && i >= x.i))
            || skip_tasks.contains(t)
            || skip_agents.iter().any(|x| x.a == a)
        {
            i += 1;
            continue;
        }
        let p = if let Some(cached) = cached.remove(&i) {
            cached
        } else {
            if scan.evaluated >= MAX_PREVIEWS
                || (!previewed.contains(t) && previewed.len() >= MAX_TASKS)
            {
                break;
            }
            scan.evaluated += 1;
            scan.checked += 1;
            c.preview(ctx, pools, mode.coding).await?
        };
        previewed.insert(t);
        if p.preview["ready"] == true && p.count == 0 {
            if !mode.collect {
                scan.pair = Some(p);
                scan.judged = (i + 1).max(upto);
                return Ok(scan);
            }
            scan.found.push(p);
            skip_tasks.insert(t);
        } else {
            if blocked_task(&p) {
                skip_tasks.insert(t);
            }
            if blocked_employee(&p, mode.coding) {
                remember(&mut skip_agents, a, i);
            }
            if best.as_ref().is_none_or(|old| p.count < old.count) {
                best = Some(p);
            }
        }
        i += 1;
    }
    scan.judged = i.max(upto);
    if let Some(prior) = pos.best
        && scan.found.is_empty()
        && best.as_ref().is_none_or(|b| prior.b < b.count)
        && let Some(c) = flat
            .iter()
            .find(|c| c.task.id == prior.t && c.agent.id == prior.a)
    {
        let p = c.preview(ctx, pools, mode.coding).await?;
        if p.preview["ready"] == true && p.count == 0 {
            if !mode.collect {
                scan.pair = Some(p);
                return Ok(scan);
            }
            scan.found.push(p);
        } else {
            best = Some(p);
        }
    }
    if i < flat.len() || !unverified.is_empty() {
        redo.retain(|x| i < upto && !skip_agents.iter().any(|s| s.a == x.a));
        let rest = skip_agents
            .into_iter()
            .filter(|s| !unverified.iter().any(|u| u.a == s.a))
            .collect::<Vec<_>>();
        unverified.extend(rest);
        scan.next = Some(Position {
            v: 2,
            fp: fingerprint,
            next: i,
            checked: scan.checked,
            skip: unverified,
            redo,
            upto: if i < upto { upto } else { 0 },
            best: best.as_ref().map(|p| Best {
                t: p.member.task.id.clone(),
                a: p.member.agent.id.clone(),
                b: p.count,
            }),
            nt: None,
            nv: None,
        });
    }
    scan.pair = scan.found.first().cloned().or(best);
    Ok(scan)
}
