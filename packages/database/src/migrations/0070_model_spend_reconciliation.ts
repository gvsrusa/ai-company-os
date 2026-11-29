import { sql, type Kysely } from 'kysely';

/**
 * Reconciling ambiguous model-spend holds from the provider's own usage record (ADR-0083,
 * amends ADR-0069).
 *
 * - `model_spend_reservations.provider_response_id`: the provider's identifier of the answer to
 *   one call attempt (an OpenAI-compatible `chat.completion` id), captured by the worker when an
 *   answer arrived. NULL for every existing row and for a call that never got an answer (a
 *   timeout before any response). Set once, only while the hold is held or ambiguous, through
 *   `auth.model_spend_record_response` (run-bound worker, month lock first).
 * - `model_spend_reconciliations`: the evidence of one operator settlement, append-only: the
 *   reservation, its original UTC month, the provider response id (unique per tenant: a receipt
 *   settles one attempt only), the provider's model, its usage, the frozen-tariff charge and the
 *   actor. ENABLE + FORCE RLS; members read; written only by the definer function below.
 * - `auth.model_spend_reconcile`: owners and admins (active membership) settle one ambiguous
 *   hold. It locks the reservation's original month head, then the reservation, checks that the
 *   evidence names the attempt's captured response id and its frozen endpoint version, and then
 *   settles through `auth.model_spend_settle` itself (the same exactly-once arithmetic, overrun
 *   flag included) with the run in scope for that call only. A replay returns the first
 *   reconciliation and changes nothing; a settlement the worker made first with the same usage
 *   is reported, with different usage it is a conflict.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE model_spend_reservations ADD COLUMN provider_response_id text
  CHECK (provider_response_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$');
ALTER TABLE model_spend_reservations
  ADD CONSTRAINT model_spend_reservations_scope_key UNIQUE (tenant_id, company_id, id);
CREATE INDEX model_spend_reservations_response_idx
  ON model_spend_reservations (tenant_id, provider_response_id) WHERE provider_response_id IS NOT NULL;

CREATE OR REPLACE FUNCTION model_spend_reservation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.state || '>' || NEW.state;
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.month, NEW.run_kind, NEW.run_id,
      NEW.agent_run_id, NEW.plan_draft_id, NEW.attempt_key, NEW.step, NEW.attempt, NEW.route,
      NEW.endpoint_version, NEW.prompt_per_1k_micros, NEW.completion_per_1k_micros,
      NEW.prompt_token_bound, NEW.output_token_bound, NEW.request_digest, NEW.private_pool,
      NEW.reserved_micros, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.month, OLD.run_kind, OLD.run_id,
      OLD.agent_run_id, OLD.plan_draft_id, OLD.attempt_key, OLD.step, OLD.attempt, OLD.route,
      OLD.endpoint_version, OLD.prompt_per_1k_micros, OLD.completion_per_1k_micros,
      OLD.prompt_token_bound, OLD.output_token_bound, OLD.request_digest, OLD.private_pool,
      OLD.reserved_micros, OLD.created_at) THEN
    RAISE EXCEPTION 'a model spend reservation keeps its scope and tariff' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.provider_response_id IS NOT NULL
     AND NEW.provider_response_id IS DISTINCT FROM OLD.provider_response_id THEN
    RAISE EXCEPTION 'a model spend reservation keeps its provider response id' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state IN ('settled','released') THEN
    RAISE EXCEPTION 'a % model spend reservation is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> OLD.state AND pair NOT IN ('held>settled','held>released','held>ambiguous','ambiguous>settled') THEN
    RAISE EXCEPTION 'illegal model spend reservation transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- The reconcile definer reads the tenant's reservations (one by id, and the receipt-reuse check).
CREATE POLICY model_spend_reservations_reconcile ON model_spend_reservations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'model-spend-reconcile' AND tenant_id = auth.current_tenant_id());

-- ------------------------------------------------------------------ evidence
CREATE TABLE model_spend_reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  reservation_id uuid NOT NULL,
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  provider_response_id text NOT NULL CHECK (provider_response_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'),
  route text NOT NULL CHECK (length(route) BETWEEN 1 AND 200),
  endpoint_version integer,
  provider_model text NOT NULL CHECK (length(provider_model) BETWEEN 1 AND 200),
  prompt_tokens bigint NOT NULL CHECK (prompt_tokens >= 0),
  completion_tokens bigint NOT NULL CHECK (completion_tokens >= 0),
  reserved_micros bigint NOT NULL CHECK (reserved_micros >= 0),
  settled_micros bigint NOT NULL CHECK (settled_micros >= 0),
  exceeded_bound boolean NOT NULL,
  reconciled_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, reservation_id),
  UNIQUE (tenant_id, provider_response_id),
  FOREIGN KEY (tenant_id, company_id, reservation_id)
    REFERENCES model_spend_reservations (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id)
);
CREATE INDEX model_spend_reconciliations_project_idx
  ON model_spend_reconciliations (tenant_id, project_id, month);
CREATE TRIGGER model_spend_reconciliations_no_update BEFORE UPDATE ON model_spend_reconciliations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE TRIGGER model_spend_reconciliations_no_delete BEFORE DELETE ON model_spend_reconciliations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
ALTER TABLE model_spend_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_spend_reconciliations FORCE ROW LEVEL SECURITY;
CREATE POLICY model_spend_reconciliations_read ON model_spend_reconciliations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY model_spend_reconciliations_definer_read ON model_spend_reconciliations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('model-spend', 'model-spend-reconcile')
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY model_spend_reconciliations_definer_insert ON model_spend_reconciliations FOR INSERT TO aicos_owner
  WITH CHECK (current_setting('app.definer', true) = 'model-spend' AND tenant_id = auth.current_tenant_id()
              AND reconciled_by = auth.current_user_id());
REVOKE ALL ON model_spend_reconciliations FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT ON model_spend_reconciliations TO app_runtime;

-- ------------------------------------------------------------------ worker: capture the id
CREATE FUNCTION auth.model_spend_record_response(p_key text, p_response_id text)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_row public.model_spend_reservations; n integer;
BEGIN
  IF p_response_id IS NULL OR p_response_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$' THEN
    RAISE EXCEPTION 'invalid provider response id' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'model-spend', true);
  SELECT * INTO v_row FROM public.model_spend_reservations x
   WHERE x.tenant_id = auth.current_tenant_id()
     AND x.attempt_key = auth.current_run_id()::text || ':' || p_key;
  IF NOT FOUND THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  -- Lock order: month head first, then the reservation (as reserve, settle and reconcile).
  PERFORM auth.model_spend_lock_month(v_row.company_id, v_row.project_id, v_row.month);
  UPDATE public.model_spend_reservations x SET provider_response_id = p_response_id
   WHERE x.id = v_row.id AND x.state IN ('held','ambiguous') AND x.provider_response_id IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('app.definer', '', true);
  RETURN jsonb_build_object('outcome', CASE WHEN n = 1 THEN 'recorded' ELSE 'unchanged' END);
END $$;
REVOKE ALL ON FUNCTION auth.model_spend_record_response(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.model_spend_record_response(text, text) TO aicos_worker;

-- ------------------------------------------------------------------ operator: reconcile
CREATE FUNCTION auth.model_spend_reconcile_locked(
  p_reservation uuid, p_response_id text, p_model text, p_prompt bigint, p_completion bigint,
  p_endpoint_version integer)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := auth.current_tenant_id();
  v_row public.model_spend_reservations;
  v_rec public.model_spend_reconciliations;
  v_reused boolean;
  v_settle jsonb;
BEGIN
  PERFORM set_config('app.definer', 'model-spend-reconcile', true);
  SELECT * INTO v_row FROM public.model_spend_reservations x
   WHERE x.tenant_id = v_tenant AND x.id = p_reservation;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  -- A receipt settles one attempt: no other reservation or reconciliation may carry it.
  SELECT EXISTS (SELECT 1 FROM public.model_spend_reservations x
                  WHERE x.tenant_id = v_tenant AND x.provider_response_id = p_response_id
                    AND x.id <> p_reservation)
      OR EXISTS (SELECT 1 FROM public.model_spend_reconciliations c
                  WHERE c.tenant_id = v_tenant AND c.provider_response_id = p_response_id
                    AND c.reservation_id <> p_reservation)
    INTO v_reused;

  -- Lock the original UTC month, then the reservation (the ledger's lock order).
  PERFORM set_config('app.definer', 'model-spend', true);
  PERFORM auth.model_spend_lock_month(v_row.company_id, v_row.project_id, v_row.month);
  PERFORM set_config('app.run_id', v_row.run_id::text, true);
  PERFORM set_config('app.definer', 'model-spend', true);
  SELECT * INTO v_row FROM public.model_spend_reservations x WHERE x.id = p_reservation FOR UPDATE;

  SELECT * INTO v_rec FROM public.model_spend_reconciliations c
   WHERE c.tenant_id = v_tenant AND c.reservation_id = p_reservation;
  IF FOUND THEN
    IF v_rec.provider_response_id = p_response_id AND v_rec.prompt_tokens = p_prompt
       AND v_rec.completion_tokens = p_completion THEN
      RETURN jsonb_build_object('outcome', 'already_reconciled', 'reconciliationId', v_rec.id);
    END IF;
    RETURN jsonb_build_object('outcome', 'conflicting_usage', 'reconciliationId', v_rec.id);
  END IF;
  IF v_reused THEN RETURN jsonb_build_object('outcome', 'receipt_reused'); END IF;
  IF v_row.provider_response_id IS NULL THEN RETURN jsonb_build_object('outcome', 'no_response_id'); END IF;
  IF v_row.provider_response_id <> p_response_id THEN
    RETURN jsonb_build_object('outcome', 'response_mismatch');
  END IF;
  IF v_row.endpoint_version IS DISTINCT FROM p_endpoint_version THEN
    RETURN jsonb_build_object('outcome', 'endpoint_changed');
  END IF;
  IF v_row.state = 'settled' THEN
    IF v_row.prompt_tokens = p_prompt AND v_row.completion_tokens = p_completion THEN
      RETURN jsonb_build_object('outcome', 'already_settled', 'settledMicros', v_row.settled_micros);
    END IF;
    RETURN jsonb_build_object('outcome', 'conflicting_usage');
  END IF;
  IF v_row.state <> 'ambiguous' THEN
    RETURN jsonb_build_object('outcome', 'not_ambiguous', 'state', v_row.state);
  END IF;
  -- The ledger's own exactly-once settlement at the frozen tariff (overrun flag included).
  v_settle := auth.model_spend_settle(substr(v_row.attempt_key, length(v_row.run_id::text) + 2),
                                      p_prompt, p_completion);
  IF v_settle->>'outcome' IS DISTINCT FROM 'settled' THEN
    RAISE EXCEPTION 'the reservation could not be settled (%)', v_settle->>'outcome'
      USING ERRCODE = 'serialization_failure';
  END IF;
  PERFORM set_config('app.definer', 'model-spend', true);
  INSERT INTO public.model_spend_reconciliations (tenant_id, company_id, project_id, reservation_id,
      month, provider_response_id, route, endpoint_version, provider_model, prompt_tokens,
      completion_tokens, reserved_micros, settled_micros, exceeded_bound, reconciled_by)
    VALUES (v_tenant, v_row.company_id, v_row.project_id, v_row.id, v_row.month, p_response_id,
      v_row.route, v_row.endpoint_version, p_model, p_prompt, p_completion, v_row.reserved_micros,
      (v_settle->>'settledMicros')::bigint, (v_settle->>'exceededBound')::boolean, auth.current_user_id())
    RETURNING * INTO v_rec;
  RETURN jsonb_build_object('outcome', 'settled', 'reconciliationId', v_rec.id);
END $$;
REVOKE ALL ON FUNCTION auth.model_spend_reconcile_locked(uuid, text, text, bigint, bigint, integer) FROM PUBLIC;

/*
 * Settles one ambiguous hold from the provider's usage record for its captured response id.
 * Owners and admins only; the caller's run context is restored afterwards. Outcomes:
 *   settled            the hold is settled in its original month; the evidence is recorded
 *   already_reconciled the same evidence settled it before (nothing changes)
 *   already_settled    the worker settled it first with the same usage (nothing changes)
 *   conflicting_usage  it was settled or reconciled with different usage
 *   receipt_reused     the response id belongs to another attempt
 *   no_response_id     the attempt never captured a provider response id (stays ambiguous)
 *   response_mismatch  the evidence names another response id
 *   endpoint_changed   the endpoint is not the version the call was authorized on
 *   not_ambiguous      the hold is held (in flight) or released
 *   not_found          no such reservation in this tenant
 */
CREATE FUNCTION auth.model_spend_reconcile(
  p_reservation uuid, p_response_id text, p_model text, p_prompt bigint, p_completion bigint,
  p_endpoint_version integer)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.run_id', true), ''); v jsonb;
BEGIN
  IF coalesce(auth.membership_role(auth.current_tenant_id()), '') NOT IN ('owner','admin')
     OR auth.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'an active owner or admin is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_reservation IS NULL OR p_response_id IS NULL
     OR p_response_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'
     OR p_model IS NULL OR length(p_model) NOT BETWEEN 1 AND 200
     OR p_prompt IS NULL OR p_prompt < 0 OR p_completion IS NULL OR p_completion < 0 THEN
    RAISE EXCEPTION 'invalid reconciliation evidence' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v := auth.model_spend_reconcile_locked(p_reservation, p_response_id, p_model, p_prompt,
                                         p_completion, p_endpoint_version);
  PERFORM set_config('app.run_id', v_prev, true);
  PERFORM set_config('app.definer', '', true);
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION auth.model_spend_reconcile(uuid, text, text, bigint, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.model_spend_reconcile(uuid, text, text, bigint, bigint, integer) TO app_runtime;
`.execute(db);
}
