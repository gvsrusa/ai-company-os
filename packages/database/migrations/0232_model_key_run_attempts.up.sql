/**
 * ADR-0225 addendum item 7 (Cowork 08b follow-up): run and planning model calls rotate through an
 * endpoint's key group.
 *
 * 1. The run-bound worker role (`aicos_worker`) may read the key group, the ordered members of its
 *    current revision and the latest per-reference rate-limit backoff, but only of an endpoint it
 *    can already read, i.e. one its current run (or planning run) names in a recorded route
 *    (0015/0046 worker policies on `model_endpoints`). It never writes a group or a member and
 *    never reads another endpoint's group.
 *
 * 2. `model_key_run_attempts`: one row per reference a run's model call tries. Inside the existing
 *    spend-ledger claim (`auth.model_spend_reserve`) and in the same transaction, the row is inserted
 *    `claimed` with the ledger key of that reference's own reservation, and committed before any
 *    byte is transmitted. It is finished exactly once: a definitive 401/403 (invalidCredential),
 *    404 (notEntitled) or 429 (rateLimited, with its backoff) released only that reservation and
 *    lets the call try the next reference within the same bound; a 5xx, deadline or transport
 *    failure after sending (ambiguous) keeps the reservation and stops the rotation pending
 *    reconciliation. A reference that cannot be resolved is recorded `refused` with no reservation.
 *    A row left `claimed` after process loss stays as evidence; its hold is closed with the run.
 *
 *    A planning run may read the secrets its endpoint group's current members name (as 0054
 *    allows the endpoint's own credential_ref).
 *
 * 3. `auth.model_key_backoffs(group)`: the latest rate-limit backoff per reference across reviewed
 *    batch attempts (0210) and run attempts, SECURITY INVOKER so each caller's RLS applies.
 *
 * RLS: ENABLE + FORCE. Members of the tenant (app_runtime) read; the worker inserts and finishes
 * rows of its own run only, for a group it can read. Composite (tenant_id, …) foreign keys.
 */

-- ------------------------------------------------------------------ 1. worker reads (0210 tables)
CREATE POLICY model_key_groups_worker ON model_key_groups FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND EXISTS (SELECT 1 FROM model_endpoints e
                      WHERE e.tenant_id = model_key_groups.tenant_id
                        AND e.company_id = model_key_groups.company_id
                        AND e.id = model_key_groups.endpoint_id));
CREATE POLICY model_key_group_members_worker ON model_key_group_members FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND EXISTS (SELECT 1 FROM model_key_groups g
                      WHERE g.tenant_id = model_key_group_members.tenant_id
                        AND g.company_id = model_key_group_members.company_id
                        AND g.id = model_key_group_members.group_id));
-- Only what selection needs from reviewed batch attempts: the reference and its latest backoff.
CREATE POLICY model_key_attempts_worker ON model_key_attempts FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND EXISTS (SELECT 1 FROM model_key_groups g
                      WHERE g.tenant_id = model_key_attempts.tenant_id
                        AND g.company_id = model_key_attempts.company_id
                        AND g.id = model_key_attempts.group_id));
GRANT SELECT (id, tenant_id, company_id, endpoint_id, revision) ON model_key_groups TO aicos_worker;
GRANT SELECT (tenant_id, company_id, group_id, group_revision, position, credential_ref, enabled)
  ON model_key_group_members TO aicos_worker;
GRANT SELECT (tenant_id, company_id, group_id, sequence, credential_ref, disposition,
  retry_after_until, claimed_at) ON model_key_attempts TO aicos_worker;

-- A planning run reads (and records the use of) only the secret its endpoint's credential_ref
-- names (0054). With a key group it may also read the secrets the group's current members name,
-- of an endpoint one of its generating draft's routes names, and nothing else. (An agent run
-- already reads its company's secrets, 0031.)
CREATE POLICY tenant_secrets_worker_planning_group_read ON tenant_secrets FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND EXISTS (
    SELECT 1
      FROM plan_drafts d
      JOIN model_endpoints e ON e.tenant_id = d.tenant_id AND e.company_id = d.company_id
      JOIN model_key_groups g ON g.tenant_id = e.tenant_id AND g.company_id = e.company_id
                             AND g.endpoint_id = e.id
      JOIN model_key_group_members m ON m.tenant_id = g.tenant_id AND m.group_id = g.id
                                    AND m.group_revision = g.revision
     CROSS JOIN LATERAL unnest(d.model_routes) AS mr(route)
     WHERE d.planning_run_id = auth.current_run_id()
       AND d.tenant_id = tenant_secrets.tenant_id
       AND d.company_id = tenant_secrets.company_id
       AND d.status = 'generating'
       AND split_part(mr.route, ':', 1) = 'openai-compatible'
       AND split_part(mr.route, ':', 2) = e.alias
       AND m.credential_ref = 'vault:' || tenant_secrets.name));
