import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DURATIONS = new Set(["24h", "168h", "720h", "876000h", "none"]);
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: {
  "Cache-Control": "private, no-store, max-age=0", "Pragma": "no-cache", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
} });
const mfaRequired = () => reply({ error: "Verify your registered authenticator and retry.", code: "MFA_REQUIRED" }, 403);
async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return null;
  if (request.headers.get("content-encoding") && request.headers.get("content-encoding") !== "identity") return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, raw = "";
  try {
    while (true) {
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 4096) { await reader.cancel(); return null; }
      raw += decoder.decode(chunk.value, { stream: true });
    }
    raw += decoder.decode();
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; } finally { reader.releaseLock(); }
}
const isBanned = (until?: string | null) => !!until && Date.parse(until) > Date.now();
// Auth's admin response includes this optional server-owned field, even when
// the installed SDK User type does not declare it. Never read user_metadata.
function readBannedUntil(user: object): string | null {
  if (!("banned_until" in user) || user.banned_until == null) return null;
  const value = user.banned_until;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error("Invalid Auth ban timestamp");
  }
  return value;
}

export async function POST(request: Request) {
  if (process.env.FLB_MODERATION_ENABLED !== "true") return reply({ error: "Not found." }, 404);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secret = process.env.SUPABASE_MODERATION_SECRET_KEY;
  const publicKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const entries = (process.env.FLB_MODERATOR_FACTORS ?? "").split(",").map(v => v.trim().toLowerCase().split(":"));
  if (entries.some(pair => pair.length !== 2 || pair.some(v => !UUID.test(v)))) return reply({ error: "Moderation unavailable." }, 503);
  const admins = new Map(entries.map(([id, factor]) => [id, factor]));
  const protectedIds = (process.env.FLB_PROTECTED_IDS ?? "").split(",").map(v => v.trim().toLowerCase()).filter(Boolean);
  if (protectedIds.some(v => !UUID.test(v))) return reply({ error: "Moderation unavailable." }, 503);
  const protectedUsers = new Set([...admins.keys(), ...protectedIds]);
  const origins = (process.env.FLB_MODERATION_ORIGINS ?? "").split(",").map(v => v.trim()).filter(Boolean);
  if (!url || !secret || !publicKey || !admins.size || admins.size !== entries.length || !origins.length) return reply({ error: "Moderation unavailable." }, 503);
  // Never enable this privileged API on the public game origin. Use a dedicated
  // protected admin deployment with its own secret, or localhost for staging.
  if (secret === process.env.SUPABASE_SERVICE_ROLE_KEY || origins.some(origin => {
    try {
      const parsed = new URL(origin);
      return parsed.origin !== origin || ["flbattles.com", "www.flbattles.com"].includes(parsed.hostname.toLowerCase()) || (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname)));
    } catch { return true; }
  })) return reply({ error: "Moderation deployment configuration unavailable." }, 503);
  // Origin is a browser defense, NOT an identity check. Never derive allowed origins from Host.
  if (!origins.includes(request.headers.get("origin") ?? "") || (request.headers.has("sec-fetch-site") && request.headers.get("sec-fetch-site") !== "same-origin")) return reply({ error: "Access denied." }, 403);
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i)?.[1];
  if (!token || token.length > 12000) return reply({ error: "Sign in required." }, 401);
  try {
    const opts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
    // Verify identity using an unprivileged client; only then create the elevated client.
    const verifier = createClient(url, publicKey, opts);
    const { data: verified, error: authError } = await verifier.auth.getUser(token);
    if (authError || !verified.user) return reply({ error: "Sign in required." }, 401);
    const actor = verified.user.id.toLowerCase();
    const factor = admins.get(actor);
    if (!factor || verified.user.is_anonymous) return reply({ error: "Access denied." }, 403);
    const { data: claimData, error: claimError } = await verifier.auth.getClaims(token);
    const claims = claimData?.claims as { sub?: string; role?: string; is_anonymous?: boolean; client_id?: unknown; iss?: string; aud?: string | string[]; exp?: number; session_id?: string; aal?: string; amr?: { method: string; timestamp: number }[] } | undefined;
    if (claimError || !claims || claims.sub !== actor || claims.role !== "authenticated" || claims.is_anonymous !== false || claims.client_id || claims.iss !== `${url.replace(/\/$/, "")}/auth/v1` || !(claims.aud === "authenticated" || (Array.isArray(claims.aud) && claims.aud.includes("authenticated"))) || typeof claims.exp !== "number" || claims.exp <= Date.now() / 1000 || typeof claims.session_id !== "string" || !UUID.test(claims.session_id)) return reply({ error: "Sign in required." }, 401);
    if (claims.aal !== "aal2") return mfaRequired();
    const mfa = Math.max(0, ...(Array.isArray(claims.amr) ? claims.amr.filter(entry => entry.method === "totp" && Number.isSafeInteger(entry.timestamp)).map(entry => entry.timestamp) : []));
    if (!mfa) return mfaRequired();
    const body = await readBody(request);
    if (!body) return reply({ error: "Invalid request." }, 400);
    const fields: Record<string, string[]> = { check: ["op"], search: ["op", "term"], status: ["op", "id"], change: ["op", "id", "duration", "reason"] };
    if (typeof body.op !== "string" || !Object.prototype.hasOwnProperty.call(fields, body.op) || Object.keys(body).some(k => !fields[body.op as string].includes(k))) return reply({ error: "Invalid operation." }, 400);
    const admin = createClient(url, secret, opts);
    const gateArgs = { p_actor: actor, p_session: claims.session_id, p_factor: factor, p_mfa: mfa, p_write: false };
    const { data: gate, error: gateError } = await admin.rpc("flb_mod_gate", gateArgs);
    if (gateError) return reply({ error: "Security verification unavailable." }, 503);
    if (gate === "mfa" || gate === "denied") return mfaRequired();
    if (gate === "limited") return reply({ error: "Too many requests. Try later." }, 429);
    if (gate !== "ok") return reply({ error: "Access denied." }, 403);
    if (body.op === "check") return reply({ ok: true });
    if (body.op === "search") {
      const term = typeof body.term === "string" ? body.term.trim() : "";
      if (term.length < 2 || term.length > 80) return reply({ error: "Enter at least two characters (max 80)." }, 400);
      // Escape LIKE wildcards; use exact UUID lookup when available.
      const q = admin.from("profiles").select("id, display_name");
      const { data, error } = await (UUID.test(term) ? q.eq("id", term) : q.ilike("display_name", `%${term.replace(/[\\%_]/g, "\\$&")}%`)).order("display_name").limit(25);
      if (error) return reply({ error: "Unable to search producers." }, 500);
      return reply({ rows: (data ?? []).map(row => ({ id: row.id, display_name: row.display_name })) });
    }
    const id = typeof body.id === "string" ? body.id.toLowerCase() : "";
    if (!UUID.test(id)) return reply({ error: "Invalid user ID." }, 400);
    if (body.op === "status") {
      const { data, error } = await admin.auth.admin.getUserById(id);
      if (error || !data.user) return reply({ error: "Account not found or unavailable." }, 404);
      const until = readBannedUntil(data.user);
      const { data: history, error: historyError } = await admin.from("flb_moderation_audit").select("id,action,reason,status,created_at").eq("target_user_id", id).order("created_at", { ascending: false }).limit(10);
      return reply({ banned: isBanned(until), until, protected: protectedUsers.has(id), history: history ?? [], historyUnavailable: !!historyError });
    }
    if (body.op !== "change") return reply({ error: "Unknown operation." }, 400);
    if (protectedUsers.has(id)) return reply({ error: "Moderator accounts are protected." }, 403);
    const duration = typeof body.duration === "string" ? body.duration : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!DURATIONS.has(duration) || !reason || reason.length > 500) return reply({ error: "Choose a valid duration and provide a reason (1–500 characters)." }, 400);
    const { data: target, error: targetError } = await admin.auth.admin.getUserById(id);
    if (targetError || !target.user) return reply({ error: "Account not found or unavailable." }, 404);
    // Consume this fresh TOTP proof exactly once, across all server instances.
    const { data: writeGate, error: writeGateError } = await admin.rpc("flb_mod_gate", { ...gateArgs, p_write: true });
    if (writeGateError) return reply({ error: "Security verification unavailable." }, 503);
    if (writeGate === "limited") return reply({ error: "Moderation limit reached. Try later." }, 429);
    if (writeGate !== "ok") return mfaRequired();
    // Fail closed if audit cannot be recorded. Auth and SQL are separate transactions.
    const { data: audit, error: auditError } = await admin.from("flb_moderation_audit").insert({ actor_user_id: actor, target_user_id: id, action: duration, reason }).select("id").single();
    if (auditError || !audit) return reply({ error: "Audit unavailable or another change is pending. No ban change attempted." }, 503);
    const { data: changed, error: changeError } = await admin.auth.admin.updateUserById(id, { ban_duration: duration });
    // Network/remote errors may have occurred AFTER Auth committed; leave pending for reconciliation.
    if (changeError || !changed.user) return reply({ error: "Auth outcome uncertain. Audit remains pending; reconcile before retrying." }, 502);
    // A successful HTTP response alone does not prove the requested state.
    // Leave the audit pending if the returned state is missing or inconsistent.
    let until: string | null;
    try { until = readBannedUntil(changed.user); }
    catch { return reply({ error: "Auth returned an invalid ban state. Audit remains pending; reconcile before retrying." }, 502); }
    if (isBanned(until) !== (duration !== "none")) return reply({ error: "Auth returned an unexpected ban state. Audit remains pending; reconcile before retrying." }, 502);
    const { error: completionError } = await admin.from("flb_moderation_audit").update({ status: "applied", completed_at: new Date().toISOString() }).eq("id", audit.id).eq("status", "pending");
    return reply({ ok: true, banned: isBanned(until), until, warning: completionError ? "Auth accepted the change, but audit completion failed. Check the pending audit record." : null });
  } catch (error) {
    console.error("Moderation request failed", error instanceof Error ? error.name : "Unknown error");
    return reply({ error: "Request failed. Refresh account status before retrying." }, 500);
  }
}
