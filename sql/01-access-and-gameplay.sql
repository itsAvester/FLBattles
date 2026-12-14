-- FLBattles V19.1, based on the supplied V15 exports and V19.0 migration.
-- STAGING FIRST. Run the ENTIRE file as postgres. Coordinated source patch required.
-- No historical rows are rewritten. Existing active matches should finish before cutover.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '120s';
DO $preflight$
DECLARE g oid := to_regprocedure('public.flb_v190_sample_gate(uuid,uuid,text,text)');
BEGIN
  IF g IS NULL THEN RAISE EXCEPTION 'Install and verify V19.0 first.'; END IF;
  IF has_function_privilege('anon',g,'EXECUTE') OR has_function_privilege('authenticated',g,'EXECUTE') OR NOT has_function_privilege('service_role',g,'EXECUTE') THEN
    RAISE EXCEPTION 'V19.0 sample gate has incorrect privileges.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='auth.users'::regclass AND tgname='on_auth_user_created_create_profile' AND tgenabled IN ('O','A')) THEN
    RAISE EXCEPTION 'Missing profile creation trigger.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.battle_lobbies WHERE status IN ('searching','in_progress','voting')) THEN
    RAISE EXCEPTION 'Drain waiting and active battles before migration.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='auth' AND table_name='users' AND column_name='banned_until') THEN
    RAISE EXCEPTION 'Auth schema differs from required account status contract.';
  END IF;
END;
$preflight$;

-- Current account status, checked in the database rather than relying on token expiry.
CREATE OR REPLACE FUNCTION public.flb_account_active()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT auth.uid() IS NOT NULL
    AND coalesce(auth.jwt()->>'is_anonymous','false') <> 'true'
    AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id=auth.uid()
      AND (u.banned_until IS NULL OR u.banned_until <= now()));
$fn$;
CREATE OR REPLACE FUNCTION public.flb_require_active_user()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF NOT public.flb_account_active() THEN
    RAISE EXCEPTION 'Sign in with an active account to continue.' USING ERRCODE='42501';
  END IF;
END;
$fn$;
-- Internal lookup; no clients may query another account's storage ownership.
CREATE OR REPLACE FUNCTION public.flb_owns_audio_object(p_bucket text,p_path text,p_user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id=p_bucket AND o.name=p_path
    AND coalesce(to_jsonb(o)->>'owner_id',to_jsonb(o)->>'owner')=p_user::text);
