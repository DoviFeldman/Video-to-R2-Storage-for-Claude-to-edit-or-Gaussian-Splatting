// Simulates a phone whose hardware encoder refuses H.264 at 1080p but accepts it at 720p,
// and one that refuses H.264 entirely.
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
const BASE = process.env.BASE || "http://127.0.0.1:8787", S = new URL(".", import.meta.url).pathname;
const CAM = new URL("../bin/cam", import.meta.url).pathname;
let fails = 0; const check = (ok, w) => { console.log(ok ? "  PASS" : "  FAIL", w); if (!ok) fails++; };
const b = await chromium.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
  `--use-file-for-fake-video-capture=${S}media/fake.y4m`, `--use-file-for-fake-audio-capture=${S}media/fake.wav`, "--no-sandbox"] });

async function run(mode) {
  const ctx = await b.newContext({ permissions: ["camera", "microphone"] });
  await ctx.addInitScript((mode) => {
    // pretend the camera delivers 1080x1920 until the page asks for 720p
    const gs = MediaStreamTrack.prototype.getSettings;
    MediaStreamTrack.prototype.getSettings = function () {
      const r = gs.call(this); if (this.kind === "video" && !localStorage.getItem("camHwCap")) { r.width = 1080; r.height = 1920; } return r;
    };
    const Orig = window.MediaRecorder;
    window.MediaRecorder = class extends Orig {
      start(t) {
        const h264 = /h264|avc1/.test(this.mimeType);
        const refuse = h264 && (mode === "never" || !localStorage.getItem("camHwCap"));
        if (refuse) {
          super.start(t);
          setTimeout(() => { const ev = new Event("error"); ev.error = new DOMException("The given encoder configuration is not supported by the encoder.", "EncodingError");
            this.dispatchEvent(ev); try { super.stop(); } catch {} }, 20);
          return;
        }
        return super.start(t);
      }
    };
    window.MediaRecorder.isTypeSupported = Orig.isTypeSupported;
  }, mode);
  const p = await ctx.newPage();
  const code = execFileSync(CAM, ["pair", "test-refuse", ...(BASE.includes("127.0.0.1") ? ["--local"] : [])], { encoding: "utf8" }).match(/(\d{3}-\d{3})/)[1];
  await p.goto(BASE + "/"); await p.fill("#c", code); await p.click("#b"); await p.waitForSelector("#shutter");
  await p.waitForFunction(() => document.getElementById("codecInfo").textContent.length > 0, null, { timeout: 15000 });
  await p.click("#shutter"); await p.waitForTimeout(8000);
  const st = await p.evaluate(() => ({ state: window.__cam.state, mime: window.__cam.mimes.videoMime, parts: window.__cam.session.parts.length, cap: localStorage.getItem("camHwCap") }));
  await p.click("#shutter");
  await p.waitForFunction(() => window.__cam.totalWaiting() === 0 && window.__cam.uploaders.size === 0, null, { timeout: 60000 });
  const path = await p.evaluate(() => window.__cam.last.path);
  await ctx.close();
  return { ...st, path };
}
const a = await run("1080only");
console.log("refuses 1080p:", a);
check(a.state === "recording" && /h264/.test(a.mime) && a.cap === "720" && a.parts === 1, "kept recording: H.264 retried at 720p, one part");
const c = await run("never");
console.log("refuses H.264:", c);
check(c.state === "recording" && /vp8/.test(c.mime) && c.parts === 1, "kept recording: switched to VP8, one part");
await b.close();
console.log(JSON.stringify([a.path, c.path]));
process.exit(fails ? 1 : 0);
