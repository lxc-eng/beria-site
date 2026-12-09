// Beria site Worker.
// Serves the static site from ./beria, plus one small API:
//   GET /api/status?server=public|beria  ->  { server, ip, address, online, players, maxPlayers, name, checkedAt,
//                          lastSeenOnline, uptime24h, samples24h, history24h }
// (no ?server = Beria Public, as before)
//
// It asks Steam whether the server is listed. With a Steam Web API key
// (secret STEAM_API_KEY) it also gets the player count; without one it can
// still tell online from offline. Live results are cached for 60 seconds so
// visitors never hit Steam directly.
//
// Every 5 minutes a scheduled check saves a sample per server to the HISTORY KV store
// ("history" for Beria Public, "history:beria" for Beria), which powers "last seen online"
// and the 24-hour uptime bar.
//
//   POST /api/suggest  { name, message, website, startedAt, token }  ->  { ok } or { ok: false, error }
// The About page's suggestion box. Mails the suggestion to the admins through
// the EMAIL binding to the SUGGEST_TO secret (a verified address; not in this public repo).
// Anti-spam: same-origin JSON only, size cap, honeypot field, minimum time on
// the form, length/link/repeat checks, Turnstile when TURNSTILE_SECRET is set,
// duplicate check, and per-visitor and daily limits kept in HISTORY under "sg:".

// The servers' public address. Home internet (Bell) changes it now and then, so the Worker finds it
// by itself: every 5 minutes it asks Cloudflare which address the server PC's tunnel (cloudflared)
// connects from, and saves it in HISTORY under "ip". Needs the CF_API_TOKEN secret (an API token
// with Account > Cloudflare Tunnel > Read) plus CF_ACCOUNT_ID and TUNNEL_ID in wrangler.jsonc.
// FALLBACK_IP is only used until the first check has run, or if the token is missing.
const FALLBACK_IP = "142.180.200.210";
const IP_KEY = "ip";
// Both servers run on the same PC. Ports: game port and query port.
const SERVERS = {
  public: { name: "Beria Public", ports: [15640, 15641], historyKey: "history" },
  beria: { name: "Beria", ports: [15636, 15637], historyKey: "history:beria" },
};
const DEFAULT_SERVER = "public";
const ENSHROUDED_APPID = 1203620;
const CACHE_SECONDS = 60;
const KEEP_HOURS = 24;
const BUCKETS = 48; // 30-minute slots in the 24-hour bar

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/status") return status(request, env, ctx);
    if (url.pathname === "/api/game") return game(request, ctx);
    if (url.pathname === "/api/suggest") return suggest(request, env);
    return env.ASSETS.fetch(request);
  },

  // Cron trigger (see wrangler.jsonc): record one sample.
  async scheduled(event, env, ctx) {
    if (!env.HISTORY) return;
    let ip;
    try { ip = await refreshIp(env); } catch (err) { console.error("ip check failed", err && err.message); }
    let all;
    try { all = await lookupAll(env, ip); } catch { return; } // Steam didn't answer; don't record a guess
    const now = event.scheduledTime || Date.now();
    ctx.waitUntil(Promise.all(Object.keys(SERVERS).map((id) => record(env, id, all[id], now))));
  },
};

// ---------- live status ----------

