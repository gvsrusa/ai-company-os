use super::{App, Entity, Problem, RequestId, entity, scope, uuid_param};
use axum::{
    extract::{Extension, Path, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::{Row, postgres::PgRow};

pub(super) fn json_column(row: &PgRow, name: &str) -> Result<Value, Problem> {
    row.try_get::<Option<&str>, _>(name)?
        .map(entity)
        .transpose()
        .map(Option::unwrap_or_default)
}

#[derive(Default)]
struct Summary {
    accepted: usize,
    cited: usize,
    none_cited: usize,
    not_stated: usize,
    workflow: usize,
    historical: usize,
    fully_assessed: usize,
    with_unassessed: usize,
    not_recorded: usize,
    supported: usize,
    unassessed: usize,
}

impl Summary {
    fn observe(&mut self, acceptance: &mut Value) {
        self.accepted += 1;
        let citation = match (
            acceptance["kind"].as_str(),
            acceptance["evidenceBasis"].as_str(),
        ) {
            (None | Some("historical"), _) => {
                self.historical += 1;
                "historical"
            }
            (Some("workflow"), _) => {
                self.workflow += 1;
                "workflow"
            }
            (_, Some("cited"))
                if acceptance["citedEvidenceIds"]
                    .as_array()
                    .is_some_and(|ids| !ids.is_empty()) =>
            {
                self.cited += 1;
                "cited"
            }
            (_, Some("none_cited")) => {
                self.none_cited += 1;
                "none_cited"
            }
            _ => {
                self.not_stated += 1;
                "not_stated"
            }
        };
        let assessments = acceptance["criterionAssessments"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let criteria = assessments.len();
        let supported = assessments
            .iter()
            .filter(|a| a["assessment"] == "supported")
            .count();
        let unassessed = criteria - supported;
        self.supported += supported;
        self.unassessed += unassessed;
        let state = if criteria == 0 {
            self.not_recorded += 1;
            "not_recorded"
        } else if unassessed == 0 {
            self.fully_assessed += 1;
            "assessed"
        } else {
            self.with_unassessed += 1;
            "unassessed"
        };
        if !acceptance.is_null() {
            acceptance["citation"] = json!(citation);
            acceptance["criterionCoverage"] = json!({ "state":state,"criteria":criteria,"supported":supported,"unassessed":unassessed });
        }
    }

    fn citations(&self) -> Value {
        json!({"acceptedTasks":self.accepted,"acceptedWithCitedEvidence":self.cited,"acceptedNoneCited":self.none_cited,
            "acceptedNotStated":self.not_stated,"acceptedByWorkflow":self.workflow,"acceptedHistorical":self.historical})
    }

    fn coverage(&self) -> Value {
        json!({"acceptances":self.accepted,"fullyAssessed":self.fully_assessed,"withUnassessed":self.with_unassessed,
            "notRecorded":self.not_recorded,"criteriaSupported":self.supported,"criteriaUnassessed":self.unassessed})
    }
}

pub(super) async fn read(
    State(app): State<App>,
    Extension(id): Extension<RequestId>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    async {
        let mut ctx = scope(&app, &headers, None, "project.read").await?;
        let key = uuid_param("requirementId",&key)?;
        let row = sqlx::query(concat!(
            include_str!("trace_links.sql"), include_str!("entity.sql"),include_str!("trace_subjects.sql"),
            include_str!("trace_acceptance.sql"),
            ") a ON t.state='accepted'),'[]')::text AS tasks FROM requirements r WHERE r.id=$1::text::uuid"
        )).bind(key).fetch_optional(&mut *ctx.tx).await?.ok_or(Problem::Missing)?;
        ctx.tx.commit().await?;
        let requirement = json_column(&row,"entity")?;
        let etag = format!("\"{}\"",requirement["version"]);
        let mut tasks = json_column(&row,"tasks")?;
        let mut summary = Summary::default();
        let mut verified = false;
        for t in tasks.as_array_mut().ok_or(Problem::Internal)? {
            if t["state"] == "accepted" {
                verified |= t["evidenceCount"].as_u64().is_some_and(|n| n>0);
                summary.observe(&mut t["acceptance"]);
            }
        }
        let evidence = json_column(&row,"evidence")?;
        let tests: Vec<_> = evidence.as_array().ok_or(Problem::Internal)?.iter().filter(|e|
            matches!(e["evidenceType"].as_str(),Some("contract_test" | "ci_check" | "consumer_test" | "provider_test"))
        ).collect();
        let body = json!({"requirement":requirement,"predecessor":json_column(&row,"predecessor")?,
            "successor":json_column(&row,"successor")?,"status":if verified {"verified"} else {"unverified"},
            "acceptanceCitations":summary.citations(),"criterionCoverage":summary.coverage(),"tasks":tasks,
            "designBriefs":json_column(&row,"briefs")?,"pullRequests":json_column(&row,"pulls")?,
            "interfaceVersions":json_column(&row,"versions")?,"evidence":evidence,"tests":tests});
        Ok::<_,Problem>(([(header::ETAG,etag)],Entity(body)).into_response())
    }.await.unwrap_or_else(|e| e.response(&id))
}
