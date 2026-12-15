// Private camera site: one Cloudflare Worker in front of everything.
// Every request (page, script, API, upload) passes the session check first.
//
// Bindings: DB (D1), BUCKET (R2), ASSETS (static files in public/)
// Secrets:  CODE_PEPPER (HMAC key for pairing codes; the pair CLI holds the same value)

const COOKIE = "__Host-cam";
const DAY = 86400;
const CODE_TTL_OWNER = 10 * 60;      // owner codes from the CLI: 10 minutes
const CODE_TTL_GUEST = 30 * 60;      // guest codes from the site: 30 minutes
const LAST_SEEN_EVERY = 3600;        // write last_seen at most hourly (D1 write budget)
const MAX_SINGLE_PUT = 50 * 1024 * 1024;
const MIN_PART = 5 * 1024 * 1024;
const MAX_PART = 64 * 1024 * 1024;
const IP_FAILS = 5, IP_WINDOW = 15 * 60;       // 5 wrong codes per IP per 15 min
const ALL_FAILS = 60, ALL_WINDOW = 3600;       // 60 wrong codes site-wide per hour

const SAFE_PATH = /^\d{4}-\d{2}-\d{2}\/[A-Za-z0-9._-]{1,120}(\/[A-Za-z0-9._-]{1,120})?$/;
const PREFIXES = new Set(["camera", "uploads", "notes"]);
const PUBLIC_FILES = /^\/(manifest\.webmanifest|favicon\.svg|apple-touch-icon\.png|icons\/icon-\d+\.png)$/;

export default {
  async fetch(request, env, ctx) {
    try {
      const res = await route(request, env, ctx);
      return secure(res);
    } catch (err) {
      console.error(err && err.stack || err);
      return secure(json({ error: "server error" }, 500));
    }
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const isApi = path.startsWith("/api/");

  // Mutating API calls must carry a custom header (forces a CORS preflight cross-site).
  if (isApi && method !== "GET" && request.headers.get("X-Cam") !== "1") {
    return json({ error: "missing header" }, 400);
  }

  if (path === "/api/pair" && method === "POST") return pair(request, env);

  // App manifest and icons hold nothing private, and browsers fetch the manifest without cookies.
  if (method === "GET" && PUBLIC_FILES.test(path)) return env.ASSETS.fetch(request);

  const dev = await authenticate(request, env, ctx);
  if (!dev) {
    if (isApi) return json({ error: "not paired" }, 401);
    if (method !== "GET") return new Response("not paired", { status: 401 });
    return new Response(PAIR_PAGE, {
      status: path === "/" || path === "/pair" ? 200 : 401,
      headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAIR_CSP },
    });
  }

  if (!isApi) {
    if (path === "/pair") return Response.redirect(url.origin + "/", 302);
    const res = await env.ASSETS.fetch(request);
    const out = new Response(res.body, res);
    if (path === "/" || path === "/index.html") renewCookie(out, dev, env);
    return out;
  }

  // ---- API (paired devices only) ----
  if (path === "/api/me" && method === "GET") {
    const res = json({ name: dev.name, role: dev.role, expires_at: dev.expires_at, device_type: dev.device_type });
    renewCookie(res, dev, env);
    return res;
  }
  if (path === "/api/guest-codes" && method === "POST") return createGuestCode(request, env, dev);
  if (path === "/api/log" && method === "POST") return clientLog(request, env, dev);
  if (path === "/api/uploads" && method === "POST") return createUpload(request, env, dev);
  if (path === "/api/objects" && method === "PUT") return putObject(request, env, dev, url);

  let m = path.match(/^\/api\/uploads\/([A-Za-z0-9-]{36})\/parts\/(\d{1,5})$/);
  if (m && method === "PUT") return uploadPart(request, env, dev, m[1], Number(m[2]), url.searchParams.get("last") === "1");
  m = path.match(/^\/api\/uploads\/([A-Za-z0-9-]{36})\/complete$/);
  if (m && method === "POST") return completeUpload(request, env, dev, m[1]);
  m = path.match(/^\/api\/uploads\/([A-Za-z0-9-]{36})$/);
  if (m && method === "DELETE") return deleteUpload(env, dev, m[1]);

  return json({ error: "not found" }, 404);
}

// ---------------------------------------------------------------- sessions

