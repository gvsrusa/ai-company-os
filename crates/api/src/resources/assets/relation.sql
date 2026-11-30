json_build_object('id',r.id,'companyId',r.company_id,'fromType',r.from_type,'fromId',r.from_id,'relation',r.relation,
    'toType',r.to_type,'toId',r.to_id,'origin',r.origin,'evidenceId',r.evidence_id,
    'observedAt',to_char(r.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
