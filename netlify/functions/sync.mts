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

export default async (req: Request) => {
  const store = getStore({ name: "daily-bread-backups", consistency: "strong" });

  if (req.method === "GET") {
    const code = norm(new URL(req.url).searchParams.get("code"));
    if (!CODE_RE.test(code)) return Response.json({ error: "bad_code" }, { status: 400 });
    const saved = await store.get(await keyFor(code), { type: "json" });
    if (!saved) return Response.json({ error: "not_found" }, { status: 404 });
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
      if (typeof v === "string" && /^(db-|dbx:)/.test(k) && k !== "db-sync-code" && k !== "db-app-code") data[k] = v;
    }
    const savedAt = new Date().toISOString();
    await store.setJSON(await keyFor(code), { v: 1, savedAt, data });
    return Response.json({ ok: true, savedAt });
  }

  return Response.json({ error: "method_not_allowed" }, { status: 405 });
};

export const config: Config = {
  path: "/api/sync",
  method: ["GET", "PUT", "POST"],
  rateLimit: { action: "rate_limit", aggregateBy: ["ip", "domain"], windowSize: 60, windowLimit: 40 },
};