async function status(request, env, ctx) {
  const asked = new URL(request.url).searchParams.get("server");
  const id = SERVERS[asked] ? asked : DEFAULT_SERVER;
  const cache = caches.default;
  const cacheKey = new Request(new URL(`/api/status?server=${id}`, request.url).toString());
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const ip = await currentIp(env);
  let body;
  try {
    body = (await lookupAll(env, ip))[id];
  } catch (err) {
    body = { online: null, error: "Steam didn't answer" };
  }
  body.server = id;
  body.ip = ip;
  body.address = `${ip}:${SERVERS[id].ports[1]}`;
  body.checkedAt = new Date().toISOString();
  try { Object.assign(body, await historySummary(env, id, body)); } catch { /* history is optional */ }

  const res = new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${CACHE_SECONDS}`,
    },
  });
  if (body.online !== null) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

// Both servers at once: one Steam call covers the whole address.
// If the detailed lookup can't find a server, double-check with the simple one
// so a lookup quirk never shows a server as offline when it's up.
async function lookupAll(env, ip) {
  ip = ip || (await currentIp(env));
  let keyed = null;
  if (env.STEAM_API_KEY) {
    try { keyed = await listWithKey(env.STEAM_API_KEY, ip); } catch { keyed = null; }
  }
  let simple = null;
  const out = {};
  for (const [id, srv] of Object.entries(SERVERS)) {
    const s = keyed ? pickServer(keyed, srv.ports) : null;
    if (s) {
      out[id] = {
        online: true,
        // Steam leaves out zero values, so a missing count means nobody is on
        players: s.players ?? 0,
        maxPlayers: s.max_players ?? null,
        name: s.name ?? null,
      };
      continue;
    }
    if (!simple) simple = await listWithoutKey(ip); // throws if Steam doesn't answer
    out[id] = { online: Boolean(pickServer(simple, srv.ports)), players: null, maxPlayers: null };
  }
  return out;
}

function portOf(addr) {
  const p = Number(String(addr || "").split(":")[1]);
  return Number.isFinite(p) ? p : null;
}

function pickServer(servers, ports) {
  if (!Array.isArray(servers) || servers.length === 0) return null;
  return servers.find((s) => ports.includes(s.gameport) || ports.includes(portOf(s.addr))) || null;
}

// Full details: name and player count. Needs a Steam Web API key.
// Steam only lists the servers when the filter includes Enshrouded's app ID.
async function listWithKey(key, ip) {
  const api = new URL("https://api.steampowered.com/IGameServersService/GetServerList/v1/");
  api.searchParams.set("key", key);
  api.searchParams.set("filter", `\\appid\\${ENSHROUDED_APPID}\\gameaddr\\${ip}`);
  api.searchParams.set("limit", "20");
  const r = await fetch(api, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Steam ${r.status}`);
  const data = await r.json();
  return data?.response?.servers || [];
}

// Online/offline only. Works with no key.
async function listWithoutKey(ip) {
  const api = new URL("https://api.steampowered.com/ISteamApps/GetServersAtAddress/v1/");
  api.searchParams.set("addr", ip);
  api.searchParams.set("format", "json");
  const r = await fetch(api, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Steam ${r.status}`);
  const data = await r.json();
  if (!data?.response?.success) throw new Error("Steam lookup failed");
  return data.response.servers || [];
}

// ---------- public IP ----------
// Saved as { ip, since, checkedAt, previous } under IP_KEY.

async function currentIp(env) {
  try {
    const saved = env.HISTORY && (await env.HISTORY.get(IP_KEY, "json"));
    if (saved && saved.ip) return saved.ip;
  } catch { /* fall back */ }
  return FALLBACK_IP;
}

// Ask Cloudflare where the tunnel on the server PC connects from. The tunnel keeps a few connections
// open; take the IPv4 address most of them use. If the PC is off (no connections), keep the last one.
async function refreshIp(env) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !env.TUNNEL_ID) return currentIp(env);
  const r = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${env.TUNNEL_ID}/connections`,
    { headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, accept: "application/json" } },
  );
  if (!r.ok) throw new Error(`Cloudflare API ${r.status}`);
  const data = await r.json();
  const counts = {};
  for (const client of data?.result || []) {
    for (const c of client.conns || []) {
      if (c.origin_ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(c.origin_ip)) counts[c.origin_ip] = (counts[c.origin_ip] || 0) + 1;
    }
  }
  const found = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  const saved = (await env.HISTORY.get(IP_KEY, "json")) || null;
  const now = new Date().toISOString();
  if (!found) return saved?.ip || FALLBACK_IP;
  const changed = !saved || saved.ip !== found;
  if (changed) console.log("public IP changed", saved?.ip || "(none)", "->", found);
  const rec = changed ? { ip: found, since: now, checkedAt: now, previous: saved?.ip || null } : { ...saved };
  let write = changed;

  // Keep the hostname (PLAY_HOST, e.g. play.shroudberry.com) pointing at the current IP.
  // Retried every 5 minutes until it works; the token needs Zone > DNS > Edit for this.
  if (env.ZONE_ID && env.PLAY_HOST && rec.dnsIp !== found) {
    try {
      await updateDns(env, found);
      console.log("DNS updated", env.PLAY_HOST, "->", found);
      rec.dnsIp = found; rec.dnsError = null; write = true;
    } catch (err) {
      const msg = String((err && err.message) || err).slice(0, 200);
      console.error("DNS update failed", msg);
      if (rec.dnsError !== msg) { rec.dnsError = msg; write = true; }
    }
  }

  // Otherwise note the check about once an hour (KV writes are limited, so not every 5 minutes)
  if (!write && Date.now() - Date.parse(saved.checkedAt || 0) > 3600e3) write = true;
  if (write) { rec.checkedAt = now; await env.HISTORY.put(IP_KEY, JSON.stringify(rec)); }
  return found;
}

