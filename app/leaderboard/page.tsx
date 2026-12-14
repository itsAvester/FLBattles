"use client";

import {
  useEffect,
  useMemo,
  useState,
} from "react";
import Link from "next/link";
import { LatestWinner } from "../components/RecentChampions";
import { supabase } from "../../lib/supabaseClient";
import { BadgeIcon } from "../../lib/badges";

type LeaderRow = {
  id: string;
  display_name: string | null;
  rating: number | null;
  total_battles: number | null;
  win_rate: number | null;
  wins?: number | null;
  losses?: number | null;
  selected_badge_key: string | null;
  leaderboard_rank?: number;
};

const PAGE_SIZE = 1000;
const MAX_ROWS_TO_LOAD = 10000;

function getRankFromRating(rating: number | null | undefined): string {
  const r = rating ?? 0;

  if (r <= 0) return "Unranked";
  if (r >= 600) return "Ruby";
  if (r >= 400) return "Emerald";
  if (r >= 300) return "Diamond";
  if (r >= 200) return "Platinum";
  if (r >= 100) return "Gold";
  if (r >= 50) return "Silver";
  return "Bronze";
}

function getRankTheme(rank: string) {
  switch (rank) {
    case "Champion":
    case "Top 10":
      return {
        text: "#f6c65b",
        border: "rgba(255, 116, 67, 0.5)",
        background:
          "linear-gradient(110deg, #292014, #17140e)",
      };
    case "Ruby":
      return {
        text: "#fecdd3",
        border: "rgba(244, 63, 94, 0.36)",
        background: "rgba(244, 63, 94, 0.11)",
      };
    case "Emerald":
      return {
        text: "#a7f3d0",
        border: "rgba(16, 185, 129, 0.32)",
        background: "rgba(16, 185, 129, 0.1)",
      };
    case "Diamond":
      return {
        text: "#ddd6fe",
        border: "rgba(139, 92, 246, 0.32)",
        background: "rgba(139, 92, 246, 0.1)",
      };
    case "Platinum":
      return {
        text: "#bae6fd",
        border: "rgba(14, 165, 233, 0.32)",
        background: "rgba(14, 165, 233, 0.1)",
      };
    case "Gold":
      return {
        text: "#fde68a",
        border: "rgba(246, 198, 91, 0.34)",
        background: "rgba(246, 198, 91, 0.1)",
      };
    case "Silver":
      return {
        text: "#d1d5db",
        border: "rgba(209, 213, 219, 0.24)",
        background: "rgba(209, 213, 219, 0.08)",
      };
    case "Bronze":
      return {
        text: "#d6a46a",
        border: "rgba(214, 164, 106, 0.26)",
        background: "rgba(214, 164, 106, 0.09)",
      };
    default:
      return {
        text: "#a1a1aa",
        border: "rgba(161, 161, 170, 0.2)",
        background: "rgba(161, 161, 170, 0.07)",
      };
  }
}

function getDisplayName(player: LeaderRow): string {
  return player.display_name || `Producer ${player.id.slice(0, 6).toUpperCase()}`;
}

function formatRating(rating: number | null) {
  return rating === null ? "Unranked" : Math.round(rating);
}

function formatWinRate(winRate: number | null) {
  return winRate === null ? "—" : `${Number(winRate).toFixed(1)}%`;
}

function addLeaderboardRanks(rows: LeaderRow[]): LeaderRow[] {
  return rows.map((row, index) => ({
    ...row,
    leaderboard_rank: index + 1,
  }));
}

function matchesSearch(player: LeaderRow, term: string) {
  const cleanTerm = term.trim().toLowerCase();

  if (!cleanTerm) return true;

  return getDisplayName(player).toLowerCase().includes(cleanTerm);
}

async function fetchAllTimeRows(): Promise<LeaderRow[]> {
  const allRows: LeaderRow[] = [];

  for (let from = 0; from < MAX_ROWS_TO_LOAD; from += PAGE_SIZE) {
    const to = from + PAGE_SIZE - 1;

    const { data, error } = await supabase
      .from("profiles")
      .select(
        "id, display_name, rating, total_battles, wins, losses, win_rate, selected_badge_key"
      )
      .gt("total_battles", 0)
      .order("rating", { ascending: false })
      .order("total_battles", { ascending: false })
      .range(from, to);

    if (error) {
      throw new Error(error.message || "Unable to load all-time leaderboard.");
    }

    const pageRows = (data ?? []) as LeaderRow[];
    allRows.push(...pageRows);

    if (pageRows.length < PAGE_SIZE) break;
  }

  return addLeaderboardRanks(allRows);
}

