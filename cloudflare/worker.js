// iFinWell bank link: a small Cloudflare Worker that talks to Plaid.
//
// - Plaid keys live only in this Worker's encrypted secrets, never in the
//   app, the phone or this repo.
// - Every /api call must come through Cloudflare Access (email sign-in);
//   the Worker checks the Access sign-in token itself and only lets the
//   one allowed email in. If sign-in isn't set up, it refuses (fails closed).
// - The Worker stores nothing. Each bank's Plaid access token is encrypted
//   with TOKEN_KEY before it goes to the app; the app only holds that
//   sealed blob, which is useless without this Worker.
// - Read-only: only Plaid Transactions is requested. No money can move.
//
// Secrets (Worker > Settings > Variables and Secrets, type "Secret"):
//   PLAID_CLIENT_ID, PLAID_SECRET, TOKEN_KEY, ALLOWED_EMAIL,
//   ACCESS_TEAM_DOMAIN (e.g. https://yourteam.cloudflareaccess.com), ACCESS_AUD
// Plain variable (wrangler.toml): PLAID_ENV = "sandbox" | "production"

const MAX_BODY = 64 * 1024;
const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

// Light per-instance limit so a stuck page or a stolen session can't hammer Plaid.
const hits = new Map();
function tooMany(key, limit = 60, windowMs = 60e3) {
  const now = Date.now(), list = (hits.get(key) || []).filter(t => now - t < windowMs);
  list.push(now); hits.set(key, list);
  if (hits.size > 1000) hits.clear();
  return list.length > limit;
}

const PLAID_HOSTS = { sandbox: "https://sandbox.plaid.com", production: "https://production.plaid.com" };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") return Response.redirect(url.origin + "/dev/", 302);
    if (!url.pathname.startsWith("/api/")) return withHeaders(await env.ASSETS.fetch(request));
    try {
      if (url.pathname === "/api/health") return json({ ok: true, env: plaidEnv(env), ready: !!(env.PLAID_CLIENT_ID && env.PLAID_SECRET && env.TOKEN_KEY) });
      const who = await checkAccess(request, env);
      if (!who.ok) return json({ error: who.error }, who.status);
      if (request.method !== "POST") return json({ error: "POST only" }, 405);
      if (tooMany(who.email) || (url.pathname === "/api/sync" && tooMany(who.email + "|sync", 6))) return json({ error: "Too many requests, try again in a minute" }, 429);
      // only the app's own page may call these (blocks cross-site form posts)
      const origin = request.headers.get("Origin");
      if ((origin && origin !== url.origin) || !(request.headers.get("Content-Type") || "").startsWith("application/json")) return json({ error: "Not allowed" }, 403);
      if (!(env.PLAID_CLIENT_ID && env.PLAID_SECRET && env.TOKEN_KEY)) return json({ error: "Plaid keys are not set on the server yet" }, 503);
      // small JSON bodies only
      if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY) return json({ error: "Request too large" }, 413);
      const text = await request.text();
      if (text.length > MAX_BODY) return json({ error: "Request too large" }, 413);
      let body; try { body = text ? JSON.parse(text) : {}; } catch (e) { return json({ error: "Bad request" }, 400); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Bad request" }, 400);
      switch (url.pathname) {
        case "/api/link-token": return json(await linkToken(env, who.email, body));
        case "/api/exchange": return json(await exchange(env, body));
        case "/api/sync": return json(await sync(env, body));
        case "/api/remove": return json(await removeItem(env, body));
        default: return json({ error: "not found" }, 404);
      }
    } catch (err) {
      // never echo secrets; Plaid error codes are safe to show
      return json({ error: err.publicMessage || "Server error" }, err.status || 500);
    }
  }
};

// ---------- Plaid calls ----------
function plaidEnv(env) { return env.PLAID_ENV === "production" ? "production" : "sandbox"; }

async function plaid(env, path, payload) {
  const res = await fetch(PLAID_HOSTS[plaidEnv(env)] + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: env.PLAID_CLIENT_ID, secret: env.PLAID_SECRET, ...payload })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error("plaid");
    e.status = 502;
    e.publicMessage = "Bank service: " + (data.error_code || res.status) + (data.display_message ? " - " + data.display_message : "");
    e.plaidCode = data.error_code;
    throw e;
  }
  return data;
}