// Point the PLAY_HOST A record at ip (creates it if missing). DNS only, never proxied:
// game traffic can't go through Cloudflare's proxy.
async function updateDns(env, ip) {
  const base = `https://api.cloudflare.com/client/v4/zones/${env.ZONE_ID}/dns_records`;
  const headers = { authorization: `Bearer ${env.CF_API_TOKEN}`, "content-type": "application/json" };
  const q = await fetch(`${base}?type=A&name=${encodeURIComponent(env.PLAY_HOST)}`, { headers });
  if (!q.ok) throw new Error(`DNS lookup ${q.status}`);
  const rec = (await q.json())?.result?.[0];
  if (rec && rec.content === ip) return;
  const body = JSON.stringify({ type: "A", name: env.PLAY_HOST, content: ip, ttl: 60, proxied: false });
  const r = rec
    ? await fetch(`${base}/${rec.id}`, { method: "PATCH", headers, body })
    : await fetch(base, { method: "POST", headers, body });
  if (!r.ok) throw new Error(`DNS update ${r.status}`);
}

// ---------- history ----------
// One KV value per server: { samples: [[timeMs, 1|0, players|null], ...], lastOnline: ISO string }

async function readHistory(env, id) {
  if (!env.HISTORY) return null;
  return (await env.HISTORY.get(SERVERS[id].historyKey, "json")) || { samples: [], lastOnline: null };
}

async function record(env, id, live, now) {
  const h = await readHistory(env, id);
  const cutoff = now - KEEP_HOURS * 3600e3;
  h.samples = h.samples.filter((s) => s[0] >= cutoff);
  h.samples.push([now, live.online ? 1 : 0, live.players ?? null]);
  if (live.online) h.lastOnline = new Date(now).toISOString();
  await env.HISTORY.put(SERVERS[id].historyKey, JSON.stringify(h));
}

async function historySummary(env, id, live) {
  const h = await readHistory(env, id);
  if (!h) return {};
  const now = Date.now();
  const start = now - KEEP_HOURS * 3600e3;
  const size = (KEEP_HOURS * 3600e3) / BUCKETS;
  const up = new Array(BUCKETS).fill(0);
  const seen = new Array(BUCKETS).fill(0);
  let online = 0, total = 0;
  for (const [t, on] of h.samples) {
    if (t < start) continue;
    const i = Math.min(BUCKETS - 1, Math.floor((t - start) / size));
    seen[i]++; up[i] += on; total++; online += on;
  }
  // Each slot: 1 = up the whole time, 0 = down, 0.5 = some of each, null = no data yet
  const history24h = seen.map((n, i) => (n === 0 ? null : up[i] === n ? 1 : up[i] === 0 ? 0 : 0.5));
  return {
    lastSeenOnline: live.online ? new Date(now).toISOString() : h.lastOnline,
    uptime24h: total ? Math.round((online / total) * 1000) / 10 : null,
    samples24h: total,
    history24h,
  };
}

// ---------- Enshrouded news and global player count (no key needed) ----------
//   GET /api/game  ->  { playingNow, news: [{ title, url, date }],
//                        builds: { game: {id, updated}, server: {id, updated} } }
// Cached for 30 minutes: this changes slowly.

const GAME_CACHE_SECONDS = 1800;
const DEDICATED_SERVER_APPID = 2278520;

