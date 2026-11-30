SELECT json_build_object('id',id,'companyId',company_id,'subject',subject,'note',note,'attestedBy',attested_by,
    'attestedAt',to_char(attested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAt',to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
FROM policy_attestations
