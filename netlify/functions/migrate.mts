// One-time move to Cloudflare: sends this app's saved data and settings to its Cloudflare Worker, in batches.
// It can only send to this app's own Worker address (below). POST /api/_migrate {cursor:0, primary?:true} → {next, sent, total}
import { getStore } from "@netlify/blobs";
const TARGET = "https://daily-bread.julian-73b.workers.dev";
const STORES = ["daily-bread-ai", "daily-bread-stats", "daily-bread-admin", "daily-bread-backups"];
const SETTINGS = ["APP_CODE", "ADMIN_PIN"];
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
export default async (req: Request) => {
  if (req.method !== "POST") return Response.json({ error: "use POST" }, { status: 405 });
  const b: any = await req.json().catch(() => ({}));
  const mig = getStore({ name: "cf-migrate", consistency: "strong" });
  let tok: any = await mig.get("token", { type: "json" });
  if (!tok?.token) { tok = { token: hex(32), at: new Date().toISOString() }; await mig.setJSON("token", tok); }
  const keys: [string, string][] = [];
  for (const s of STORES) { const { blobs } = await getStore({ name: s, consistency: "strong" }).list(); for (const x of blobs) keys.push([s, x.key]); }
  keys.sort((a, c) => (a[0] + "/" + a[1]).localeCompare(c[0] + "/" + c[1]));
  const cursor = Math.max(0, Number(b.cursor) || 0);
  const batch: any[] = []; let size = 0, i = cursor;
  const dec = new TextDecoder("utf-8", { fatal: true });
  for (; i < keys.length && batch.length < 40 && size < 2_500_000; i++) {
    const [s, key] = keys[i];
    const r: any = await getStore({ name: s, consistency: "strong" }).getWithMetadata(key, { type: "arrayBuffer" });
    if (!r || r.data == null) continue;
    let kind = "text", value = "";
    try { value = dec.decode(r.data); } catch { kind = "b64"; const u = new Uint8Array(r.data); let bin = ""; for (let k = 0; k < u.length; k += 0x8000) bin += String.fromCharCode(...u.subarray(k, k + 0x8000)); value = btoa(bin); }
    batch.push({ store: s, key, kind, value, meta: r.metadata || {} }); size += value.length;
  }
  const env: Record<string, string> = {};
  if (cursor === 0) for (const k of SETTINGS) { const v = Netlify.env.get(k); if (typeof v === "string" && v) env[k] = v; }
  const r = await fetch(TARGET + "/api/_migrate/import", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: tok.token, env: Object.keys(env).length ? env : undefined, blobs: batch, primary: b.primary === true && i >= keys.length ? true : undefined }) });
  const worker = await r.json().catch(() => ({ status: r.status }));
  return Response.json({ next: i < keys.length ? i : null, sent: batch.length, total: keys.length, settingsSent: Object.keys(env), worker }, { status: r.ok ? 200 : 502 });
};
export const config = { path: "/api/_migrate", method: "POST" };