// Latest public build numbers. Steam only gives these to publishers, so this
// uses steamcmd.net, an unofficial mirror of Steam's app info. It shows the
// newest build available, not necessarily the one Beria is running.
async function latestBuild(appid) {
  const r = await fetch(`https://api.steamcmd.net/v1/info/${appid}`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`steamcmd.net ${r.status}`);
  const data = await r.json();
  const pub = data?.data?.[appid]?.depots?.branches?.public;
  if (!pub?.buildid) throw new Error("no build id");
  return { id: String(pub.buildid), updated: pub.timeupdated ? new Date(Number(pub.timeupdated) * 1000).toISOString() : null };
}

async function game(request, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/game", request.url).toString());
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const [playingNow, news, game, server] = await Promise.all([
    playerCount().catch(() => null),
    officialNews().catch(() => null),
    latestBuild(ENSHROUDED_APPID).catch(() => null),
    latestBuild(DEDICATED_SERVER_APPID).catch(() => null),
  ]);
  const body = { playingNow, news, builds: { game, server }, checkedAt: new Date().toISOString() };
  const res = new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${GAME_CACHE_SECONDS}`,
    },
  });
  // Only keep a complete answer; retry sooner if Steam didn't answer
  if (playingNow !== null && news !== null) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

async function playerCount() {
  const api = new URL("https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/");
  api.searchParams.set("appid", String(ENSHROUDED_APPID));
  const r = await fetch(api, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Steam ${r.status}`);
  const data = await r.json();
  if (data?.response?.result !== 1) throw new Error("no count");
  return data.response.player_count;
}

// Keen Games' official announcements (patch notes, updates) from Steam
async function officialNews() {
  const api = new URL("https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/");
  api.searchParams.set("appid", String(ENSHROUDED_APPID));
  api.searchParams.set("count", "5");
  api.searchParams.set("maxlength", "1");
  api.searchParams.set("feeds", "steam_community_announcements");
  api.searchParams.set("format", "json");
  const r = await fetch(api, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Steam ${r.status}`);
  const data = await r.json();
  return (data?.appnews?.newsitems || []).slice(0, 5).map((n) => ({
    title: n.title,
    // Link to the normal Steam news page rather than Steam's image-server address
    url: n.gid ? `https://store.steampowered.com/news/app/${ENSHROUDED_APPID}/view/${n.gid}` : n.url,
    date: new Date(n.date * 1000).toISOString(),
  }));
}

// ---------- suggestion box ----------

const SUGGEST_FROM = { email: "suggestions@shroudberry.com", name: "Beria suggestion box" };
const SG = {
  minChars: 10, maxChars: 1000, maxName: 40, maxLinks: 1,
  minSeconds: 4,          // a person needs a few seconds to write something
  perVisitor10Min: 3,     // per IP address
  perVisitorDay: 10,
  perDay: 100,            // all visitors together: protects the inbox and the email quota
};

