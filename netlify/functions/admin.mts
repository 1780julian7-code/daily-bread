import { getStore } from "@netlify/blobs";
import type { Config } from "@netlify/functions";

// Daily Bread admin + anonymous usage stats.
// - POST /api/admin {action:"ping", id, name, tabs, open, device}  (any user, records usage)
// - POST /api/admin {action:"claim", pin}   (one-time: sets the admin PIN if none is set yet)
// - POST /api/admin {action:"check"|"stats", pin}  (admin only)
// If the ADMIN_PIN environment variable is set on Netlify, it is used instead of the stored PIN.
const day = (d = new Date()) => new Date(d.getTime() - 6 * 3600e3).toISOString().slice(0, 10); // Central time-ish
async function sha(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("db-admin:" + s));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
}
const cleanId = (v: unknown) => String(v || "").replace(/[^a-z0-9]/gi, "").slice(0, 32);

export default async (req: Request) => {
  if (req.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  let b: any;
  try { b = await req.json(); } catch { return Response.json({ error: "bad_json" }, { status: 400 }); }
  const stats = getStore({ name: "daily-bread-stats", consistency: "strong" });
  const adm = getStore({ name: "daily-bread-admin", consistency: "strong" });

  if (b.action === "ping") {
    const id = cleanId(b.id);
    if (id.length < 8) return Response.json({ error: "bad_id" }, { status: 400 });
    const d = day(), now = new Date().toISOString();
    const tabs: Record<string, number> = {};
    for (const [k, v] of Object.entries(b.tabs || {})) if (/^[a-z]{2,12}$/.test(k) && Number(v) > 0) tabs[k] = Math.min(9999, Math.floor(Number(v)));
    const u: any = (await stats.get("u/" + id, { type: "json" })) || { id, first: now, opens: 0, days: [], tabs: {} };
    u.last = now;
    u.name = String(b.name || "").trim().slice(0, 30);
    if (b.device) u.device = String(b.device).slice(0, 20);
    if (b.prog && typeof b.prog === "object") {
      const pr: Record<string, any> = {};
      for (const [k, v] of Object.entries(b.prog)) {
        if (!/^[a-zA-Z]{1,16}$/.test(k)) continue;
        if (typeof v === "number" && isFinite(v)) pr[k] = Math.max(0, Math.min(1e6, Math.round(v)));
        else if (typeof v === "string") pr[k] = v.slice(0, 60);
      }
      u.prog = pr;
    }
    if (b.open) u.opens = (u.opens || 0) + 1;
    if (!u.days.includes(d)) { u.days.push(d); u.days = u.days.slice(-90); }
    const prevDay: any = (await stats.get(`d/${d}/${id}`, { type: "json" })) || { tabs: {} };
    for (const [k, v] of Object.entries(tabs)) {
      const add = Math.max(0, v - (prevDay.tabs[k] || 0));
      u.tabs[k] = (u.tabs[k] || 0) + add;
    }
    await stats.setJSON("u/" + id, u);
    await stats.setJSON(`d/${d}/${id}`, { tabs: { ...prevDay.tabs, ...tabs }, opens: (prevDay.opens || 0) + (b.open ? 1 : 0), last: now });
    return Response.json({ ok: true });
  }

  const pin = String(b.pin || "").trim();
  const envPin = Netlify.env.get("ADMIN_PIN");
  const stored = (await adm.get("pin")) || "";

  if (b.action === "claim") {
    if (envPin || stored) return Response.json({ error: "already_set" }, { status: 409 });
    if (!/^\d{4,8}$/.test(pin)) return Response.json({ error: "pin_format" }, { status: 400 });
    await adm.set("pin", await sha(pin));
    return Response.json({ ok: true });
  }

  const ok = pin && (envPin ? pin === envPin : stored && (await sha(pin)) === stored);
  if (b.action === "status") return Response.json({ set: !!(envPin || stored) });
  if (!ok) return Response.json({ error: "bad_pin" }, { status: 401 });
  if (b.action === "check") return Response.json({ ok: true });

  if (b.action === "stats") {
    const users: any[] = [];
    const { blobs } = await stats.list({ prefix: "u/" });
    for (const bl of blobs.slice(0, 2000)) { const u = await stats.get(bl.key, { type: "json" }); if (u) users.push(u); }
    const today = day(), days: { d: string; n: number }[] = [];
    for (let i = 13; i >= 0; i--) { const d = day(new Date(Date.now() - i * 864e5)); days.push({ d, n: users.filter((u) => (u.days || []).includes(d)).length }); }
    const wk = new Set(days.slice(-7).map((x) => x.d));
    const tabs: Record<string, number> = {};
    users.forEach((u) => Object.entries(u.tabs || {}).forEach(([k, v]) => (tabs[k] = (tabs[k] || 0) + Number(v))));
    users.sort((a, b) => String(b.last).localeCompare(String(a.last)));
    return Response.json({
      total: users.length,
      today: users.filter((u) => (u.days || []).includes(today)).length,
      week: users.filter((u) => (u.days || []).some((d: string) => wk.has(d))).length,
      newWeek: users.filter((u) => wk.has(day(new Date(u.first)))).length,
      days, tabs,
      users: users.slice(0, 300).map((u) => ({ name: u.name || "", device: u.device || "", first: u.first, last: u.last, opens: u.opens || 0, daysUsed: (u.days || []).length, prog: u.prog || {} })),
    }, { headers: { "cache-control": "no-store" } });
  }
  return Response.json({ error: "bad_action" }, { status: 400 });
};

export const config: Config = {
  path: "/api/admin",
  method: "POST",
  rateLimit: { action: "rate_limit", aggregateBy: ["ip", "domain"], windowSize: 60, windowLimit: 60 },
};