CREATE POLICY tenant_secrets_worker_planning_group_used ON tenant_secrets FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND EXISTS (
    SELECT 1
      FROM plan_drafts d
      JOIN model_endpoints e ON e.tenant_id = d.tenant_id AND e.company_id = d.company_id
      JOIN model_key_groups g ON g.tenant_id = e.tenant_id AND g.company_id = e.company_id
                             AND g.endpoint_id = e.id
      JOIN model_key_group_members m ON m.tenant_id = g.tenant_id AND m.group_id = g.id
                                    AND m.group_revision = g.revision
     CROSS JOIN LATERAL unnest(d.model_routes) AS mr(route)
     WHERE d.planning_run_id = auth.current_run_id()
       AND d.tenant_id = tenant_secrets.tenant_id
       AND d.company_id = tenant_secrets.company_id
       AND d.status = 'generating'
       AND split_part(mr.route, ':', 1) = 'openai-compatible'
       AND split_part(mr.route, ':', 2) = e.alias
       AND m.credential_ref = 'vault:' || tenant_secrets.name))
  WITH CHECK (tenant_id = auth.current_tenant_id());

-- ------------------------------------------------------------------ 2. run attempts
CREATE TABLE model_key_run_attempts (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  -- app.run_id of the caller: the agent run id, or the draft's planning_run_id.
  run_id uuid NOT NULL,
  group_id uuid NOT NULL,
  group_revision integer NOT NULL CHECK (group_revision > 0),
  endpoint_id uuid NOT NULL,
  endpoint_version integer NOT NULL CHECK (endpoint_version > 0),
  route text NOT NULL CHECK (length(route) BETWEEN 3 AND 200),
  -- The ledger key of the logical call; each reference's reservation is `<call_key>:r<sequence>`.
  call_key text NOT NULL CHECK (call_key ~ '^[a-z0-9][a-z0-9:._-]{0,100}$'),
  sequence smallint NOT NULL CHECK (sequence BETWEEN 1 AND 8),
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 8),
  credential_ref text NOT NULL CHECK (credential_ref ~ '^vault:[A-Z][A-Z0-9_]{2,63}$'),
  -- The secret's version when it was resolved; NULL when the reference did not resolve.
  credential_revision integer,
  -- model_spend_reservations.attempt_key (run id ':' ledger key); NULL when nothing was reserved.
  spend_key text,
  state text NOT NULL CHECK (state IN ('claimed','finished')),
  disposition text CHECK (disposition IN ('ok','invalidCredential','notEntitled','rateLimited',
    'failed','unreachable','ambiguous','refused')),
  code text CHECK (code ~ '^[a-z][a-z_]{1,40}$'),
  -- held while claimed; released (refusal, nothing billed), kept (ambiguous) or settled after.
  reservation text NOT NULL CHECK (reservation IN ('none','held','released','kept','settled')),
  http_status smallint CHECK (http_status BETWEEN 100 AND 599),
  retry_after_until timestamptz,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (id),
  UNIQUE (tenant_id, run_id, call_key, sequence),
  UNIQUE (tenant_id, spend_key),
  FOREIGN KEY (tenant_id, company_id, group_id) REFERENCES model_key_groups (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, endpoint_id) REFERENCES model_endpoints (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, spend_key) REFERENCES model_spend_reservations (tenant_id, attempt_key),
  CHECK ((state = 'claimed') = (finished_at IS NULL)),
  CHECK ((state = 'claimed') = (disposition IS NULL)),
  CHECK ((state = 'claimed') = (reservation = 'held')),
  CHECK ((spend_key IS NULL) = (reservation = 'none')),
  CHECK ((reservation = 'none') = (disposition IS NOT DISTINCT FROM 'refused')),
  CHECK ((disposition = 'ok') = (reservation = 'settled')),
  CHECK ((disposition = 'ambiguous') = (reservation = 'kept')),
  CHECK (retry_after_until IS NULL OR disposition = 'rateLimited')
);
CREATE INDEX model_key_run_attempts_member
  ON model_key_run_attempts (tenant_id, group_id, credential_ref, claimed_at DESC);

