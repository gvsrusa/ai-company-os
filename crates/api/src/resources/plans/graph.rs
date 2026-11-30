use std::collections::{HashMap, HashSet};

/// Preserve proposal and dependency order when reporting the first cycle to a reviewer.
pub(super) fn cycle<'a>(edges: &[(&'a str, &'a [String])]) -> Option<Vec<&'a str>> {
    if let Some((key, _)) = edges
        .iter()
        .find(|(key, deps)| deps.iter().any(|d| d == key))
    {
        return Some(vec![key, key]);
    }
    let by_key: HashMap<_, _> = edges.iter().copied().collect();
    let mut done = HashSet::new();
    let mut path = Vec::new();
    for (key, _) in edges {
        if let Some(found) = visit(key, &by_key, &mut done, &mut path) {
            return Some(found);
        }
    }
    None
}
fn visit<'a>(
    key: &'a str,
    graph: &HashMap<&'a str, &'a [String]>,
    done: &mut HashSet<&'a str>,
    path: &mut Vec<&'a str>,
) -> Option<Vec<&'a str>> {
    if done.contains(key) {
        return None;
    }
    if let Some(at) = path.iter().position(|k| *k == key) {
        let mut found = path[at..].to_vec();
        found.push(key);
        return Some(found);
    }
    path.push(key);
    for next in *graph.get(key)? {
        if graph.contains_key(next.as_str())
            && let Some(found) = visit(next, graph, done, path)
        {
            return Some(found);
        }
    }
    path.pop();
    done.insert(key);
    None
}
