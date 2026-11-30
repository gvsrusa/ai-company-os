use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
};

pub const MIN_SAMPLES: u32 = 5;
pub const NEUTRAL_REVIEW_RATE: f64 = 0.5;

pub struct Stats {
    pub samples: f64,
    pub success: f64,
    pub latency: Option<f64>,
    pub cost: f64,
    pub reviews: Option<f64>,
    pub acceptance: Option<f64>,
}

pub fn review_rate(samples: Option<f64>, acceptance: Option<f64>) -> f64 {
    if samples.is_some_and(|n| n >= f64::from(MIN_SAMPLES)) {
        acceptance.unwrap_or(NEUTRAL_REVIEW_RATE)
    } else {
        NEUTRAL_REVIEW_RATE
    }
}

fn compare(a: &Stats, b: &Stats) -> Ordering {
    let ar = review_rate(a.reviews, a.acceptance);
    let br = review_rate(b.reviews, b.acceptance);
    if ar != br {
        return br.partial_cmp(&ar).unwrap_or(Ordering::Equal);
    }
    if a.success != b.success {
        return b.success.partial_cmp(&a.success).unwrap_or(Ordering::Equal);
    }
    let al = a.latency.unwrap_or(f64::INFINITY);
    let bl = b.latency.unwrap_or(f64::INFINITY);
    if al != bl {
        return if al < bl {
            Ordering::Less
        } else {
            Ordering::Greater
        };
    }
    a.cost.partial_cmp(&b.cost).unwrap_or(Ordering::Equal)
}

/// Deduplicate the configured sequence. Only slots with sufficient observations participate
/// in ranking; every other route keeps its place, including between two measured routes.
pub fn order<'a>(
    routes: impl IntoIterator<Item = &'a [u16]>,
    observed: bool,
    stats: &HashMap<&[u16], Stats>,
) -> Vec<&'a [u16]> {
    let mut seen = HashSet::new();
    let mut configured: Vec<_> = routes
        .into_iter()
        .filter(|name| seen.insert(*name))
        .collect();
    if observed {
        let mut measured = Vec::new();
        let mut slots = Vec::new();
        for (i, &name) in configured.iter().enumerate() {
            if let Some(s) = stats.get(name)
                && s.samples >= f64::from(MIN_SAMPLES)
            {
                slots.push(i);
                measured.push((name, s));
            }
        }
        measured.sort_by(|(_, a), (_, b)| compare(a, b));
        for (slot, (name, _)) in slots.into_iter().zip(measured) {
            configured[slot] = name;
        }
    }
    configured
}

pub enum Fallback<'a> {
    Exhausted,
    Denied(&'a [u16]),
    Next(usize, &'a [u16]),
}

pub fn fallback<'a>(routes: &[&'a [u16]], index: f64, allowed: &[&[u16]]) -> Fallback<'a> {
    let next = index + 1.0;
    if next < 0.0 || next.fract() != 0.0 || next >= routes.len() as f64 {
        return Fallback::Exhausted;
    }
    let route = routes[next as usize];
    if allowed.contains(&route) {
        Fallback::Next(next as usize, route)
    } else {
        Fallback::Denied(route)
    }
}
