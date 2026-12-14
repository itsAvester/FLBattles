-- V15 baseline only. Run in a separate staging project first, as postgres.
-- No historical profile or battle rows are changed by this migration.
-- Revised: safe to rerun this exact V19.0 migration after a failed attempt.
-- Execute the ENTIRE script, not a selected statement.
BEGIN;
CREATE OR REPLACE FUNCTION public.handle_new_user_profile()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  a jsonb := NEW.raw_user_meta_data -> 'flb_legal_acceptance';
  accepted boolean;
BEGIN
  accepted := coalesce(
    a -> 'accepted' = 'true'::jsonb AND a -> 'ageConfirmed' = 'true'::jsonb
    AND a ->> 'termsVersion' = 'terms-v1'
    AND a ->> 'privacyVersion' = 'privacy-v1'
    AND a ->> 'copyrightPolicyVersion' = 'copyright-policy-v1'
    AND a ->> 'battleRulesVersion' = 'battle-rules-v1', false);
  INSERT INTO public.profiles (
    id, display_name, age_confirmed, age_confirmed_at, terms_accepted_at,
    terms_version, privacy_version, copyright_policy_version, battle_rules_version,
    legal_acceptance_text
  ) VALUES (
    NEW.id, left(coalesce(nullif(NEW.raw_user_meta_data ->> 'display_name', ''),
      nullif(split_part(NEW.email, '@', 1), ''), 'Producer'), 32),
    accepted, CASE WHEN accepted THEN now() END, CASE WHEN accepted THEN now() END,
    CASE WHEN accepted THEN 'terms-v1' END, CASE WHEN accepted THEN 'privacy-v1' END,
    CASE WHEN accepted THEN 'copyright-policy-v1' END, CASE WHEN accepted THEN 'battle-rules-v1' END,
    CASE WHEN accepted THEN 'I am at least 13 years old and agree to the Terms, Privacy Policy, Battle Rules, and Copyright Policy. I understand that I may only upload audio that I created or have permission to use.' END
  ) ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$fn$;
-- Existing trigger remains attached. Trigger invocation does not require client EXECUTE.
REVOKE ALL ON FUNCTION public.handle_new_user_profile() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.flb_v190_sample_gate(
  p_lobby_id uuid, p_user_id uuid, p_sample_name text, p_sample_url text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  l public.battle_lobbies%ROWTYPE;
BEGIN
  -- The API has verified the JWT via Supabase Auth. Only service_role can execute.
  IF p_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM auth.users u WHERE u.id = p_user_id
    AND (u.banned_until IS NULL OR u.banned_until <= clock_timestamp())
  ) THEN RETURN jsonb_build_object('state', 'denied'); END IF;
  SELECT * INTO l FROM public.battle_lobbies WHERE id = p_lobby_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'denied'); END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.battle_participants bp
    WHERE bp.battle_id = p_lobby_id::text AND bp.user_id = p_user_id
  ) OR NOT EXISTS (
    SELECT 1 FROM public.battle_lobby_players lp
    WHERE lp.lobby_id = p_lobby_id AND lp.user_id = p_user_id AND lp.left_at IS NULL
  ) THEN RETURN jsonb_build_object('state', 'denied'); END IF;
  IF l.status <> 'in_progress' OR l.battle_started_at IS NULL
    OR l.upload_ends_at IS NULL OR l.upload_ends_at <= clock_timestamp()
    OR l.sample_source <> 'random' THEN
    RETURN jsonb_build_object('state', 'closed');
  END IF;
  IF l.sample_name IS NOT NULL AND l.sample_url IS NOT NULL THEN
    RETURN jsonb_build_object('state', 'ready', 'filename', l.sample_name, 'url', l.sample_url);
  END IF;
  IF l.sample_name IS NOT NULL OR l.sample_url IS NOT NULL THEN
    RETURN jsonb_build_object('state', 'closed');
  END IF;
  IF p_sample_name IS NULL AND p_sample_url IS NULL THEN
    RETURN jsonb_build_object('state', 'needs_sample');
  END IF;
  IF nullif(p_sample_name, '') IS NULL OR nullif(p_sample_url, '') IS NULL
    OR length(p_sample_name) > 2048 OR length(p_sample_url) > 8192 THEN
    RETURN jsonb_build_object('state', 'closed');
  END IF;
  -- Verify the chosen object exists in the intended bucket. The trusted route
  -- constructs the public URL, never accepting a sample URL from a browser.
  IF NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'battle-samples' AND o.name = p_sample_name) THEN
    RETURN jsonb_build_object('state', 'closed');
  END IF;
  UPDATE public.battle_lobbies SET sample_name = p_sample_name, sample_url = p_sample_url WHERE id = p_lobby_id;
  RETURN jsonb_build_object('state', 'ready', 'filename', p_sample_name, 'url', p_sample_url);
END;
$fn$;
REVOKE ALL ON FUNCTION public.flb_v190_sample_gate(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flb_v190_sample_gate(uuid, uuid, text, text) TO service_role;
-- Abort the transaction if the expected function or access restrictions are absent.
DO $verify$
DECLARE
  gate_oid oid := to_regprocedure('public.flb_v190_sample_gate(uuid,uuid,text,text)');
BEGIN
  IF gate_oid IS NULL THEN
    RAISE EXCEPTION 'V19.0 sample gate was not created; migration aborted.';
  END IF;
  IF has_function_privilege('anon', gate_oid, 'EXECUTE')
     OR has_function_privilege('authenticated', gate_oid, 'EXECUTE')
     OR NOT has_function_privilege('service_role', gate_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'V19.0 sample gate permissions are incorrect; migration aborted.';
  END IF;
END;
$verify$;
COMMIT;

-- Read-only confirmation after commit.
SELECT to_regprocedure('public.flb_v190_sample_gate(uuid,uuid,text,text)') AS installed_function;
