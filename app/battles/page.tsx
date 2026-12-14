"use client";

import { useRouter, useSearchParams } from "next/navigation";
import Image from "next/image";
import { Suspense, useEffect, useState } from "react";
import { supabase } from "../../lib/supabaseClient";

type CreatingState = null | "ranked" | "custom" | "joining";
type BattleMode = "ranked" | "custom" | "join";
type SampleSource = "random" | "host_upload" | "none";
type VotingStyle = "everyone" | "host";

type LobbyRpcResponse = {
  lobby_id?: string;
  out_lobby_id?: string;
  player_count?: number;
  out_player_count?: number;
};


type LobbyBlockOverlay = {
  title: string;
  message: string;
};

const LOBBY_BLOCK_TITLE = "Already in a lobby";
const LOBBY_BLOCK_MESSAGE = "You must leave your previous lobby to join a new one.";

function isLobbyBlockError(message?: string | null): boolean {
  const normalized = (message ?? "").toLowerCase();

  return (
    normalized.includes("already in an active battle") ||
    normalized.includes("finish or leave") ||
    normalized.includes("previous lobby") ||
    normalized.includes("already in a lobby")
  );
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;

  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }

  return fallback;
}


const BATTLE_DURATIONS = [
  { label: "5 min", seconds: 5 * 60 },
  { label: "10 min", seconds: 10 * 60 },
  { label: "15 min", seconds: 15 * 60 },
  { label: "20 min", seconds: 20 * 60 },
  { label: "30 min", seconds: 30 * 60 },
];

function getLobbyIdFromResponse(data: unknown): string | null {
  const rows = data as LobbyRpcResponse[] | null;
  const row = rows?.[0];

  return row?.out_lobby_id ?? row?.lobby_id ?? null;
}

function getLobbyIdFromInput(value: string): string {
  const trimmed = value.trim();

  if (!trimmed) return "";

  const uuidMatch = trimmed.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i
  );

  if (uuidMatch?.[0]) return uuidMatch[0];

  try {
    const url = new URL(trimmed);
    const pathMatch = url.pathname.match(
      /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i
    );

    return pathMatch?.[0] ?? trimmed;
  } catch {
    return trimmed;
  }
}

// URL is the source of truth, including direct links and back/forward navigation.
const MODES: ReadonlyArray<{
  mode: BattleMode;
  title: string;
  description: string;
  icon: "private" | "join" | "ranked";
}> = [
  {
    mode: "custom",
    title: "Create lobby",
    description: "Play with friends",
    icon: "private"
  },
  {
    mode: "join",
    title: "Join lobby",
    description: "Enter a code or link",
    icon: "join"
  },
  {
    mode: "ranked",
    title: "Ranked play",
    description: "Climb the leaderboard",
    icon: "ranked"
  }
];

function modeFromQuery(value: string | null): BattleMode {
  switch (value) {
    case "ranked":
    case "public":
      return "ranked";
    case "join":
      return "join";
    case "private":
    case "custom":
    default:
      return "custom";
  }
}

export default function BattlesPage() {
  return (
    <Suspense fallback={<section className="fl-game-home fl-battle-hub" aria-busy="true"><p>Loading battles…</p></section>}>
      <BattlesContent />
    </Suspense>
  );
}

function BattlesContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const activeMode = modeFromQuery(searchParams?.get("mode") ?? null);
  const [creating, setCreating] = useState<CreatingState>(null);
  const [error, setError] = useState<string | null>(null);
  const [lobbyBlockOverlay, setLobbyBlockOverlay] =
    useState<LobbyBlockOverlay | null>(null);

  const [customMaxPlayers, setCustomMaxPlayers] = useState(7);
  const [customDurationSeconds, setCustomDurationSeconds] = useState(15 * 60);
  const [sampleSource, setSampleSource] = useState<SampleSource>("random");
  const [votingStyle, setVotingStyle] = useState<VotingStyle>("everyone");
  const [sampleFile, setSampleFile] = useState<File | null>(null);

  const [joinLobbyId, setJoinLobbyId] = useState("");

  const isBusy = creating !== null;
  useEffect(() => {
    setError(null);
    setLobbyBlockOverlay(null);
  }, [activeMode]);

  const showLobbyBlockOverlay = () => {
    setLobbyBlockOverlay({
      title: LOBBY_BLOCK_TITLE,
      message: LOBBY_BLOCK_MESSAGE,
    });
    setError(null);
  };

  const handleActionError = (err: unknown, fallback: string) => {
    const message = getErrorMessage(err, fallback);

    if (isLobbyBlockError(message)) {
      showLobbyBlockOverlay();
      return;
    }

    setError(message);
  };


  const ensureCanEnterNewLobby = async (userId: string) => {
    const { error } = await supabase.rpc("assert_user_can_enter_new_lobby", {
      p_user_id: userId,
    });

    if (error) {
      console.error("Active lobby preflight error:", error.message, error);
      throw new Error(error.message || LOBBY_BLOCK_MESSAGE);
    }
  };

  const getCurrentUser = async () => {
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      throw new Error("You must be logged in to create or join a battle.");
    }

    return user;
  };

  const uploadHostSample = async (userId: string) => {
    if (!sampleFile) {
      throw new Error("Choose a sample file or switch the sample option to random.");
    }

    const safeName = sampleFile.name
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/_+/g, "_");

    const extension = safeName.includes(".")
      ? safeName.split(".").pop()
      : "webm";

    const path = `custom-samples/${userId}/${crypto.randomUUID()}.${extension}`;

    const { error: uploadError } = await supabase.storage
      .from("battle-audio")
      .upload(path, sampleFile, {
        cacheControl: "3600",
        upsert: false,
      });

    if (uploadError) {
      console.error("Custom sample upload error:", uploadError);
      throw new Error(uploadError.message || "Failed to upload custom sample.");
    }

    // The database validates the owned object path, never a client-supplied URL.
    return { sampleName: safeName, sampleUrl: path };
  };

  const selectMode = (mode: BattleMode) => {
    if (isBusy) return;
    setError(null);
    setLobbyBlockOverlay(null);
    if (mode === activeMode) return;
    const params = new URLSearchParams(searchParams?.toString() ?? "");
    params.set("mode", mode === "custom" ? "private" : mode);
    router.push(`/battles?${params.toString()}`, { scroll: false });
  };

  const handleRankedMatch = async () => {
    if (isBusy) return;

    setError(null);
    setLobbyBlockOverlay(null);
    setCreating("ranked");

    try {
      const user = await getCurrentUser();

      const { data, error } = await supabase.rpc("join_battle_lobby", {
        p_mode: "ranked",
        p_user_id: user.id,
      });

      if (error) {
        console.error("join_battle_lobby ranked error:", error.message, error);
        throw new Error(error.message || "Failed to find a ranked match.");
      }

      const lobbyId = getLobbyIdFromResponse(data);

      if (!lobbyId) {
        console.error("join_battle_lobby returned no lobby id:", data);
        throw new Error("Lobby creation failed. Please try again.");
      }

      router.push(`/battles/${lobbyId}?mode=ranked`);
    } catch (err: unknown) {
      console.error("Unexpected ranked lobby error:", err);
      handleActionError(err, "Something went wrong finding a ranked match.");
      setCreating(null);
    }
  };

  const handleCreateCustomLobby = async () => {
    if (isBusy) return;

    setError(null);
    setLobbyBlockOverlay(null);
    setCreating("custom");

    try {
      const user = await getCurrentUser();
      await ensureCanEnterNewLobby(user.id);

      const boundedMaxPlayers = Math.min(Math.max(Number(customMaxPlayers), 2), 30);

      let sampleName: string | null = null;
      let sampleUrl: string | null = null;

      if (sampleSource === "host_upload") {
        const uploaded = await uploadHostSample(user.id);
        sampleName = uploaded.sampleName;
        sampleUrl = uploaded.sampleUrl;
      }

      const { data, error } = await supabase.rpc("create_custom_battle_lobby", {
        p_max_players: boundedMaxPlayers,
        p_battle_duration_seconds: Number(customDurationSeconds),
        p_sample_source: sampleSource,
        p_sample_name: sampleName,
        p_sample_url: sampleUrl,
        p_voting_style: votingStyle,
      });

      if (error) {
        console.error("create_custom_battle_lobby error:", error.message, error);
        throw new Error(error.message || "Failed to create custom lobby.");
      }

      const lobbyId = getLobbyIdFromResponse(data);

      if (!lobbyId) {
        console.error("create_custom_battle_lobby returned no lobby id:", data);
        throw new Error("Custom lobby creation failed. Please try again.");
      }

      router.push(`/battles/${lobbyId}?mode=custom`);
    } catch (err: unknown) {
      console.error("Unexpected custom lobby error:", err);
      handleActionError(err, "Something went wrong creating the custom lobby.");
      setCreating(null);
    }
  };

  const handleJoinCustomLobby = async () => {
    if (isBusy) return;

    const lobbyId = getLobbyIdFromInput(joinLobbyId);

    if (!lobbyId) {
      setLobbyBlockOverlay(null);
      setError("Enter a custom lobby ID first.");
      return;
    }

    setError(null);
    setLobbyBlockOverlay(null);
    setCreating("joining");

    try {
      await getCurrentUser();

      const { data, error } = await supabase.rpc("join_custom_battle_lobby", {
        p_lobby_id: lobbyId,
      });

      if (error) {
        console.error("join_custom_battle_lobby error:", error.message, error);
        throw new Error(error.message || "Failed to join custom lobby.");
      }

      const returnedLobbyId = getLobbyIdFromResponse(data) ?? lobbyId;

      router.push(`/battles/${returnedLobbyId}?mode=custom`);
    } catch (err: unknown) {
      console.error("Unexpected join custom lobby error:", err);
      handleActionError(err, "Something went wrong joining the custom lobby.");
      setCreating(null);
    }
  };

  return (
    <>
      {lobbyBlockOverlay && (
        <div
          className="lobby-block-overlay"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="lobby-block-title"
        >
          <div className="lobby-block-card">
            <span className="lobby-block-kicker">Battle already active</span>
            <h2 id="lobby-block-title">{lobbyBlockOverlay.title}</h2>
            <p>{lobbyBlockOverlay.message}</p>

            <button
              type="button"
              className="btn-primary lobby-block-button"
              onClick={() => setLobbyBlockOverlay(null)}
            >
              Got it
            </button>
          </div>
        </div>
      )}

      <section className="fl-game-home fl-battle-hub" aria-labelledby="fl-hub-title">
        <div className="fl-hub-shell">
          <header className="fl-hub-header">
            <h1 id="fl-hub-title">Battles<span>.</span></h1>
            <a href="/" className="fl-hub-back">← Home</a>
          </header>

          <div className="fl-hub-grid">
            <nav className="fl-hub-modes" aria-label="Battle modes">
              {MODES.map(({ mode, title, description, icon }) => (
                <button
                  key={mode}
                  type="button"
                  className={`fl-hub-mode${activeMode === mode ? " fl-hub-mode-active" : ""}`}
                  onClick={() => selectMode(mode)}
                  aria-pressed={activeMode === mode}
                  aria-controls="fl-hub-panel"
                  disabled={isBusy}
                >
                  <span className={`fl-hub-icon fl-hub-icon-${icon}`} aria-hidden="true">
                    <Image src={`/icons/battle-${icon}.png`} width={42} height={42} alt="" unoptimized />
                  </span>
                  <span className="fl-hub-mode-copy">
                    <strong>{title}</strong>
                    <small>{description}</small>
                  </span>
                  <span className="fl-game-arrow" aria-hidden="true" />
                </button>
              ))}
              <a className="fl-hub-sample-link" href="/samples/submit">Submit sample ↗</a>
            </nav>

            <section className="fl-hub-panel" id="fl-hub-panel" aria-labelledby="fl-hub-panel-title" aria-busy={isBusy}>
              {error && <div className="fl-hub-error" role="alert">{error}</div>}

              {activeMode === "custom" && (
                <form className="fl-hub-form" onSubmit={(event) => { event.preventDefault(); handleCreateCustomLobby(); }}>
                  <h2 id="fl-hub-panel-title">Create lobby</h2>
                  <p className="fl-hub-description">Private · Invite friends after creating.</p>
                  <fieldset className="fl-hub-fields" disabled={isBusy}>
                    <label className="fl-hub-field">
                      <span>Player limit</span>
                      <input type="number" min={2} max={30} step={1} required value={customMaxPlayers}
                        onChange={(event) => {
                          const next = Number(event.target.value);
                          setCustomMaxPlayers(Number.isFinite(next) ? next : 2);
                        }}
                        onBlur={() => setCustomMaxPlayers((prev) => Math.min(Math.max(prev, 2), 30))}
                      />
                    </label>
                    <label className="fl-hub-field">
                      <span>Battle length</span>
                      <select value={customDurationSeconds} onChange={(event) => setCustomDurationSeconds(Number(event.target.value))}>
                        {BATTLE_DURATIONS.map((duration) => <option key={duration.seconds} value={duration.seconds}>{duration.label}</option>)}
                      </select>
                    </label>
                    <fieldset className="fl-hub-choice fl-hub-sample-choice">
                      <legend>Beat format</legend>
                      <div className="fl-hub-segments fl-hub-sample-segments">
                        <button type="button" aria-pressed={sampleSource === "random"} onClick={() => { setSampleSource("random"); setSampleFile(null); }}>Random</button>
                        <button type="button" aria-pressed={sampleSource === "host_upload"} onClick={() => setSampleSource("host_upload")}>Upload</button>
                        <button type="button" aria-pressed={sampleSource === "none"} onClick={() => { setSampleSource("none"); setSampleFile(null); }}>From scratch</button>
                      </div>
                    </fieldset>
                    <fieldset className="fl-hub-choice">
                      <legend>Voting</legend>
                      <div className="fl-hub-segments">
                        <button type="button" aria-pressed={votingStyle === "everyone"} onClick={() => setVotingStyle("everyone")}>Everyone</button>
                        <button type="button" aria-pressed={votingStyle === "host"} onClick={() => setVotingStyle("host")}>Host</button>
                      </div>
                    </fieldset>
                    {sampleSource === "host_upload" && (
                      <label className="fl-hub-field fl-hub-upload">
                        <span>Audio file</span>
                        <input type="file" accept="audio/*" onChange={(event) => setSampleFile(event.target.files?.[0] ?? null)} />
                        {sampleFile && <small>{sampleFile.name}</small>}
                      </label>
                    )}
                  </fieldset>
                  <button type="submit" className="btn-primary fl-hub-primary" disabled={isBusy || (sampleSource === "host_upload" && !sampleFile)}>
                    {creating === "custom" ? "Creating…" : "Create lobby"}
                  </button>
                </form>
              )}

              {activeMode === "join" && (
                <form className="fl-hub-form" onSubmit={(event) => { event.preventDefault(); handleJoinCustomLobby(); }}>
                  <h2 id="fl-hub-panel-title">Join lobby</h2>
                  <p className="fl-hub-description">Join an invite-only battle.</p>
                  <label className="fl-hub-field fl-hub-join-field">
                    <span>Lobby ID or invite link</span>
                    <input type="text" value={joinLobbyId} onChange={(event) => setJoinLobbyId(event.target.value)} placeholder="Paste code or link" spellCheck={false} autoComplete="off" disabled={isBusy} />
                  </label>
                  <button type="submit" className="btn-primary fl-hub-primary" disabled={isBusy || !joinLobbyId.trim()}>
                    {creating === "joining" ? "Joining…" : "Join lobby"}
                  </button>
                </form>
              )}

              {activeMode === "ranked" && (
                <div className="fl-hub-form">
                  <h2 id="fl-hub-panel-title">Ranked play</h2>
                  <p className="fl-hub-description">Public matchmaking · Play for rating.</p>
                  <div className="fl-hub-stats">
                    <div><strong>15 min</strong><span>Round</span></div>
                    <div><strong>3–7</strong><span>Players</span></div>
                    <div><strong>Ranked</strong><span>Rating</span></div>
                  </div>
                  <button type="button" className="btn-primary fl-hub-primary" onClick={handleRankedMatch} disabled={isBusy}>
                    {creating === "ranked" ? "Finding match…" : "Find match"}
                  </button>
                  <a className="fl-hub-leaderboard" href="/leaderboard">Leaderboard ↗</a>
                </div>
              )}
            </section>
          </div>
        </div>
      </section>
    </>
  );
}
