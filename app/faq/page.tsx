"use client";

import { useState } from "react";
import Link from "next/link";
import "../components/v21-support.css";

type FaqItem = { question: string; answer: string };
type FaqSection = { id: string; label: string; title: string; items: FaqItem[] };

const sections: FaqSection[] = [
  {
    id: "custom", label: "Custom battles", title: "Battle with friends",
    items: [
      { question: "How do I host a custom battle?", answer: "Open Battles, choose Create Lobby, select the player limit (2–30), battle length, beat format and voting style. Share the lobby link or ID with friends. The host starts the battle once at least two players have joined." },
      { question: "How do I join a friend's lobby?", answer: "Choose Join Lobby on the home page or Battles page and paste the lobby link or battle ID. Sign in to your account before joining." },
      { question: "What is From scratch?", answer: "Choose From scratch when creating a custom lobby. No shared sample is assigned, so every producer can make a beat using their own sounds. The timer, upload and voting flow stay the same. Only use audio you created or have permission to use." },
      { question: "Can we use a shared sample instead?", answer: "Yes. Choose Random to receive a shared sample from the FLBattles library, or Upload to provide your own authorized audio sample as the host." },
      { question: "How long is a custom battle?", answer: "The host chooses a production timer of 5, 10, 15, 20 or 30 minutes. Export and submit your beat before that timer ends." },
      { question: "How does custom voting work?", answer: "The host chooses Everyone or Host voting. Eligible producers who submitted a beat can vote under Everyone; under Host, only the host can vote if eligible. You cannot vote for your own beat or change a recorded vote." },
    ],
  },
  {
    id: "ranked", label: "Ranked & ratings", title: "Climb the leaderboard",
    items: [
      { question: "How do ranked battles work?", answer: "Choose Ranked on the Battles page to enter matchmaking. Ranked lobbies use a shared random sample, a 15-minute production timer and a voting phase. Complete the battle to compete for rating and leaderboard position." },
      { question: "How does voting work in ranked?", answer: "After production ends, listen to the submitted beats and vote for your favorite eligible submission. You must have submitted your own beat to vote. One vote per player is recorded, and self-voting is not allowed." },
      { question: "What are the rank tiers?", answer: "On the all-time leaderboard, rating tiers are Unranked (0 or below), Bronze (1–49), Silver (50–99), Gold (100–199), Platinum (200–299), Diamond (300–399), Emerald (400–599) and Ruby (600+). The top-ranked producer has the Champion title; positions 2–10 have the Top 10 title." },
      { question: "How are leaderboard positions determined?", answer: "The all-time leaderboard orders producers by rating. You can search for a display name and open a public producer profile. Ranked results can affect your rating, while custom battles do not contribute ranked rating." },
      { question: "What happens if I leave a ranked battle?", answer: "Leaving an active ranked battle can result in a rating penalty. Finish the battle when possible. Rating and penalty rules may change as FLBattles develops." },
    ],
  },
  {
    id: "audio", label: "Audio & submissions", title: "Make and submit your beat",
    items: [
      { question: "Do I need FL Studio?", answer: "No. You can use FL Studio, Ableton, Logic, or any DAW that lets you import audio when needed and export a beat." },
      { question: "What audio formats can I upload?", answer: "MP3 and WAV are recommended. Export a supported audio file within the upload size limit and submit it through the battle lobby before the production deadline." },
      { question: "How do I download the sample?", answer: "In a sample-based battle, the shared sample appears in the lobby once it is assigned. Download it and import it into your DAW. In From scratch battles there is no required sample." },
      { question: "Can I upload someone else's sample?", answer: "Only upload audio you created or have the necessary rights and permission to use. This applies to host-uploaded samples, beats and community sample submissions." },
      { question: "Can I contribute to the sample library?", answer: "Yes. Submit an authorized sample through the community sample submission page. A submitted sample is pending review and is not automatically approved." },
    ],
  },
  {
    id: "account", label: "Account & profile", title: "Your producer identity",
    items: [
      { question: "Is FLBattles free?", answer: "Yes. Create an account for free to host, join and compete in beat battles." },
      { question: "How do I change my display name?", answer: "Sign in, open Profile and edit your account's display name. This name appears in battle results, public profiles and on the leaderboard." },
      { question: "Can I link my music?", answer: "Yes. Add your Spotify, SoundCloud and YouTube links to your producer profile so others can discover your music." },
      { question: "What does my profile track?", answer: "Your profile shows competitive statistics such as rating, battles played, win rate and rank, alongside your achievements and music links." },
      { question: "I forgot my password. What should I do?", answer: "Open Log in, choose Forgot password? and enter your account email. If an account exists, a password reset link will be sent. Follow it to set a new password." },
    ],
  },
  {
    id: "support", label: "Rules & support", title: "Keep battles fair",
    items: [
      { question: "What are the battle rules?", answer: "Play fairly, respect other producers, submit your own authorized audio and follow the Battle Rules and Copyright Policy. Read the full rules under Legal." },
      { question: "How do I report an issue or player?", answer: "Use the Report page to submit a bug report or report inappropriate behavior. Include relevant context so the moderation team can review it." },
      { question: "Will the game change over time?", answer: "Yes. FLBattles is in development, so rating rules, game formats and other features may be updated over time." },
    ],
  },
];