-- Claimed once, finished once: identity, reference and reservation never change.
CREATE FUNCTION model_key_run_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.state <> 'claimed' OR NEW.state <> 'finished'
     OR (to_jsonb(NEW) - ARRAY['state','disposition','code','reservation','http_status',
          'retry_after_until','finished_at'])
        IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['state','disposition','code','reservation','http_status',
          'retry_after_until','finished_at']) THEN
    RAISE EXCEPTION 'a model key run attempt is claimed, then finished once'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION model_key_run_attempt_guard() FROM PUBLIC;
CREATE TRIGGER model_key_run_attempts_guard BEFORE UPDATE OR DELETE ON model_key_run_attempts
  FOR EACH ROW EXECUTE FUNCTION model_key_run_attempt_guard();

ALTER TABLE model_key_run_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_key_run_attempts FORCE ROW LEVEL SECURITY;

CREATE POLICY model_key_run_attempts_read ON model_key_run_attempts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- The worker sees attempts on groups it can read (for the shared backoff) …
CREATE POLICY model_key_run_attempts_worker_read ON model_key_run_attempts FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND EXISTS (SELECT 1 FROM model_key_groups g
                      WHERE g.tenant_id = model_key_run_attempts.tenant_id
                        AND g.company_id = model_key_run_attempts.company_id
                        AND g.id = model_key_run_attempts.group_id));
-- … and writes only its own run's, through a group and endpoint it can read, whose reservation
-- (when there is one) is its own run's.
CREATE POLICY model_key_run_attempts_worker_insert ON model_key_run_attempts FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND EXISTS (SELECT 1 FROM model_key_groups g
                           WHERE g.tenant_id = model_key_run_attempts.tenant_id
                             AND g.company_id = model_key_run_attempts.company_id
                             AND g.id = model_key_run_attempts.group_id
                             AND g.endpoint_id = model_key_run_attempts.endpoint_id)
              AND (spend_key IS NULL OR EXISTS (
                     SELECT 1 FROM model_spend_reservations x
                      WHERE x.tenant_id = model_key_run_attempts.tenant_id
                        AND x.attempt_key = model_key_run_attempts.spend_key
                        AND x.run_id = auth.current_run_id())));
CREATE POLICY model_key_run_attempts_worker_finish ON model_key_run_attempts FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());

REVOKE ALL ON model_key_run_attempts FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT ON model_key_run_attempts TO app_runtime, aicos_worker;
GRANT INSERT ON model_key_run_attempts TO aicos_worker;
GRANT UPDATE (state, disposition, code, reservation, http_status, retry_after_until, finished_at)
  ON model_key_run_attempts TO aicos_worker;

-- ------------------------------------------------------------------ 3. shared backoff
-- The latest attempt of each reference of a group, batch or run, decides its backoff: a
-- rate-limited answer whose backoff has not ended. Runs with the caller's own RLS.
CREATE FUNCTION auth.model_key_backoffs(p_group uuid)
  RETURNS TABLE (credential_ref text, backoff_until timestamptz)
  LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN QUERY
  SELECT DISTINCT ON (x.credential_ref) x.credential_ref,
         CASE WHEN x.disposition = 'rateLimited' AND x.retry_after_until > now()
              THEN x.retry_after_until END
    FROM (SELECT a.credential_ref, a.disposition, a.retry_after_until, a.claimed_at, a.sequence
            FROM public.model_key_attempts a WHERE a.group_id = p_group
          UNION ALL
          SELECT r.credential_ref, r.disposition, r.retry_after_until, r.claimed_at, r.sequence
            FROM public.model_key_run_attempts r WHERE r.group_id = p_group) x
   ORDER BY x.credential_ref, x.claimed_at DESC, x.sequence DESC;
END $$;
REVOKE ALL ON FUNCTION auth.model_key_backoffs(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.model_key_backoffs(uuid) TO app_runtime, aicos_worker;