async function linkToken(env, email, body) {
  const userId = await sha256Hex("ifinwell:" + email);
  const req = {
    client_name: "iFinWell",
    user: { client_user_id: userId },
    country_codes: ["US"],
    language: "en"
  };
  if (body && typeof body.sealed === "string") {
    // "update mode": he signs in to the same bank again to fix a broken link
    req.access_token = (await openItem(env, body)).access_token;
  } else {
    req.products = ["transactions"];
    req.transactions = { days_requested: 730 }; // longest history Plaid allows (2 years)
  }
  const r = await plaid(env, "/link/token/create", req);
  return { link_token: r.link_token, env: plaidEnv(env) };
}

async function exchange(env, body) {
  if (typeof body.public_token !== "string" || body.public_token.length > 200) throw bad("public_token missing");
  const r = await plaid(env, "/item/public_token/exchange", { public_token: body.public_token });
  const acc = await plaid(env, "/accounts/get", { access_token: r.access_token });
  const accounts = (acc.accounts || []).map(slimAccount);
  const inst = body.institution && typeof body.institution.name === "string" ? body.institution.name.slice(0, 80) : "Bank";
  return { item_id: r.item_id, institution: inst, accounts, sealed: await seal(env, r.access_token + "|" + r.item_id) };
}

async function openItem(env, it) {
  if (!it || typeof it.sealed !== "string" || it.sealed.length > 2000) throw bad("bank link missing");
  if (it.item_id != null && !(typeof it.item_id === "string" && ITEM_ID_RE.test(it.item_id))) throw bad("bank link damaged");
  const plain = await unseal(env, it.sealed);
  const cut = plain.lastIndexOf("|");
  const out = { access_token: plain.slice(0, cut), item_id: plain.slice(cut + 1) };
  // the sealed token must belong to the bank the app says it is
  if (it.item_id && it.item_id !== out.item_id) throw bad("bank link damaged");
  return out;
}

// Pull new transactions for each connected bank since its last cursor.
async function sync(env, body) {
  const items = Array.isArray(body.items) ? body.items.slice(0, 20) : [];
  const out = [];
  for (const it of items) {
    try {
      const { access_token, item_id } = await openItem(env, it);
      let cursor = typeof it.cursor === "string" && it.cursor && it.cursor.length <= 4096 ? it.cursor : undefined;
      const added = [], modified = [], removed = [];
      for (let page = 0; page < 20; page++) {
        const r = await plaid(env, "/transactions/sync", { access_token, cursor, count: 250 });
        added.push(...r.added.map(slim)); modified.push(...r.modified.map(slim)); removed.push(...r.removed.map(x => x.transaction_id));
        cursor = r.next_cursor;
        if (!r.has_more) break;
      }
      // Balances from /accounts/get, which Plaid refreshes along with
      // transactions at no extra cost (not the paid live-balance call).
      let accounts;
      try { accounts = ((await plaid(env, "/accounts/get", { access_token })).accounts || []).map(slimAccount); } catch (e) { accounts = undefined; }
      out.push({ item_id, cursor: cursor || "", added, modified, removed, accounts });
    } catch (err) {
      out.push({ item_id: it && typeof it.item_id === "string" && ITEM_ID_RE.test(it.item_id) ? it.item_id : "", error: err.publicMessage || "Could not read this bank", code: err.plaidCode || "" });
    }
  }
  return { results: out };
}

function slimAccount(a) {
  const b = a.balances || {};
  const num = v => (typeof v === "number" && isFinite(v) ? v : null);
  return { id: a.account_id, name: a.name, mask: a.mask || "", type: a.type, subtype: a.subtype || "",
    current: num(b.current), available: num(b.available), currency: b.iso_currency_code || b.unofficial_currency_code || "USD" };
}

function slim(t) {
  const pfc = t.personal_finance_category || {};
  return {
    id: t.transaction_id, account_id: t.account_id, date: t.date, amount: t.amount,
    currency: t.iso_currency_code || t.unofficial_currency_code || "USD",
    name: t.merchant_name || t.name || "", raw: t.name || "", pending: !!t.pending,
    cat1: pfc.primary || "", cat2: pfc.detailed || ""
  };
}

