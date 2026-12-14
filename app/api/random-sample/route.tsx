import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { randomInt } from "node:crypto";
import { createSupabaseAdmin } from "../../../lib/supabaseAdmin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const BUCKET = "battle-samples";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUDIO = /\.(mp3|wav|ogg|flac|m4a|aif|aiff|webm)$/i;
const authOptions = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
type Admin = ReturnType<typeof createSupabaseAdmin>;
type Sample = { filename: string; url: string };
type Gate = { state: "ready" | "needs_sample" | "denied" | "closed"; filename?: string; url?: string };
let cached: { paths: string[]; expires: number } | null = null;
let loading: Promise<string[]> | null = null;

function json(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

// Bound work, share a single in-flight scan per warm instance, and cache paths.
// This is not a distributed rate limit; configure edge limits before deployment.
async function listCatalog(admin: Admin): Promise<string[]> {
  if (cached && cached.expires > Date.now()) return cached.paths;
  if (loading) return loading;
  loading = (async () => {
    const paths: string[] = [];
    const folders: { path: string; depth: number }[] = [{ path: "", depth: 0 }];
    let requests = 0;
    for (let i = 0; i < folders.length; i++) {
      const folder = folders[i];
      for (let offset = 0; ; offset += 500) {
        if (++requests > 100) throw new Error("Catalog exceeds scan limit");
        const { data, error } = await admin.storage.from(BUCKET).list(folder.path, {
          limit: 500, offset, sortBy: { column: "name", order: "asc" },
        });
        if (error || !data) throw new Error("Catalog unavailable");
        for (const file of data) {
          const path = folder.path ? `${folder.path}/${file.name}` : file.name;
          if (!file.id || file.metadata === null) {
            if (folder.depth >= 16 || folders.length >= 1000) throw new Error("Catalog exceeds folder limit");
            folders.push({ path, depth: folder.depth + 1 });
          } else if (AUDIO.test(path)) paths.push(path);
        }
        if (data.length < 500) break;
      }
    }
    if (!paths.length) throw new Error("No samples available");
    cached = { paths, expires: Date.now() + 300_000 };
    return paths;
  })();
  try { return await loading; } finally { loading = null; }
}

async function gate(admin: Admin, battleId: string, userId: string, sample?: Sample): Promise<Gate> {
  const { data, error } = await admin.rpc("flb_v190_sample_gate", {
    p_lobby_id: battleId, p_user_id: userId,
    p_sample_name: sample?.filename ?? null, p_sample_url: sample?.url ?? null,
  });
  if (error || !data || typeof data.state !== "string") throw new Error("Sample authorization unavailable");
  return data as Gate;
}

function result(value: Gate) {
  if (value.state === "ready" && value.filename && value.url) return json({ filename: value.filename, url: value.url });
  if (value.state === "denied") return json({ error: "Battle access denied." }, 403);
  if (value.state === "closed") return json({ error: "Sample assignment is not open for this battle." }, 409);
  return json({ error: "Sample unavailable. Please refresh." }, 503);
}

export async function POST(req: NextRequest) {
  try {
    const token = req.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_.-]{1,8192})$/i)?.[1];
    if (!token) return json({ error: "Sign in required." }, 401);
    const battleId = req.nextUrl.searchParams.get("battleId");
    if (!battleId || !UUID.test(battleId)) return json({ error: "Invalid battle ID." }, 400);
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) throw new Error("Server configuration unavailable");
    const auth = createClient(url, key, { auth: authOptions });
    const { data: { user }, error } = await auth.auth.getUser(token);
    if (error || !user || user.is_anonymous || !UUID.test(user.id)) return json({ error: "Sign in required." }, 401);

    // Only now obtain a privileged client. User ID always comes from verified Auth.
    const admin = createSupabaseAdmin();
    const first = await gate(admin, battleId, user.id);
    if (first.state !== "needs_sample") return result(first);
    const paths = await listCatalog(admin);
    const filename = paths[randomInt(paths.length)];
    const { data: { publicUrl } } = admin.storage.from(BUCKET).getPublicUrl(filename);
    // Re-check eligibility and lock the lobby before assigning. Concurrent requests
    // return the same saved sample, not their independent random selection.
    return result(await gate(admin, battleId, user.id, { filename, url: publicUrl }));
  } catch {
    // Do not expose raw backend errors, tokens, or configuration.
    console.error("Random sample request failed");
    return json({ error: "Sample service temporarily unavailable. Please try again." }, 503);
  }
}
