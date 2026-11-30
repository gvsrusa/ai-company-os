use super::*;
use std::collections::HashSet;
pub(super) fn validate(
    task: &Value,
    accept: bool,
    cited: &[String],
    review: &Value,
) -> Result<(), Problem> {
    let Some(entries) = review["criterionAssessments"].as_array() else {
        return Ok(());
    };
    if !accept {
        return Err(invalid(
            "Only an acceptance records which evidence supports each criterion.",
            "criterionAssessments",
            "only on acceptance",
        ));
    }
    let criteria = task["acceptanceCriteria"]
        .as_array()
        .ok_or(Problem::Internal)?;
    let version = &task["version"];
    let mut seen = HashSet::new();
    for (i, item) in entries.iter().enumerate() {
        let pos = item["position"].as_f64().ok_or(Problem::Internal)? as usize;
        let n = pos + 1;
        let at = format!("criterionAssessments.{i}");
        let err =
            |detail: String, key: &str, msg: &str| invalid(&detail, &format!("{at}.{key}"), msg);
        let Some(text) = criteria.get(pos) else {
            return Err(err(
                format!(
                    "Version {version} has {} acceptance {}; there is no criterion {n}.",
                    criteria.len(),
                    if criteria.len() == 1 {
                        "criterion"
                    } else {
                        "criteria"
                    }
                ),
                "position",
                "No criterion at this position.",
            ));
        };
        if text != &item["criterion"] {
            return Err(err(
                format!(
                    "Criterion {n} of version {version} reads differently. Reload the task and assess it as it is."
                ),
                "criterion",
                "Does not match the criterion at this position.",
            ));
        }
        if !seen.insert(pos) {
            return Err(err(
                format!("Criterion {n} is assessed twice."),
                "position",
                "Assessed twice.",
            ));
        }
        let evidence = strings(&item["evidenceIds"]);
        if evidence.iter().collect::<HashSet<_>>().len() != evidence.len() {
            return Err(err(
                format!("Criterion {n} names the same evidence twice."),
                "evidenceIds",
                "Duplicate evidence.",
            ));
        }
        if item["assessment"] == "unassessed" && !evidence.is_empty() {
            return Err(err(
                format!("Criterion {n} is marked unassessed but names evidence."),
                "evidenceIds",
                "An unassessed criterion names no evidence.",
            ));
        }
        if item["assessment"] == "supported" && evidence.is_empty() {
            return Err(err(
                format!("Criterion {n} is marked supported but names no evidence."),
                "evidenceIds",
                "Name the cited evidence that supports it, or mark it unassessed.",
            ));
        }
        for (j, id) in evidence.iter().enumerate() {
            if !cited.iter().any(|c| c == id) {
                return Err(err(
                    format!(
                        "Criterion {n} names evidence this acceptance does not cite. Cite it, or choose among the evidence you cite."
                    ),
                    &format!("evidenceIds.{j}"),
                    "Not evidence cited by this acceptance.",
                ));
            }
        }
    }
    if seen.len() != criteria.len() {
        return Err(invalid(
            &format!(
                "Assess all {} criteria of version {version}, marking any you did not assess as unassessed, or record no assessment.",
                criteria.len()
            ),
            "criterionAssessments",
            "Every criterion must be listed once.",
        ));
    }
    Ok(())
}
