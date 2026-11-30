/// Only these public classifications may leave the delivery ledger. Raw service text stays private.
pub fn state(
    status: &str,
    reason: Option<&str>,
    response: Option<i32>,
    attempts: i32,
    retry: bool,
) -> Option<&'static str> {
    Some(match status {
        "sent" => "accepted",
        "pending" if attempts > 0 && retry => "retry_scheduled",
        "pending" => "waiting",
        "failed" if response.is_none() => "network_uncertain",
        "failed" if matches!(response, Some(429 | 503)) => "retries_exhausted",
        "failed" | "gone" => "rejected",
        "skipped" => match reason.unwrap_or_default() {
            "kind turned off" => "skipped_kind_off",
            "expired before sending" => "skipped_expired",
            "not an active member" => "skipped_not_member",
            "push is not configured" => "skipped_not_configured",
            "not actionable by the subscriber"
            | "its episode is no longer current"
            | "a later verification episode replaced it"
            | "superseded by the takeover alert"
            | "the suspension it hands over no longer applies" => "skipped_work_moved",
            "already alerted for this episode" | "already alerted for this review" => {
                "skipped_already_alerted"
            }
            "already seen" => "skipped_already_seen",
            "device paused" => "skipped_device_paused",
            _ => "skipped",
        },
        _ => return None,
    })
}
