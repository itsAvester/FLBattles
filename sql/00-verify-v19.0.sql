-- READ ONLY: safe even if either function does not exist.
WITH functions AS (
  SELECT
    to_regprocedure('public.flb_v190_sample_gate(uuid,uuid,text,text)')::oid AS gate_oid,
    to_regprocedure('public.handle_new_user_profile()')::oid AS trigger_oid
)
SELECT
  gate_oid IS NOT NULL AS gate_exists,
  COALESCE(NOT has_function_privilege('anon', gate_oid, 'EXECUTE'), false) AS anon_gate_blocked,
  COALESCE(NOT has_function_privilege('authenticated', gate_oid, 'EXECUTE'), false) AS authenticated_gate_blocked,
  COALESCE(has_function_privilege('service_role', gate_oid, 'EXECUTE'), false) AS service_gate_allowed,
  COALESCE(NOT has_function_privilege('anon', trigger_oid, 'EXECUTE'), false) AS anon_trigger_rpc_blocked,
  COALESCE(NOT has_function_privilege('authenticated', trigger_oid, 'EXECUTE'), false) AS authenticated_trigger_rpc_blocked,
  EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON t.tgrelid = c.oid
    JOIN pg_namespace n ON c.relnamespace = n.oid
    WHERE n.nspname = 'auth' AND c.relname = 'users'
      AND t.tgname = 'on_auth_user_created_create_profile'
      AND t.tgenabled IN ('O', 'A') AND t.tgfoid = trigger_oid
  ) AS signup_trigger_active
FROM functions;
