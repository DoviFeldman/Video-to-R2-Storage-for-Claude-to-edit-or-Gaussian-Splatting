// End-to-end test: pair, record with pauses + delete-last, notes, uploads, guests.
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const BASE = process.env.BASE || "http://127.0.0.1:8787";   // or your deployed address
const S = new URL(".", import.meta.url).pathname;
const CAM = new URL("../bin/cam", import.meta.url).pathname;
const LOCAL = BASE.includes("127.0.0.1") ? ["--local"] : [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let failures = 0;
const check = (ok, what) => { console.log(ok ? "  PASS" : "  FAIL", what); if (!ok) failures++; };

function newCode(name) {
  const out = execFileSync(CAM, ["pair", name, ...LOCAL], { encoding: "utf8" });
  return out.match(/(\d{3}-\d{3})/)[1];
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME || "/usr/bin/google-chrome",
  args: [
    "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
    `--use-file-for-fake-video-capture=${S}media/fake.y4m`, `--use-file-for-fake-audio-capture=${S}media/fake.wav`,
    "--autoplay-policy=no-user-gesture-required", "--no-sandbox",
  ],
});
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ["camera", "microphone"] });
const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") log("console:", m.text()); });
page.on("pageerror", (e) => log("PAGE ERROR:", e.message));

// ---- pairing
log("pairing");
const code = newCode("test-phone");
await page.goto(BASE + "/");
await page.waitForFunction(() => document.querySelector("main") && document.querySelector("main").style.visibility === "visible", null, { timeout: 6000 }).catch(() => {});
check(await page.locator("text=Pair this device").isVisible(), "unpaired visitor sees pairing page (after the quick check)");
await page.fill("#c", code);
await page.click("#b");
await page.waitForSelector("#shutter", { timeout: 15000 });
const cookie = (await ctx.cookies()).find((c) => c.name === "__Host-cam");
check(cookie && cookie.httpOnly && cookie.secure && cookie.sameSite === "Lax" && cookie.path === "/", "cookie flags HttpOnly/Secure/Lax/Path=/");
check(cookie && cookie.expires - Date.now() / 1000 > 399 * 86400, "owner cookie lasts ~400 days");
const p2 = await (await browser.newContext()).newPage();
await p2.goto(BASE + "/");
await p2.waitForSelector("#c", { state: "visible" });
await p2.fill("#c", code); await p2.click("#b");
await p2.waitForTimeout(1500);
check(await p2.locator("#msg").innerText().then((t) => /wrong|expired/.test(t)), "a code works only once");
await p2.context().close();

await page.waitForFunction(() => document.getElementById("codecInfo").textContent.length > 0, null, { timeout: 15000 });
log(await page.locator("#codecInfo").textContent());
const mimes = await page.evaluate(() => window.__cam.mimes);
log("mimes", mimes);

// ---- record: part 1 (40 s), pause, part 2 (8 s) deleted, part 3 (20 s)
await page.selectOption("#setBitrate", "2500000").catch(() => {});
const backlog = [];
const sampler = setInterval(async () => { try { backlog.push(await page.evaluate(() => window.__cam.totalWaiting())); } catch {} }, 1000);

log("record part 1");
await page.click("#shutter");
await sleep(1500);
check(await page.locator("#btnPause").boundingBox().then((b) => b.x > 250), "Pause is on the right while recording");
await sleep(40000);
await page.click("#btnPause");
check(await page.locator("#btnDeleteLast").isVisible(), "delete-last button shows when paused");
await sleep(2000);
log("record part 2 (to be deleted)");
check(await page.locator("#btnPause span").innerText() === "Resume", "right button says Resume while paused");
await page.click("#btnPause");
await sleep(8000);
await page.click("#btnPause");
await page.click("#btnDeleteLast");
log("record part 3");
await page.click("#btnPause");
await sleep(20000);
await page.click("#btnPause");
// voice note while paused, attached to this recording
await page.click("#btnNotes");
await page.click("#btnVoice"); await sleep(4000); await page.click("#btnVoice");
await sleep(1500);
await page.click("#notesSheet [data-close]");
await page.click("#shutter");   // middle button finishes
const sessionPath = await page.evaluate(() => window.__cam.last.path);
log("session", sessionPath);
await page.waitForFunction(() => window.__cam.totalWaiting() === 0 && window.__cam.uploaders.size === 0, null, { timeout: 120000 });
clearInterval(sampler);
log("backlog max", Math.max(...backlog), "bytes; samples", backlog.length);
check(Math.max(...backlog) < 12 * 1048576, "backlog stayed under 12 MB on a fast connection");
await sleep(1500);
const statusText = await page.locator("#statusText").innerText();
check(/All uploaded/.test(statusText), `status line says all uploaded ("${statusText}")`);

// ---- written note
await page.click("#btnNotes");
await page.fill("#noteText", "General note from the test.");
await page.click("#btnSaveNote");
await page.waitForFunction(() => /Saved/.test(document.getElementById("noteMsg").textContent), null, { timeout: 20000 });
check(true, "written note saved");
await page.click("#notesSheet [data-close]");