async function removeItem(env, body) {
  const { access_token } = await openItem(env, body);
  await plaid(env, "/item/remove", { access_token });
  return { removed: true };
}

// ---------- Sealing the Plaid access token (AES-GCM) ----------
async function aesKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.TOKEN_KEY));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), new TextEncoder().encode(text)));
  return "v1." + b64u(iv) + "." + b64u(ct);
}
async function unseal(env, blob) {
  const [v, iv, ct] = blob.split(".");
  if (v !== "v1" || !iv || !ct) throw bad("bank link damaged");
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(iv) }, await aesKey(env), unb64u(ct));
    return new TextDecoder().decode(pt);
  } catch (e) { throw bad("bank link no longer valid; connect this bank again"); }
}

// ---------- Cloudflare Access sign-in check ----------
let certCache = { at: 0, keys: [] };
async function checkAccess(request, env) {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !env.ALLOWED_EMAIL) return { ok: false, status: 503, error: "Sign-in is not set up on the server yet" };
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!jwt) return { ok: false, status: 401, error: "Please sign in" };
  try {
    const [h, p, s] = jwt.split(".");
    const header = JSON.parse(new TextDecoder().decode(unb64u(h)));
    const claims = JSON.parse(new TextDecoder().decode(unb64u(p)));
    if (header.alg !== "RS256") throw 0;
    const team = env.ACCESS_TEAM_DOMAIN.replace(/\/+$/, "");
    let jwk = (await accessKeys(team)).find(k => k.kid === header.kid);
    if (!jwk) jwk = (await accessKeys(team, true)).find(k => k.kid === header.kid); // key was rotated
    if (!jwk) throw 0;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, unb64u(s), new TextEncoder().encode(h + "." + p));
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const now = Date.now() / 1000;
    if (claims.type && claims.type !== "app") throw 0;
    if (!valid || !aud.includes(env.ACCESS_AUD) || claims.iss !== team || !(claims.exp > now) || (claims.nbf && claims.nbf > now + 60)) throw 0;
    const email = String(claims.email || "").toLowerCase();
    if (email !== String(env.ALLOWED_EMAIL).trim().toLowerCase()) return { ok: false, status: 403, error: "This account isn't allowed" };
    return { ok: true, email };
  } catch (e) {
    return { ok: false, status: 401, error: "Please sign in again" };
  }
}
async function accessKeys(team, force) {
  if (!force && Date.now() - certCache.at < 3600e3 && certCache.keys.length) return certCache.keys;
  if (force && Date.now() - certCache.at < 60e3) return certCache.keys; // at most one forced refresh a minute
  const r = await fetch(team + "/cdn-cgi/access/certs");
  const d = await r.json();
  certCache = { at: Date.now(), keys: d.keys || [] };
  return certCache.keys;
}

// ---------- helpers ----------
// What the page may load: its own files, Plaid Link, Google Fonts, and the
// only outside services it talks to (GitHub sync, exchange rates, Plaid).
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.plaid.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self' https://api.github.com https://api.frankfurter.dev https://*.plaid.com",
  "frame-src https://cdn.plaid.com https://*.plaid.com",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'"
].join("; ");
function bad(msg) { const e = new Error(msg); e.status = 400; e.publicMessage = msg; return e; }
function json(obj, status = 200) {
  return withHeaders(new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }));
}
function withHeaders(res) {
  const r = new Response(res.body, res);
  r.headers.set("X-Content-Type-Options", "nosniff");
  r.headers.set("Referrer-Policy", "no-referrer");
  r.headers.set("X-Frame-Options", "DENY");
  r.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  r.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()");
  r.headers.set("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  r.headers.set("Content-Security-Policy", CSP);
  return r;
}
async function sha256Hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map(b => b.toString(16).padStart(2, "0")).join("");
}
function b64u(bytes) { let s = ""; bytes.forEach(b => s += String.fromCharCode(b)); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function unb64u(str) { const s = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4)); return Uint8Array.from(s, c => c.charCodeAt(0)); }

export const _test = { seal, unseal, checkAccess, slim, slimAccount, sync };
