// Daily Bread on Cloudflare Workers: serves the same public/ files and runs the same netlify/functions handlers, unchanged.
//   • @netlify/blobs → ./blobs-shim.mjs (D1), web-push → ./webpush-shim.mjs (Web Crypto), Netlify.env → process.env
//   • settings live in D1's config table (copied once from Netlify); real Cloudflare variables/secrets win
//   • scheduled functions run on this Worker's cron
import process from "node:process";
import { initBlobs, getStore } from "./blobs-shim.mjs";
import * as f_admin from "../netlify/functions/admin.mts";
import * as f_ai from "../netlify/functions/ai.mts";
import * as f_bible from "../netlify/functions/bible.mts";
import * as f_sync from "../netlify/functions/sync.mts";
const HTTP = [f_admin, f_ai, f_bible, f_sync];
const SCHEDULED = [];
const EXCLUDE = /^(ANTHROPIC_|OPENAI_|GOOGLE_GEMINI_)/; // Netlify's built-in AI gateway: use your own key on Cloudflare
globalThis.Netlify = globalThis.Netlify || { env: { get: (k) => process.env[k], has: (k) => k in process.env, set: (k, v) => { process.env[k] = v; }, delete: (k) => { delete process.env[k]; }, toObject: () => ({ ...process.env }) } };

function compile(p) {
  const keys = []; let wild = false; let s = p;
  if (s.endsWith("/*")) { wild = true; s = s.slice(0, -2); }
  const re = s.split("/").map((seg) => seg.startsWith(":") ? (keys.push(seg.slice(1)), "([^/]+)") : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/");
  return { re: new RegExp("^" + re + (wild ? "(?:/(.*))?" : "") + "/?$"), keys };
}
const ROUTES = HTTP.flatMap((m) => { const c = m.config || {}; const methods = c.method ? [].concat(c.method).map((x) => x.toUpperCase()) : null;
  return [].concat(c.path || []).map((p) => ({ ...compile(p), methods, h: m.default })); });
function route(req, path) {
  for (const r of ROUTES) { const m = path.match(r.re); if (!m) continue; if (r.methods && !r.methods.includes(req.method) && req.method !== "OPTIONS") continue;
    const params = {}; r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); return { h: r.h, params }; }
  return null;
}
let cfg = { at: 0, keys: [] };
async function setup(env) {
  globalThis.__CHIEF_ENV = env;
  await initBlobs();
  if (Date.now() - cfg.at > 60e3) {
    const r = await env.DB.prepare("SELECT key, value FROM config").all();
    for (const k of cfg.keys) if (!(k in env)) delete process.env[k];
    cfg = { at: Date.now(), keys: [] };
    for (const { key, value } of r.results || []) { if (key in env || key.startsWith("__")) continue; process.env[key] = value; cfg.keys.push(key); }
  }
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") process.env[k] = v;
  if (env.PUBLIC_URL) { if (!process.env.SITE_URL_OVERRIDE) process.env.SITE_URL_OVERRIDE = env.PUBLIC_URL; if (!process.env.URL) process.env.URL = env.PUBLIC_URL; }
}
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && a.length > 0 && [...a].every((c, i) => c === b[i]);
const flag = async (env, k) => { const r = await env.DB.prepare("SELECT value FROM config WHERE key = ?").bind(k).first().catch(() => null); return r ? r.value : null; };
async function importBatch(req, env) {
  const b = await req.json().catch(() => null);
  if (!b || typeof b.token !== "string" || b.token.length < 32) return J({ ok: false, error: "bad request" }, 400);
  const have = await flag(env, "__migrate_token");
  if (have && !same(have, b.token)) return J({ ok: false, error: "already paired with another sender" }, 403);
  const stmts = [];
  if (!have) stmts.push(env.DB.prepare("INSERT INTO config (key, value) VALUES ('__migrate_token', ?)").bind(b.token));
  if (b.env && typeof b.env === "object") for (const [k, v] of Object.entries(b.env)) if (/^[A-Z][A-Z0-9_]{1,60}$/.test(k) && typeof v === "string" && !EXCLUDE.test(k))
    stmts.push(env.DB.prepare("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(k, v));
  if (b.primary === true) stmts.push(env.DB.prepare("INSERT INTO config (key, value) VALUES ('__primary', '1') ON CONFLICT (key) DO UPDATE SET value = '1'"));
  if (stmts.length) await env.DB.batch(stmts);
  let n = 0;
  for (const x of Array.isArray(b.blobs) ? b.blobs : []) {
    if (!x || !x.store || !x.key) continue;
    const value = x.kind === "b64" ? (() => { const bin = atob(x.value); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u.buffer; })() : String(x.value);
    await getStore(String(x.store)).set(String(x.key), value, { metadata: x.meta || {} }); n++;
  }
  cfg.at = 0;
  return J({ ok: true, saved: n, settings: b.env ? Object.keys(b.env).filter((k) => !EXCLUDE.test(k)).length : 0, primary: b.primary === true || undefined });
}
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/.netlify/functions/")) {
      try {
        await setup(env);
        if (url.pathname === "/api/_migrate/import" && req.method === "POST") return await importBatch(req, env);
        if (url.pathname === "/api/_health") return J({ ok: true, where: "cloudflare", app: "Daily Bread", settings: cfg.keys.length, primary: (await flag(env, "__primary")) === "1" });
        const r = route(req, url.pathname);
        if (r) return await r.h(req, { params: r.params, waitUntil: (p) => ctx.waitUntil(p), ip: req.headers.get("cf-connecting-ip") || "", geo: {}, site: { url: process.env.URL || url.origin } });
        return J({ error: "not found" }, 404);
      } catch (e) { console.log("error", String((e && e.stack) || e)); return J({ error: String((e && e.message) || e) }, 500); }
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx) {
    await setup(env);
    if ((await flag(env, "__primary")) !== "1") { console.log("schedule: waiting for the switch from Netlify"); return; }
    for (const m of SCHEDULED) ctx.waitUntil(Promise.resolve().then(() => m.default(new Request("https://cron.internal/", { method: "POST", body: JSON.stringify({ next_run: new Date(event.scheduledTime + 300e3).toISOString() }) }), { waitUntil: (p) => ctx.waitUntil(p), params: {} })).then((r) => console.log("schedule ran", r && r.status)).catch((e) => console.log("schedule failed", String((e && e.message) || e))));
  },
};
