//! Bounded layouts: a layered flowchart (longest-path layers, one barycenter sweep, back links
//! drawn but not followed) and a sequence diagram (participant columns, one row per step).
//! Coordinates are whole pixels inside a canvas that starts at the origin.
use super::{Edge, Node, Step, box_width};
use serde_json::{Value, json};

const MARGIN: i64 = 20;
const GAP_MAIN: i64 = 56;
const GAP_CROSS: i64 = 32;

fn size(n: &Node) -> (i64, i64) {
    let lines = n.label.lines().count().max(1) as i64;
    let mut w = i64::from(box_width(&n.label, 56));
    let mut h = 20 * lines + 16;
    match n.shape {
        "diamond" => {
            w += w / 2;
            h += h / 2;
        }
        "circle" => {
            let d = w.max(h);
            w = d;
            h = d;
        }
        _ => {}
    }
    (w, h)
}

/// Which links close a cycle (found by depth-first search in declaration order).
fn back_links(n: usize, edges: &[Edge]) -> Vec<bool> {
    let mut adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); n];
    for (i, e) in edges.iter().enumerate() {
        adj[e.from].push((e.to, i));
    }
    let mut state = vec![0u8; n];
    let mut back = vec![false; edges.len()];
    for s in 0..n {
        if state[s] != 0 {
            continue;
        }
        state[s] = 1;
        let mut stack = vec![(s, 0usize)];
        while let Some(&(u, k)) = stack.last() {
            if k < adj[u].len() {
                if let Some(top) = stack.last_mut() {
                    top.1 += 1;
                }
                let (v, ei) = adj[u][k];
                match state[v] {
                    1 => back[ei] = true,
                    0 => {
                        state[v] = 1;
                        stack.push((v, 0));
                    }
                    _ => {}
                }
            } else {
                state[u] = 2;
                stack.pop();
            }
        }
    }
    back
}

/// The point where the segment from a box's center towards `(tx, ty)` leaves the box.
fn exit(cx: f64, cy: f64, hw: f64, hh: f64, tx: f64, ty: f64) -> (i64, i64) {
    let (dx, dy) = (tx - cx, ty - cy);
    if dx == 0.0 && dy == 0.0 {
        return (cx as i64, cy as i64);
    }
    let t = (hw / dx.abs().max(1e-9)).min(hh / dy.abs().max(1e-9));
    ((cx + dx * t).round() as i64, (cy + dy * t).round() as i64)
}