// ---- file uploads: small image + 12 MB video (multipart from file slices)
writeFileSync(S + "media/small.png", Buffer.from("89504e470d0a1a0a", "hex"));
execFileSync("bash", ["-c", `head -c ${12 * 1048576 + 12345} /dev/urandom > ${S}media/big.mp4`]);
await page.setInputFiles("#filePick", [S + "media/small.png", S + "media/big.mp4"]);
await sleep(1000);
await page.waitForFunction(() => /All uploaded/.test(document.getElementById("statusText").textContent), null, { timeout: 120000 });
check(true, "picked files uploaded");

// ---- teleprompter UI
await page.click("#btnPrompter");
await page.click("#tpEdit");
await page.fill("#scriptText", "Line one of the script.\n".repeat(40));
await page.click("#scriptSheet [data-close]");
await page.click("#shutter"); await sleep(3000);
const tpMoved = await page.evaluate(() => document.getElementById("prompterText").style.transform);
check(/translateY\(-\d/.test(tpMoved), `teleprompter scrolls while recording (${tpMoved})`);
await page.click("#btnPause"); await page.click("#shutter");
const tpSession = await page.evaluate(() => window.__cam.last.path);
await page.screenshot({ path: S + "media/screen.png" });
await page.waitForFunction(() => window.__cam.totalWaiting() === 0 && window.__cam.uploaders.size === 0, null, { timeout: 60000 });

// ---- a paired device opening the site goes straight to the camera
const p4 = await ctx.newPage();
await p4.goto(BASE + "/");
check(await p4.locator("#shutter").count() === 1 && await p4.locator("#c").count() === 0, "paired device opens straight to the camera");
await p4.close();

// ---- crash guard: a recording that never stopped makes the next visit skip that format.
// (A reload counts as a normal close and clears the marker, so a crash is simulated with a second tab.)
const before = (await page.evaluate(() => window.__cam.mimes)).videoMime;
await page.evaluate((m) => localStorage.setItem("camRecording", m), before);
const p3 = await ctx.newPage();
await p3.goto(BASE + "/"); await p3.waitForSelector("#shutter"); await sleep(1500);
const after = (await p3.evaluate(() => window.__cam.mimes)).videoMime;
check(after && after !== before, `crash guard switches format (${before} -> ${after})`);
await p3.evaluate(() => localStorage.removeItem("camBadMimes")); await p3.close();

// ---- guests
await page.click("#btnSettings");
check(await page.locator("#guestSection").isVisible(), "owner sees Create guest code");
await page.click("#guestLen [data-sec='custom']");
await page.fill("#guestNum", "2");
await page.selectOption("#guestUnit", "3600");
await page.fill("#guestLabel", "Sam");
await page.click("#btnGuest");
await page.waitForSelector("#guestOut:not([hidden])");
const guestCode = await page.locator("#guestCode").innerText();
await page.screenshot({ path: S + "media/settings.png" });
await page.click("#settingsSheet [data-close]");

const gctx = await browser.newContext({ permissions: ["camera", "microphone"] });
const g = await gctx.newPage();
await g.goto(BASE + "/");
await g.waitForSelector("#c", { state: "visible" });
await g.fill("#c", guestCode); await g.click("#b");
await g.waitForSelector("#shutter");
const gcookie = (await gctx.cookies()).find((c) => c.name === "__Host-cam");
const gLeft = gcookie.expires - Date.now() / 1000;
check(gLeft > 7000 && gLeft <= 7200, `guest cookie ends in ~2 h (${Math.round(gLeft)} s)`);
check(!(await g.locator("#guestSection").isVisible()), "guest does not see guest-code controls");
const gTry = await g.evaluate(() => fetch("/api/guest-codes", { method: "POST", headers: { "X-Cam": "1", "Content-Type": "application/json" }, body: JSON.stringify({ seconds: 86400 }) }).then((r) => r.status));
check(gTry === 403, `guest cannot create codes (HTTP ${gTry})`);
// guest records a short clip
await g.click("#shutter"); await sleep(6000); await g.click("#shutter");
await g.waitForFunction(() => window.__cam.totalWaiting() === 0 && window.__cam.uploaders.size === 0, null, { timeout: 60000 });
check(true, "guest recorded and uploaded");
const guestSession = await g.evaluate(() => window.__cam.last.path);
await gctx.close();

// ---- no cookie / bad cookie gets nothing
const anon = await browser.newContext();
const st = await anon.request.get(BASE + "/app.js");
check(st.status() === 401, `no session: app.js is 401 (${st.status()})`);
const forged = { headers: { Cookie: "__Host-cam=" + "x".repeat(43), "X-Cam": "1" } };
const st2 = await anon.request.get(BASE + "/api/me", forged);
check(st2.status() === 401, `forged token: /api/me is 401 (${st2.status()})`);
const st3 = await anon.request.post(BASE + "/api/uploads", { ...forged, data: {} });
check(st3.status() === 401, `forged token: upload is 401 (${st3.status()})`);

const logs = await page.evaluate(() => fetch("/api/log", { method: "POST", headers: { "X-Cam": "1", "Content-Type": "application/json" }, body: JSON.stringify({ lines: ["test log line"] }) }).then((r) => r.status)).catch(() => 0);
check(logs === 200, "diagnostics endpoint accepts lines");
writeFileSync(S + "media/result.json", JSON.stringify({ sessionPath, tpSession, guestSession, mimes }, null, 2));
await browser.close();
log(failures ? `${failures} FAILURES` : "all browser checks passed");
process.exit(failures ? 1 : 0);
