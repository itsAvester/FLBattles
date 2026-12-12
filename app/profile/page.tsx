"use client";

import { type FormEvent, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { supabase } from "../../lib/supabaseClient";
import { computeRankTier, type RankTier } from "../../lib/rankUtils";
import {
  BADGE_LIST,
  BadgeIcon,
  getBadgeByKey,
  type BadgeMeta,
} from "../../lib/badges";

type ProfileRow = {
  id: string;
  display_name: string | null;
  total_battles: number | null;
  win_rate: number | null;
  rating: number | null;
  spotify_url: string | null;
  soundcloud_url: string | null;
  youtube_url: string | null;
  selected_badge_key: string | null;
};

type UserBadgeRow = {
  badge_key: string;
  unlocked_at: string | null;
};

type SampleCounts = {
  pending: number;
  approved: number;
  rejected: number;
  total: number;
};

type ProfileModule =
  | "overview"
  | "badges"
  | "stats"
  | "samples"
  | "edit"
  | "security";

export default function ProfilePage() {
  const router = useRouter();

  const [profile, setProfile] = useState<ProfileRow | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [spotifyUrl, setSpotifyUrl] = useState("");
  const [soundcloudUrl, setSoundcloudUrl] = useState("");
  const [youtubeUrl, setYoutubeUrl] = useState("");

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [badgeSaving, setBadgeSaving] = useState<string | null>(null);
  const [badgeMessage, setBadgeMessage] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [globalRank, setGlobalRank] = useState<number | null>(null);
  const [rankTier, setRankTier] = useState<RankTier>("Unranked");
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [unlockedBadges, setUnlockedBadges] = useState<UserBadgeRow[]>([]);
  const [activeModule, setActiveModule] = useState<ProfileModule>("overview");

  const [sampleCounts, setSampleCounts] = useState<SampleCounts>({
    pending: 0,
    approved: 0,
    rejected: 0,
    total: 0,
  });

  const normalizeUrl = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return "";
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : "https://" + trimmed);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) {
      throw new Error("Enter a valid music profile URL.");
    }
    return url.href;
  };

  useEffect(() => {
    const loadProfile = async () => {
      setLoading(true);
      setErrorMsg(null);

      const {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser();

      if (userError || !user) {
        router.push("/login");
        return;
      }

      setUserEmail(user.email ?? null);

      const { data, error } = await supabase
        .from("profiles")
        .select(
          "id, display_name, total_battles, win_rate, rating, spotify_url, soundcloud_url, youtube_url, selected_badge_key"
        )
        .eq("id", user.id)
        .single();

      if (error || !data) {
        setErrorMsg(error?.message || "Failed to load profile.");
        setLoading(false);
        return;
      }

      const profileRow = data as ProfileRow;

      setProfile(profileRow);
      setDisplayName(profileRow.display_name ?? "");
      setSpotifyUrl(profileRow.spotify_url ?? "");
      setSoundcloudUrl(profileRow.soundcloud_url ?? "");
      setYoutubeUrl(profileRow.youtube_url ?? "");

      const { data: badgeRows, error: badgeError } = await supabase
        .from("user_badges")
        .select("badge_key, unlocked_at")
        .eq("user_id", user.id)
        .order("unlocked_at", { ascending: true });

      if (!badgeError && badgeRows) {
        setUnlockedBadges(badgeRows as UserBadgeRow[]);
      } else if (badgeError) {
        console.error("Failed to load user badges:", badgeError);
      }

      let rank: number | null = null;

      if (profileRow.rating != null) {
        const { count, error: countError } = await supabase
          .from("profiles")
          .select("id", { count: "exact", head: true })
          .gt("rating", profileRow.rating);

        if (!countError && typeof count === "number") {
          rank = count + 1;
        }
      }

      const { data: sampleRows, error: sampleError } = await supabase
        .from("sample_submissions")
        .select("status")
        .eq("user_id", user.id);

      if (!sampleError && sampleRows) {
        const pending = sampleRows.filter(
          (row) => row.status === "pending"
        ).length;
        const approved = sampleRows.filter(
          (row) => row.status === "approved"
        ).length;
        const rejected = sampleRows.filter(
          (row) => row.status === "rejected"
        ).length;

        setSampleCounts({
          pending,
          approved,
          rejected,
          total: sampleRows.length,
        });
      } else if (sampleError) {
        console.error("Failed to load sample submissions:", sampleError);
      }

      setGlobalRank(rank);
      setRankTier(computeRankTier(profileRow.rating, rank));
      setLoading(false);
    };

    void loadProfile().catch((error: unknown) => {
      setErrorMsg(error instanceof Error ? error.message : "Failed to load profile.");
      setLoading(false);
    });
  }, [router]);

  const unlockedBadgeKeys = useMemo(
    () => new Set(unlockedBadges.map((badge) => badge.badge_key)),
    [unlockedBadges]
  );

  const selectedBadge = getBadgeByKey(profile?.selected_badge_key);
  const unlockedCount = BADGE_LIST.filter((badge) => unlockedBadgeKeys.has(badge.key)).length;

  const handleSelectBadge = async (badge: BadgeMeta) => {
    if (!profile) return;

    const isUnlocked = unlockedBadgeKeys.has(badge.key);
    const isSelected = profile.selected_badge_key === badge.key;

    if (!isUnlocked || isSelected) return;

    setBadgeSaving(badge.key);
    setBadgeMessage(null);
    setErrorMsg(null);

    try {
      const { error } = await supabase
        .from("profiles")
        .update({
          selected_badge_key: badge.key,
          updated_at: new Date().toISOString(),
        })
        .eq("id", profile.id);

      if (error) {
        setErrorMsg(error.message || "Failed to select badge.");
        return;
      }

      setProfile((prev) =>
        prev
          ? {
              ...prev,
              selected_badge_key: badge.key,
            }
          : prev
      );

      setBadgeMessage(`${badge.name} is now your display badge.`);
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : "Failed to select badge.");
    } finally {
      setBadgeSaving(null);
    }
  };

  const handleSaveProfile = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (!profile) return;

    setSaving(true);
    setSaveMessage(null);
    setErrorMsg(null);

    try {
      const updatePayload = {
        display_name: displayName || null,
        spotify_url: spotifyUrl.trim() ? normalizeUrl(spotifyUrl) : null,
        soundcloud_url: soundcloudUrl.trim() ? normalizeUrl(soundcloudUrl) : null,
        youtube_url: youtubeUrl.trim() ? normalizeUrl(youtubeUrl) : null,
        updated_at: new Date().toISOString(),
      };

      const { error } = await supabase
        .from("profiles")
        .update(updatePayload)
        .eq("id", profile.id);

      if (error) {
        setErrorMsg(error.message || "Failed to save profile.");
        return;
      }

      setProfile((prev) =>
        prev
          ? {
              ...prev,
              ...updatePayload,
            }
          : prev
      );

      setSpotifyUrl(updatePayload.spotify_url ?? "");
      setSoundcloudUrl(updatePayload.soundcloud_url ?? "");
      setYoutubeUrl(updatePayload.youtube_url ?? "");
      setSaveMessage("Profile saved.");
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : "Failed to save profile.");
    } finally {
      setSaving(false);
    }
  };

  const formatWinRate = (w: number | null) => w == null ? "—" : `${w.toFixed(1)}%`;
  const formatRating = (r: number | null) => r == null ? "Unranked" : String(Math.round(r));
  const formatRankPosition = (pos: number | null) => pos == null ? "—" : `#${pos}`;
  const producerName = profile?.display_name?.trim() || userEmail?.split("@")[0] || "Producer";
  const modules: { key: ProfileModule; label: string; count?: string }[] = [
    { key: "overview", label: "Overview" },
    { key: "badges", label: "Badges", count: `${unlockedCount}/${BADGE_LIST.length}` },
    { key: "stats", label: "Ranked stats" },
    { key: "samples", label: "Samples", count: String(sampleCounts.total) },
    { key: "edit", label: "Edit profile" },
    { key: "security", label: "Security" },
  ];

  if (loading || !profile) {
    return (
      <section className="fl-game-home fl-profile-page">
        <div className="fl-profile-shell">
          <div className="fl-profile-panel fl-profile-message" role={loading ? "status" : "alert"}>
            {loading ? <><span className="spinner" /> Loading profile…</> : <>
              <h1>Profile unavailable</h1>
              <p>{errorMsg || "Try signing in again."}</p>
              <button type="button" className="btn-secondary" onClick={() => window.location.reload()}>Try again</button>
            </>}
          </div>
        </div>
      </section>
    );
  }

  const musicLinks = [
    { label: "Spotify", url: profile.spotify_url },
    { label: "SoundCloud", url: profile.soundcloud_url },
    { label: "YouTube", url: profile.youtube_url },
  ];
  const safeMusicLinks = musicLinks.flatMap(({ label, url }) => {
    if (!url) return [];
    try {
      const parsed = new URL(url);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? [{ label, url: parsed.href }] : [];
    } catch { return []; }
  });

  return (
    <section className="fl-game-home fl-profile-page">
      <div className="fl-profile-shell">
        <header className="fl-profile-header">
          <div className="fl-profile-identity">
            <BadgeIcon badgeKey={profile.selected_badge_key} size={56} selected />
            <div className="fl-profile-identity-copy">
              <span>Your profile</span>
              <h1>{producerName}</h1>
            </div>
          </div>
          <div className="fl-profile-actions">
            <Link href={`/players/${profile.id}`} className="btn-secondary">Public profile</Link>
            <Link href="/battles?mode=private" className="btn-primary">Create lobby <span aria-hidden="true">›</span></Link>
          </div>
        </header>

        {errorMsg && <div className="fl-profile-notice fl-profile-error" role="alert">{errorMsg}</div>}
        <div className="fl-profile-layout">
          <nav className="fl-profile-nav fl-profile-panel" aria-label="Profile sections">
            {modules.map((module) => (
              <button key={module.key} type="button" className={`fl-profile-nav-button${activeModule === module.key ? " is-active" : ""}`} aria-pressed={activeModule === module.key} onClick={() => setActiveModule(module.key)}>
                <span>{module.label}</span>
                {module.count !== undefined && <small>{module.count}</small>}
              </button>
            ))}
          </nav>

          <div className="fl-profile-panel fl-profile-content" role="region" aria-labelledby="profile-section-title">
            <div className="fl-profile-section-head">
              <h2 id="profile-section-title">{modules.find((module) => module.key === activeModule)?.label}</h2>
              {activeModule === "badges" && <span className="fl-profile-green">{unlockedCount} / {BADGE_LIST.length} unlocked</span>}
            </div>

            {activeModule === "overview" && <>
              <div className="fl-profile-overview-grid">
                <div className="fl-profile-tile">
                  <h3>Display badge</h3>
                  <div className="fl-profile-badge-display">
                    <BadgeIcon badgeKey={profile.selected_badge_key} size={58} selected />
                    <div><strong>{selectedBadge?.name ?? "Default producer"}</strong><p>{selectedBadge?.description ?? "Your starting badge."}</p></div>
                  </div>
                  <button type="button" className="btn-secondary" onClick={() => setActiveModule("badges")}>Change badge</button>
                </div>
                <div className="fl-profile-tile">
                  <h3>Music links</h3>
                  {safeMusicLinks.length ? <div className="fl-profile-music-links">
                    {safeMusicLinks.map(({ label, url }) => <a key={label} href={url} target="_blank" rel="noopener noreferrer">{label}<span aria-hidden="true">↗</span></a>)}
                  </div> : <p>No music links added.</p>}
                  <button type="button" className="btn-secondary" onClick={() => setActiveModule("edit")}>Edit links</button>
                </div>
              </div>
              <div className="fl-profile-summary-row">
                <div><h3>Sample contributions</h3><p><strong className="fl-profile-green">{sampleCounts.approved}</strong> approved · {sampleCounts.total} submitted</p></div>
                <button type="button" className="btn-secondary" onClick={() => setActiveModule("samples")}>View samples</button>
              </div>
              <div className="fl-profile-play-row">
                <Link href="/battles?mode=join" className="btn-secondary">Join lobby</Link>
                <Link href="/battles?mode=ranked" className="btn-ranked">Play ranked</Link>
              </div>
            </>}

            {activeModule === "badges" && <>
              <p className="fl-profile-hint">Select an unlocked badge to display beside your name.</p>
              {badgeMessage && <p className="fl-profile-notice fl-profile-success" role="status">{badgeMessage}</p>}
              <div className="fl-profile-badge-grid">
                {BADGE_LIST.map((badge) => {
                  const isUnlocked = unlockedBadgeKeys.has(badge.key);
                  const isSelected = profile.selected_badge_key === badge.key;
                  return (
                    <button key={badge.key} type="button" onClick={() => handleSelectBadge(badge)} disabled={!isUnlocked || isSelected || !!badgeSaving} aria-pressed={isSelected} className={`fl-profile-badge-card${isSelected ? " is-selected" : ""}${!isUnlocked ? " is-locked" : ""}`}>
                      <BadgeIcon badgeKey={badge.key} size={44} locked={!isUnlocked} selected={isSelected} />
                      <span className="fl-profile-badge-copy"><strong>{badge.name}</strong><small>{badgeSaving === badge.key ? "Saving…" : isSelected ? "Selected" : !isUnlocked ? badge.unlockText : badge.description}</small></span>
                    </button>
                  );
                })}
              </div>
            </>}

            {activeModule === "stats" && <>
              <div className="fl-profile-rank-feature">
                <img src="/icons/battle-ranked.png" alt="" width={58} height={58} />
                <div><span>Rank tier</span><strong>{rankTier}</strong></div>
                <Link href="/leaderboard" className="btn-ranked">Leaderboard</Link>
              </div>
              <div className="fl-profile-stat-grid">
                {[
                  { label: "Global rank", value: formatRankPosition(globalRank) },
                  { label: "Rating", value: formatRating(profile.rating) },
                  { label: "Win rate", value: formatWinRate(profile.win_rate) },
                  { label: "Battles played", value: profile.total_battles ?? 0 },
                ].map(({ label, value }) => <div className="fl-profile-stat" key={label}><span>{label}</span><strong>{value}</strong></div>)}
              </div>
              <Link href="/battles?mode=ranked" className="btn-ranked fl-profile-wide-action">Play ranked</Link>
            </>}

            {activeModule === "samples" && <>
              <div className="fl-profile-stat-grid fl-profile-sample-grid">
                {[
                  { label: "Pending", value: sampleCounts.pending, tone: "gold" },
                  { label: "Approved", value: sampleCounts.approved, tone: "green" },
                  { label: "Rejected", value: sampleCounts.rejected, tone: "red" },
                ].map(({ label, value, tone }) => <div className={`fl-profile-stat fl-profile-${tone}`} key={label}><span>{label}</span><strong>{value}</strong></div>)}
              </div>
              <div className="fl-profile-summary-row"><div><h3>Total submitted</h3><p>{sampleCounts.total} samples</p></div><Link href="/samples/submit" className="btn-primary">Submit sample</Link></div>
            </>}

            {activeModule === "edit" && <>
              <form className="fl-profile-form" onSubmit={handleSaveProfile}>
                <label><span>Display name</span><input type="text" value={displayName} onChange={(e) => {setDisplayName(e.target.value); setSaveMessage(null);}} maxLength={32} placeholder="Producer name" disabled={saving} /></label>
                {[
                  { label: "Spotify URL", value: spotifyUrl, setter: setSpotifyUrl, placeholder: "open.spotify.com/artist/…" },
                  { label: "SoundCloud URL", value: soundcloudUrl, setter: setSoundcloudUrl, placeholder: "soundcloud.com/yourname" },
                  { label: "YouTube URL", value: youtubeUrl, setter: setYoutubeUrl, placeholder: "youtube.com/@yourchannel" },
                ].map(({ label, value, setter, placeholder }) => <label key={label}><span>{label}</span><input type="text" inputMode="url" value={value} onChange={(e) => {setter(e.target.value); setSaveMessage(null);}} placeholder={placeholder} disabled={saving} /></label>)}
                <button type="submit" className="btn-primary fl-profile-wide-action" disabled={saving}>{saving ? "Saving…" : "Save profile"}</button>
                {saveMessage && <p className="fl-profile-notice fl-profile-success" role="status">{saveMessage}</p>}
              </form>
            </>}

            {activeModule === "security" && <>
              <div className="fl-profile-tile fl-profile-security">
                <h3>Email</h3><strong>{userEmail ?? "—"}</strong>
              </div>
              <div className="fl-profile-summary-row"><h3>Password</h3><Link href="/change-password" className="btn-secondary">Change password</Link></div>
            </>}
          </div>
        </div>
      </div>
    </section>
  );
}