pub(super) fn flowchart(direction: &str, nodes: &[Node], edges: &[Edge]) -> Value {
    let n = nodes.len();
    let sizes: Vec<(i64, i64)> = nodes.iter().map(size).collect();
    let back = back_links(n, edges);
    let forward: Vec<&Edge> = edges
        .iter()
        .zip(&back)
        .filter(|(e, b)| !**b && e.from != e.to)
        .map(|(e, _)| e)
        .collect();
    // Longest-path layers over the forward links (Kahn's order).
    let mut indeg = vec![0usize; n];
    for e in &forward {
        indeg[e.to] += 1;
    }
    let mut layer = vec![0usize; n];
    let mut ready: Vec<usize> = (0..n).filter(|v| indeg[*v] == 0).collect();
    let mut i = 0;
    while i < ready.len() {
        let u = ready[i];
        i += 1;
        for e in forward.iter().filter(|e| e.from == u) {
            layer[e.to] = layer[e.to].max(layer[u] + 1);
            indeg[e.to] -= 1;
            if indeg[e.to] == 0 {
                ready.push(e.to);
            }
        }
    }
    let depth = layer.iter().max().copied().unwrap_or(0) + 1;
    let mut layers: Vec<Vec<usize>> = vec![Vec::new(); depth];
    for v in 0..n {
        layers[layer[v]].push(v);
    }
    // One barycenter sweep: order each layer by its predecessors' positions.
    let mut pos = vec![0f64; n];
    for l in &layers {
        for (k, v) in l.iter().enumerate() {
            pos[*v] = k as f64;
        }
    }
    for layer in layers.iter_mut().skip(1) {
        let mut keyed: Vec<(f64, usize)> = layer
            .iter()
            .map(|v| {
                let preds: Vec<f64> = forward
                    .iter()
                    .filter(|e| e.to == *v)
                    .map(|e| pos[e.from])
                    .collect();
                let key = if preds.is_empty() {
                    pos[*v]
                } else {
                    preds.iter().sum::<f64>() / preds.len() as f64
                };
                (key, *v)
            })
            .collect();
        keyed.sort_by(|a, b| a.0.total_cmp(&b.0));
        *layer = keyed.into_iter().map(|(_, v)| v).collect();
        for (k, v) in layer.iter().enumerate() {
            pos[*v] = k as f64;
        }
    }
    let vertical = matches!(direction, "TD" | "BT");
    // (along the flow, across it)
    let extent = |v: usize| {
        let (w, h) = sizes[v];
        if vertical { (h, w) } else { (w, h) }
    };
    let cross_total = |l: &Vec<usize>| -> i64 {
        l.iter().map(|v| extent(*v).1).sum::<i64>() + GAP_CROSS * (l.len() as i64 - 1).max(0)
    };
    let widest = layers.iter().map(cross_total).max().unwrap_or(0);
    let mut main_at = vec![0i64; n];
    let mut cross_at = vec![0i64; n];
    let mut main = MARGIN;
    for l in &layers {
        let thick = l.iter().map(|v| extent(*v).0).max().unwrap_or(0);
        let mut cross = MARGIN + (widest - cross_total(l)) / 2;
        for v in l {
            let (m, c) = extent(*v);
            main_at[*v] = main + (thick - m) / 2;
            cross_at[*v] = cross;
            cross += c + GAP_CROSS;
        }
        main += thick + GAP_MAIN;
    }
    let main_len = main - GAP_MAIN + MARGIN;
    let cross_len = widest + 2 * MARGIN;
    let (width, height) = if vertical {
        (cross_len, main_len)
    } else {
        (main_len, cross_len)
    };
    let boxes: Vec<(i64, i64, i64, i64)> = (0..n)
        .map(|v| {
            let (w, h) = sizes[v];
            let (mut x, mut y) = if vertical {
                (cross_at[v], main_at[v])
            } else {
                (main_at[v], cross_at[v])
            };
            if direction == "BT" {
                y = height - y - h;
            }
            if direction == "RL" {
                x = width - x - w;
            }
            (x, y, w, h)
        })
        .collect();
    let node_json: Vec<Value> = nodes
        .iter()
        .zip(&boxes)
        .map(|(nd, (x, y, w, h))| {
            json!({"id":nd.id,"label":nd.label,"shape":nd.shape,"x":x,"y":y,"w":w,"h":h})
        })
        .collect();
    let mut right = width;
    let edge_json: Vec<Value> = edges
        .iter()
        .map(|e| {
            let (ax, ay, aw, ah) = boxes[e.from];
            let (bx, by, bw, bh) = boxes[e.to];
            let points: Vec<(i64, i64)> = if e.from == e.to {
                let (x, cy) = (ax + aw, ay + ah / 2);
                right = right.max(x + 28 + MARGIN);
                vec![(x, cy - 6), (x + 24, cy - 6), (x + 24, cy + 6), (x, cy + 6)]
            } else {
                let (acx, acy) = (ax as f64 + aw as f64 / 2.0, ay as f64 + ah as f64 / 2.0);
                let (bcx, bcy) = (bx as f64 + bw as f64 / 2.0, by as f64 + bh as f64 / 2.0);
                vec![
                    exit(acx, acy, aw as f64 / 2.0, ah as f64 / 2.0, bcx, bcy),
                    exit(bcx, bcy, bw as f64 / 2.0, bh as f64 / 2.0, acx, acy),
                ]
            };
            let first = points[0];
            let last = points[points.len() - 1];
            let at = e
                .label
                .as_ref()
                .map(|_| json!([(first.0 + last.0) / 2, (first.1 + last.1) / 2]));
            json!({"from":nodes[e.from].id,"to":nodes[e.to].id,"label":e.label,"style":e.style,
                "arrow":e.arrow,"points":points.iter().map(|(x,y)| json!([x,y])).collect::<Vec<_>>(),
                "labelAt":at})
        })
        .collect();
    json!({"kind":"flowchart","direction":direction,"width":right,"height":height,
        "nodes":node_json,"edges":edge_json})
}