function sgReply(ok, error, status) {
  return new Response(JSON.stringify(ok ? { ok: true } : { ok: false, error }), {
    status: status || (ok ? 200 : 400),
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function bump(env, key, ttl) {
  const n = Number((await env.HISTORY.get(key)) || 0) + 1;
  await env.HISTORY.put(key, String(n), { expirationTtl: ttl });
  return n;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

async function suggest(request, env) {
  if (request.method !== "POST") return sgReply(false, "Use the form on the About page.", 405);
  const here = new URL(request.url).host;
  const origin = request.headers.get("origin");
  try { if (!origin || new URL(origin).host !== here) return sgReply(false, "Send it from the Beria website.", 403); }
  catch { return sgReply(false, "Send it from the Beria website.", 403); }
  if (!(request.headers.get("content-type") || "").includes("application/json")) return sgReply(false, "Bad request.", 415);
  const raw = await request.text();
  if (raw.length > 8000) return sgReply(false, "That's too long.", 413);
  let b;
  try { b = JSON.parse(raw); } catch { return sgReply(false, "Bad request."); }
  if (!b || typeof b !== "object") return sgReply(false, "Bad request.");

  // Honeypot: people never see this field. Pretend it worked so the bot moves on.
  if (b.website) return sgReply(true);

  const message = String(b.message || "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  const name = String(b.name || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, SG.maxName);
  const started = Number(b.startedAt);
  const age = Date.now() - started;
  if (!Number.isFinite(started) || age < SG.minSeconds * 1000) return sgReply(false, "That was quick! Take a few seconds and send it again.");
  if (message.length < SG.minChars) return sgReply(false, `Write a little more (at least ${SG.minChars} characters).`);
  if (message.length > SG.maxChars) return sgReply(false, `Keep it under ${SG.maxChars} characters.`);
  if ((message.match(/https?:\/\/|www\.|\.(?:com|net|ru|xyz|top|io)\b/gi) || []).length > SG.maxLinks)
    return sgReply(false, "Too many links. Describe your idea instead.");
  if (/(.)\1{14,}/.test(message) || new Set(message.toLowerCase().replace(/\s/g, "")).size < 5)
    return sgReply(false, "That doesn't look like a suggestion.");

  // Turnstile (Cloudflare's bot check), once a widget's secret is set.
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (env.TURNSTILE_SECRET) {
    const form = new FormData();
    form.append("secret", env.TURNSTILE_SECRET);
    form.append("response", String(b.token || ""));
    form.append("remoteip", ip);
    let v = null;
    try { v = await (await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form })).json(); } catch {}
    if (!v || !v.success) return sgReply(false, "Couldn't confirm you're not a bot. Reload the page and try again.", 403);
  }

  if (!env.EMAIL || !env.SUGGEST_TO) return sgReply(false, "The suggestion box isn't switched on yet. Check back soon.", 503);
  if (!env.HISTORY) return sgReply(false, "The suggestion box isn't available right now.", 503);

  // Limits. The visitor key is a hash, so no IP address is stored.
  const day = new Date().toISOString().slice(0, 10);
  const slot = Math.floor(Date.now() / 600000);
  const who = await sha256(ip + "|beria-suggest");
  const dup = "sg:dup:" + (await sha256(message.toLowerCase().replace(/\s+/g, " ")));
  const k10 = `sg:v10:${who}:${slot}`, kDay = `sg:vd:${who}:${day}`, kAll = `sg:all:${day}`;
  const [n10, nDay, nAll, seen] = await Promise.all([k10, kDay, kAll, dup].map((k) => env.HISTORY.get(k)));
  if (seen) return sgReply(false, "That suggestion was already sent. Thanks!", 409);
  if (Number(n10 || 0) >= SG.perVisitor10Min) return sgReply(false, "You've sent a few already. Try again in a little while.", 429);
  if (Number(nDay || 0) >= SG.perVisitorDay) return sgReply(false, "That's the limit for today. Thanks for all the ideas!", 429);
  if (Number(nAll || 0) >= SG.perDay) return sgReply(false, "The suggestion box is full for today. Try again tomorrow.", 429);

  const country = request.cf && request.cf.country ? request.cf.country : "?";
  const when = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const from = name || "Anonymous";
  try {
    await env.EMAIL.send({
      from: SUGGEST_FROM,
      to: env.SUGGEST_TO,
      subject: `Beria suggestion from ${from}`.slice(0, 120),
      text: `${message}\n\n-- \nFrom: ${from}\nSent: ${when} (country: ${country})\nVia the suggestion box on beria.shroudberry.com`,
      html: `<p style="white-space:pre-wrap;font:15px/1.5 sans-serif">${escapeHtml(message)}</p>` +
        `<hr><p style="color:#666;font:13px sans-serif">From: <b>${escapeHtml(from)}</b><br>Sent: ${when} (country: ${escapeHtml(country)})<br>Via the suggestion box on beria.shroudberry.com</p>`,
    });
  } catch (err) {
    console.error("suggestion not sent", err && err.code, err && err.message);
    if (err && (err.code === "E_RATE_LIMIT_EXCEEDED" || err.code === "E_DAILY_LIMIT_EXCEEDED"))
      return sgReply(false, "The suggestion box is busy. Try again later.", 429);
    return sgReply(false, "Couldn't send that right now. Try again later.", 502);
  }
  await Promise.all([bump(env, k10, 900), bump(env, kDay, 90000), bump(env, kAll, 90000),
    env.HISTORY.put(dup, "1", { expirationTtl: 86400 })]);
  return sgReply(true);
}
