//! Evidence accepted when reconciling a stored chat completion with one recorded call.
pub fn valid_id(s: &str) -> bool {
    s.len() <= 200
        && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

pub struct Receipt<'a> {
    pub object: Option<&'a [u16]>,
    pub id: Option<&'a [u16]>,
    pub model: Option<&'a [u16]>,
    pub created: Option<f64>,
    pub prompt: Option<f64>,
    pub completion: Option<f64>,
}

pub struct Usage<'a> {
    pub model: &'a [u16],
    pub created: Option<f64>,
    pub prompt: f64,
    pub completion: f64,
}

pub fn count(n: f64) -> bool {
    n.is_finite() && n >= 0.0 && n.fract() == 0.0
}

pub fn validate<'a>(
    record: Option<Receipt<'a>>,
    expected_id: &[u16],
) -> Result<Usage<'a>, &'static str> {
    let record = record.ok_or("the provider returned something other than a record")?;
    if !record
        .object
        .is_some_and(|s| s.iter().copied().eq("chat.completion".encode_utf16()))
    {
        return Err("the provider record is not a chat completion");
    }
    if record.id != Some(expected_id) {
        return Err("the provider record names a different response id");
    }
    let model = record
        .model
        .filter(|s| (1..=200).contains(&s.len()))
        .ok_or("the provider record names no model")?;
    let (prompt, completion) = record
        .prompt
        .filter(|n| count(*n))
        .zip(record.completion.filter(|n| count(*n)))
        .ok_or("the provider record has no token usage")?;
    Ok(Usage {
        model,
        created: record.created.filter(|n| count(*n)),
        prompt,
        completion,
    })
}

/// Providers may resolve a model alias to a year or a full dated snapshot.
pub fn same_model(route: &[u16], model: &[u16]) -> bool {
    if model == route {
        return true;
    }
    let Some(suffix) = model
        .strip_prefix(route)
        .and_then(|tail| tail.strip_prefix(&[b'-' as u16]))
    else {
        return false;
    };
    matches!(suffix.len(), 4 | 10)
        && suffix.iter().enumerate().all(|(i, &u)| {
            if matches!(i, 4 | 7) {
                u == b'-' as u16
            } else {
                (48..=57).contains(&u)
            }
        })
}
