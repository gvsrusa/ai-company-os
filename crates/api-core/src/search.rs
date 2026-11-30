//! Text windows for task, capability and review-question search.
pub fn excerpt(text: &str, query: &str, max: usize) -> String {
    let flat = text
        .split(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let units: Vec<u16> = flat.encode_utf16().collect();
    if units.len() <= max {
        return flat;
    }
    let folded = flat.to_lowercase();
    let at = folded
        .find(&query.to_lowercase())
        .map(|i| folded[..i].encode_utf16().count())
        .unwrap_or(0);
    let needle_len = query.encode_utf16().count();
    let lead = max.saturating_sub(needle_len) / 3;
    let mut start = at.saturating_sub(lead).min(units.len() - max);
    let mut end = start + max;
    let space = u16::from(b' ');
    if start > 0
        && let Some(i) = units[start..].iter().position(|c| *c == space)
        && start + i < at
    {
        start += i + 1;
    }
    if end < units.len()
        && let Some(i) = units[..=end].iter().rposition(|c| *c == space)
        && i > at + needle_len
    {
        end = i;
    }
    // Keep the UTF-16 window compatible with existing clients and return complete code points.
    if start < units.len() && matches!(units[start], 0xdc00..=0xdfff) {
        start += 1;
    }
    if end > 0 && matches!(units[end - 1], 0xd800..=0xdbff) {
        end -= 1;
    }
    let inside = String::from_utf16(&units[start.min(end)..end]).expect("complete code points");
    format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        inside.trim_matches(' '),
        if end < units.len() { "…" } else { "" }
    )
}
