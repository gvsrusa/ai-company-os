//! Bounded Myers line alignment used by the run inspector.
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq)]
enum Op {
    Context,
    Add,
    Remove,
}

#[derive(Clone, Copy)]
struct Step {
    op: Op,
    old: usize,
    new: usize,
}

impl Step {
    fn at(op: Op, old: usize, new: usize) -> Self {
        Self { op, old, new }
    }
}

fn backtrack(trace: &[Vec<isize>], mut x: usize, mut y: usize) -> Vec<Step> {
    let mut script = Vec::new();
    for d in (1..trace.len()).rev() {
        let d = d as isize;
        let k = x as isize - y as isize;
        let frontier = &trace[d as usize];
        let at = |k: isize| frontier[(k + d + 1) as usize];
        let prev_k = if k == -d || (k != d && at(k - 1) < at(k + 1)) {
            k + 1
        } else {
            k - 1
        };
        let px = at(prev_k) as usize;
        let py = (at(prev_k) - prev_k) as usize;
        while x > px && y > py {
            x -= 1;
            y -= 1;
            script.push(Step::at(Op::Context, x, y));
        }
        if x == px {
            y -= 1;
            script.push(Step::at(Op::Add, x, y));
        } else {
            x -= 1;
            script.push(Step::at(Op::Remove, x, y));
        }
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        script.push(Step::at(Op::Context, x, y));
    }
    script.reverse();
    script
}

fn align(old: &[&str], new: &[&str], budget: usize) -> Option<Vec<Step>> {
    let max = old.len() + new.len();
    let off = max + 1;
    let mut v = vec![0isize; 2 * max + 3];
    let mut history = Vec::new();
    let mut work = 0;
    for d in 0..=max {
        history.push(v[off - d - 1..=off + d + 1].to_vec());
        let d = d as isize;
        for k in (-d..=d).step_by(2) {
            let index = (off as isize + k) as usize;
            let mut x = if k == -d || (k != d && v[index - 1] < v[index + 1]) {
                v[index + 1]
            } else {
                v[index - 1] + 1
            };
            let mut y = x - k;
            while (x as usize) < old.len()
                && (y as usize) < new.len()
                && old[x as usize] == new[y as usize]
            {
                x += 1;
                y += 1;
                work += 1;
            }
            v[index] = x;
            work += 1;
            if work > budget {
                return None;
            }
            if x as usize >= old.len() && y as usize >= new.len() {
                return Some(backtrack(&history, old.len(), new.len()));
            }
        }
    }
    None
}

pub fn line_diff(
    before: &str,
    after: &str,
    max_lines: usize,
    max_chars: usize,
    max_work: usize,
    context: usize,
) -> Value {
    let old: Vec<_> = before.split_inclusive('\n').collect();
    let new: Vec<_> = after.split_inclusive('\n').collect();
    let prefix = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let suffix = old[prefix..]
        .iter()
        .rev()
        .zip(new[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let a = &old[prefix..old.len() - suffix];
    let b = &new[prefix..new.len() - suffix];
    let middle = align(a, b, max_work);
    let minimal = middle.is_some();
    let middle = middle.unwrap_or_else(|| {
        (0..a.len())
            .map(|i| Step::at(Op::Remove, i, 0))
            .chain((0..b.len()).map(|i| Step::at(Op::Add, a.len(), i)))
            .collect()
    });
    let script: Vec<_> = (0..prefix)
        .map(|i| Step::at(Op::Context, i, i))
        .chain(
            middle
                .into_iter()
                .map(|s| Step::at(s.op, prefix + s.old, prefix + s.new)),
        )
        .chain(
            (1..=suffix)
                .rev()
                .map(|i| Step::at(Op::Context, old.len() - i, new.len() - i)),
        )
        .collect();
    let changed: Vec<_> = script
        .iter()
        .enumerate()
        .filter(|(_, s)| s.op != Op::Context)
        .map(|(i, _)| i)
        .collect();
    let added = script.iter().filter(|s| s.op == Op::Add).count();
    let removed = changed.len() - added;
    let mut emitted = 0;
    let mut truncated = false;
    let mut hunks = Vec::new();
    let mut changes = changed.into_iter().peekable();
    while let Some(first) = changes.next() {
        let mut last = first;
        while let Some(&next) = changes.peek() {
            if next - last > context.saturating_mul(2).saturating_add(1) {
                break;
            }
            changes.next();
            last = next;
        }
        let start = first.saturating_sub(context);
        let end = last.saturating_add(context).min(script.len() - 1);
        let mut lines = Vec::new();
        let (mut old_start, mut new_start) = (None, None);
        let (mut old_count, mut new_count) = (0, 0);
        for s in &script[start..=end] {
            if emitted >= max_lines {
                truncated = true;
                break;
            }
            let (op, raw) = match s.op {
                Op::Add => ("add", new[s.new]),
                Op::Remove => ("remove", old[s.old]),
                Op::Context => ("context", old[s.old]),
            };
            let old_line = (s.op != Op::Add).then_some(s.old + 1);
            let new_line = (s.op != Op::Remove).then_some(s.new + 1);
            old_start = old_start.or(old_line);
            new_start = new_start.or(new_line);
            old_count += usize::from(old_line.is_some());
            new_count += usize::from(new_line.is_some());
            let text = raw.strip_suffix('\n').unwrap_or(raw);
            let bound = text.char_indices().nth(max_chars).map(|(i, _)| i);
            lines.push(json!({"op":op,"oldLine":old_line,"newLine":new_line,"text":&text[..bound.unwrap_or(text.len())],
                "clipped":bound.is_some(),"noNewline":!raw.ends_with('\n')}));
            emitted += 1;
        }
        if !lines.is_empty() {
            hunks.push(json!({"oldStart":old_start.unwrap_or(script[start].old),"oldLines":old_count,
                "newStart":new_start.unwrap_or(script[start].new),"newLines":new_count,"lines":lines}));
        }
        if truncated {
            break;
        }
    }
    json!({"added":added,"removed":removed,"hunks":hunks,"truncated":truncated,"minimal":minimal})
}
