import { getStore } from "@netlify/blobs";
import type { Config } from "@netlify/functions";

// Daily Bread cloud backup.
// Each phone gets a private backup code (like DB-7K3Q-M9XP-4HTW). The app saves a copy of
// its progress here under that code, so it can be restored on a new phone or after the
// browser's data is cleared. Codes are hashed before being used as storage keys.
const CODE_RE = /^DB-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const MAX_BYTES = 4_000_000;

async function keyFor(code: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("daily-bread:" + code));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Accepts the code typed loosely: lower case, spaces, or missing dashes.
const norm = (c: unknown) => {
  const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^DB/, "");
  return s.length === 12 ? `DB-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}` : "";
};

// ---------- Accounts: a name + 4-digit PIN that points to a backup code ----------
// The same name and PIN on any phone finds the same backup, so progress follows the person.
// PINs are never stored, only a salted PBKDF2 hash. Too many wrong PINs locks that name for 15 minutes.
const normName = (n: unknown) => String(n || "").trim().replace(/\s+/g, " ").slice(0, 40);
const nameKey = async (n: string) => "acct-" + (await keyFor("acct:" + n.toLowerCase()));
const hex = (u: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(u), (b) => b.toString(16).padStart(2, "0")).join("");
async function pinHash(pin: string, salt: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 10000 }, k, 256);
  return hex(bits);
}
const ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function newCode() { const r = crypto.getRandomValues(new Uint8Array(12)); let s = ""; r.forEach((b, i) => { s += ABC[b % ABC.length]; if (i === 3 || i === 7) s += "-"; }); return "DB-" + s; }
const LOCK_AFTER = 8, LOCK_MS = 15 * 60 * 1000;

