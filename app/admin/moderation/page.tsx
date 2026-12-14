"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { supabase } from "../../../lib/supabaseClient";
import styles from "./moderation.module.css";

type Producer = { id: string; display_name: string | null };
type Audit = { id: string; action: string; reason: string; status: string; created_at: string };
type Account = { banned: boolean; until: string | null; protected: boolean; history: Audit[]; historyUnavailable: boolean };
const durations = [{ value: "24h", label: "24 hours" }, { value: "168h", label: "7 days" }, { value: "720h", label: "30 days" }, { value: "876000h", label: "100 years (long-term)" }];
class ModerationError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}
async function verifyAuthenticator(code: string) {
  if (!/^\d{6}$/.test(code)) throw new Error("Enter the six-digit authenticator code.");
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error || data.totp.length !== 1) throw new Error("One verified moderator authenticator is required. Contact the site owner for setup.");
  const result = await supabase.auth.mfa.challengeAndVerify({ factorId: data.totp[0].id, code });
  if (result.error) throw new Error("Authenticator verification failed. Try a new code.");
}
const messageOf = (e: unknown) => e instanceof Error ? e.message : "Request failed.";
async function requestModeration<T>(payload: object): Promise<T> {
  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session) throw new Error("Sign in to access moderation.");
  const response = await fetch("/api/admin/moderation", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` }, body: JSON.stringify(payload), cache: "no-store" });
  const result = await response.json();
  if (!response.ok) throw new ModerationError(result.error || "Request failed.", result.code);
  return result as T;
}
export default function ModerationPage() {
  const [access, setAccess] = useState<"loading" | "allowed" | "denied" | "mfa">("loading");
  const [code, setCode] = useState("");
  const [term, setTerm] = useState("");
  const [rows, setRows] = useState<Producer[]>([]);
  const [selected, setSelected] = useState<Producer | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const [duration, setDuration] = useState("168h");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let alive = true;
    requestModeration({ op: "check" }).then(() => { if (alive) setAccess("allowed"); }).catch(e => { if (alive) { setError(messageOf(e)); setAccess(e instanceof ModerationError && e.code === "MFA_REQUIRED" ? "mfa" : "denied"); } });
    return () => { alive = false; };
  }, []);
  function lock() {
    setAccess("mfa"); setRows([]); setSelected(null); setAccount(null); setReason(""); setCode(""); setNotice(""); setSearched(false);
  }
  function handleFailure(e: unknown) {
    if (e instanceof ModerationError && e.code === "MFA_REQUIRED") lock();
    setError(messageOf(e));
  }
  async function unlock(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError("");
    try { await verifyAuthenticator(code); await requestModeration({ op: "check" }); setAccess("allowed"); }
    catch (e) { handleFailure(e); } finally { setCode(""); setBusy(false); }
  }
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT" || event === "USER_UPDATED") {
        setAccess("denied"); setRows([]); setSelected(null); setAccount(null); setReason(""); setCode(""); setNotice("");
      }
    });
    return () => subscription.unsubscribe();
  }, []);
  async function search(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError(""); setNotice(""); setSelected(null); setAccount(null); setRows([]); setSearched(false); setReason(""); setCode("");
    try { const result = await requestModeration<{ rows: Producer[] }>({ op: "search", term }); setRows(result.rows); setSearched(true); }
    catch (e) { handleFailure(e); } finally { setBusy(false); }
  }
  async function select(row: Producer) {
    if (busy) return;
    setBusy(true); setSelected(row); setAccount(null); setError(""); setNotice(""); setReason(""); setCode("");
    try { setAccount(await requestModeration<Account>({ op: "status", id: row.id })); }
    catch (e) { handleFailure(e); } finally { setBusy(false); }
  }
  async function change(action: string) {
    if (!selected || !account || account.protected || busy || !reason.trim() || !/^\d{6}$/.test(code)) return;
    const label = action === "none" ? "Unban" : "Ban";
    if (!window.confirm(`${label} ${selected.display_name || selected.id}?\nUser ID: ${selected.id}\n${action === "none" ? "Restore sign-in access" : durations.find(d => d.value === action)?.label}`)) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await verifyAuthenticator(code);
      const result = await requestModeration<{ banned: boolean; until: string | null; warning?: string }>({ op: "change", id: selected.id, duration: action, reason });
      setNotice(result.warning || (result.banned ? "Account ban updated." : "Account unbanned.")); setReason("");
      setAccount(null);
      setAccount(await requestModeration<Account>({ op: "status", id: selected.id }));
    } catch (e) { handleFailure(e); setAccount(null); } finally { setCode(""); setBusy(false); }
  }
  return <section className={styles.page}>
    <div className={styles.shell}>
      <header className={styles.header}><div><p>Admin only</p><h1>Moderation</h1></div><Link className="btn-secondary" href="/">Back to home</Link></header>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {notice && <p role="status" className={styles.notice}>{notice}</p>}
      {access === "loading" && <p role="status">Checking access…</p>}
      {access === "denied" && <Link href="/login" className="btn-secondary">Sign in</Link>}
      {access === "mfa" && <form className={styles.panel} onSubmit={unlock}><h2>Verify moderator access</h2><p>Use your pre-enrolled authenticator. Enrollment is not available from this page.</p><label>Authenticator code<input type="password" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/[^0-9]/g, ""))} disabled={busy}/></label><button className="btn-primary" disabled={busy || code.length !== 6}>Verify access</button></form>}
      {access === "allowed" && <>
        <button type="button" className="btn-secondary" onClick={lock} disabled={busy}>Lock moderation panel</button>
        <p className={styles.caution}>Account bans block new sign-ins and the protected gameplay writes. Existing battle results and public pages remain visible.</p>
        <div className={styles.grid}>
          <section className={styles.panel}><h2>Find producer</h2>
            <form onSubmit={search} className={styles.search}><input aria-label="Producer name or user ID" placeholder="Name or user ID" value={term} onChange={e => setTerm(e.target.value)} maxLength={80} disabled={busy}/><button className="btn-primary" disabled={busy || term.trim().length < 2}>Search</button></form>
            {searched && rows.length === 0 && <p>No producers found.</p>}
            <div className={styles.results}>{rows.map(row => <button key={row.id} type="button" className={`${styles.result} ${selected?.id === row.id ? styles.selected : ""}`} disabled={busy} onClick={() => void select(row)}><strong>{row.display_name || "Unnamed producer"}</strong><small>{row.id}</small></button>)}</div>
          </section>
          <section className={styles.panel}><h2>Account</h2>
            {!selected ? <p>Select a producer to manage access.</p> : <><h3>{selected.display_name || "Unnamed producer"}</h3><small className={styles.id}>{selected.id}</small>
              {!account ? <button type="button" className="btn-secondary" disabled={busy} onClick={() => void select(selected)}>{busy ? "Loading…" : "Refresh status"}</button> : <>
                <p className={account.banned ? styles.banned : styles.active}>{account.banned ? `Banned until ${new Date(account.until!).toLocaleString()}` : "No active Auth ban"}</p>
                {account.protected ? <p>Protected moderator account.</p> : <><label>Ban duration<select value={duration} onChange={e => setDuration(e.target.value)} disabled={busy}>{durations.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}</select></label>
                  <label>Reason (private)<textarea rows={3} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} disabled={busy} placeholder="Reason for this moderation action"/></label>
                  <label>Fresh authenticator code<input type="password" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/[^0-9]/g, ""))} disabled={busy}/></label>
                  <div className={styles.actions}><button type="button" className={styles.danger} disabled={busy || !reason.trim() || code.length !== 6} onClick={() => void change(duration)}>{busy ? "Working…" : account.banned ? "Update ban" : "Ban account"}</button>{account.banned && <button type="button" className="btn-secondary" disabled={busy || !reason.trim() || code.length !== 6} onClick={() => void change("none")}>Unban</button>}</div></>}
                <div className={styles.history}><h3>Recent actions</h3>{account.historyUnavailable ? <p>Audit history unavailable.</p> : account.history.length === 0 ? <p>No recorded actions.</p> : account.history.map(item => <article key={item.id}><strong>{item.action === "none" ? "Unban" : `Ban · ${durations.find(d => d.value === item.action)?.label ?? item.action}`} · {item.status}</strong><small>{new Date(item.created_at).toLocaleString()}</small><p>{item.reason}</p></article>)}</div>
              </>}
            </>}
          </section>
        </div>
      </>}
    </div>
  </section>;
}