export default function FaqPage() {
  const [category, setCategory] = useState("custom");
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const visible = sections
    .filter((section) => category === "all" || section.id === category)
    .map((section) => ({ ...section, items: section.items.filter((item) => !term || `${section.label} ${item.question} ${item.answer}`.toLowerCase().includes(term)) }))
    .filter((section) => section.items.length > 0);
  const total = visible.reduce((count, section) => count + section.items.length, 0);

  return (
    <section className="fl-game-home fl-v21-page fl-v21-faq" aria-labelledby="fl-faq-title">
      <div className="fl-v21-faq-shell">
        <header className="fl-v21-faq-header">
          <div>
            <p className="fl-v21-kicker"><span aria-hidden="true" /> Help center</p>
            <h1 id="fl-faq-title">Frequently asked questions</h1>
            <p>Everything you need to get into your next battle.</p>
          </div>
          <Link href="/battles" className="btn-primary fl-v21-play">Play now <span aria-hidden="true">→</span></Link>
        </header>
        <div className="fl-v21-faq-grid">
          <aside className="fl-v21-panel fl-v21-categories">
            <h2>Topics</h2>
            <div className="fl-v21-topic-list" role="group" aria-label="FAQ topics">
              {[{ id: "all", label: "All questions", items: sections.flatMap((section) => section.items) }, ...sections].map((section) => (
                <button key={section.id} type="button" aria-pressed={category === section.id} onClick={() => setCategory(section.id)}>
                  <span>{section.label}</span><small>{section.items.length}</small>
                </button>
              ))}
            </div>
          </aside>
          <div className="fl-v21-panel fl-v21-faq-main">
            <div className="fl-v21-search-row">
              <label className="fl-v21-search">
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>
                <input aria-label="Search FAQs" type="search" placeholder="Search questions…" value={query} onChange={(event) => { setQuery(event.target.value); if (event.target.value.trim()) setCategory("all"); }} />
              </label>
              <span role="status" className="fl-v21-count">{total} {total === 1 ? "question" : "questions"}</span>
            </div>
            {visible.length === 0 ? (
              <div className="fl-v21-empty"><h2>No matching questions</h2><p>Try another search or browse all topics.</p><button type="button" className="btn-secondary" onClick={() => { setQuery(""); setCategory("all"); }}>Show all questions</button></div>
            ) : visible.map((section) => (
              <section key={section.id} className="fl-v21-faq-group" aria-labelledby={`faq-${section.id}`}>
                <h2 id={`faq-${section.id}`}>{section.title}</h2>
                <div className="fl-v21-answers">
                  {section.items.map((item) => (
                    <details key={item.question} className="fl-v21-answer">
                      <summary><span>{item.question}</span><span className="fl-v21-plus" aria-hidden="true" /></summary>
                      <p>{item.answer}</p>
                    </details>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
        <div className="fl-v21-panel fl-v21-help">
          <div><h2>Still need help?</h2><p>Report an issue or check the official rules.</p></div>
          <div className="fl-v21-help-actions"><Link className="btn-secondary" href="/legal/battle-rules">Battle rules</Link><Link className="btn-primary" href="/report">Report an issue <span aria-hidden="true">→</span></Link></div>
        </div>
      </div>
    </section>
  );
}