async function authenticate(request, env, ctx) {
  const token = readCookie(request, COOKIE);
  if (!token || token.length < 40 || token.length > 64) return null;
  const hash = await sha256hex(token);
  const dev = await env.DB.prepare("SELECT * FROM devices WHERE token_hash = ?").bind(hash).first();
  if (!dev) return null;
  const now = nowS();
  if (dev.role === "guest" && (!dev.expires_at || dev.expires_at <= now)) {
    ctx.waitUntil(env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(dev.id).run());
    return null;
  }
  const ownerDays = Number(env.OWNER_SESSION_DAYS || 400);
  if (dev.role === "owner" && now - dev.last_seen > ownerDays * DAY) {
    ctx.waitUntil(env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(dev.id).run());
    return null;
  }
  if (now - dev.last_seen > LAST_SEEN_EVERY) {
    ctx.waitUntil(env.DB.prepare("UPDATE devices SET last_seen = ? WHERE id = ?").bind(now, dev.id).run());
  }
  dev.token = token;
  return dev;
}

function cookieHeader(token, maxAge) {
  return `${COOKIE}=${token}; Max-Age=${Math.max(0, Math.floor(maxAge))}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

// Owners: push the cookie's expiry out again on every visit. Guests: never renewed.
function renewCookie(res, dev, env) {
  if (dev.role !== "owner") return;
  res.headers.append("Set-Cookie", cookieHeader(dev.token, Number(env.OWNER_SESSION_DAYS || 400) * DAY));
}

// ---------------------------------------------------------------- pairing

async function pair(request, env) {
  if (!env.CODE_PEPPER) return json({ error: "server not configured" }, 500);
  const now = nowS();
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const ipKey = `ip:${ip}:${Math.floor(now / IP_WINDOW)}`;
  const allKey = `all:${Math.floor(now / ALL_WINDOW)}`;

  const { results } = await env.DB.prepare("SELECT bucket, count FROM attempts WHERE bucket IN (?, ?)").bind(ipKey, allKey).all();
  const counts = Object.fromEntries(results.map((r) => [r.bucket, r.count]));
  if ((counts[ipKey] || 0) >= IP_FAILS || (counts[allKey] || 0) >= ALL_FAILS) {
    return json({ error: "Too many wrong codes. Wait 15 minutes and try again." }, 429);
  }

  let body = {};
  try { body = await request.json(); } catch {}
  const digits = String(body.code || "").replace(/\D/g, "");

  // Pairing only works while a code is waiting to be used. Outside those 10/30-minute windows
  // nothing is checked at all. The reply is the same either way, so outsiders can't tell when a window is open.
  const windowOpen = await env.DB.prepare("SELECT 1 FROM codes WHERE expires_at > ? LIMIT 1").bind(now).first();

  let row = null;
  if (windowOpen && digits.length === 6) {
    const codeHash = await hmacHex(env.CODE_PEPPER, digits);
    // DELETE ... RETURNING makes the code single-use even under concurrent requests.
    row = await env.DB.prepare("DELETE FROM codes WHERE code_hash = ? RETURNING *").bind(codeHash).first();
    if (row && row.expires_at <= now) row = null;
  }
  // Housekeeping: drop expired codes and old rate-limit counters.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM codes WHERE expires_at <= ?").bind(now),
    env.DB.prepare("DELETE FROM attempts WHERE expires <= ?").bind(now),
  ]);

  if (!row) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO attempts (bucket, count, expires) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count = count + 1")
        .bind(ipKey, now + IP_WINDOW),
      env.DB.prepare("INSERT INTO attempts (bucket, count, expires) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count = count + 1")
        .bind(allKey, now + ALL_WINDOW),
    ]);
    return json({ error: "That code is wrong or has expired." }, 400);
  }

  const token = randomToken();
  const id = crypto.randomUUID();
  const expiresAt = row.role === "guest" ? now + row.guest_seconds : null;
  await env.DB.prepare(
    "INSERT INTO devices (id, name, role, token_hash, device_type, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(id, row.device_name, row.role, await sha256hex(token), deviceType(request.headers.get("User-Agent") || ""), now, now, expiresAt).run();

  const maxAge = row.role === "guest" ? row.guest_seconds : Number(env.OWNER_SESSION_DAYS || 400) * DAY;
  const res = json({ ok: true, role: row.role, name: row.device_name, expires_at: expiresAt });
  res.headers.append("Set-Cookie", cookieHeader(token, maxAge));
  return res;
}

async function createGuestCode(request, env, dev) {
  if (dev.role !== "owner") return json({ error: "owners only" }, 403);
  if (!env.CODE_PEPPER) return json({ error: "server not configured" }, 500);
  let body = {};
  try { body = await request.json(); } catch {}
  const seconds = Math.floor(Number(body.seconds));
  if (!(seconds >= 600 && seconds <= 366 * DAY)) return json({ error: "Access length must be between 10 minutes and 366 days." }, 400);
  const label = String(body.label || "").replace(/[^A-Za-z0-9 _.'-]/g, "").trim().slice(0, 40);
  const now = nowS();
  for (let attempt = 0; attempt < 5; attempt++) {
    const digits = randomDigits(6);
    try {
      await env.DB.prepare(
        "INSERT INTO codes (code_hash, role, device_name, guest_seconds, expires_at, created_by, created_at) VALUES (?, 'guest', ?, ?, ?, ?, ?)"
      ).bind(await hmacHex(env.CODE_PEPPER, digits), label ? `guest: ${label}` : "guest", seconds, now + CODE_TTL_GUEST, dev.id, now).run();
      return json({ code: `${digits.slice(0, 3)}-${digits.slice(3)}`, redeem_by: now + CODE_TTL_GUEST, access_seconds: seconds, label });
    } catch (e) {
      if (!String(e).includes("UNIQUE")) throw e;
    }
  }
  return json({ error: "try again" }, 500);
}

// The page's own event log (no media), read with `cam logs`. Kept 14 days.
async function clientLog(request, env, dev) {
  let body = {};
  try { body = await request.json(); } catch {}
  const lines = (Array.isArray(body.lines) ? body.lines : []).slice(0, 20).map((l) => String(l).slice(0, 500));
  if (!lines.length) return json({ ok: true });
  const now = nowS();
  const stmt = env.DB.prepare("INSERT INTO client_logs (ts, device, line) VALUES (?, ?, ?)");
  const batch = lines.map((l) => stmt.bind(now, dev.name, l));
  if (Math.random() < 0.02) batch.push(env.DB.prepare("DELETE FROM client_logs WHERE ts < ?").bind(now - 14 * DAY));
  await env.DB.batch(batch);
  return json({ ok: true });
}

// ---------------------------------------------------------------- uploads

function buildKey(prefix, path) {
  if (!PREFIXES.has(prefix) || !SAFE_PATH.test(path) || path.includes("..")) return null;
  return `${prefix}/${path}`;
}

// A key may only be (re)written by the device that first wrote it.
async function claimKey(env, dev, key) {
  const other = await env.DB.prepare(
    "SELECT 1 FROM uploads WHERE key = ? AND device_id != ? AND status IN ('open','done') LIMIT 1"
  ).bind(key, dev.id).first();
  return !other;
}

function cleanMime(m) {
  m = String(m || "").split(";")[0].trim().toLowerCase();
  return /^[a-z]+\/[a-z0-9.+-]+$/.test(m) ? m : "application/octet-stream";
}

function objectMeta(dev, body) {
  return {
    device: dev.name,
    role: dev.role,
    client_time: String(body.client_time || "").slice(0, 40),
    server_time: new Date().toISOString(),
  };
}

async function createUpload(request, env, dev) {
  let body = {};
  try { body = await request.json(); } catch {}
  const key = buildKey(body.prefix, String(body.path || ""));
  if (!key) return json({ error: "bad path" }, 400);
  const partSize = Math.floor(Number(body.part_size));
  if (!(partSize >= MIN_PART && partSize <= MAX_PART)) return json({ error: "bad part size" }, 400);
  if (!(await claimKey(env, dev, key))) return json({ error: "that file belongs to another device" }, 403);

  const mpu = await env.BUCKET.createMultipartUpload(key, {
    httpMetadata: { contentType: cleanMime(body.mime) },
    customMetadata: objectMeta(dev, body),
  });
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO uploads (id, key, upload_id, device_id, part_size, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)"
  ).bind(id, key, mpu.uploadId, dev.id, partSize, nowS()).run();
  return json({ id, key });
}

async function ownUpload(env, dev, id) {
  return env.DB.prepare("SELECT * FROM uploads WHERE id = ? AND device_id = ?").bind(id, dev.id).first();
}

async function uploadPart(request, env, dev, id, n, isLast) {
  if (n < 1 || n > 10000) return json({ error: "bad part number" }, 400);
  const up = await ownUpload(env, dev, id);
  if (!up || up.status !== "open") return json({ error: "no such upload" }, 404);
  const len = Number(request.headers.get("Content-Length"));
  if (!(len > 0)) return json({ error: "Content-Length required" }, 411);
  // R2 requires every part except the last to be exactly the same size.
  if (!isLast && len !== up.part_size) return json({ error: `parts must be exactly ${up.part_size} bytes` }, 400);
  if (isLast && len > up.part_size) return json({ error: "last part too big" }, 400);
  const mpu = env.BUCKET.resumeMultipartUpload(up.key, up.upload_id);
  try {
    const part = await mpu.uploadPart(n, request.body);
    return json({ partNumber: part.partNumber, etag: part.etag });
  } catch (e) {
    // The device deleted this part while a piece was still on its way.
    const now = await env.DB.prepare("SELECT status FROM uploads WHERE id = ?").bind(id).first();
    if (!now || now.status !== "open") return json({ error: "upload was cancelled" }, 409);
    throw e;
  }
}

async function completeUpload(request, env, dev, id) {
  const up = await ownUpload(env, dev, id);
  if (!up) return json({ error: "no such upload" }, 404);
  if (up.status === "done") return json({ key: up.key, already: true });
  if (up.status !== "open") return json({ error: "upload was cancelled" }, 409);
  let body = {};
  try { body = await request.json(); } catch {}
  const parts = (Array.isArray(body.parts) ? body.parts : [])
    .map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) }))
    .sort((a, b) => a.partNumber - b.partNumber);
  if (!parts.length) return json({ error: "no parts" }, 400);
  const mpu = env.BUCKET.resumeMultipartUpload(up.key, up.upload_id);
  const obj = await mpu.complete(parts);
  await env.DB.prepare("UPDATE uploads SET status = 'done' WHERE id = ?").bind(id).run();
  return json({ key: up.key, size: obj.size });
}

async function deleteUpload(env, dev, id) {
  const up = await ownUpload(env, dev, id);
  if (!up) return json({ error: "no such upload" }, 404);
  if (up.status === "open" && up.upload_id) {
    try { await env.BUCKET.resumeMultipartUpload(up.key, up.upload_id).abort(); } catch {}
    await env.DB.prepare("UPDATE uploads SET status = 'aborted' WHERE id = ?").bind(id).run();
  } else if (up.status === "done") {
    await env.BUCKET.delete(up.key);
    await env.DB.prepare("UPDATE uploads SET status = 'deleted' WHERE id = ?").bind(id).run();
  }
  return json({ ok: true });
}

// Small files (notes, voice notes, session.json, small photos) in one request.
async function putObject(request, env, dev, url) {
  const key = buildKey(url.searchParams.get("prefix"), url.searchParams.get("path") || "");
  if (!key) return json({ error: "bad path" }, 400);
  const len = Number(request.headers.get("Content-Length"));
  if (!(len > 0)) return json({ error: "Content-Length required" }, 411);
  if (len > MAX_SINGLE_PUT) return json({ error: "too big for a single upload" }, 413);
  if (!(await claimKey(env, dev, key))) return json({ error: "that file belongs to another device" }, 403);
  await env.BUCKET.put(key, request.body, {
    httpMetadata: { contentType: cleanMime(request.headers.get("Content-Type")) },
    customMetadata: objectMeta(dev, { client_time: url.searchParams.get("client_time") }),
  });
  const existing = await env.DB.prepare("SELECT id FROM uploads WHERE key = ? AND device_id = ? AND status = 'done'").bind(key, dev.id).first();
  const id = existing ? existing.id : crypto.randomUUID();
  if (!existing) {
    await env.DB.prepare(
      "INSERT INTO uploads (id, key, upload_id, device_id, part_size, status, created_at) VALUES (?, ?, NULL, ?, NULL, 'done', ?)"
    ).bind(id, key, dev.id, nowS()).run();
  }
  return json({ id, key });
}

// ---------------------------------------------------------------- helpers

function nowS() { return Math.floor(Date.now() / 1000); }

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

const APP_CSP = "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob: mediastream:; connect-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const PAIR_CSP = "default-src 'none'; img-src 'self'; manifest-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

function secure(res) {
  const out = new Response(res.body, res);
  const h = out.headers;
  if (!h.has("Content-Security-Policy")) h.set("Content-Security-Policy", APP_CSP);
  h.set("Cache-Control", "no-store");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  h.set("X-Frame-Options", "DENY");
  h.set("Permissions-Policy", "camera=(self), microphone=(self), geolocation=()");
  h.set("Strict-Transport-Security", "max-age=31536000");
  h.set("X-Robots-Tag", "noindex, nofollow");
  return out;
}

function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));   // 256 bits
}

function randomDigits(n) {
  let out = "";
  while (out.length < n) {
    const b = crypto.getRandomValues(new Uint8Array(16));
    for (const x of b) if (x < 250 && out.length < n) out += String(x % 10);   // no modulo bias
  }
  return out;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256hex(s) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
}

function deviceType(ua) {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "unknown";
  const br = /EdgA?\//.test(ua) ? "Edge" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /FxiOS|Firefox\//.test(ua) ? "Firefox"
    : /Safari\//.test(ua) ? "Safari" : "browser";
  return `${os} ${br}`;
}

// ---------------------------------------------------------------- pair page

const PAIR_PAGE = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="dark">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#000000">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Camera">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<title>Camera</title>
<style>
  html,body{margin:0;height:100%;background:#000;color:#f2f2f2;font:17px/1.4 -apple-system,system-ui,sans-serif}
  main{min-height:100%;display:flex;visibility:hidden;flex-direction:column;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;gap:18px}
  h1{font-size:20px;font-weight:600;margin:0}
  p{margin:0;color:#aaa;text-align:center;max-width:22em}
  input{font:600 34px/1 ui-monospace,Menlo,monospace;letter-spacing:.12em;text-align:center;width:9ch;padding:14px 12px;border-radius:14px;border:1px solid #444;background:#111;color:#fff}
  input:focus{outline:2px solid #ffd60a;border-color:transparent}
  button{font:600 17px system-ui;padding:14px 34px;border-radius:999px;border:0;background:#ffd60a;color:#000}
  button:disabled{opacity:.5}
  #msg{min-height:1.4em;color:#ff6b6b}
</style></head>
<body><main>
  <h1>Pair this device</h1>
  <p>Enter the 6-digit code you were given.</p>
  <form id="f" autocomplete="off">
    <input id="c" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="000-000" aria-label="Pairing code" required>
  </form>
  <button id="b" form="f">Pair</button>
  <div id="msg" role="alert"></div>
</main>
<script>
  // Stay blank while checking whether this device is already paired, so a paired phone never
  // sees the code screen flash. (Old Strict cookies were not sent when opened from another app.)
  var mainEl = document.querySelector("main");
  function showForm() { mainEl.style.visibility = "visible"; document.getElementById("c").focus(); }
  if (!sessionStorage.getItem("camReloaded")) {
    fetch("/api/me").then(function (r) {
      if (r.ok) { sessionStorage.setItem("camReloaded", "1"); location.replace("/"); } else showForm();
    }, showForm);
    setTimeout(showForm, 4000);   // never stay blank if the network is slow
  } else showForm();
  var c = document.getElementById("c"), b = document.getElementById("b"), msg = document.getElementById("msg");
  c.addEventListener("input", function () {
    var d = c.value.replace(/\\D/g, "").slice(0, 6);
    c.value = d.length > 3 ? d.slice(0, 3) + "-" + d.slice(3) : d;
  });
  document.getElementById("f").addEventListener("submit", function (e) {
    e.preventDefault();
    b.disabled = true; msg.textContent = "";
    fetch("/api/pair", { method: "POST", headers: { "Content-Type": "application/json", "X-Cam": "1" }, body: JSON.stringify({ code: c.value }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (x) {
        if (x.ok) { sessionStorage.removeItem("camReloaded"); location.replace("/"); }
        else { msg.textContent = x.j.error || "Could not pair."; b.disabled = false; c.select(); }
      })
      .catch(function () { msg.textContent = "No connection. Try again."; b.disabled = false; });
  });
</script>
</body></html>`;
