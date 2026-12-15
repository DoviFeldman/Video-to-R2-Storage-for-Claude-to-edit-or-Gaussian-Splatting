#!/usr/bin/env node
// Owner command line for the camera site.
//
//   cam pair <device-name>      one-time code, valid 10 minutes, single use
//   cam unpair <device-name>    revoke every device with that name
//   cam list-devices            all paired devices
//   cam codes                   pending (unredeemed) codes, without the codes themselves
//
// Add --local to talk to the `wrangler dev` database instead of the live one.
// Needs: ~/.config/camera/pepper (same value as the Worker secret CODE_PEPPER),
//        ~/.config/cloudflare/api_token and account_id for --remote.

import { execFileSync } from "node:child_process";
import { createHmac, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const local = args.includes("--local");
const [cmd, ...rest] = args.filter((a) => a !== "--local");
const name = rest.join(" ").trim();

const readConf = (p) => readFileSync(join(homedir(), ".config", p), "utf8").trim();

function d1(sql) {
  const env = { ...process.env };
  if (!local) {
    env.CLOUDFLARE_API_TOKEN = readConf("cloudflare/api_token");
    env.CLOUDFLARE_ACCOUNT_ID = readConf("cloudflare/account_id");
  }
  const out = execFileSync(
    join(ROOT, "node_modules", ".bin", "wrangler"),
    ["d1", "execute", "camera", local ? "--local" : "--remote", "--json", "--command", sql],
    { cwd: ROOT, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  const parsed = JSON.parse(out);
  return parsed[0]?.results ?? [];
}

const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const now = () => Math.floor(Date.now() / 1000);
const when = (t) => (t ? new Date(t * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "-");

function checkName() {
  if (!/^[A-Za-z0-9 _.':-]{1,48}$/.test(name)) {
    console.error("Device name: 1-40 letters, numbers, spaces, _ . ' -");
    process.exit(1);
  }
}

switch (cmd) {
  case "pair": {
    checkName();
    const pepper = readConf("camera/pepper");
    const digits = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const hash = createHmac("sha256", pepper).update(digits).digest("hex");
    const t = now();
    d1(`DELETE FROM codes WHERE expires_at <= ${t};
        INSERT INTO codes (code_hash, role, device_name, guest_seconds, expires_at, created_by, created_at)
        VALUES (${q(hash)}, 'owner', ${q(name)}, NULL, ${t + 600}, 'cli', ${t});`);
    console.log(`\n   ${digits.slice(0, 3)}-${digits.slice(3)}\n`);
    console.log(`Code for "${name}". Single use, expires at ${when(t + 600)}.`);
    break;
  }
  case "unpair": {
    checkName();
    const found = d1(`SELECT COUNT(*) AS n FROM devices WHERE name = ${q(name)}`)[0]?.n ?? 0;
    d1(`DELETE FROM devices WHERE name = ${q(name)}; DELETE FROM codes WHERE device_name = ${q(name)};`);
    console.log(found ? `Revoked ${found} device(s) named "${name}".` : `No device named "${name}".`);
    break;
  }
  case "list-devices": {
    const rows = d1("SELECT name, role, device_type, created_at, last_seen, expires_at FROM devices ORDER BY role, created_at");
    if (!rows.length) { console.log("No paired devices."); break; }
    const table = rows.map((r) => ({
      name: r.name, role: r.role, type: r.device_type || "-",
      paired: when(r.created_at), "last seen": when(r.last_seen),
      expires: r.role === "guest" ? when(r.expires_at) : "renews on use",
    }));
    console.table(table);
    break;
  }
  case "codes": {
    const rows = d1(`SELECT role, device_name, expires_at, guest_seconds FROM codes WHERE expires_at > ${now()} ORDER BY expires_at`);
    if (!rows.length) { console.log("No pending codes."); break; }
    console.table(rows.map((r) => ({ for: r.device_name, role: r.role, "redeem by": when(r.expires_at),
      access: r.guest_seconds ? `${Math.round(r.guest_seconds / 3600)} h` : "owner" })));
    break;
  }
  case "logs": {
    // cam logs [count]   the page's own event log, newest last
    const n = Math.min(1000, Number(rest[0]) || 80);
    const rows = d1(`SELECT * FROM (SELECT id, ts, device, line FROM client_logs ORDER BY id DESC LIMIT ${n}) ORDER BY id`);
    if (!rows.length) { console.log("No log lines."); break; }
    for (const r of rows) console.log(`${when(r.ts)}  ${r.device}  ${r.line}`);
    break;
  }
  default:
    console.log("usage: cam pair <device-name> | cam unpair <device-name> | cam list-devices | cam codes | cam logs [n]   [--local]");
    process.exit(cmd ? 1 : 0);
}
