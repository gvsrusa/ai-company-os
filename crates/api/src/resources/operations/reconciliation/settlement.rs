use super::*;

pub(super) async fn record(
    tx: &mut Tx,
    hold: &str,
    outcome: &str,
) -> Result<Option<Value>, Problem> {
    let row:Option<String>=sqlx::query_scalar("SELECT json_build_object('reconciliationId',id,'reservationId',reservation_id,
        'projectId',project_id,'outcome',$2::text,'month',to_char(month,'YYYY-MM'),'route',route,'endpointVersion',endpoint_version,
        'providerResponseId',provider_response_id,'providerModel',provider_model,'promptTokens',prompt_tokens,'completionTokens',completion_tokens,
        'reservedMicros',reserved_micros,'settledMicros',settled_micros,'exceededBound',exceeded_bound,'reconciledBy',reconciled_by,
        'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))::text
        FROM model_spend_reconciliations WHERE reservation_id=$1::text::uuid").bind(hold).bind(outcome).fetch_optional(&mut **tx).await?;
    row.as_deref().map(parse).transpose()
}

pub(super) async fn settle(
    app: &App,
    change: Change<'_>,
    row: &PgRow,
    hold: &str,
    receipt: &Receipt,
) -> Result<Value, Problem> {
    let mut tx = change.transaction(&app.db).await?;
    let version: Option<i32> =
        sqlx::query_scalar("SELECT version FROM model_endpoints WHERE id=$1::text::uuid FOR SHARE")
            .bind(row.try_get::<&str, _>("endpoint_id")?)
            .fetch_optional(&mut *tx)
            .await?;
    let result:String=sqlx::query_scalar("SELECT auth.model_spend_reconcile($1::text::uuid,$2,$3,$4::text::bigint,$5::text::bigint,$6)::text")
        .bind(hold).bind(&receipt.id).bind(&receipt.model).bind(format!("{:.0}",receipt.prompt)).bind(format!("{:.0}",receipt.completion))
        .bind(version).fetch_one(&mut *tx).await.map_err(|e|if e.as_database_error().is_some_and(|d|d.is_unique_violation()){
            conflict("spend_reconciliation_conflict","This provider response already settled another call; a receipt settles one call only.")
        }else{e.into()})?;
    let result = parse(&result)?;
    let outcome = result["outcome"].as_str().unwrap_or("not_found");
    if !matches!(outcome, "settled" | "already_reconciled") {
        return Err(refusal(outcome, &result));
    }
    let view = record(&mut tx, hold, outcome)
        .await?
        .ok_or(Problem::Internal)?;
    if outcome == "settled" {
        let mut metadata = json!({"reservationId":hold});
        for key in [
            "reconciliationId",
            "month",
            "route",
            "endpointVersion",
            "providerResponseId",
            "providerModel",
            "promptTokens",
            "completionTokens",
            "reservedMicros",
            "settledMicros",
            "exceededBound",
        ] {
            metadata[key] = view[key].clone();
        }
        change.record(&mut tx,"model_spend.reconciled","ModelSpendReconciled",metadata,json!({"companyId":row.try_get::<&str,_>("company_id")?,
            "projectId":change.key,"reservationId":hold,"reconciliationId":view["reconciliationId"],"month":view["month"],
            "settledMicros":view["settledMicros"],"reservedMicros":view["reservedMicros"]})).await?;
    }
    tx.commit().await?;
    Ok(view)
}

fn refusal(outcome: &str, result: &Value) -> Problem {
    match outcome {
        "not_found" => Problem::Missing,
        "already_settled" => conflict(
            "conflict",
            format!(
                "The worker settled this call from the same provider usage first ({}); nothing changed.",
                super::super::limits::dollars(result["settledMicros"].as_f64().unwrap_or(0.0))
            ),
        ),
        "not_ambiguous" => conflict(
            "conflict",
            format!(
                "Only an ambiguous hold can be reconciled; this one is {}.",
                result["state"].as_str().unwrap_or("not ambiguous")
            ),
        ),
        "no_response_id" => conflict("spend_reconciliation_unmatched", evidence::NO_RESPONSE),
        "endpoint_changed" => conflict("spend_reconciliation_conflict", evidence::ENDPOINT_CHANGED),
        "receipt_reused" => conflict(
            "spend_reconciliation_conflict",
            "This provider response already belongs to another call; a receipt settles one call only.",
        ),
        "response_mismatch" => conflict(
            "spend_reconciliation_conflict",
            "The provider response is not the one recorded for this call.",
        ),
        "conflicting_usage" => conflict(
            "spend_reconciliation_conflict",
            "This call was already settled with different usage; the provider record conflicts with it and nothing changed.",
        ),
        _ => conflict(
            "conflict",
            format!("The hold could not be reconciled ({outcome})."),
        ),
    }
}
