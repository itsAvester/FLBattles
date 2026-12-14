-- READ ONLY; all checks should be true after 03.
WITH g AS (SELECT to_regprocedure('public.flb_mod_gate(uuid,uuid,uuid,bigint,boolean)')::oid AS oid),
a AS (SELECT to_regclass('public.flb_moderation_audit')::oid AS oid),
s AS (SELECT to_regclass('public.flb_mod_security_state')::oid AS oid)
SELECT coalesce(g.oid IS NOT NULL AND NOT has_function_privilege('anon',g.oid,'EXECUTE') AND NOT has_function_privilege('authenticated',g.oid,'EXECUTE') AND has_function_privilege('service_role',g.oid,'EXECUTE'),false) AS gate_restricted,
 coalesce(a.oid IS NOT NULL AND NOT has_any_column_privilege('anon',a.oid,'SELECT') AND NOT has_any_column_privilege('authenticated',a.oid,'SELECT') AND NOT has_any_column_privilege('authenticated',a.oid,'INSERT') AND NOT has_any_column_privilege('authenticated',a.oid,'UPDATE'),false) AS audit_private,
 coalesce(s.oid IS NOT NULL AND NOT has_any_column_privilege('authenticated',s.oid,'SELECT') AND NOT has_any_column_privilege('authenticated',s.oid,'UPDATE') AND NOT has_any_column_privilege('anon',s.oid,'SELECT'),false) AS counters_private,
 coalesce((SELECT relrowsecurity FROM pg_class WHERE pg_class.oid=a.oid),false) AS audit_rls,
 coalesce((SELECT relrowsecurity FROM pg_class WHERE pg_class.oid=s.oid),false) AS counters_rls,
 EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='flb_mod_one_pending_per_target' AND i.indisunique AND i.indisvalid AND i.indpred IS NOT NULL) AS pending_lock
FROM g,a,s;