async function account(req: Request) {
  if (req.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const body: any = await req.json().catch(() => null);
  const name = normName(body?.name), pin = String(body?.pin || "");
  if (name.length < 2) return Response.json({ error: "bad_name" }, { status: 400 });
  if (!/^\d{4}$/.test(pin)) return Response.json({ error: "bad_pin" }, { status: 400 });
  const accts = getStore({ name: "daily-bread-accounts", consistency: "strong" });
  const backups = getStore({ name: "daily-bread-backups", consistency: "strong" });
  const key = await nameKey(name);
  const rec: any = await accts.get(key, { type: "json" });
  const backupInfo = async (code: string) => { const b: any = await backups.get(await keyFor(code), { type: "json" }); return b ? b.savedAt || null : null; };

  if (body?.action === "create") {
    if (rec) return Response.json({ error: "taken" }, { status: 409 });
    const code = CODE_RE.test(norm(body?.code)) ? norm(body.code) : newCode();
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    const w: any = await accts.setJSON(key, { v: 1, name, salt, hash: await pinHash(pin, salt), code, created: new Date().toISOString(), fails: 0 }, { onlyIfNew: true });
    if (w && w.modified === false) return Response.json({ error: "taken" }, { status: 409 });
    return Response.json({ ok: true, isNew: true, name, code, savedAt: await backupInfo(code) });
  }

  // sign in
  if (!rec) return Response.json({ error: "not_found" }, { status: 404 });
  const now = Date.now();
  if (rec.lockedUntil && rec.lockedUntil > now) return Response.json({ error: "locked", minutes: Math.ceil((rec.lockedUntil - now) / 60000) }, { status: 429 });
  if ((await pinHash(pin, rec.salt)) !== rec.hash) {
    rec.fails = (rec.fails || 0) + 1;
    if (rec.fails >= LOCK_AFTER) { rec.lockedUntil = now + LOCK_MS; rec.fails = 0; }
    await accts.setJSON(key, rec);
    return Response.json({ error: rec.lockedUntil > now ? "locked" : "wrong_pin", minutes: 15, left: LOCK_AFTER - (rec.fails || 0) }, { status: rec.lockedUntil > now ? 429 : 401 });
  }
  if (rec.fails || rec.lockedUntil) { rec.fails = 0; delete rec.lockedUntil; }
  rec.lastSignIn = new Date().toISOString();
  await accts.setJSON(key, rec);
  return Response.json({ ok: true, isNew: false, name: rec.name, code: rec.code, savedAt: await backupInfo(rec.code) });
}

// ---------- Shared readings: a devotional or lesson someone sends to a friend ----------
// Saved once under a short random id; anyone with the link can read it at /share.html?id=…
const SHARE_ID = /^[a-z0-9]{10}$/;
async function share(req: Request) {
  const store = getStore({ name: "daily-bread-shares", consistency: "strong" });
  if (req.method === "GET") {
    const id = String(new URL(req.url).searchParams.get("id") || "");
    if (!SHARE_ID.test(id)) return Response.json({ error: "bad_id" }, { status: 400 });
    const doc = await store.get(id, { type: "json" });
    if (!doc) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json(doc, { headers: { "cache-control": "public, max-age=300" } });
  }
  if (req.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const raw = await req.text();
  if (raw.length > 60000) return Response.json({ error: "too_big" }, { status: 413 });
  let doc: any; try { doc = JSON.parse(raw); } catch { return Response.json({ error: "bad_json" }, { status: 400 }); }
  if (!doc || typeof doc.title !== "string" || !doc.title.trim()) return Response.json({ error: "bad_doc" }, { status: 400 });
  const r = crypto.getRandomValues(new Uint8Array(10)), abc = "abcdefghijkmnpqrstuvwxyz23456789";
  const id = Array.from(r, (b) => abc[b % abc.length]).join("");
  await store.setJSON(id, { v: 1, ...doc, sharedAt: new Date().toISOString() });
  return Response.json({ ok: true, id });
}

export default async (req: Request) => {
  if (new URL(req.url).pathname.replace(/\/$/, "").endsWith("/api/share")) return share(req);
  if (new URL(req.url).pathname.replace(/\/$/, "").endsWith("/api/account")) return account(req);
  const store = getStore({ name: "daily-bread-backups", consistency: "strong" });

  if (req.method === "GET") {
    const code = norm(new URL(req.url).searchParams.get("code"));
    if (!CODE_RE.test(code)) return Response.json({ error: "bad_code" }, { status: 400 });
    const saved: any = await store.get(await keyFor(code), { type: "json" });
    if (!saved) return Response.json({ error: "not_found" }, { status: 404 });
    if (new URL(req.url).searchParams.get("meta")) return Response.json({ savedAt: saved.savedAt || null }, { headers: { "cache-control": "no-store" } });
    return Response.json(saved, { headers: { "cache-control": "no-store" } });
  }

  if (req.method === "PUT" || req.method === "POST") {
    const raw = await req.text();
    if (raw.length > MAX_BYTES) return Response.json({ error: "too_big" }, { status: 413 });
    let body: any;
    try { body = JSON.parse(raw); } catch { return Response.json({ error: "bad_json" }, { status: 400 }); }
    const code = norm(body?.code);
    if (!CODE_RE.test(code)) return Response.json({ error: "bad_code" }, { status: 400 });
    if (!body?.data || typeof body.data !== "object" || Array.isArray(body.data)) return Response.json({ error: "bad_data" }, { status: 400 });
    const data: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.data)) {
      if (typeof v === "string" && /^(db-|dbx:)/.test(k) && k !== "db-sync-code" && k !== "db-app-code" && k !== "db-account" && k !== "db-sync-dirty") data[k] = v;
    }
    const savedAt = new Date().toISOString();
    await store.setJSON(await keyFor(code), { v: 1, savedAt, data });
    return Response.json({ ok: true, savedAt });
  }

  return Response.json({ error: "method_not_allowed" }, { status: 405 });
};

export const config: Config = {
  path: ["/api/sync", "/api/account", "/api/share"],
  method: ["GET", "PUT", "POST"],
  rateLimit: { action: "rate_limit", aggregateBy: ["ip", "domain"], windowSize: 60, windowLimit: 40 },
};
