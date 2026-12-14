"use client";

import { useEffect, useMemo, useState } from "react";
import { supabase } from "../../lib/supabaseClient";

type BattleMode = "ranked" | "custom";

type Champion = {
  battle_id: string;
  winner_name: string | null;
  finished_at: string;
  battle_mode: BattleMode | null;
};

function timeAgo(dateString: string) {
  const date = new Date(dateString);
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);

  if (seconds < 60) return "just now";

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;

  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function getBattleLabel(mode: BattleMode | null) {
  if (mode === "custom") return "Custom battle winner";
  if (mode === "ranked") return "Ranked battle winner";
  return "Battle winner";
}

function getModeLabel(mode: BattleMode | null) {
  if (mode === "custom") return "Custom";
  if (mode === "ranked") return "Ranked";
  return "Battle";
}

function recentWinnersQuery(limit: number) {
  return supabase
    .from("live_activity_battle_winners")
    .select("battle_id, winner_name, finished_at, battle_mode")
    .order("finished_at", { ascending: false })
    .order("battle_id", { ascending: false })
    .limit(limit);
}

export default function RecentChampions() {
  const [champions, setChampions] = useState<Champion[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const loadChampions = async () => {
      setLoading(true);

      const { data, error } = await recentWinnersQuery(12);

      if (error) {
        console.error("Error loading recent champions:", error);
        setLoading(false);
        return;
      }

      setChampions((data || []) as Champion[]);
      setLoading(false);
    };

    loadChampions();
  }, []);

  const visibleChampions = useMemo(() => {
    const seenNames = new Set<string>();
    const unique: Champion[] = [];

    champions.forEach((champion) => {
      const normalizedName = (champion.winner_name || "A producer")
        .trim()
        .toLowerCase();

      if (!seenNames.has(normalizedName)) {
        seenNames.add(normalizedName);
        unique.push(champion);
      }
    });

    return (unique.length >= 3 ? unique : champions).slice(0, 4);
  }, [champions]);

  return (
    <section className="recent-champions-card">
      <div className="recent-champions-header">
        <div>
          <span className="activity-dot" />
          Recent winners
        </div>

        <span className="activity-header-tag">Live</span>
      </div>

      <div className="recent-champions-list">
        {loading ? (
          <div className="activity-empty">Loading recent winners...</div>
        ) : visibleChampions.length === 0 ? (
          <div className="activity-empty">
            Recent battle winners will appear here.
          </div>
        ) : (
          visibleChampions.map((champion, index) => (
            <div
              className="recent-champion-row"
              key={`${champion.battle_id}-${champion.winner_name}-${index}`}
            >
              <div className="recent-champion-icon">🏆</div>

              <div className="recent-champion-copy">
                <strong>{champion.winner_name || "A producer"}</strong>
                <span>{getBattleLabel(champion.battle_mode)}</span>
              </div>

              <div className="recent-champion-meta">
                <span
                  className={`recent-champion-mode recent-champion-mode-${
                    champion.battle_mode || "default"
                  }`}
                >
                  {getModeLabel(champion.battle_mode)}
                </span>

                <span className="recent-champion-time">
                  {timeAgo(champion.finished_at)}
                </span>
              </div>
            </div>
          ))
        )}
      </div>

      <a className="recent-champions-link" href="/leaderboard">
        View leaderboard →
      </a>
    </section>
  );
}

// Compact global banner. The default RecentChampions card remains available.
export function LatestWinner() {
  const [winner, setWinner] = useState<Champion | null>(null);

  useEffect(() => {
    let disposed = false;
    let requestId = 0;
    let authRefresh: number | undefined;

    async function refresh() {
      if (disposed || document.visibilityState === "hidden") return;
      const id = ++requestId;
      try {
        const { data, error } = await recentWinnersQuery(1);
        if (disposed || id !== requestId) return;
        if (error) {
          setWinner(null);
          return;
        }
        setWinner((data?.[0] as Champion | undefined) ?? null);
      } catch {
        if (!disposed && id === requestId) setWinner(null);
      }
    }

    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };

    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    const { data: { subscription } } = supabase.auth.onAuthStateChange(() => {
      if (disposed) return;
      // Invalidate older requests and defer work until the auth callback returns.
      requestId += 1;
      if (authRefresh !== undefined) window.clearTimeout(authRefresh);
      authRefresh = window.setTimeout(() => void refresh(), 0);
    });

    return () => {
      disposed = true;
      window.clearInterval(timer);
      if (authRefresh !== undefined) window.clearTimeout(authRefresh);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
      subscription.unsubscribe();
    };
  }, []);

  if (!winner) return null;
  const name = winner.winner_name?.trim() || "A producer";

  return (
    <div className="fl-community-winner" aria-live="polite">
      <svg className="fl-community-trophy" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M8 21h8M12 17v4M7 4h10v6a5 5 0 0 1-10 0V4ZM7 6H3v2a4 4 0 0 0 4 4M17 6h4v2a4 4 0 0 1-4 4" />
      </svg>
      <span className="fl-community-winner-label">Latest winner:</span>
      <strong className="fl-community-winner-name" title={name}>{name}</strong>
    </div>
  );
}
