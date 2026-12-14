-- V19.1 + V18 moderation staging installation; leave disabled until verified.
BEGIN;
SET LOCAL lock_timeout='10s';
SET LOCAL statement_timeout='60s';
DO $preflight$
DECLARE item record; f oid := to_regprocedure('public.flb_account_active()');
BEGIN
  IF f IS NULL THEN RAISE EXCEPTION 'Install V19.1 access migration first.'; END IF;
  FOR item IN SELECT * FROM (VALUES
    ('sessions','id'),('sessions','user_id'),('sessions','aal'),('sessions','factor_id'),('sessions','not_after'),
    ('users','id'),('users','banned_until'),('mfa_factors','id'),('mfa_factors','user_id'),('mfa_factors','status'),('mfa_factors','factor_type')
  ) AS v(table_name,column_name) LOOP
    IF NOT EXISTS(SELECT 1 FROM information_schema.columns c WHERE c.table_schema='auth' AND c.table_name=item.table_name AND c.column_name=item.column_name) THEN
      RAISE EXCEPTION 'Unexpected Auth schema: auth.%.% missing',item.table_name,item.column_name;
    END IF;
  END LOOP;
END;
$preflight$;

CREATE TABLE IF NOT EXISTS public.flb_moderation_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid NOT NULL,
  target_user_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('24h','168h','720h','876000h','none')),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
ALTER TABLE public.flb_moderation_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.flb_moderation_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.flb_moderation_audit TO service_role;
CREATE INDEX IF NOT EXISTS flb_moderation_audit_target_idx ON public.flb_moderation_audit(target_user_id, created_at DESC);


-- Durable, bounded per-moderator counters. No client access.
CREATE TABLE IF NOT EXISTS public.flb_mod_security_state (
  actor uuid PRIMARY KEY,
  minute_bucket bigint NOT NULL DEFAULT 0,
  minute_count integer NOT NULL DEFAULT 0,
  hour_bucket bigint NOT NULL DEFAULT 0,
  hour_count integer NOT NULL DEFAULT 0,
  last_mfa bigint NOT NULL DEFAULT 0
);
ALTER TABLE public.flb_mod_security_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.flb_mod_security_state FROM PUBLIC, anon, authenticated, service_role;
-- Keep ambiguous Auth operations pending until a human reconciles them.
CREATE UNIQUE INDEX IF NOT EXISTS flb_mod_one_pending_per_target ON public.flb_moderation_audit(target_user_id) WHERE status = 'pending';
REVOKE ALL ON public.flb_moderation_audit FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.flb_moderation_audit TO service_role;
GRANT UPDATE (status, completed_at) ON public.flb_moderation_audit TO service_role;
-- Exposed RPC, but callable ONLY by trusted service_role. No dynamic SQL.
-- Auth schema fields must be verified against the actual project before deploy.
CREATE OR REPLACE FUNCTION public.flb_mod_gate(p_actor uuid, p_session uuid, p_factor uuid, p_mfa bigint, p_write boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  epoch_now bigint := floor(extract(epoch FROM clock_timestamp()))::bigint;
  minute_now bigint := epoch_now / 60;
  hour_now bigint := epoch_now / 3600;
  st public.flb_mod_security_state%ROWTYPE;
BEGIN
  IF p_actor IS NULL OR p_session IS NULL OR p_factor IS NULL OR p_mfa IS NULL OR p_write IS NULL THEN RETURN 'denied'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM auth.sessions s JOIN auth.users u ON u.id = s.user_id
      JOIN auth.mfa_factors f ON f.id = s.factor_id AND f.user_id = u.id
    WHERE s.id = p_session AND s.user_id = p_actor AND s.aal::text = 'aal2'
      AND s.factor_id = p_factor AND f.status::text = 'verified' AND f.factor_type::text = 'totp'
      AND (s.not_after IS NULL OR s.not_after > clock_timestamp())
      AND (u.banned_until IS NULL OR u.banned_until <= clock_timestamp())
  ) THEN RETURN 'denied'; END IF;
  IF p_mfa > epoch_now + 5 OR p_mfa < epoch_now - CASE WHEN p_write THEN 120 ELSE 900 END THEN RETURN 'mfa'; END IF;
  INSERT INTO public.flb_mod_security_state(actor) VALUES (p_actor) ON CONFLICT (actor) DO NOTHING;
  SELECT * INTO st FROM public.flb_mod_security_state WHERE actor = p_actor FOR UPDATE;
  IF st.minute_bucket <> minute_now THEN st.minute_bucket := minute_now; st.minute_count := 0; END IF;
  IF st.hour_bucket <> hour_now THEN st.hour_bucket := hour_now; st.hour_count := 0; END IF;
  IF st.minute_count >= 30 OR (p_write AND st.hour_count >= 5) THEN RETURN 'limited'; END IF;
  IF p_write AND p_mfa <= st.last_mfa THEN RETURN 'mfa'; END IF;
  UPDATE public.flb_mod_security_state SET minute_bucket = st.minute_bucket,
    minute_count = st.minute_count + 1, hour_bucket = st.hour_bucket,
    hour_count = st.hour_count + CASE WHEN p_write THEN 1 ELSE 0 END,
    last_mfa = CASE WHEN p_write THEN p_mfa ELSE st.last_mfa END WHERE actor = p_actor;
  RETURN 'ok';
END;
$$;
REVOKE ALL ON FUNCTION public.flb_mod_gate(uuid,uuid,uuid,bigint,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flb_mod_gate(uuid,uuid,uuid,bigint,boolean) TO service_role;

DO $check$
DECLARE g oid:=to_regprocedure('public.flb_mod_gate(uuid,uuid,uuid,bigint,boolean)'); r text;
BEGIN
  IF g IS NULL THEN RAISE EXCEPTION 'Moderation gate missing.'; END IF;
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF has_function_privilege(r,g,'EXECUTE') OR has_any_column_privilege(r,'public.flb_moderation_audit','SELECT') OR has_any_column_privilege(r,'public.flb_moderation_audit','INSERT') OR has_any_column_privilege(r,'public.flb_moderation_audit','UPDATE') OR has_table_privilege(r,'public.flb_moderation_audit','DELETE') OR has_table_privilege(r,'public.flb_moderation_audit','TRUNCATE') OR has_any_column_privilege(r,'public.flb_mod_security_state','SELECT') OR has_any_column_privilege(r,'public.flb_mod_security_state','INSERT') OR has_any_column_privilege(r,'public.flb_mod_security_state','UPDATE') OR has_table_privilege(r,'public.flb_mod_security_state','DELETE') OR has_table_privilege(r,'public.flb_mod_security_state','TRUNCATE') THEN RAISE EXCEPTION 'Moderation privileges unsafe: %',r; END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role',g,'EXECUTE') THEN RAISE EXCEPTION 'Service gate grant missing.'; END IF;
END;
$check$;
COMMIT;
NOTIFY pgrst,'reload schema';
SELECT 'Moderation installed; keep server flag false' AS result;
