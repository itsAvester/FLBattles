-- READ ONLY. Every passed value should be true. Run after 01.
WITH expected_functions(sig,auth_allowed) AS (VALUES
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
), acl_checks AS (
  SELECT 'RPC '||sig AS check_name, coalesce(NOT has_function_privilege('anon',to_regprocedure(sig)::oid,'EXECUTE') AND has_function_privilege('authenticated',to_regprocedure(sig)::oid,'EXECUTE')=auth_allowed,false) AS passed FROM expected_functions
), direct_writes AS (
  SELECT 'No direct write: '||r||' / '||t AS check_name,
    NOT (has_any_column_privilege(r,'public.'||t,'INSERT') OR has_any_column_privilege(r,'public.'||t,'UPDATE') OR has_table_privilege(r,'public.'||t,'DELETE') OR has_table_privilege(r,'public.'||t,'TRUNCATE')) AS passed
  FROM unnest(ARRAY['anon','authenticated']) r CROSS JOIN unnest(ARRAY['battle_lobbies','battle_lobby_players','battle_participants','battle_submissions','battle_votes','user_badges','battle_badge_unlocks','season_badge_unlocks','ranked_battle_results','battles']) t
)
SELECT * FROM acl_checks UNION ALL SELECT * FROM direct_writes
UNION ALL SELECT 'Rating immutable to client', NOT has_column_privilege('authenticated','public.profiles','rating','UPDATE')
UNION ALL SELECT 'Profile editable name', has_column_privilege('authenticated','public.profiles','display_name','UPDATE')
UNION ALL SELECT 'Private legal acceptance', NOT has_column_privilege('anon','public.profiles','legal_acceptance_text','SELECT') AND NOT has_column_privilege('authenticated','public.profiles','legal_acceptance_text','SELECT')
UNION ALL SELECT 'Sample status protected', NOT has_column_privilege('authenticated','public.sample_submissions','status','INSERT')
UNION ALL SELECT 'Report admin notes protected', NOT has_column_privilege('authenticated','public.player_reports','admin_notes','INSERT')
UNION ALL SELECT 'Cron function remains executable', coalesce(has_function_privilege('postgres',to_regprocedure('public.advance_battle_lobbies()')::oid,'EXECUTE'),false)
UNION ALL SELECT 'Cron remains active', EXISTS (SELECT 1 FROM cron.job WHERE jobname='advance-battle-lobbies-every-minute' AND username='postgres' AND active AND schedule='* * * * *')
UNION ALL SELECT 'Storage overwrite guard', EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='flb_battle_audio_update_guard' AND permissive='RESTRICTIVE')
UNION ALL SELECT 'Storage ban guard', EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='flb_active_storage_insert' AND permissive='RESTRICTIVE')
UNION ALL SELECT 'Sample trigger enabled', EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.sample_submissions'::regclass AND tgname='flb_validate_sample_submission_insert' AND tgenabled IN ('O','A'))
UNION ALL SELECT 'Winner banner remains readable', has_table_privilege('anon','public.live_activity_battle_winners','SELECT')
ORDER BY check_name;