pub(super) fn sequence(names: &[(String, String)], steps: &[Step]) -> Value {
    const BOX_H: i64 = 36;
    let widths: Vec<i64> = names
        .iter()
        .map(|(_, l)| i64::from(box_width(l, 88)))
        .collect();
    // Adjacent columns are at least as far apart as the longest message between them.
    let mut need = vec![0i64; names.len()];
    for s in steps {
        if let Step::Message(m) = s
            && m.from != m.to
        {
            let (a, b) = (m.from.min(m.to), m.from.max(m.to));
            let span = (b - a) as i64;
            let w = i64::from(box_width(&m.text, 0)) + 16;
            need[a] = need[a].max(w / span);
        }
    }
    let mut centers = Vec::with_capacity(names.len());
    let mut cur = MARGIN + widths[0] / 2;
    for i in 0..names.len() {
        if i > 0 {
            cur += (widths[i - 1] / 2 + 40 + widths[i] / 2).max(need[i - 1]);
        }
        centers.push(cur);
    }
    let mut y = MARGIN + BOX_H + 32;
    let mut messages = Vec::new();
    let mut notes = Vec::new();
    let mut right = centers.last().copied().unwrap_or(0) + widths.last().copied().unwrap_or(0) / 2;
    for s in steps {
        match s {
            Step::Message(m) => {
                let lines = m.text.lines().count().max(1) as i64;
                y += 16 * (lines - 1);
                let own = m.from == m.to;
                if own {
                    right = right.max(centers[m.from] + 40 + i64::from(box_width(&m.text, 0)));
                }
                messages.push(
                    json!({"from":names[m.from].0,"to":names[m.to].0,"text":m.text,
                    "style":m.style,"head":m.head,"x1":centers[m.from],"x2":centers[m.to],
                    "y":y,"self":own}),
                );
                y += if own { 52 } else { 40 };
            }
            Step::Note {
                from,
                to,
                place,
                text,
            } => {
                let lines = text.lines().count().max(1) as i64;
                let h = 18 * lines + 12;
                let w = i64::from(box_width(text, 80));
                let x = match *place {
                    "left" => centers[*from] - w - 12,
                    "right" => centers[*from] + 12,
                    _ if from != to => centers[*from] - 40,
                    _ => centers[*from] - w / 2,
                };
                let w = if *place == "over" && from != to {
                    (centers[*to] + 40 - x).max(w)
                } else {
                    w
                };
                right = right.max(x + w);
                notes.push(json!({"text":text,"x":x.max(0),"y":y - 12,"w":w,"h":h}));
                y += h + 16;
            }
        }
    }
    let participants: Vec<Value> = names
        .iter()
        .zip(&centers)
        .zip(&widths)
        .map(|(((id, label), c), w)| {
            json!({"id":id,"label":label,"x":c - w / 2,"w":w,"center":c,"y":MARGIN,"h":BOX_H})
        })
        .collect();
    json!({"kind":"sequence","width":right + MARGIN,"height":y + MARGIN,
        "lifelineTop":MARGIN + BOX_H,"lifelineBottom":y,
        "participants":participants,"messages":messages,"notes":notes})
}