$fn$;
-- Used by storage RLS. Host samples are uploaded before the lobby exists, so allow
-- only the caller's own custom-samples directory. Beats require an active roster.
CREATE OR REPLACE FUNCTION public.flb_can_upload_battle_audio(p_path text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT public.flb_account_active() AND p_path IS NOT NULL AND length(p_path)<=1024
    AND p_path ~ '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'
    AND split_part(p_path,'/',3) NOT IN ('.','..')
    AND (
      (split_part(p_path,'/',1)='custom-samples' AND split_part(p_path,'/',2)=auth.uid()::text)
      OR (split_part(p_path,'/',1)=auth.uid()::text AND EXISTS (
        SELECT 1 FROM public.battle_lobbies l
        JOIN public.battle_participants bp ON bp.battle_id=l.id::text AND bp.user_id=auth.uid()
        JOIN public.battle_lobby_players lp ON lp.lobby_id=l.id AND lp.user_id=auth.uid() AND lp.left_at IS NULL
        WHERE l.id::text=split_part(p_path,'/',2) AND l.status='in_progress' AND l.upload_ends_at>now()
        AND NOT EXISTS (SELECT 1 FROM public.battle_submissions bs WHERE bs.battle_id=l.id::text AND bs.user_id=auth.uid())
      ))
    );
$fn$;

CREATE OR REPLACE FUNCTION public.assert_user_can_enter_new_lobby(p_user_id uuid, p_ignore_lobby_id uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_active_lobby_id uuid;
begin
  perform public.flb_require_active_user();
  if p_user_id is distinct from auth.uid() then
    raise exception 'Access denied.' using errcode = '42501';
  end if;
  select public.get_user_active_battle_id(p_user_id, p_ignore_lobby_id)
  into v_active_lobby_id;

  if v_active_lobby_id is not null then
    raise exception
      'You are already in an active battle. Finish or leave that battle before joining another lobby.';
  end if;
end;
$function$;

CREATE OR REPLACE FUNCTION public.join_battle_lobby(p_mode text, p_user_id uuid)
 RETURNS TABLE(out_lobby_id uuid, out_player_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_auth_user uuid := auth.uid();
  v_lobby_id uuid;
  v_player_count integer;
  v_started_at timestamptz;
begin
  perform public.flb_require_active_user();
  perform pg_advisory_xact_lock(hashtextextended('flb-join:' || auth.uid()::text, 0));
  if v_auth_user is null then
    raise exception 'You must be logged in to join a battle.';
  end if;

  if p_user_id is null then
    raise exception 'Missing user id.';
  end if;

  if p_user_id <> v_auth_user then
    raise exception 'User id does not match the logged-in user.';
  end if;

  if p_mode is distinct from 'ranked' then
    raise exception 'Public matchmaking is only for ranked battles. Custom lobbies are invite-only.';
  end if;

  -- Product rule: searching is flexible, but active battles are exclusive.
  perform public.assert_user_can_enter_new_lobby(p_user_id);

  perform pg_advisory_xact_lock(hashtext('join_battle_lobby:' || p_mode));

  insert into public.profiles (id)
  values (p_user_id)
  on conflict (id) do nothing;

  select bl.id
  into v_lobby_id
  from public.battle_lobbies bl
  where bl.status = 'searching'
    and bl.mode = p_mode
    and bl.created_at > now() - interval '30 minutes'
    and bl.battle_started_at is null
    and bl.upload_ends_at is null
    and (
      select count(distinct lp.user_id)
      from public.battle_lobby_players lp
      where lp.lobby_id = bl.id
        and lp.left_at is null
        and coalesce(lp.last_seen_at, lp.joined_at) >= now() - interval '90 seconds'
    ) < bl.max_players
  order by
    (
      select count(distinct lp.user_id)
      from public.battle_lobby_players lp
      where lp.lobby_id = bl.id
        and lp.left_at is null
        and coalesce(lp.last_seen_at, lp.joined_at) >= now() - interval '90 seconds'
    ) desc,
    bl.created_at asc
  limit 1
  for update;

  if v_lobby_id is null then
    insert into public.battle_lobbies (
      mode,
      status,
      min_players,
      max_players,
      ready_at,
      force_start,
      battle_started_at,
      upload_ends_at,
      voting_started_at,
      voting_ends_at,
      finished_at,
      winner_vote_count
    )
    values (
      p_mode,
      'searching',
      3,
      7,
      null,
      false,
      null,
      null,
      null,
      null,
      null,
      0
    )
    returning id into v_lobby_id;

    insert into public.battles (id, mode, host_id)
    values (v_lobby_id::text, p_mode, p_user_id)
    on conflict (id) do nothing;
  end if;

  update public.battle_lobby_players lp set left_at = clock_timestamp()
  where lp.lobby_id = v_lobby_id and lp.left_at is null
    and exists (select 1 from auth.users au where au.id=lp.user_id and au.banned_until>clock_timestamp());

  -- Remove this user from every other SEARCHING lobby.
  -- Do not touch in_progress/voting battles here.
  update public.battle_lobby_players blp
  set left_at = now()
  from public.battle_lobbies bl
  where bl.id = blp.lobby_id
    and blp.user_id = p_user_id
    and blp.left_at is null
    and bl.status = 'searching'
    and bl.battle_started_at is null
    and bl.id <> v_lobby_id;

  insert into public.battle_lobby_players (
    lobby_id,
    user_id,
    joined_at,
    left_at,
    last_seen_at
  )
  values (
    v_lobby_id,
    p_user_id,
    now(),
    null,
    now()
  )
  on conflict (lobby_id, user_id)
  do update set
    left_at = null,
    joined_at = now(),
    last_seen_at = now();

  select count(distinct lp.user_id)::integer
  into v_player_count
  from public.battle_lobby_players lp
  where lp.lobby_id = v_lobby_id
    and lp.left_at is null
    and coalesce(lp.last_seen_at, lp.joined_at) >= now() - interval '90 seconds';

  update public.battle_lobbies bl
  set ready_at = now()
  where bl.id = v_lobby_id
    and bl.status = 'searching'
    and bl.battle_started_at is null
    and v_player_count >= bl.min_players
    and v_player_count < bl.max_players;

  -- If the lobby fills, start immediately and lock battle_participants here.
  if exists (
    select 1
    from public.battle_lobbies bl
    where bl.id = v_lobby_id
      and bl.status = 'searching'
      and bl.battle_started_at is null
      and v_player_count >= bl.max_players
  ) then
    v_started_at := now();

    delete from public.battle_participants bp
    where bp.battle_id = v_lobby_id::text;

    insert into public.battle_participants (battle_id, user_id, joined_at)
    select
      v_lobby_id::text,
      lp.user_id,
      v_started_at
    from public.battle_lobby_players lp
    where lp.lobby_id = v_lobby_id
      and lp.left_at is null
      and coalesce(lp.last_seen_at, lp.joined_at) >= v_started_at - interval '90 seconds'
    on conflict (battle_id, user_id)
    do update set joined_at = excluded.joined_at;

    update public.battle_lobbies bl
    set
      status = 'in_progress',
      battle_started_at = v_started_at,
      upload_ends_at = v_started_at + make_interval(secs => coalesce(bl.battle_duration_seconds, 900)),
      ready_at = null,
      force_start = false,
      voting_started_at = null,
      voting_ends_at = null,
      finished_at = null,
      finalized_at = null,
      winner_user_id = null,
      winner_submission_id = null,
      winner_vote_count = 0
    where bl.id = v_lobby_id
      and bl.status = 'searching';
  end if;

  out_lobby_id := v_lobby_id;
  out_player_count := v_player_count;
  return next;
end;
$function$;

CREATE OR REPLACE FUNCTION public.join_custom_battle_lobby(p_lobby_id uuid)
 RETURNS TABLE(out_lobby_id uuid, out_player_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_auth_user uuid := auth.uid();
  v_player_count integer;
  v_max_players integer;
  v_already_joined boolean;
begin
  perform public.flb_require_active_user();
  perform pg_advisory_xact_lock(hashtextextended('flb-join:' || auth.uid()::text, 0));
  if v_auth_user is null then
    raise exception 'You must be logged in to join a custom lobby.';
  end if;

  -- Product rule: searching is flexible, but active battles are exclusive.
  perform public.assert_user_can_enter_new_lobby(v_auth_user, p_lobby_id);

  select max_players
  into v_max_players
  from public.battle_lobbies
  where id = p_lobby_id
    and mode = 'custom'
    and status = 'searching'
    and battle_started_at is null
  for update;

  if v_max_players is null then
    raise exception 'Custom lobby not found or already started.';
  end if;

  update public.battle_lobby_players lp set left_at = clock_timestamp()
  where lp.lobby_id = p_lobby_id and lp.left_at is null
    and exists (select 1 from auth.users au where au.id=lp.user_id and au.banned_until>clock_timestamp());

  select exists (
    select 1
    from public.battle_lobby_players
    where lobby_id = p_lobby_id
      and user_id = v_auth_user
      and left_at is null
      and coalesce(last_seen_at, joined_at) >= now() - interval '90 seconds'
  )
  into v_already_joined;

  select count(distinct user_id)::integer
  into v_player_count
  from public.battle_lobby_players
  where lobby_id = p_lobby_id
    and left_at is null
    and coalesce(last_seen_at, joined_at) >= now() - interval '90 seconds';

  if v_player_count >= v_max_players and not v_already_joined then
    raise exception 'This custom lobby is full.';
  end if;

  insert into public.profiles (id)
  values (v_auth_user)
  on conflict (id) do nothing;

  -- Joining this custom lobby removes the user from any other SEARCHING lobbies.
  update public.battle_lobby_players blp
  set left_at = now()
  from public.battle_lobbies bl
  where bl.id = blp.lobby_id
    and blp.user_id = v_auth_user
    and blp.left_at is null
    and bl.status = 'searching'
    and bl.id <> p_lobby_id;

  insert into public.battle_lobby_players (
    lobby_id,
    user_id,
    joined_at,
    left_at,
    last_seen_at
  )
  values (
    p_lobby_id,
    v_auth_user,
    now(),
    null,
    now()
  )
  on conflict (lobby_id, user_id)
  do update set
    left_at = null,
    last_seen_at = now();

  select count(distinct user_id)::integer
  into v_player_count
  from public.battle_lobby_players
  where lobby_id = p_lobby_id
    and left_at is null
    and coalesce(last_seen_at, joined_at) >= now() - interval '90 seconds';

  out_lobby_id := p_lobby_id;
  out_player_count := v_player_count;
  return next;
end;
$function$;

CREATE OR REPLACE FUNCTION public.create_custom_battle_lobby(p_max_players integer, p_battle_duration_seconds integer, p_sample_source text, p_sample_name text DEFAULT NULL::text, p_sample_url text DEFAULT NULL::text, p_voting_style text DEFAULT 'everyone'::text)
 RETURNS TABLE(out_lobby_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_auth_user uuid := auth.uid();
  v_lobby_id uuid;
begin
  perform public.flb_require_active_user();
  perform pg_advisory_xact_lock(hashtextextended('flb-join:' || auth.uid()::text, 0));
  if v_auth_user is null then
    raise exception 'You must be logged in to create a custom lobby.';
  end if;

  -- Product rule: searching is flexible, but active battles are exclusive.
  perform public.assert_user_can_enter_new_lobby(v_auth_user);

  if p_max_players is null or p_max_players < 2 or p_max_players > 30 then
    raise exception 'Player limit must be between 2 and 30.';
  end if;

  if p_battle_duration_seconds is null or p_battle_duration_seconds not in (300, 600, 900, 1200, 1800) then
    raise exception 'Invalid battle duration.';
  end if;

  if p_sample_source is null or p_sample_source not in ('random', 'host_upload') then
    raise exception 'Invalid sample source.';
  end if;

  if p_voting_style is null or p_voting_style not in ('everyone', 'host') then
    raise exception 'Invalid voting style.';
  end if;

  if p_sample_source = 'host_upload' then
    if p_sample_name is null or char_length(p_sample_name) not between 1 and 255
       or p_sample_url is null or not public.flb_owns_audio_object('battle-audio', p_sample_url, v_auth_user)
       or not public.flb_can_upload_battle_audio(p_sample_url)
       or split_part(p_sample_url, '/', 1) <> 'custom-samples' then
      raise exception 'Invalid host sample.' using errcode = '42501';
    end if;
  else
    p_sample_name := null;
    p_sample_url := null;
  end if;

  insert into public.profiles (id)
  values (v_auth_user)
  on conflict (id) do nothing;

  insert into public.battle_lobbies (
    mode,
    status,
    min_players,
    max_players,
    ready_at,
    force_start,
    battle_started_at,
    upload_ends_at,
    voting_started_at,
    voting_ends_at,
    finished_at,
    host_user_id,
    battle_duration_seconds,
    sample_source,
    sample_name,
    sample_url,
    voting_style,
    winner_vote_count
  )
  values (
    'custom',
    'searching',
    2,
    p_max_players,
    null,
    false,
    null,
    null,
    null,
    null,
    null,
    v_auth_user,
    p_battle_duration_seconds,
    p_sample_source,
    p_sample_name,
    p_sample_url,
    p_voting_style,
    0
  )
  returning id into v_lobby_id;

  -- Creating a new custom lobby removes the host from any other SEARCHING lobbies.
  -- It does not remove them from active in_progress/voting battles; those are blocked above.
  update public.battle_lobby_players blp
  set left_at = now()
  from public.battle_lobbies bl
  where bl.id = blp.lobby_id
    and blp.user_id = v_auth_user
    and blp.left_at is null
    and bl.status = 'searching'
    and bl.id <> v_lobby_id;

  insert into public.battle_lobby_players (
    lobby_id,
    user_id,
    joined_at,
    left_at,
    last_seen_at
  )
  values (
    v_lobby_id,
    v_auth_user,
    now(),
    null,
    now()
  )
  on conflict (lobby_id, user_id)
  do update set
    left_at = null,
    joined_at = now(),
    last_seen_at = now();

  insert into public.battles (id, mode, host_id)
  values (v_lobby_id::text, 'custom', v_auth_user)
  on conflict (id) do nothing;

  out_lobby_id := v_lobby_id;
  return next;
end;
$function$;

CREATE OR REPLACE FUNCTION public.start_custom_battle(p_lobby_id uuid)
 RETURNS TABLE(out_lobby_id uuid, out_player_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_auth_user uuid := auth.uid();
  v_lobby record;
  v_player_count integer;
  v_started_at timestamptz := now();
begin
  perform public.flb_require_active_user();
  perform pg_advisory_xact_lock(hashtextextended('flb-join:' || auth.uid()::text, 0));
  if v_auth_user is null then
    raise exception 'You must be logged in to start a custom battle.';
  end if;

  select *
  into v_lobby
  from public.battle_lobbies
  where id = p_lobby_id
  for update;

  if not found then
    raise exception 'Custom lobby not found.';
  end if;

  if v_lobby.mode <> 'custom' then
    raise exception 'Only custom lobbies can be started manually.';
  end if;

  if v_lobby.host_user_id is distinct from v_auth_user then
    raise exception 'Only the host can start this custom battle.';
  end if;

  perform public.assert_user_can_enter_new_lobby(v_auth_user, p_lobby_id);
  if not exists (select 1 from public.battle_lobby_players lp where lp.lobby_id = p_lobby_id and lp.user_id = v_auth_user and lp.left_at is null) then
    raise exception 'Host must be in the lobby.' using errcode = '42501';
  end if;
  if v_lobby.status <> 'searching' then
    raise exception 'This custom battle has already started or finished.';
  end if;

  update public.battle_lobby_players lp
  set
    left_at = null,
    last_seen_at = v_started_at
  where lp.lobby_id = p_lobby_id
    and lp.user_id = v_auth_user;

  update public.battle_lobby_players lp
  set left_at = v_started_at
  where lp.lobby_id = p_lobby_id
    and lp.left_at is null
    and (coalesce(lp.last_seen_at, lp.joined_at) < v_started_at - interval '90 seconds'
      or exists (select 1 from auth.users au where au.id=lp.user_id and au.banned_until>clock_timestamp()));

  select count(distinct lp.user_id)::integer
  into v_player_count
  from public.battle_lobby_players lp
  where lp.lobby_id = p_lobby_id
    and lp.left_at is null
    and coalesce(lp.last_seen_at, lp.joined_at) >= v_started_at - interval '90 seconds';

  if v_player_count < 2 then
    raise exception 'At least 2 active players are required to start a custom battle.';
  end if;

  -- Replace stale pre-start rows with the real starting roster.
  delete from public.battle_participants bp
  where bp.battle_id = p_lobby_id::text;

  insert into public.battle_participants (battle_id, user_id, joined_at)
  select
    p_lobby_id::text,
    lp.user_id,
    v_started_at
  from public.battle_lobby_players lp
  where lp.lobby_id = p_lobby_id
    and lp.left_at is null
    and coalesce(lp.last_seen_at, lp.joined_at) >= v_started_at - interval '90 seconds'
  on conflict (battle_id, user_id)
  do update set joined_at = excluded.joined_at;

  update public.battle_lobbies
  set
    status = 'in_progress',
    battle_started_at = v_started_at,
    upload_ends_at = v_started_at + make_interval(secs => coalesce(v_lobby.battle_duration_seconds, 900)),
    ready_at = null,
    force_start = false,
    voting_started_at = null,
    voting_ends_at = null,
    finished_at = null,
    finalized_at = null,
    winner_user_id = null,
    winner_submission_id = null,
    winner_vote_count = 0
  where id = p_lobby_id;

  out_lobby_id := p_lobby_id;
  out_player_count := v_player_count;
  return next;
end;
$function$;

CREATE OR REPLACE FUNCTION public.end_custom_voting(p_lobby_id uuid)
 RETURNS TABLE(out_lobby_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_auth_user uuid := auth.uid();
  v_lobby record;
begin
  perform public.flb_require_active_user();
  if v_auth_user is null then
    raise exception 'You must be logged in to end voting.';
  end if;

  select *
  into v_lobby
  from public.battle_lobbies
  where id = p_lobby_id
  for update;

  if not found then
    raise exception 'Custom lobby not found.';
  end if;

  if v_lobby.mode <> 'custom' then
    raise exception 'Only custom lobby voting can be ended manually.';
  end if;

  if v_lobby.host_user_id is distinct from v_auth_user then
    raise exception 'Only the host can end voting.';
  end if;

  /*
    Idempotent success.
    If cleanup already finished the battle, do not throw an error.
  */
  if v_lobby.status = 'finished' then
    out_lobby_id := p_lobby_id;
    return next;
    return;
  end if;

  if not exists (select 1 from public.battle_lobby_players lp where lp.lobby_id=p_lobby_id and lp.user_id=v_auth_user and lp.left_at is null) then
    raise exception 'Host must be in the lobby.' using errcode='42501';
  end if;
  if v_lobby.status <> 'voting' then
    raise exception 'This battle is not currently in voting.';
  end if;

  update public.battle_lobbies
  set voting_ends_at = coalesce(voting_ends_at, now())
  where id = p_lobby_id
    and status = 'voting';

  perform public.finalize_battle_results(p_lobby_id::text);

  update public.battle_lobbies
  set
    status = 'finished',
    finished_at = coalesce(finished_at, now()),
    finalized_at = coalesce(finalized_at, now())
  where id = p_lobby_id;

  out_lobby_id := p_lobby_id;
  return next;
end;
$function$;

CREATE OR REPLACE FUNCTION public.validate_battle_chat_message()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_lobby_status text;
  v_last_message text;
  v_last_created_at timestamptz;
begin
  perform public.flb_require_active_user();
  perform pg_advisory_xact_lock(hashtextextended('flb-chat:' || auth.uid()::text || ':' || new.lobby_id::text, 0));
  new.created_at := clock_timestamp();
  if auth.uid() is null then
    raise exception 'You must be logged in to use lobby chat.';
  end if;

  if new.user_id <> auth.uid() then
    raise exception 'You can only send chat messages as yourself.';
  end if;

  new.message := btrim(regexp_replace(coalesce(new.message, ''), '\s+', ' ', 'g'));

  if char_length(new.message) < 1 then
    raise exception 'Chat message cannot be empty.';
  end if;

  if char_length(new.message) > 300 then
    raise exception 'Chat messages must be 300 characters or less.';
  end if;

  select bl.status
  into v_lobby_status
  from public.battle_lobbies bl
  where bl.id = new.lobby_id;

  if v_lobby_status is null then
    raise exception 'Lobby not found.';
  end if;

  if v_lobby_status not in ('searching', 'in_progress') then
    raise exception 'Lobby chat is only open while searching or during the upload round.';
  end if;

  if not exists (
    select 1
    from public.battle_lobby_players lp
    where lp.lobby_id = new.lobby_id
      and lp.user_id = new.user_id
      and lp.left_at is null
  ) then
    raise exception 'Only active players in this lobby can send chat messages.';
  end if;

  select bcm.message, bcm.created_at
  into v_last_message, v_last_created_at
  from public.battle_chat_messages bcm
  where bcm.lobby_id = new.lobby_id
    and bcm.user_id = new.user_id
  order by bcm.created_at desc, bcm.id desc
  limit 1;

  if v_last_created_at is not null and v_last_created_at > now() - interval '4 seconds' then
    raise exception 'Please wait 4 seconds between chat messages.';
  end if;

  if v_last_message is not null and lower(btrim(v_last_message)) = lower(btrim(new.message)) then
    raise exception 'Repeated message blocked. Try saying it a different way.';
  end if;

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.validate_battle_vote()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_auth_user uuid := auth.uid();
  v_lobby_id uuid;
  v_lobby public.battle_lobbies%rowtype;
begin
  perform public.flb_require_active_user();
  if v_auth_user is null then
    raise exception 'You must be logged in to vote.';
  end if;

  if new.voter_id <> v_auth_user then
    raise exception 'You can only vote as yourself.';
  end if;

  begin
    v_lobby_id := new.battle_id::uuid;
  exception when invalid_text_representation then
    raise exception 'Invalid battle id.';
  end;

  select *
  into v_lobby
  from public.battle_lobbies
  where id = v_lobby_id
  for update;

  if not found then
    raise exception 'Battle lobby not found.';
  end if;

  if new.battle_id <> v_lobby_id::text or tg_op <> 'INSERT'
     or not exists (select 1 from public.battle_participants bp where bp.battle_id = v_lobby_id::text and bp.user_id = v_auth_user)
     or not exists (select 1 from public.battle_lobby_players lp where lp.lobby_id = v_lobby_id and lp.user_id = v_auth_user and lp.left_at is null)
     or not exists (select 1 from public.battle_participants bp where bp.battle_id = v_lobby_id::text and bp.user_id = new.submission_user_id) then
    raise exception 'Voting access denied.' using errcode = '42501';
  end if;
  new.created_at := clock_timestamp() at time zone 'UTC';
  if v_lobby.status <> 'voting' or (v_lobby.voting_ends_at is not null and clock_timestamp() >= v_lobby.voting_ends_at) then
    raise exception 'Voting is not open for this battle.';
  end if;

  if new.voter_id = new.submission_user_id then
    raise exception 'You cannot vote for your own beat.';
  end if;

  if not exists (
    select 1
    from public.battle_submissions target_bs
    where target_bs.battle_id = new.battle_id
      and target_bs.user_id = new.submission_user_id
  ) then
    raise exception 'You can only vote for a submitted beat.';
  end if;

  if not exists (
    select 1
    from public.battle_submissions voter_bs
    where voter_bs.battle_id = new.battle_id
      and voter_bs.user_id = new.voter_id
  ) then
    raise exception 'Only producers who submitted a beat can vote.';
  end if;

  if coalesce(v_lobby.voting_style, 'everyone') = 'host'
     and new.voter_id is distinct from v_lobby.host_user_id then
    raise exception 'Only the host can vote in this battle.';
  end if;

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.finalize_battle_results(p_battle_id text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$declare
  v_lobby_id uuid;
  v_lobby_status text;
  v_lobby_mode text;
  v_voting_style text;
  v_host_user_id uuid;
  v_participant_count integer;
  v_submission_count integer;
  v_top_vote_count integer := 0;
  v_winner_user_ids uuid[];
  v_all_player_ids uuid[];
  v_primary_winner_user_id uuid;
  v_primary_winner_submission_id uuid;
begin
  v_lobby_id := p_battle_id::uuid;
  p_battle_id := v_lobby_id::text;

  select status, mode, voting_style, host_user_id
  into v_lobby_status, v_lobby_mode, v_voting_style, v_host_user_id
  from public.battle_lobbies
  where id = v_lobby_id
  for update;

  if v_lobby_status is null then
    raise exception 'Battle lobby not found.';
  end if;

  if v_lobby_status = 'finished' then
    return;
  end if;
  if v_lobby_status <> 'voting' then
    raise exception 'Battle is not in voting.';
  end if;

  perform public.cleanup_invalid_battle_votes(p_battle_id);

  select array_agg(distinct bp.user_id)
into v_all_player_ids
from public.battle_participants bp
where bp.battle_id = p_battle_id;

v_participant_count := coalesce(array_length(v_all_player_ids, 1), 0);

if v_participant_count = 0 then
  select array_agg(distinct blp.user_id)
  into v_all_player_ids
  from public.battle_lobby_players blp
  where blp.lobby_id = v_lobby_id;

  v_participant_count := coalesce(array_length(v_all_player_ids, 1), 0);
end if;

  select count(distinct bs.user_id)::integer
  into v_submission_count
  from public.battle_submissions bs
  where bs.battle_id = p_battle_id;

  if v_submission_count = 0 then
    update public.battle_lobbies
    set status = 'finished',
        finished_at = coalesce(finished_at, now()),
        finalized_at = coalesce(finalized_at, now()),
        winner_user_id = null,
        winner_submission_id = null,
        winner_vote_count = 0
    where id = v_lobby_id;

    return;
  end if;

  -- FLBattles rule:
  -- If exactly 3 players joined and only 2 submitted, both submitters win.
  if v_participant_count = 3 and v_submission_count = 2 then
    select array_agg(distinct bs.user_id)
    into v_winner_user_ids
    from public.battle_submissions bs
    where bs.battle_id = p_battle_id;

    v_top_vote_count := 0;

  elsif v_submission_count = 1 then
    select array_agg(distinct bs.user_id)
    into v_winner_user_ids
    from public.battle_submissions bs
    where bs.battle_id = p_battle_id;

    v_top_vote_count := 0;

  else
    with valid_votes as (
      select
        bv.submission_user_id,
        bv.voter_id,
        bv.created_at
      from public.battle_votes bv
      where bv.battle_id = p_battle_id
        and bv.voter_id <> bv.submission_user_id
        and exists (
          select 1
          from public.battle_submissions target_bs
          where target_bs.battle_id = bv.battle_id
            and target_bs.user_id = bv.submission_user_id
        )
        and exists (
          select 1
          from public.battle_submissions voter_bs
          where voter_bs.battle_id = bv.battle_id
            and voter_bs.user_id = bv.voter_id
        )
        and (
          coalesce(v_voting_style, 'everyone') = 'everyone'
          or bv.voter_id = v_host_user_id
        )
    ),
    vote_counts as (
      select
        submission_user_id,
        count(*)::integer as vote_total
      from valid_votes
      group by submission_user_id
    )
    select max(vote_total)
    into v_top_vote_count
    from vote_counts;

    if v_top_vote_count is null then
      update public.battle_lobbies
      set status = 'finished',
          finished_at = coalesce(finished_at, now()),
          finalized_at = coalesce(finalized_at, now()),
          winner_user_id = null,
          winner_submission_id = null,
          winner_vote_count = 0
      where id = v_lobby_id;

      return;
    end if;

    with valid_votes as (
      select
        bv.submission_user_id,
        bv.voter_id,
        bv.created_at
      from public.battle_votes bv
      where bv.battle_id = p_battle_id
        and bv.voter_id <> bv.submission_user_id
        and exists (
          select 1
          from public.battle_submissions target_bs
          where target_bs.battle_id = bv.battle_id
            and target_bs.user_id = bv.submission_user_id
        )
        and exists (
          select 1
          from public.battle_submissions voter_bs
          where voter_bs.battle_id = bv.battle_id
            and voter_bs.user_id = bv.voter_id
        )
        and (
          coalesce(v_voting_style, 'everyone') = 'everyone'
          or bv.voter_id = v_host_user_id
        )
    ),
    tied_winners as (
      select
        submission_user_id,
        count(*)::integer as vote_total,
        min(created_at) as first_vote_at
      from valid_votes
      group by submission_user_id
      having count(*) = v_top_vote_count
    )
    select array_agg(submission_user_id order by first_vote_at asc, submission_user_id)
    into v_winner_user_ids
    from tied_winners;
  end if;

  select v_winner_user_ids[1]
  into v_primary_winner_user_id;

  select bs.id
  into v_primary_winner_submission_id
  from public.battle_submissions bs
  where bs.battle_id = p_battle_id
    and bs.user_id = v_primary_winner_user_id
  order by bs.created_at desc
  limit 1;

  if v_lobby_mode = 'ranked' then
    insert into public.ranked_battle_results (
      battle_id,
      user_id,
      finished_at,
      season_month,
      points_delta,
      won,
      lost,
      played
    )
    select
      p_battle_id,
      player_id,
      now(),
      date_trunc('month', now())::date,
      case
        when player_id = any(v_winner_user_ids) then 25
        else 0
      end as points_delta,
      player_id = any(v_winner_user_ids) as won,
      not (player_id = any(v_winner_user_ids)) as lost,
      true as played
    from unnest(v_all_player_ids) as player_id
    on conflict (battle_id, user_id) do nothing;

    with projected as (
      select
        p.id,
        case
          when p.id = any(v_winner_user_ids)
            then coalesce(p.rating, 0) + 25
          else coalesce(p.rating, 0)
        end as projected_rating,
        coalesce(p.total_battles, 0) + 1 as projected_total_battles,
        case
          when p.id = any(v_winner_user_ids) then
            (
              (
                round((coalesce(p.win_rate, 0) / 100.0) * coalesce(p.total_battles, 0))
                + 1
              )
              /
              greatest(coalesce(p.total_battles, 0) + 1, 1)
            ) * 100
          else
            (
              round((coalesce(p.win_rate, 0) / 100.0) * coalesce(p.total_battles, 0))
              /
              greatest(coalesce(p.total_battles, 0) + 1, 1)
            ) * 100
        end as projected_win_rate
      from public.profiles p
      where p.id = any(v_all_player_ids)
    ),
    earned as (
      select id, 'first_win' as badge_key
      from projected
      where projected_rating >= 25

      union all

      select id, 'rising_producer' as badge_key
      from projected
      where projected_rating >= 50

      union all

      select id, 'ranked_regular' as badge_key
      from projected
      where projected_total_battles >= 5

      union all

      select id, 'veteran' as badge_key
      from projected
      where projected_total_battles >= 10

      union all

      select id, 'perfect_record' as badge_key
      from projected
      where projected_win_rate >= 100
        and projected_total_battles >= 3
    )
    insert into public.battle_badge_unlocks (
      battle_id,
      user_id,
      badge_key
    )
    select
      p_battle_id,
      earned.id,
      earned.badge_key
    from earned
    on conflict (battle_id, user_id, badge_key) do nothing;

    with projected_profiles as (
      select
        p.id,
        case
          when p.id = any(v_winner_user_ids)
            then coalesce(p.rating, 0) + 25
          else coalesce(p.rating, 0)
        end as projected_rating,
        case
          when p.id = any(v_all_player_ids)
            then coalesce(p.total_battles, 0) + 1
          else coalesce(p.total_battles, 0)
        end as projected_total_battles
      from public.profiles p
    ),
    ranked as (
      select
        id,
        row_number() over (
          order by projected_rating desc, projected_total_battles desc, id
        ) as leaderboard_rank
      from projected_profiles
    ),
    earned_leaderboard_badges as (
      select id, 'top_10' as badge_key
      from ranked
      where leaderboard_rank <= 10
        and id = any(v_all_player_ids)

      union all

      select id, 'champion' as badge_key
      from ranked
      where leaderboard_rank = 1
        and id = any(v_all_player_ids)
    )
    insert into public.battle_badge_unlocks (
      battle_id,
      user_id,
      badge_key
    )
    select
      p_battle_id,
      earned_leaderboard_badges.id,
      earned_leaderboard_badges.badge_key
    from earned_leaderboard_badges
    on conflict (battle_id, user_id, badge_key) do nothing;

    update public.profiles p
    set rating = coalesce(p.rating, 0) + 25,
        wins = coalesce(p.wins, 0) + 1,
        total_battles = coalesce(p.total_battles, 0) + 1,
        win_rate =
          (
            (
              round((coalesce(p.win_rate, 0) / 100.0) * coalesce(p.total_battles, 0))
              + 1
            )
            /
            greatest(coalesce(p.total_battles, 0) + 1, 1)
          ) * 100,
        updated_at = now()
    where p.id = any(v_winner_user_ids);

    update public.profiles p
    set losses = coalesce(p.losses, 0) + 1,
        total_battles = coalesce(p.total_battles, 0) + 1,
        win_rate =
          (
            round((coalesce(p.win_rate, 0) / 100.0) * coalesce(p.total_battles, 0))
            /
            greatest(coalesce(p.total_battles, 0) + 1, 1)
          ) * 100,
        updated_at = now()
    where p.id = any(v_all_player_ids)
      and not (p.id = any(v_winner_user_ids));
  end if;

  update public.battle_lobbies
  set status = 'finished',
      finished_at = coalesce(finished_at, now()),
      finalized_at = coalesce(finalized_at, now()),
      winner_user_id = v_primary_winner_user_id,
      winner_submission_id = v_primary_winner_submission_id,
      winner_vote_count = coalesce(v_top_vote_count, 0)
  where id = v_lobby_id;
end;$function$;

CREATE OR REPLACE FUNCTION public.finalize_battle_if_ready(p_battle_id text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_lobby_id uuid;
  v_lobby_status text;
  v_lobby_voting_style text;
  v_host_user_id uuid;
  v_participant_count integer;
  v_submission_count integer;
  v_required_votes integer;
  v_effective_votes integer;
begin
  v_lobby_id := p_battle_id::uuid;
  p_battle_id := v_lobby_id::text;

  select status, voting_style, host_user_id
  into v_lobby_status, v_lobby_voting_style, v_host_user_id
  from public.battle_lobbies
  where id = v_lobby_id
  for update;

  if v_lobby_status is null then
    raise exception 'Battle lobby not found.';
  end if;

  if v_lobby_status = 'finished' then
    return true;
  end if;

  if v_lobby_status <> 'voting' then
    return false;
  end if;

  perform public.cleanup_invalid_battle_votes(p_battle_id);

  select count(distinct bp.user_id)::integer
  into v_participant_count
  from public.battle_participants bp
  where bp.battle_id = p_battle_id;

  if coalesce(v_participant_count, 0) = 0 then
    select count(distinct blp.user_id)::integer
    into v_participant_count
    from public.battle_lobby_players blp
    where blp.lobby_id = v_lobby_id;
  end if;

  select count(distinct bs.user_id)::integer
  into v_submission_count
  from public.battle_submissions bs
  where bs.battle_id = p_battle_id;

  if v_submission_count = 0 then
    perform public.finalize_battle_results(p_battle_id);
    return true;
  end if;

  -- Existing FLBattles rule: one submitted beat, or 3-player battle with 1 no-submit,
  -- can finalize without waiting for normal voting.
  if v_submission_count = 1
     or (v_participant_count = 3 and v_submission_count = 2) then
    perform public.finalize_battle_results(p_battle_id);
    return true;
  end if;

  if coalesce(v_lobby_voting_style, 'everyone') = 'host' then
    v_required_votes := 1;

    select count(distinct bv.voter_id)::integer
    into v_effective_votes
    from public.battle_votes bv
    where bv.battle_id = p_battle_id
      and bv.voter_id = v_host_user_id
      and bv.voter_id <> bv.submission_user_id
      and exists (
        select 1
        from public.battle_submissions target_bs
        where target_bs.battle_id = bv.battle_id
          and target_bs.user_id = bv.submission_user_id
      )
      and exists (
        select 1
        from public.battle_submissions voter_bs
        where voter_bs.battle_id = bv.battle_id
          and voter_bs.user_id = bv.voter_id
      );
  else
    v_required_votes := v_submission_count;

    select count(distinct bv.voter_id)::integer
    into v_effective_votes
    from public.battle_votes bv
    where bv.battle_id = p_battle_id
      and bv.voter_id <> bv.submission_user_id
      and exists (
        select 1
        from public.battle_submissions target_bs
        where target_bs.battle_id = bv.battle_id
          and target_bs.user_id = bv.submission_user_id
      )
      and exists (
        select 1
        from public.battle_submissions voter_bs
        where voter_bs.battle_id = bv.battle_id
          and voter_bs.user_id = bv.voter_id
      );
  end if;

  if coalesce(v_effective_votes, 0) >= v_required_votes then
    perform public.finalize_battle_results(p_battle_id);
    return true;
  end if;

  return false;
end;
$function$;

CREATE OR REPLACE FUNCTION public.submit_battle_vote(p_battle_id text, p_submission_user_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_auth_user uuid := auth.uid();
begin
  perform public.flb_require_active_user();
  if v_auth_user is null then
    raise exception 'You must be logged in to vote.';
  end if;

  if exists (
    select 1
    from public.battle_votes bv
    where bv.battle_id = p_battle_id
      and bv.voter_id = v_auth_user
  ) then
    raise exception 'You already voted in this battle.';
  end if;

  insert into public.battle_votes (
    battle_id,
    voter_id,
    submission_user_id
  )
  values (
    p_battle_id,
    v_auth_user,
    p_submission_user_id
  );

  perform public.finalize_battle_if_ready(p_battle_id);
end;
$function$;

-- Server timestamp, only the caller's own existing membership, no resurrection.
CREATE OR REPLACE FUNCTION public.flb_heartbeat(p_lobby_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  PERFORM public.flb_require_active_user();
  UPDATE public.battle_lobby_players lp SET last_seen_at=clock_timestamp()
    WHERE lp.lobby_id=p_lobby_id AND lp.user_id=auth.uid() AND lp.left_at IS NULL
      AND (lp.last_seen_at IS NULL OR lp.last_seen_at < clock_timestamp()-interval '5 seconds')
      AND EXISTS (SELECT 1 FROM public.battle_lobbies l WHERE l.id=p_lobby_id AND l.status IN ('searching','in_progress','voting'));
END;
$fn$;

-- Apply the original -50 floor-at-zero ranked leave penalty exactly once.
-- Take the lobby lock before changing membership, also used by finalization.
CREATE OR REPLACE FUNCTION public.leave_battle_lobby(p_lobby_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE l public.battle_lobbies%ROWTYPE; u uuid:=auth.uid(); affected integer; n integer;
BEGIN
  PERFORM public.flb_require_active_user();
  SELECT * INTO l FROM public.battle_lobbies WHERE id=p_lobby_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.battle_lobby_players SET left_at=clock_timestamp()
    WHERE lobby_id=p_lobby_id AND user_id=u AND left_at IS NULL;
  GET DIAGNOSTICS affected=ROW_COUNT;
  IF affected=0 THEN RETURN; END IF;
  IF l.mode='ranked' AND l.status IN ('in_progress','voting') AND EXISTS (
    SELECT 1 FROM public.battle_participants WHERE battle_id=p_lobby_id::text AND user_id=u
  ) THEN
    UPDATE public.profiles SET rating=greatest(coalesce(rating,0)-50,0),updated_at=now() WHERE id=u;
  END IF;
  IF l.status='searching' THEN
    SELECT count(*) INTO n FROM public.battle_lobby_players WHERE lobby_id=p_lobby_id AND left_at IS NULL;
    IF n=0 THEN
      UPDATE public.battle_lobbies SET status='finished',finished_at=now(),finalized_at=now(),ready_at=NULL,force_start=false WHERE id=p_lobby_id;
    ELSIF n<l.min_players THEN
      UPDATE public.battle_lobbies SET ready_at=NULL,force_start=false WHERE id=p_lobby_id;
    END IF;
  END IF;
END;
$fn$;

-- A recorded beat cannot be replaced by another write. Idempotent retry when
-- the same object already succeeded. No user-controlled user id or timestamp.
CREATE OR REPLACE FUNCTION public.flb_submit_beat(p_lobby_id uuid,p_audio_path text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE l public.battle_lobbies%ROWTYPE; u uuid:=auth.uid(); existing text;
BEGIN
  PERFORM public.flb_require_active_user();
  SELECT * INTO l FROM public.battle_lobbies WHERE id=p_lobby_id FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.battle_participants WHERE battle_id=p_lobby_id::text AND user_id=u)
    OR NOT EXISTS (SELECT 1 FROM public.battle_lobby_players WHERE lobby_id=p_lobby_id AND user_id=u AND left_at IS NULL) THEN
    RAISE EXCEPTION 'Battle access denied.' USING ERRCODE='42501';
  END IF;
  SELECT audio_path INTO existing FROM public.battle_submissions WHERE battle_id=p_lobby_id::text AND user_id=u;
  IF FOUND THEN
    IF existing=p_audio_path THEN RETURN; END IF;
    RAISE EXCEPTION 'Your beat is already recorded.';
  END IF;
  IF l.status<>'in_progress' OR l.upload_ends_at IS NULL OR l.upload_ends_at<=clock_timestamp()
    OR p_audio_path IS NULL OR split_part(p_audio_path,'/',1)<>u::text OR split_part(p_audio_path,'/',2)<>p_lobby_id::text
    OR NOT public.flb_can_upload_battle_audio(p_audio_path)
    OR NOT public.flb_owns_audio_object('battle-audio',p_audio_path,u) THEN
    RAISE EXCEPTION 'Upload window closed or audio not authorized.' USING ERRCODE='42501';
  END IF;
  INSERT INTO public.battle_submissions(battle_id,user_id,audio_path,created_at)
    VALUES(p_lobby_id::text,u,p_audio_path,clock_timestamp() at time zone 'UTC');
END;
$fn$;

-- Client may tick only its own active lobby. Cron retains global maintenance.
-- This uses the same 60-second ranked queue and 150-second voting rules in the export.
CREATE OR REPLACE FUNCTION public.flb_tick_lobby(p_lobby_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE l public.battle_lobbies%ROWTYPE; u uuid:=auth.uid(); n integer; submissions integer; ts timestamptz;
BEGIN
  PERFORM public.flb_require_active_user();
  IF NOT EXISTS (SELECT 1 FROM public.battle_lobby_players WHERE lobby_id=p_lobby_id AND user_id=u AND left_at IS NULL) THEN RETURN; END IF;
  -- Do not overlap with the existing global Cron maintenance transaction.
  IF NOT pg_try_advisory_xact_lock(hashtext('advance_battle_lobbies')) THEN RETURN; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('flb-tick:' || p_lobby_id::text,0)) THEN RETURN; END IF;
  SELECT * INTO l FROM public.battle_lobbies WHERE id=p_lobby_id FOR UPDATE SKIP LOCKED;
  IF NOT FOUND OR l.status='finished' THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.battle_lobby_players WHERE lobby_id=p_lobby_id AND user_id=u AND left_at IS NULL) THEN RETURN; END IF;
  ts:=clock_timestamp();
  IF l.status='searching' AND l.mode='ranked' THEN
    UPDATE public.battle_lobby_players lp SET left_at=ts
      WHERE lp.lobby_id=p_lobby_id AND lp.left_at IS NULL AND (
        coalesce(lp.last_seen_at,lp.joined_at)<ts-interval '90 seconds'
        OR EXISTS (SELECT 1 FROM auth.users au WHERE au.id=lp.user_id AND au.banned_until>ts));
    SELECT count(*) INTO n FROM public.battle_lobby_players WHERE lobby_id=p_lobby_id AND left_at IS NULL;
    IF n<l.min_players THEN
      IF l.ready_at IS NOT NULL OR l.force_start THEN UPDATE public.battle_lobbies SET ready_at=NULL,force_start=false WHERE id=p_lobby_id; END IF;
    ELSIF n>=l.max_players OR l.force_start OR l.ready_at<=ts-interval '60 seconds' THEN
      UPDATE public.battle_lobbies SET status='in_progress',battle_started_at=ts,
        upload_ends_at=ts+make_interval(secs=>l.battle_duration_seconds),ready_at=NULL,force_start=false,
        voting_started_at=NULL,voting_ends_at=NULL,finished_at=NULL,finalized_at=NULL,
        winner_user_id=NULL,winner_submission_id=NULL,winner_vote_count=0 WHERE id=p_lobby_id;
      PERFORM public.snapshot_battle_participants(p_lobby_id);
    ELSIF l.ready_at IS NULL THEN
      UPDATE public.battle_lobbies SET ready_at=ts WHERE id=p_lobby_id;
    END IF;
    RETURN;
  END IF;
  IF l.status='in_progress' THEN
    SELECT count(*) INTO n FROM public.battle_participants WHERE battle_id=p_lobby_id::text;
    SELECT count(*) INTO submissions FROM public.battle_submissions bs WHERE bs.battle_id=p_lobby_id::text
      AND EXISTS (SELECT 1 FROM public.battle_participants bp WHERE bp.battle_id=bs.battle_id AND bp.user_id=bs.user_id);
    IF (l.upload_ends_at IS NOT NULL AND ts>=l.upload_ends_at) OR (n>0 AND submissions>=n) THEN
      UPDATE public.battle_lobbies SET status='voting',voting_started_at=ts,
        voting_ends_at=CASE WHEN l.mode='ranked' THEN ts+interval '150 seconds' ELSE NULL END WHERE id=p_lobby_id;
      IF l.mode='ranked' THEN PERFORM public.finalize_battle_if_ready(p_lobby_id::text); END IF;
    END IF;
    RETURN;
  END IF;
  IF l.status='voting' AND l.mode='ranked' THEN
    IF l.voting_ends_at IS NOT NULL AND ts>=l.voting_ends_at THEN
      PERFORM public.finalize_battle_results(p_lobby_id::text);
    ELSE
      PERFORM public.finalize_battle_if_ready(p_lobby_id::text);
    END IF;
  END IF;
END;
$fn$;

-- Force pending sample metadata and validate uploaded object; never accept review status from client.
CREATE OR REPLACE FUNCTION public.flb_validate_sample_submission()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  PERFORM public.flb_require_active_user();
  IF NEW.user_id IS DISTINCT FROM auth.uid() OR NEW.file_path IS NULL
    OR split_part(NEW.file_path,'/',1)<>auth.uid()::text
    OR NOT public.flb_owns_audio_object('sample-submissions',NEW.file_path,auth.uid())
    OR NEW.rights_confirmed IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Sample submission not authorized.' USING ERRCODE='42501';
  END IF;
  NEW.status:='pending'; NEW.reviewed_at:=NULL; NEW.reviewed_by:=NULL;
  NEW.created_at:=clock_timestamp(); NEW.rights_confirmed_at:=clock_timestamp();
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS flb_validate_sample_submission_insert ON public.sample_submissions;
CREATE TRIGGER flb_validate_sample_submission_insert BEFORE INSERT ON public.sample_submissions
  FOR EACH ROW EXECUTE FUNCTION public.flb_validate_sample_submission();
ALTER FUNCTION public.set_report_updated_at() SET search_path = '';

-- Revoke direct mutations and excessive table privileges on the exported application tables.
-- Preserve owner/service_role and read access unless explicitly narrowed below.
REVOKE INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON TABLE
 public.profiles,public.battle_lobbies,public.battle_lobby_players,public.battles,
 public.battle_participants,public.battle_submissions,public.battle_votes,public.ranked_battle_results,
 public.user_badges,public.battle_badge_unlocks,public.season_badge_unlocks,
 public.sample_submissions,public.battle_chat_messages,public.bug_reports,public.player_reports
 FROM PUBLIC,anon,authenticated;
-- No column ACLs appeared in the supplied exports. Abort if a drifted grant still
-- allows a sensitive write (see verification at the end).
GRANT UPDATE (display_name,spotify_url,soundcloud_url,youtube_url,selected_badge_key,updated_at) ON public.profiles TO authenticated;
-- Private legal acceptance columns remain stored and protected; public UI selects named columns.
REVOKE SELECT ON public.profiles FROM PUBLIC,anon,authenticated;
GRANT SELECT (id,display_name,rank,rating,total_battles,win_rate,wins,losses,spotify_url,soundcloud_url,youtube_url,selected_badge_key,created_at,updated_at)
  ON public.profiles TO anon,authenticated;
GRANT INSERT (user_id,file_path,original_filename,notes,rights_confirmed,rights_confirmed_at,rights_agreement_text,rights_agreement_version)
  ON public.sample_submissions TO authenticated;
GRANT INSERT (lobby_id,user_id,message) ON public.battle_chat_messages TO authenticated;
GRANT INSERT (reporter_user_id,reporter_email,category,title,description,expected_behavior,page_url,battle_id,browser_info)
  ON public.bug_reports TO anon,authenticated;
GRANT INSERT (reporter_user_id,reported_user_id,reporter_display_name_snapshot,reported_display_name_snapshot,battle_id,reason,description,page_url,browser_info)
  ON public.player_reports TO authenticated;
-- Restrictive policies AND the existing ownership policies, not permissive ORs.
DO $policies$
DECLARE t text; cmd text;
BEGIN
  FOREACH t IN ARRAY ARRAY['profiles','sample_submissions','battle_chat_messages','bug_reports','player_reports'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    FOREACH cmd IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS flb_active_%s ON public.%I',lower(cmd),t);
      IF cmd='INSERT' THEN
        EXECUTE format('CREATE POLICY flb_active_insert ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (public.flb_account_active())',t);
      ELSIF cmd='UPDATE' THEN
        EXECUTE format('CREATE POLICY flb_active_update ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (public.flb_account_active()) WITH CHECK (public.flb_account_active())',t);
      ELSE
        EXECUTE format('CREATE POLICY flb_active_delete ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING (public.flb_account_active())',t);
      END IF;
    END LOOP;
  END LOOP;
END;
$policies$;

-- Tighten battle-audio storage without breaking historical public playback URLs.
-- A public bucket still permits downloading a known URL. Private playback is a later migration.
DROP POLICY IF EXISTS battle_audio_insert_authenticated ON storage.objects;
CREATE POLICY battle_audio_insert_authenticated ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id='battle-audio' AND public.flb_can_upload_battle_audio(name));
DROP POLICY IF EXISTS battle_audio_select_authenticated ON storage.objects;
CREATE POLICY battle_audio_select_authenticated ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id='battle-audio' AND coalesce(to_jsonb(objects)->>'owner_id',to_jsonb(objects)->>'owner')=auth.uid()::text);
DROP POLICY IF EXISTS battle_audio_update_authenticated ON storage.objects;
DROP POLICY IF EXISTS battle_audio_delete_authenticated ON storage.objects;
-- Deny authenticated banned users any upload/change through Storage even if a permissive policy is added.
DROP POLICY IF EXISTS flb_active_storage_insert ON storage.objects;
CREATE POLICY flb_active_storage_insert ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (public.flb_account_active());
DROP POLICY IF EXISTS flb_active_storage_update ON storage.objects;
CREATE POLICY flb_active_storage_update ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated USING (public.flb_account_active()) WITH CHECK (public.flb_account_active());
DROP POLICY IF EXISTS flb_active_storage_delete ON storage.objects;
CREATE POLICY flb_active_storage_delete ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated USING (public.flb_account_active());
-- Protect battle-audio even if a broad legacy policy overlaps.
DROP POLICY IF EXISTS flb_battle_audio_insert_guard ON storage.objects;
CREATE POLICY flb_battle_audio_insert_guard ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (bucket_id<>'battle-audio' OR public.flb_can_upload_battle_audio(name));
DROP POLICY IF EXISTS flb_battle_audio_update_guard ON storage.objects;
CREATE POLICY flb_battle_audio_update_guard ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated USING (bucket_id<>'battle-audio') WITH CHECK (bucket_id<>'battle-audio');
DROP POLICY IF EXISTS flb_battle_audio_delete_guard ON storage.objects;
CREATE POLICY flb_battle_audio_delete_guard ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated USING (bucket_id<>'battle-audio');
DROP POLICY IF EXISTS flb_battle_audio_select_guard ON storage.objects;
CREATE POLICY flb_battle_audio_select_guard ON storage.objects AS RESTRICTIVE FOR SELECT TO authenticated
  USING (bucket_id<>'battle-audio' OR coalesce(to_jsonb(objects)->>'owner_id',to_jsonb(objects)->>'owner')=auth.uid()::text);

-- Keep limited intentionally public winner/results views. Remove their write grants.
-- The hidden seasonal view is retained for maintenance, but no longer public.
REVOKE ALL ON public.current_season_leaderboard FROM PUBLIC,anon,authenticated;
REVOKE INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON public.live_activity_battle_winners,public.public_finished_battle_vote_counts,public.sample_submissions_with_users FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.live_activity_battle_winners,public.public_finished_battle_vote_counts TO anon,authenticated;

-- Preserve Cron maintenance with waiting-ban cleanup and retry on finalization failure.
CREATE OR REPLACE FUNCTION public.advance_battle_lobbies()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare
  v_start_lobby_id uuid;
  v_expired_lobby_id uuid;
  v_started_at timestamptz;

  v_inactive_after interval := interval '90 seconds';
  v_abandoned_searching_after interval := interval '5 minutes';
  v_broken_after interval := interval '30 minutes';
  v_custom_voting_hard_cap interval := interval '2 hours';
begin
  perform pg_advisory_xact_lock(hashtext('advance_battle_lobbies'));

  /*
    1) Mark inactive players as left ONLY while still searching.

    Important:
    Do not mark players as left during in_progress/voting.
    Mobile backgrounding, DAW switching, or tab sleep can pause heartbeats.
    Once the battle starts, battle_participants is the source of truth.
  */
  update public.battle_lobby_players lp
  set left_at = now()
  where lp.left_at is null
    and (coalesce(lp.last_seen_at, lp.joined_at) < now() - v_inactive_after
      or exists (select 1 from auth.users au where au.id=lp.user_id and au.banned_until>clock_timestamp()))
    and exists (
      select 1
      from public.battle_lobbies bl
      where bl.id = lp.lobby_id
        and bl.status = 'searching'
    );

  /*
    2) Repair malformed searching rows.
  */
  update public.battle_lobbies bl
  set
    battle_started_at = null,
    upload_ends_at = null,
    voting_started_at = null,
    voting_ends_at = null,
    ready_at = null,
    force_start = false
  where bl.status = 'searching'
    and (
      bl.battle_started_at is not null
      or bl.upload_ends_at is not null
      or bl.voting_started_at is not null
      or bl.voting_ends_at is not null
    );

  /*
    3) Finish abandoned searching lobbies when nobody active remains.
  */
  update public.battle_lobbies bl
  set
    status = 'finished',
    finished_at = coalesce(bl.finished_at, now()),
    finalized_at = coalesce(bl.finalized_at, now()),
    ready_at = null,
    force_start = false
  where bl.status = 'searching'
    and bl.created_at < now() - v_abandoned_searching_after
    and not exists (
      select 1
      from public.battle_lobby_players lp
      where lp.lobby_id = bl.id
        and lp.left_at is null
        and coalesce(lp.last_seen_at, lp.joined_at) >= now() - v_inactive_after
    );

  /*
    4) Auto-start ranked lobbies.
    Snapshot active players into battle_participants at the exact start moment.
  */
  for v_start_lobby_id in
    select bl.id
    from public.battle_lobbies bl
    where bl.status = 'searching'
      and bl.mode = 'ranked'
      and bl.battle_started_at is null
      and (
        (
          bl.force_start = true
          and (
            select count(distinct lp.user_id)
            from public.battle_lobby_players lp
            where lp.lobby_id = bl.id
              and lp.left_at is null
              and coalesce(lp.last_seen_at, lp.joined_at) >= now() - v_inactive_after
          ) >= bl.min_players
        )
        or (
          bl.ready_at is not null
          and now() >= bl.ready_at + interval '60 seconds'
          and (
            select count(distinct lp.user_id)
            from public.battle_lobby_players lp
            where lp.lobby_id = bl.id
              and lp.left_at is null
              and coalesce(lp.last_seen_at, lp.joined_at) >= now() - v_inactive_after
          ) >= bl.min_players
        )
        or (
          select count(distinct lp.user_id)
          from public.battle_lobby_players lp
          where lp.lobby_id = bl.id
            and lp.left_at is null
            and coalesce(lp.last_seen_at, lp.joined_at) >= now() - v_inactive_after
        ) >= bl.max_players
      )
    for update
  loop
    v_started_at := now();

    -- Remove stale pre-start participant rows, then snapshot the real starting roster.
    delete from public.battle_participants bp
    where bp.battle_id = v_start_lobby_id::text;

    insert into public.battle_participants (battle_id, user_id, joined_at)
    select
      v_start_lobby_id::text,
      lp.user_id,
      v_started_at
    from public.battle_lobby_players lp
    where lp.lobby_id = v_start_lobby_id
      and lp.left_at is null
      and coalesce(lp.last_seen_at, lp.joined_at) >= v_started_at - v_inactive_after
    on conflict (battle_id, user_id)
    do update set joined_at = excluded.joined_at;

    update public.battle_lobbies bl
    set
      status = 'in_progress',
      battle_started_at = v_started_at,
      upload_ends_at = v_started_at + make_interval(secs => coalesce(bl.battle_duration_seconds, 900)),
      ready_at = null,
      force_start = false,
      voting_started_at = null,
      voting_ends_at = null,
      finished_at = null,
      finalized_at = null,
      winner_user_id = null,
      winner_submission_id = null,
      winner_vote_count = 0
    where bl.id = v_start_lobby_id
      and bl.status = 'searching'
      and (
        select count(distinct bp.user_id)
        from public.battle_participants bp
        where bp.battle_id = v_start_lobby_id::text
      ) >= bl.min_players;
  end loop;

  /*
    5) Ensure in_progress lobbies have upload_ends_at.
  */
  update public.battle_lobbies bl
  set upload_ends_at =
    bl.battle_started_at + make_interval(secs => coalesce(bl.battle_duration_seconds, 900))
  where bl.status = 'in_progress'
    and bl.battle_started_at is not null
    and bl.upload_ends_at is null;

  /*
    6) Finish broken in_progress lobbies that never got a start time.
  */
  update public.battle_lobbies bl
  set
    status = 'finished',
    finished_at = coalesce(bl.finished_at, now()),
    finalized_at = coalesce(bl.finalized_at, now())
  where bl.status = 'in_progress'
    and bl.battle_started_at is null
    and bl.created_at < now() - v_broken_after;

  /*
    7) Backfill participant snapshots for any already-started lobby that lacks them.
    This protects old in_progress/voting rows created before this patch.
  */
  insert into public.battle_participants (battle_id, user_id, joined_at)
  select
    bl.id::text,
    lp.user_id,
    coalesce(bl.battle_started_at, lp.joined_at, now())
  from public.battle_lobbies bl
  join public.battle_lobby_players lp
    on lp.lobby_id = bl.id
  where bl.status in ('in_progress', 'voting')
    and lp.left_at is null
    and not exists (
      select 1
      from public.battle_participants bp
      where bp.battle_id = bl.id::text
    )
  on conflict (battle_id, user_id) do nothing;

  /*
    8) Move in_progress battles to voting.

    Critical:
    Use battle_participants, not currently active lobby players.
    Active player counts are unstable on mobile/background tabs.
  */
  update public.battle_lobbies bl
  set
    status = 'voting',
    voting_started_at = coalesce(bl.voting_started_at, now()),
    voting_ends_at = case
      when bl.mode = 'custom' then null
      else coalesce(bl.voting_ends_at, now() + interval '2 minutes 30 seconds')
    end
  where bl.status = 'in_progress'
    and (
      (
        bl.upload_ends_at is not null
        and now() >= bl.upload_ends_at
      )
      or
      (
        (
          select count(distinct bp.user_id)
          from public.battle_participants bp
          where bp.battle_id = bl.id::text
        ) > 0
        and
        (
          select count(distinct bs.user_id)
          from public.battle_submissions bs
          where bs.battle_id = bl.id::text
            and exists (
              select 1
              from public.battle_participants bp
              where bp.battle_id = bl.id::text
                and bp.user_id = bs.user_id
            )
        ) >= (
          select count(distinct bp.user_id)
          from public.battle_participants bp
          where bp.battle_id = bl.id::text
        )
      )
    );

  /*
    9) Backfill ranked voting timer only.
  */
  update public.battle_lobbies bl
  set
    voting_started_at = coalesce(bl.voting_started_at, now()),
    voting_ends_at = coalesce(
      bl.voting_ends_at,
      coalesce(bl.voting_started_at, now()) + interval '2 minutes 30 seconds'
    )
  where bl.status = 'voting'
    and bl.mode = 'ranked'
    and bl.voting_ends_at is null;

  /*
    10) Finish ranked voting with no submissions when timer expires.
  */
  update public.battle_lobbies bl
  set
    status = 'finished',
    finished_at = coalesce(bl.finished_at, now()),
    finalized_at = coalesce(bl.finalized_at, now()),
    winner_user_id = null,
    winner_submission_id = null,
    winner_vote_count = 0
  where bl.status = 'voting'
    and bl.mode = 'ranked'
    and bl.voting_ends_at is not null
    and now() >= bl.voting_ends_at
    and not exists (
      select 1
      from public.battle_submissions bs
      where bs.battle_id = bl.id::text
    );

  /*
    11) Finalize ranked voting when timer expires.
  */
  for v_expired_lobby_id in
    select bl.id
    from public.battle_lobbies bl
    where bl.status = 'voting'
      and bl.mode = 'ranked'
      and bl.voting_ends_at is not null
      and now() >= bl.voting_ends_at
      and exists (
        select 1
        from public.battle_submissions bs
        where bs.battle_id = bl.id::text
      )
  loop
    begin
      perform public.finalize_battle_results(v_expired_lobby_id::text);

      update public.battle_lobbies bl
      set
        status = 'finished',
        finished_at = coalesce(bl.finished_at, now()),
        finalized_at = coalesce(bl.finalized_at, now())
      where bl.id = v_expired_lobby_id
        and bl.status = 'voting';

    exception when others then
      raise warning 'finalize_battle_results failed for ranked lobby %: %',
        v_expired_lobby_id,
        sqlerrm;

      update public.battle_lobbies bl
      set
        status = 'finished',
        finished_at = coalesce(bl.finished_at, now()),
        finalized_at = coalesce(bl.finalized_at, now())
      where bl.id = v_expired_lobby_id
        and bl.status = 'voting';
    end;
  end loop;

  /*
    12) Production failsafe for abandoned custom voting.
  */
  for v_expired_lobby_id in
    select bl.id
    from public.battle_lobbies bl
    where bl.status = 'voting'
      and bl.mode = 'custom'
      and (
        (
          coalesce(bl.voting_started_at, bl.upload_ends_at, bl.battle_started_at, bl.created_at)
            < now() - interval '5 minutes'
          and not exists (
            select 1
            from public.battle_lobby_players lp
            where lp.lobby_id = bl.id
              and lp.left_at is null
              and coalesce(lp.last_seen_at, lp.joined_at) >= now() - v_inactive_after
          )
        )
        or
        (
          coalesce(bl.voting_started_at, bl.upload_ends_at, bl.battle_started_at, bl.created_at)
            < now() - v_custom_voting_hard_cap
        )
      )
  loop
    begin
      update public.battle_lobbies
      set voting_ends_at = coalesce(voting_ends_at, now())
      where id = v_expired_lobby_id
        and status = 'voting';

      perform public.finalize_battle_results(v_expired_lobby_id::text);

      update public.battle_lobbies bl
      set
        status = 'finished',
        finished_at = coalesce(bl.finished_at, now()),
        finalized_at = coalesce(bl.finalized_at, now())
      where bl.id = v_expired_lobby_id
        and bl.status = 'voting';

    exception when others then
      raise warning 'finalize_battle_results failed for custom lobby %: %',
        v_expired_lobby_id,
        sqlerrm;
      -- The subtransaction rolled back. Leave voting for a later retry.
    end;
  end loop;
end;
$function$;

-- Exact exported signatures. PUBLIC is a role pseudo-group, not the public schema.
REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.force_start_battle_lobby(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handle_new_user_profile() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_vote(text,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_battle(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.join_battle_lobby(text,integer,integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.join_battle_lobby(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.join_battle_lobby(text,uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.finalize_battle_results(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.leave_battle_lobby(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leave_battle_lobby(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.join_custom_battle_lobby(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.join_custom_battle_lobby(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.advance_battle_lobbies() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_custom_battle_lobby(integer,integer,text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_custom_battle_lobby(integer,integer,text,text,text,text) TO authenticated;
REVOKE ALL ON FUNCTION public.end_custom_voting(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.end_custom_voting(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.get_user_active_battle_id(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_user_can_enter_new_lobby(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_user_can_enter_new_lobby(uuid,uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.user_owns_badge(uuid,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.award_profile_stat_badges(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.refresh_leaderboard_badges() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.handle_profile_badge_awards() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_selected_badge_ownership() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_battle_badge_unlock(text,uuid,text,boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.award_season_badges(date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.start_custom_battle(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_custom_battle(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.set_report_updated_at() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.award_badge_for_battle(text,uuid,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cleanup_invalid_battle_votes(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_battle_vote() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_battle_if_ready(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_battle_vote(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_battle_vote(text,uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.snapshot_battle_participants(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_battle_chat_message() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flb_account_active(),public.flb_require_active_user(),public.flb_owns_audio_object(text,text,uuid),public.flb_can_upload_battle_audio(text),public.flb_heartbeat(uuid),public.flb_tick_lobby(uuid),public.flb_submit_beat(uuid,text),public.flb_validate_sample_submission() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.flb_account_active(),public.flb_can_upload_battle_audio(text),public.flb_heartbeat(uuid),public.flb_tick_lobby(uuid),public.flb_submit_beat(uuid,text) TO authenticated;
-- Future objects created by postgres: explicit grants rather than broad automatic exposure.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon,authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon,authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon,authenticated;
-- Global PUBLIC execute is PostgreSQL's built-in default; per-schema revoke cannot negate it.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
-- Current user is postgres, the confirmed cron job role. Never revoke from owner.
DO $verify$
DECLARE t text; r text; f record; c record;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    FOREACH t IN ARRAY ARRAY['battle_lobbies','battle_lobby_players','battle_participants','battle_submissions','battle_votes','user_badges','battle_badge_unlocks','season_badge_unlocks','ranked_battle_results','battles'] LOOP
      IF has_any_column_privilege(r,'public.'||t,'INSERT') OR has_any_column_privilege(r,'public.'||t,'UPDATE') OR has_table_privilege(r,'public.'||t,'DELETE') OR has_table_privilege(r,'public.'||t,'TRUNCATE') THEN
        RAISE EXCEPTION 'Unexpected write access: % %',r,t;
      END IF;
    END LOOP;
    FOR c IN SELECT attname FROM pg_attribute WHERE attrelid='public.profiles'::regclass AND attnum>0 AND NOT attisdropped LOOP
      IF has_column_privilege(r,'public.profiles',c.attname,'INSERT') OR
        (c.attname NOT IN ('display_name','spotify_url','soundcloud_url','youtube_url','selected_badge_key','updated_at') AND has_column_privilege(r,'public.profiles',c.attname,'UPDATE')) THEN RAISE EXCEPTION 'Unexpected profile write: % %',r,c.attname; END IF;
      IF c.attname IN ('age_confirmed','age_confirmed_at','terms_accepted_at','terms_version','privacy_version','copyright_policy_version','battle_rules_version','legal_acceptance_text') AND has_column_privilege(r,'public.profiles',c.attname,'SELECT') THEN RAISE EXCEPTION 'Unexpected legal field read: % %',r,c.attname; END IF;
    END LOOP;
    FOREACH t IN ARRAY ARRAY['rating','wins','losses','total_battles','win_rate','rank','age_confirmed','terms_version','terms_accepted_at'] LOOP
      IF has_column_privilege(r,'public.profiles',t,'INSERT') OR has_column_privilege(r,'public.profiles',t,'UPDATE') THEN RAISE EXCEPTION 'Unexpected protected profile write: % %',r,t; END IF;
    END LOOP;
    IF has_column_privilege(r,'public.sample_submissions','status','INSERT') OR has_column_privilege(r,'public.sample_submissions','reviewed_by','INSERT') OR has_column_privilege(r,'public.player_reports','admin_notes','INSERT') OR has_column_privilege(r,'public.bug_reports','status','INSERT') THEN RAISE EXCEPTION 'Unexpected administrative column grant: %',r; END IF;
    IF has_function_privilege(r,'public.advance_battle_lobbies()','EXECUTE') OR has_function_privilege(r,'public.finalize_battle_results(text)','EXECUTE') OR has_function_privilege(r,'public.finalize_battle(uuid)','EXECUTE') OR has_function_privilege(r,'public.award_badge_for_battle(text,uuid,text)','EXECUTE') THEN RAISE EXCEPTION 'Unexpected privileged function grant: %',r; END IF;
  END LOOP;
  FOR f IN SELECT * FROM (VALUES
      ('public.rls_auto_enable()',false),
      ('public.force_start_battle_lobby(uuid)',false),
      ('public.handle_new_user_profile()',false),
      ('public.submit_vote(text,uuid)',false),
      ('public.finalize_battle(uuid)',false),
      ('public.join_battle_lobby(text,integer,integer)',false),
      ('public.join_battle_lobby(text,uuid)',true),
      ('public.finalize_battle_results(text)',false),
      ('public.leave_battle_lobby(uuid)',true),
      ('public.join_custom_battle_lobby(uuid)',true),
      ('public.advance_battle_lobbies()',false),
      ('public.create_custom_battle_lobby(integer,integer,text,text,text,text)',true),
      ('public.end_custom_voting(uuid)',true),
      ('public.get_user_active_battle_id(uuid,uuid)',false),
      ('public.assert_user_can_enter_new_lobby(uuid,uuid)',true),
      ('public.user_owns_badge(uuid,text)',false),
      ('public.award_profile_stat_badges(uuid)',false),
      ('public.refresh_leaderboard_badges()',false),
      ('public.handle_profile_badge_awards()',false),
      ('public.enforce_selected_badge_ownership()',false),
      ('public.record_battle_badge_unlock(text,uuid,text,boolean)',false),
      ('public.award_season_badges(date)',false),
      ('public.start_custom_battle(uuid)',true),
      ('public.set_report_updated_at()',false),
      ('public.award_badge_for_battle(text,uuid,text)',false),
      ('public.cleanup_invalid_battle_votes(text)',false),
      ('public.validate_battle_vote()',false),
      ('public.finalize_battle_if_ready(text)',false),
      ('public.submit_battle_vote(text,uuid)',true),
      ('public.snapshot_battle_participants(uuid)',false),
      ('public.validate_battle_chat_message()',false),
      ('public.flb_account_active()',true),
      ('public.flb_require_active_user()',false),
      ('public.flb_owns_audio_object(text,text,uuid)',false),
      ('public.flb_can_upload_battle_audio(text)',true),
      ('public.flb_heartbeat(uuid)',true),
      ('public.flb_tick_lobby(uuid)',true),
      ('public.flb_submit_beat(uuid,text)',true),
      ('public.flb_validate_sample_submission()',false),
      ('public.flb_v190_sample_gate(uuid,uuid,text,text)',false)
    ) AS v(sig,auth_allowed) LOOP
    IF has_function_privilege('anon',f.sig,'EXECUTE') OR has_function_privilege('authenticated',f.sig,'EXECUTE') IS DISTINCT FROM f.auth_allowed THEN RAISE EXCEPTION 'Unexpected function ACL: %',f.sig; END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.battle_votes'::regclass AND tgname='validate_battle_vote_before_write' AND tgenabled IN ('O','A')) OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.battle_chat_messages'::regclass AND tgname='validate_battle_chat_message_before_insert' AND tgenabled IN ('O','A')) OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.profiles'::regclass AND tgname='trg_enforce_selected_badge_ownership' AND tgenabled IN ('O','A')) THEN RAISE EXCEPTION 'Expected validation trigger missing or disabled.'; END IF;
  IF NOT has_function_privilege('postgres','public.advance_battle_lobbies()','EXECUTE') THEN RAISE EXCEPTION 'Cron cannot execute advancement.'; END IF;
  IF NOT has_function_privilege('authenticated','public.flb_tick_lobby(uuid)','EXECUTE') OR NOT has_function_privilege('authenticated','public.flb_submit_beat(uuid,text)','EXECUTE') THEN RAISE EXCEPTION 'Gameplay grants missing.'; END IF;
END;
$verify$;
COMMIT;
NOTIFY pgrst, 'reload schema';
SELECT 'V19.1 access and gameplay migration committed' AS result;