const ROWS_PER_PAGE = 20;

function rankLabel(player: LeaderRow) {
  const rank = player.leaderboard_rank ?? Infinity;
  return rank === 1 ? "Champion" : rank <= 10 ? "Top 10" : getRankFromRating(player.rating);
}

function RankPill({ player }: { player: LeaderRow }) {
  const label = rankLabel(player);
  const theme = getRankTheme(label);
  return <span className="fl-lb-rank-pill" style={{ color: theme.text, borderColor: theme.border, background: theme.background }}>{label}</span>;
}

export default function LeaderboardPage() {
  const [rows, setRows] = useState<LeaderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [page, setPage] = useState(1);
  const [linkedProducer, setLinkedProducer] = useState<string | null>(null);
  const [shareStatus, setShareStatus] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    const producer = new URLSearchParams(window.location.search).get("producer");
    setLinkedProducer(producer);
    async function load() {
      try {
        const data = await fetchAllTimeRows();
        if (!active) return;
        setRows(data);
        const index = producer ? data.findIndex((row) => row.id === producer) : -1;
        setPage(index >= 3 ? Math.floor((index - 3) / ROWS_PER_PAGE) + 1 : 1);
      } catch (err) {
        if (!active) return;
        setRows([]);
        setError(err instanceof Error ? err.message : "Unable to load leaderboard.");
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, [reload]);

  useEffect(() => {
    let active = true;
    supabase.auth.getUser().then(({ data }) => {
      if (active) setCurrentUserId(data.user?.id ?? null);
    }).catch(() => { if (active) setCurrentUserId(null); });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (active) setCurrentUserId(session?.user.id ?? null);
    });
    return () => { active = false; subscription.unsubscribe(); };
  }, []);

  const searching = Boolean(searchTerm.trim());
  const filtered = useMemo(() => rows.filter((row) => matchesSearch(row, searchTerm)), [rows, searchTerm]);
  const tableRows = searching ? filtered : rows.slice(3);
  const pageCount = Math.max(1, Math.ceil(tableRows.length / ROWS_PER_PAGE));
  const visiblePage = Math.min(page, pageCount);
  const visibleRows = tableRows.slice((visiblePage - 1) * ROWS_PER_PAGE, visiblePage * ROWS_PER_PAGE);
  const currentUser = rows.find((row) => row.id === currentUserId);
  const podium = rows.slice(0, 3);

  function updateSearch(value: string) {
    setSearchTerm(value);
    setPage(1);
    setLinkedProducer(null);
  }

  async function sharePosition() {
    if (!currentUser) return;
    const url = new URL("/leaderboard", window.location.origin);
    url.searchParams.set("producer", currentUser.id);
    const title = `${getDisplayName(currentUser)} is #${currentUser.leaderboard_rank} on FLBattles`;
    const text = `${title} with ${formatRating(currentUser.rating)} rating. Play a beat battle with me!`;
    try {
      if (navigator.share) {
        try {
          await navigator.share({ title, text, url: url.toString() });
          setShareStatus("Shared");
          return;
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") return;
        }
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(`${text} ${url}`);
      } else {
        const field = document.createElement("textarea");
        field.value = `${text} ${url}`;
        field.style.position = "fixed";
        field.style.opacity = "0";
        document.body.appendChild(field);
        try {
          field.select();
          if (!document.execCommand("copy")) throw new Error("Copy unavailable");
        } finally { field.remove(); }
      }
      setShareStatus("Copied!");
    } catch { setShareStatus("Could not share. Try again."); }
  }

  return (
    <div className="fl-game-home fl-lb-page">
      <section className="fl-lb-shell" aria-label="All-time leaderboard">
        <header className="fl-lb-header">
          <div className="fl-lb-heading">
            <img className="fl-lb-trophy" src="/icons/battle-ranked.png" alt="" width={56} height={56} />
            <div><h1>Leaderboard</h1><p>All-time rankings</p></div>
          </div>
          <Link href="/battles?mode=ranked" className="btn-ranked fl-lb-play">Play ranked <span aria-hidden="true">›</span></Link>
        </header>

        <LatestWinner />

        <div className="fl-lb-toolbar">
          <div className="fl-lb-stats">
            <div><span>Producers</span><strong>{loading ? "—" : rows.length.toLocaleString()}{!loading && rows.length >= MAX_ROWS_TO_LOAD ? "+" : ""}</strong></div>
            <div><span>Your rank</span><strong>{currentUser?.leaderboard_rank ? `#${currentUser.leaderboard_rank}` : "—"}</strong></div>
            <div><span>Your rating</span><strong>{currentUser ? formatRating(currentUser.rating) : "—"}</strong></div>
          </div>
          <div className="fl-lb-search">
            <label htmlFor="fl-lb-search" className="fl-lb-sr">Search producers</label>
            <input id="fl-lb-search" type="search" value={searchTerm} placeholder="Search producers" onChange={(e) => updateSearch(e.target.value)} />
            {currentUser && <button type="button" className="btn-secondary fl-lb-share" onClick={sharePosition}>{shareStatus === "Copied!" || shareStatus === "Shared" ? shareStatus : "Share rank"}</button>}
          </div>
        </div>
        <span className={shareStatus.startsWith("Could not") ? "fl-lb-share-error" : "fl-lb-sr"} role="status">{shareStatus}</span>

        {loading ? <div className="fl-lb-message" role="status"><span className="spinner" /> Loading leaderboard…</div> : error ? (
          <div className="fl-lb-message" role="alert"><p>{error}</p><button className="btn-secondary" onClick={() => setReload((n) => n + 1)}>Try again</button></div>
        ) : (
          <>
            {!searching && podium.length > 0 && <div className="fl-lb-podium" aria-label="Top three producers">
              {podium.map((player) => <Link key={player.id} href={`/players/${player.id}`} className={`fl-lb-card ${player.leaderboard_rank === 1 ? "fl-lb-champion" : ""} ${player.id === currentUserId ? "fl-lb-self" : ""} ${player.id === linkedProducer ? "fl-lb-linked" : ""}`}>
                <div className="fl-lb-card-top"><strong className="fl-lb-place">#{player.leaderboard_rank}</strong><RankPill player={player} /></div>
                <div className="fl-lb-name"><BadgeIcon badgeKey={player.selected_badge_key} size={26} /><strong>{getDisplayName(player)}</strong>{player.id === currentUserId && <span className="fl-lb-you">You</span>}</div>
                <div className="fl-lb-card-stats"><div><span>Rating</span><strong>{formatRating(player.rating)}</strong></div><div><span>Win rate</span><strong>{formatWinRate(player.win_rate)}</strong></div><div><span>Battles</span><strong>{player.total_battles ?? 0}</strong></div></div>
              </Link>)}
            </div>}
            {tableRows.length > 0 ? <section className="fl-lb-board" aria-label="Producer rankings">
              <div className="fl-lb-board-top"><h2>{searching ? "Search results" : "Rankings"}</h2><span>{visibleRows[0]?.leaderboard_rank != null && !searching ? `#${visibleRows[0].leaderboard_rank}–#${visibleRows[visibleRows.length - 1].leaderboard_rank}` : `${filtered.length} found`}</span></div>
              <table className="fl-lb-table">
                <thead><tr><th scope="col">#</th><th scope="col">Producer</th><th scope="col">Rating</th><th scope="col">Win rate</th><th scope="col">Battles</th></tr></thead>
                <tbody>{visibleRows.map((player) => <tr key={player.id} className={`${player.id === currentUserId ? "fl-lb-self" : ""} ${player.id === linkedProducer ? "fl-lb-linked" : ""}`}>
                  <td>{player.leaderboard_rank}</td>
                  <td><Link href={`/players/${player.id}`} className="fl-lb-player"><BadgeIcon badgeKey={player.selected_badge_key} size={24} /><span className="fl-lb-player-copy"><span className="fl-lb-player-name">{getDisplayName(player)} {player.id === currentUserId && <span className="fl-lb-you">You</span>}</span><RankPill player={player} /></span></Link></td>
                  <td>{formatRating(player.rating)}</td><td>{formatWinRate(player.win_rate)}</td><td>{player.total_battles ?? 0}</td>
                </tr>)}</tbody>
              </table>
              {pageCount > 1 && <nav className="fl-lb-pagination" aria-label="Leaderboard pages"><button type="button" className="btn-secondary" disabled={visiblePage <= 1} onClick={() => setPage(visiblePage - 1)}>Previous</button><span aria-live="polite">{visiblePage} / {pageCount}</span><button type="button" className="btn-secondary" disabled={visiblePage >= pageCount} onClick={() => setPage(visiblePage + 1)}>Next</button></nav>}
            </section> : (searching || rows.length === 0) && <div className="fl-lb-message">{searching ? "No matching producers." : "No ranked producers yet."}</div>}
          </>
        )}
      </section>
    </div>
  );
}
