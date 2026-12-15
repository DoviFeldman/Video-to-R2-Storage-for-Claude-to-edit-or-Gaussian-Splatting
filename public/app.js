"use strict";
// Camera page. Recordings live only in memory: each piece is cut into exact
// fixed-size parts, sent to R2 through the Worker, and dropped as soon as R2 confirms it.

const $ = (id) => document.getElementById(id);
const app = $("app");
const PART_SIZE = 5 * 1024 * 1024;           // R2: every part except the last must be exactly this size
const SINGLE_PUT_MAX = 8 * 1024 * 1024;

// ------------------------------------------------------------------ settings

const settings = Object.assign(
  { bitrate: 2500000, res: 1080, warnMB: 50, facing: "user", tpSpeed: 3, tpSize: 30, format: "auto", micBoost: 24 },
  JSON.parse(localStorage.getItem("camSettings") || "{}")
);
const saveSettings = () => localStorage.setItem("camSettings", JSON.stringify(settings));

// ------------------------------------------------------------------ helpers

const pad = (n, w = 2) => String(n).padStart(w, "0");
function stamp(d = new Date()) {
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
    iso: isoLocal(d),
  };
}
function isoLocal(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
const slug = (s) => String(s || "device").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "device";
const mb = (b) => (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + " MB";
const fmtTime = (ms) => { const s = Math.floor(ms / 1000); return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
async function api(method, path, body, headers = {}) {
  const init = { method, headers: { "X-Cam": "1", ...headers } };
  if (body !== undefined) {
    if (body instanceof Uint8Array || body instanceof Blob) init.body = body;
    else { init.body = JSON.stringify(body); init.headers["Content-Type"] = "application/json"; }
  }
  const r = await fetch(path, init);
  let j = {};
  try { j = await r.json(); } catch {}
  if (r.status === 401) { notPaired(); throw new HttpError(401, "not paired"); }
  if (!r.ok) throw new HttpError(r.status, j.error || `HTTP ${r.status}`);
  return j;
}
const retryable = (e) => !(e instanceof HttpError) || e.status >= 500 || e.status === 408 || e.status === 429;

// Retry forever on network trouble (waits for the phone to come back online); give up on real errors.
async function withRetry(fn, onWait) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (!retryable(e)) { diag(`request failed for good: ${e.message}`); throw e; }
      if (attempt < 3 || attempt % 10 === 0) diag(`request retry ${attempt}: ${e.message}`);
      onWait && onWait(e);
      const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5));
      await Promise.race([sleep(delay), new Promise((r) => window.addEventListener("online", r, { once: true }))]);
    }
  }
}

// ------------------------------------------------------------------ diagnostics

// Small event log sent to the server (no media, just what happened), so a problem on the
// phone can be read afterwards with `cam logs`. Sent right away with keepalive, so the last
// lines still arrive if the tab crashes or is closed.
const diagQueue = [];
let diagTimer = null;
function diag(msg) {
  const line = `${new Date().toISOString().slice(11, 23)} ${msg}`.slice(0, 500);
  diagQueue.push(line);
  if (diagQueue.length > 200) diagQueue.shift();
  clearTimeout(diagTimer);
  diagTimer = setTimeout(flushDiag, 300);
}
function flushDiag() {
  if (!diagQueue.length || !me) return;
  const lines = diagQueue.splice(0, 20);
  fetch("/api/log", { method: "POST", keepalive: true, headers: { "X-Cam": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ lines }) }).catch(() => {});
  if (diagQueue.length) diagTimer = setTimeout(flushDiag, 300);
}
window.addEventListener("error", (e) => diag(`ERROR ${e.message} @${(e.filename || "").split("/").pop()}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => diag(`REJECTION ${e.reason && (e.reason.stack || e.reason.message) || e.reason}`));
window.addEventListener("pagehide", () => { localStorage.removeItem("camRecording"); diag(`pagehide state=${typeof state !== "undefined" ? state : "?"}`); flushDiag(); });

let netTrouble = false;
const markTrouble = () => { netTrouble = true; };

// ------------------------------------------------------------------ uploader

// One growing file (a recording part, or a picked file) going to R2 as a multipart upload.
const uploaders = new Set();

class StreamUploader {
  constructor({ prefix, path, mime, clientTime }) {
    Object.assign(this, { prefix, path, mime, clientTime });
    this.chunks = [];          // Uint8Array pieces not yet cut into a part
    this.chunkBytes = 0;
    this.queue = [];           // { n, data, last }
    this.inFlight = 0;         // bytes of the part being sent
    this.etags = [];
    this.nextPart = 1;
    this.totalBytes = 0;
    this.finished = false;
    this.cancelled = false;
    this.error = null;
    this.chain = Promise.resolve();
    this.done = new Promise((res, rej) => { this._res = res; this._rej = rej; });
    this.done.catch(() => {});
    uploaders.add(this);
    this.created = withRetry(() => api("POST", "/api/uploads", {
      prefix, path, mime, part_size: PART_SIZE, client_time: clientTime,
    }), markTrouble).then((j) => { this.id = j.id; this.key = j.key; return j; });
    this.created.catch((e) => this.fail(e));
    this.loop();
  }

  get waitingBytes() { return this.collectingBytes + this.sendingBytes; }
  // Recorded but not yet a full 5 MB piece (R2 only takes pieces of exactly that size).
  get collectingBytes() { return this.chunkBytes; }
  // Full pieces (or the final piece) queued or on their way to R2.
  get sendingBytes() { return this.queue.reduce((s, p) => s + p.data.byteLength, 0) + this.inFlight; }

  // MediaRecorder hands us Blobs; turn them into plain memory (never disk) in order.
  pushBlob(blob) {
    if (!blob || !blob.size) return;
    this.chain = this.chain.then(() => blob.arrayBuffer()).then((buf) => this.push(new Uint8Array(buf)));
  }

  push(bytes) {
    if (this.cancelled || this.finished) return;
    this.chunks.push(bytes);
    this.chunkBytes += bytes.byteLength;
    this.totalBytes += bytes.byteLength;
    while (this.chunkBytes >= PART_SIZE) this.cut(PART_SIZE, false);
    this.kick();
  }

  cut(size, last) {
    const part = new Uint8Array(size);
    let off = 0;
    while (off < size) {
      const c = this.chunks[0];
      const take = Math.min(c.byteLength, size - off);
      part.set(take === c.byteLength ? c : c.subarray(0, take), off);
      off += take;
      if (take === c.byteLength) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);   // keeps the rest; the original buffer is freed once fully consumed
    }
    this.chunkBytes -= size;
    this.queue.push({ n: this.nextPart++, data: part, last });
  }

  // Call when the recorder has stopped: sends the remainder as the (smaller) last part, then completes.
  finish() {
    this.chain = this.chain.then(() => {
      if (this.cancelled) return;
      this.finished = true;
      if (this.chunkBytes > 0) this.cut(this.chunkBytes, true);
      this.kick();
    });
    return this.done;
  }

  kick() { if (this._wake) { const w = this._wake; this._wake = null; w(); } }

  async loop() {
    try {
      await this.created;
      while (!this.cancelled) {
        if (!this.queue.length) {
          if (this.finished) break;
          await new Promise((r) => (this._wake = r));
          continue;
        }
        const p = this.queue[0];
        this.inFlight = p.data.byteLength;
        this.queue.shift();
        const res = await withRetry(() => api("PUT", `/api/uploads/${this.id}/parts/${p.n}${p.last ? "?last=1" : ""}`, p.data,
          { "Content-Type": "application/octet-stream" }), markTrouble);
        if (this.cancelled) break;
        this.etags.push({ partNumber: res.partNumber, etag: res.etag });
        diag(`part ${p.n}${p.last ? " (last)" : ""} confirmed ${p.data.byteLength} B for ${this.path.split("/").pop()}`);
        this.inFlight = 0;       // R2 confirmed it: drop our copy
        p.data = null;
        netTrouble = false;
      }
      if (this.cancelled) return;
      if (!this.etags.length) {                // recorder produced nothing
        await api("DELETE", `/api/uploads/${this.id}`).catch(() => {});
        this._res({ key: null, size: 0 });
      } else {
        const out = await withRetry(() => api("POST", `/api/uploads/${this.id}/complete`, { parts: this.etags }), markTrouble);
        this._res(out);
      }
    } catch (e) {
      this.fail(e);
    } finally {
      this.inFlight = 0;
      if (!this.error && !this.cancelled) uploaders.delete(this);
    }
  }

  fail(e) {
    if (this.error || this.cancelled) return;
    this.error = e;
    this.queue = []; this.chunks = []; this.chunkBytes = 0;
    this._rej(e);
    uploaders.delete(this);
    showBanner(`Upload failed: ${e.message}`);
  }

  // Throw this part away: drop memory, abort the R2 upload or delete the finished file.
  async cancel() {
    this.cancelled = true;
    this.queue = []; this.chunks = []; this.chunkBytes = 0; this.inFlight = 0;
    uploaders.delete(this);
    this.kick();
    try {
      await this.created;
      await withRetry(() => api("DELETE", `/api/uploads/${this.id}`), markTrouble);
    } catch {}
  }
}

// Small files in one request.
async function putSmall(prefix, path, data, mime, clientTime) {
  const qs = new URLSearchParams({ prefix, path, client_time: clientTime || "" });
  return withRetry(() => api("PUT", `/api/objects?${qs}`, data, { "Content-Type": mime || "application/octet-stream" }), markTrouble);
}

// ------------------------------------------------------------------ media

let me = null;
let stream = null;
let videoMime = "", audioMime = "";

function pickMime(list) {
  if (!window.MediaRecorder) return "";
  return list.find((m) => MediaRecorder.isTypeSupported(m)) || "";
}
function extFor(mime) {
  if (mime.startsWith("video/mp4")) return "mp4";
  if (mime.startsWith("audio/mp4")) return "m4a";
  if (mime.includes("webm")) return mime.startsWith("audio") ? "webm" : "webm";
  if (mime.includes("ogg")) return "ogg";
  return "bin";
}

async function openCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  // Software encoders can't keep up with 1080p on phones: cap them at 720p.
  const mobile = /Android|Mobile/.test(navigator.userAgent);
  let h = settings.res;
  if (mobile && isSoftwareCodec(videoMime)) h = Math.min(h, 720);
  // Set when this phone's hardware encoder refused 1080p (see recoverFromEncoderError).
  if (mobile && !isSoftwareCodec(videoMime) && localStorage.getItem("camHwCap")) h = Math.min(h, Number(localStorage.getItem("camHwCap")));
  const w = Math.round(h * 16 / 9);
  stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: settings.facing, width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: 30 } },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
  });
  const v = $("preview");
  v.srcObject = stream;
  await v.play().catch(() => {});
  app.classList.toggle("mirror", settings.facing === "user");
  buildAudio();
  startMeter();
  const vt = stream.getVideoTracks()[0];
  if (vt) {
    vt.addEventListener("ended", () => interrupted("The camera stopped."));
    vt.addEventListener("mute", () => { if (state === "recording" && mode === "video") interrupted("The camera was interrupted."); });
  }
  const s = vt && vt.getSettings ? vt.getSettings() : {};
  $("codecInfo").textContent = `Recording as ${extFor(videoMime).toUpperCase()} (${videoMime || "unsupported"}), camera ${s.width || "?"}×${s.height || "?"} @ ${Math.round(s.frameRate || 0) || "?"} fps.`;
}

// Microphone boost. With echo cancellation off (for natural sound), Android opens the mic in a
// low-gain mode and ignores autoGainControl: recordings came out 30-45 dB too quiet, and quiet
// audio also compresses worse. So the mic goes through gain + a limiter before recording.
let audioCtx = null, boostedTrack = null, meterAnalyser = null;
function buildAudio() {
  boostedTrack = null; meterAnalyser = null;
  try {
    if (audioCtx) audioCtx.close().catch(() => {});
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = audioCtx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    const gain = audioCtx.createGain();
    gain.gain.value = Math.pow(10, Number(settings.micBoost) / 20);
    const limiter = audioCtx.createDynamicsCompressor();   // fast, hard compression: catches loud moments
    limiter.threshold.value = -10; limiter.knee.value = 0; limiter.ratio.value = 20;
    limiter.attack.value = 0.002; limiter.release.value = 0.2;
    const out = audioCtx.createGain();
    out.gain.value = 0.7;                                   // headroom so peaks stay below clipping
    const dest = audioCtx.createMediaStreamDestination();
    try { dest.channelCount = 1; } catch {}
    src.connect(gain); gain.connect(limiter); limiter.connect(out); out.connect(dest);
    meterAnalyser = audioCtx.createAnalyser();
    meterAnalyser.fftSize = 512;
    out.connect(meterAnalyser);
    if (Number(settings.micBoost) > 0) boostedTrack = dest.stream.getAudioTracks()[0];
  } catch (e) {
    diag("mic boost unavailable, recording raw mic: " + e.message);
  }
}
// The audio tracks to record: boosted if the boost is running, otherwise the raw mic.
function recAudioTracks() { return boostedTrack ? [boostedTrack] : stream.getAudioTracks(); }
// Browsers start audio suspended until a tap. Called from record / voice-note taps.
async function audioReady() {
  if (!audioCtx) return;
  if (audioCtx.state !== "running") { try { await audioCtx.resume(); } catch {} }
  if (boostedTrack && audioCtx.state !== "running") {
    boostedTrack = null;
    diag(`audio context ${audioCtx.state}: recording raw mic this time`);
  }
}

let meterStarted = false;
function startMeter() {
  if (meterStarted) return;
  meterStarted = true;
  const buf = new Uint8Array(512);
  const tick = () => {
    if (mode === "audio" && meterAnalyser) {
      meterAnalyser.getByteTimeDomainData(buf);
      let peak = 0;
      for (const x of buf) peak = Math.max(peak, Math.abs(x - 128));
      $("meterFill").style.width = Math.min(100, (peak / 128) * 140) + "%";
    }
    requestAnimationFrame(tick);
  };
  tick();
}

// ------------------------------------------------------------------ recording

let state = "idle";            // idle | recording | paused
let mode = "video";            // video | audio
let session = null;            // { path, mode, started, parts: [...] }
let current = null;            // { rec, up, part }
let wakeLock = null;
let lastFinishedSession = null;

function setState(s) {
  state = s;
  app.dataset.state = s;
  const idle = s === "idle", rec = s === "recording", paused = s === "paused";
  $("btnNotes").hidden = rec;
  $("btnPause").hidden = idle;
  $("btnPause").querySelector("span").textContent = paused ? "Resume" : "Pause";
  $("btnPause").setAttribute("aria-label", paused ? "Resume" : "Pause");
  $("pauseIcon").toggleAttribute("hidden", paused);
  $("resumeIcon").toggleAttribute("hidden", !paused);
  $("btnUpload").hidden = !idle;
  $("btnDeleteLast").hidden = !(paused && session && session.parts.some((p) => !p.deleted));
  $("btnFlip").disabled = !idle;
  $("shutter").setAttribute("aria-label", idle ? "Record" : "Finish recording");
  updateTimer();
  tpOnState();
}

function keptMs() {
  if (!session) return 0;
  let ms = 0;
  for (const p of session.parts) if (!p.deleted) ms += (p.endedMs || Date.now()) - p.startedMs;
  return ms;
}
function updateTimer() {
  $("timer").textContent = fmtTime(keptMs());
  const kept = session ? session.parts.filter((p) => !p.deleted).length : 0;
  $("partLabel").textContent = session && kept > 0 ? `part ${kept}` : "";
}
setInterval(() => { if (state === "recording") updateTimer(); }, 250);

async function startSession() {
  const st = stamp();
  session = {
    path: `${st.date}/${st.time}_${mode}_${slug(me && me.name)}`,
    mode,
    startedIso: st.iso,
    parts: [],
    voiceNotes: [],
    mime: mode === "video" ? videoMime : audioMime,
  };
  await audioReady();
  diag(`mic: ${boostedTrack ? "boost +" + settings.micBoost + " dB" : "raw"} (audio ${audioCtx ? audioCtx.state : "none"})`);
  await acquireWakeLock();
  showBanner("Keep the screen on and stay in this tab. Locking the phone or switching apps stops the recording.", 5000);
  startPart();
}

function startPart() {
  const isVideo = session.mode === "video";
  const mime = isVideo ? videoMime : audioMime;
  if (!mime) { showBanner("This browser can't record here."); return; }
  const src = isVideo ? new MediaStream([...stream.getVideoTracks(), ...recAudioTracks()]) : new MediaStream(recAudioTracks());
  const opts = { mimeType: mime, audioBitsPerSecond: 128000 };
  if (isVideo) opts.videoBitsPerSecond = Number(settings.bitrate);
  let rec;
  try { rec = new MediaRecorder(src, opts); }
  catch (e) { diag("MediaRecorder constructor failed: " + e.message); showBanner("Could not start recording: " + e.message); return; }

  const st = stamp();
  const n = session.parts.length + 1;
  const part = {
    n, startedIso: st.iso, startedMs: Date.now(), endedMs: null, deleted: false,
    path: `${session.path}/part-${pad(n)}_${st.time}.${extFor(mime)}`,
  };
  const up = new StreamUploader({ prefix: "camera", path: part.path, mime, clientTime: st.iso });
  part.up = up;
  session.parts.push(part);
  let chunkCount = 0, bytes = 0;
  rec.ondataavailable = (e) => {
    chunkCount++;
    bytes += e.data.size;
    if (chunkCount <= 3 || chunkCount % 15 === 0) diag(`chunk ${chunkCount} ${e.data.size} B part ${n} | collecting ${mb(up.collectingBytes)} sending ${mb(up.sendingBytes)}`);
    up.pushBlob(e.data);
  };
  rec.onstop = () => {
    if (!current || current.part === part) localStorage.removeItem("camRecording");
    const t0 = Date.now();
    diag(`recorder stopped part ${n} after ${chunkCount} chunks | left to send ${mb(up.waitingBytes)}`);
    up.finish().then(() => diag(`part ${n} fully uploaded ${((Date.now() - t0) / 1000).toFixed(1)} s after stopping`)).catch(() => {});
  };
  rec.onerror = (e) => {
    const why = e.error && (e.error.name + " " + e.error.message) || "unknown";
    diag("recorder error: " + why);
    // Refused right at the start with nothing recorded: the phone can't encode this
    // format/size. Quietly try the next option and keep recording.
    if (bytes === 0 && Date.now() - part.startedMs < 4000 && current && current.part === part) recoverFromEncoderError(part, mime);
    else interrupted("Recording error: " + (e.error && e.error.message || "unknown"));
  };
  diag(`start part ${n}: ${mime} ${opts.videoBitsPerSecond || ""} bps`);
  localStorage.setItem("camRecording", mime);
  flushDiag();   // send now: if this format crashes the page, this line still arrives
  try { rec.start(1000); }   // a chunk every second, so little is ever held back
  catch (e) { diag("rec.start failed: " + e.message); showBanner("Could not start recording: " + e.message); }
  current = { rec, up, part };
  setState("recording");
}

let startRetries = 0;
async function recoverFromEncoderError(part, mime) {
  current = null;
  session.parts = session.parts.filter((p) => p !== part);
  part.up.cancel();
  localStorage.removeItem("camRecording");
  if (++startRetries > 3) {
    setState("paused");
    showBanner("This phone couldn't start recording. Try another option in Settings → Recording format.", 10000);
    return;
  }
  const hw = !isSoftwareCodec(mime);
  const s = stream.getVideoTracks()[0] ? stream.getVideoTracks()[0].getSettings() : {};
  const shortSide = Math.min(s.width || 0, s.height || 0);
  if (hw && shortSide > 720 && !localStorage.getItem("camHwCap")) {
    // Many phone video chips can't do tall portrait 1080p but can do 720p.
    localStorage.setItem("camHwCap", "720");
    diag(`encoder refused ${mime} at ${s.width}x${s.height}; retrying the same format at 720p`);
  } else {
    const family = [WEBM_H264, WEBM_SOFT, MP4_VIDEO].find((f) => f.includes(mime)) || [mime];
    localStorage.setItem("camBadMimes", JSON.stringify([...new Set([...badMimes(), ...family])]));
    chooseFormats();
    diag(`encoder refused ${mime}; switching to ${videoMime}`);
  }
  session.mime = videoMime;
  try { await openCamera(); } catch (e) { diag("camera reopen failed: " + e.message); }
  startPart();
}

function stopPart() {
  if (!current) return;
  const { rec, part } = current;
  part.endedMs = Date.now();
  part.endedIso = isoLocal(new Date(part.endedMs));
  if (rec.state !== "inactive") rec.stop();
  current = null;
}

function pause() {
  if (state !== "recording") return;
  diag("pause");
  stopPart();
  setState("paused");
}

function resume() {
  if (state !== "paused") return;
  startPart();
}

async function deleteLastPart() {
  if (!session) return;
  const p = [...session.parts].reverse().find((x) => !x.deleted);
  if (!p) return;
  p.deleted = true;
  p.up.cancel();
  showBanner(`Deleted part ${p.n}.`, 2000);
  updateTimer();
  setState(state);
}

async function finishSession() {
  if (!session) return;
  diag("done");
  stopPart();
  const s = session;
  session = null;
  setState("idle");
  releaseWakeLock();
  lastFinishedSession = s;
  await writeSessionJson(s);
}

function sessionJson(s) {
  return {
    mode: s.mode,
    device: me && me.name,
    started_at: s.startedIso,
    mime: s.mime,
    bitrate: s.mode === "video" ? Number(settings.bitrate) : 128000,
    parts: s.parts.map((p) => ({
      part: p.n, file: p.path.split("/").pop(), started_at: p.startedIso, ended_at: p.endedIso || null,
      duration_s: p.endedMs ? +((p.endedMs - p.startedMs) / 1000).toFixed(2) : null, deleted: p.deleted,
    })),
    voice_notes: s.voiceNotes,
    teleprompter_script: tpText() || null,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}
async function writeSessionJson(s) {
  const data = new TextEncoder().encode(JSON.stringify(sessionJson(s), null, 2));
  try { await putSmall("camera", `${s.path}/session.json`, data, "application/json", isoLocal(new Date())); }
  catch (e) { showBanner("Could not save recording info: " + e.message); }
}

function interrupted(msg) {
  if (state === "recording") {
    pause();
    showBanner(msg + " Recording paused; everything so far is kept.");
  }
}

document.addEventListener("visibilitychange", () => {
  diag(`visibility ${document.hidden ? "hidden" : "visible"} state=${state}`);
  if (document.hidden) {
    if (state === "recording") interrupted("You left the app.");
  } else if (session) {
    acquireWakeLock();
    if (audioCtx && audioCtx.state !== "running") audioCtx.resume().catch(() => {});
  }
});

window.addEventListener("beforeunload", (e) => {
  if (state !== "idle" || totalWaiting() > 0) { e.preventDefault(); e.returnValue = ""; }
});

async function acquireWakeLock() {
  try {
    if ("wakeLock" in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    }
  } catch {}
}
function releaseWakeLock() { if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } }

// ------------------------------------------------------------------ status line

const fileJobs = new Set();   // { name, sent, size }

function totalWaiting() {
  let b = 0;
  for (const u of uploaders) b += u.waitingBytes;
  return b;
}
function updateStatus() {
  const el = $("status"), txt = $("statusText");
  const waiting = totalWaiting();
  let collecting = 0, sending = 0;
  for (const u of uploaders) { collecting += u.collectingBytes; sending += u.sendingBytes; }
  const files = [...fileJobs];
  el.className = "";
  let parts = [];
  if (!navigator.onLine) parts.push("Offline");
  // Recording fills a 5 MB piece, then sends it: the first number climbing to 5 and resetting is normal.
  if (collecting > 0) parts.push(`next piece ${(collecting / 1048576).toFixed(1)}/5 MB`);
  if (sending > 0) parts.push(`⬆ sending ${mb(sending)}`);
  if (files.length) {
    const sent = files.reduce((s, f) => s + f.sent, 0), size = files.reduce((s, f) => s + f.size, 0);
    parts.push(`${files.length} file${files.length > 1 ? "s" : ""} ${size ? Math.floor((sent / size) * 100) : 0}%`);
  }
  if (!parts.length) {
    txt.textContent = everUploaded ? "✓ All uploaded" : "Ready";
    el.className = everUploaded ? "ok" : "";
    return;
  }
  if (waiting > settings.warnMB * 1048576) {
    el.className = "bad";
    parts.push("upload is falling behind");
    if (!updateStatus.warned) { updateStatus.warned = true; diag(`BACKLOG WARNING: ${mb(sending)} sending, ${mb(collecting)} collecting, online=${navigator.onLine}`); }
  } else if (!navigator.onLine || netTrouble) {
    el.className = "warn";
  }
  txt.textContent = parts.join(" · ");
}
let everUploaded = false;
setInterval(() => { if (uploaders.size || fileJobs.size) everUploaded = true; updateStatus(); }, 500);
window.addEventListener("online", updateStatus);
window.addEventListener("offline", updateStatus);

let bannerTimer = null;
function showBanner(text, ms = 6000) {
  const b = $("banner");
  b.textContent = text;
  b.hidden = false;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => (b.hidden = true), ms);
}
$("banner").addEventListener("click", () => ($("banner").hidden = true));

// ------------------------------------------------------------------ picked files

async function uploadFile(file) {
  const when = new Date(file.lastModified || Date.now());
  const st = stamp(when);
  const clean = file.name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "file";
  const path = `${st.date}/${st.time}_${slug(me && me.name)}_${clean}`;
  const job = { name: file.name, sent: 0, size: file.size };
  fileJobs.add(job);
  try {
    if (file.size <= SINGLE_PUT_MAX) {
      await putSmall("uploads", path, file, file.type, st.iso);
      job.sent = file.size;
    } else {
      // Read straight from the picked file in exact part-size slices.
      const j = await withRetry(() => api("POST", "/api/uploads", { prefix: "uploads", path, mime: file.type, part_size: PART_SIZE, client_time: st.iso }), markTrouble);
      const etags = [];
      const count = Math.ceil(file.size / PART_SIZE);
      for (let n = 1; n <= count; n++) {
        const slice = file.slice((n - 1) * PART_SIZE, Math.min(file.size, n * PART_SIZE));
        const res = await withRetry(() => api("PUT", `/api/uploads/${j.id}/parts/${n}${n === count ? "?last=1" : ""}`, slice,
          { "Content-Type": "application/octet-stream" }), markTrouble);
        etags.push({ partNumber: res.partNumber, etag: res.etag });
        job.sent += slice.size;
      }
      await withRetry(() => api("POST", `/api/uploads/${j.id}/complete`, { parts: etags }), markTrouble);
    }
    showBanner(`Uploaded ${file.name}`, 2500);
  } catch (e) {
    showBanner(`Could not upload ${file.name}: ${e.message}`);
  } finally {
    fileJobs.delete(job);
    everUploaded = true;
  }
}
$("btnUpload").addEventListener("click", () => $("filePick").click());
$("filePick").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  for (const f of files) await uploadFile(f);
});

// ------------------------------------------------------------------ notes

let voice = null;   // { rec, chunks, started }

function voiceTargetText() {
  const s = session || lastFinishedSession;
  if (!s) return "No recording yet: the voice note is saved on its own.";
  const t = s.startedIso.slice(11, 16);
  return `Will be attached to the ${s.mode} recording from ${t}${session ? " (in progress)" : ""}.`;
}

async function toggleVoice() {
  const btn = $("btnVoice");
  if (voice) {
    voice.rec.stop();
    return;
  }
  if (!audioMime) { showBanner("This browser can't record audio."); return; }
  const target = session || lastFinishedSession;
  const st = stamp();
  const chunks = [];
  await audioReady();
  const rec = new MediaRecorder(new MediaStream(recAudioTracks()), { mimeType: audioMime, audioBitsPerSecond: 96000 });
  voice = { rec, chunks, st, target };
  let chain = Promise.resolve();
  rec.ondataavailable = (e) => { if (e.data.size) chain = chain.then(() => e.data.arrayBuffer()).then((b) => chunks.push(new Uint8Array(b))); };
  rec.onstop = async () => {
    await chain;
    voice = null;
    btn.textContent = "● Record voice note";
    btn.classList.remove("live");
    const size = chunks.reduce((s, c) => s + c.byteLength, 0);
    const data = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) { data.set(c, off); off += c.byteLength; }
    chunks.length = 0;
    const ext = extFor(audioMime);
    const path = target ? `${target.path}/voicenote_${st.time}.${ext}` : `${st.date}/${st.time}_${slug(me && me.name)}_voicenote.${ext}`;
    const li = document.createElement("li");
    li.textContent = `${st.iso.slice(11, 19)} · uploading…`;
    $("voiceList").prepend(li);
    try {
      await putSmall(target ? "camera" : "notes", path, data, audioMime, st.iso);
      li.textContent = `${st.iso.slice(11, 19)} · saved${target ? " with recording" : ""}`;
      if (target) {
        target.voiceNotes.push({ file: path.split("/").pop(), recorded_at: st.iso });
        if (target !== session) await writeSessionJson(target);   // a live session writes its JSON when it finishes
      }
    } catch (e) {
      li.textContent = `${st.iso.slice(11, 19)} · failed: ${e.message}`;
    }
  };
  rec.start(1000);
  btn.textContent = "■ Stop voice note";
  btn.classList.add("live");
}

$("btnVoice").addEventListener("click", toggleVoice);
$("noteText").value = localStorage.getItem("camNoteDraft") || "";
$("noteText").addEventListener("input", () => localStorage.setItem("camNoteDraft", $("noteText").value));
$("btnSaveNote").addEventListener("click", async () => {
  const text = $("noteText").value.trim();
  if (!text) return;
  const st = stamp();
  $("btnSaveNote").disabled = true;
  $("noteMsg").textContent = "Saving…";
  try {
    await putSmall("notes", `${st.date}/${st.time}_${slug(me && me.name)}.md`, new TextEncoder().encode(`# Note ${st.iso}\n\n${text}\n`), "text/markdown", st.iso);
    $("noteText").value = "";
    localStorage.removeItem("camNoteDraft");
    $("noteMsg").textContent = `Saved at ${st.iso.slice(11, 16)}.`;
  } catch (e) {
    $("noteMsg").textContent = "Could not save: " + e.message;
  } finally {
    $("btnSaveNote").disabled = false;
  }
});

// ------------------------------------------------------------------ teleprompter

let tpOn = false, tpRunning = false, tpY = 0, tpLast = 0;
const tpText = () => localStorage.getItem("camScript") || "";

function tpRender() {
  $("prompterText").textContent = tpText() || "Tap Edit to add your script.";
  $("prompterText").style.fontSize = settings.tpSize + "px";
  $("tpSpeed").textContent = `speed ${settings.tpSpeed}`;
  $("tpPlay").textContent = tpRunning ? "❚❚" : "▶";
  $("tpPlay").classList.toggle("on", tpRunning);
}
function tpFrame(t) {
  if (!tpRunning) return;
  const dt = tpLast ? (t - tpLast) / 1000 : 0;
  tpLast = t;
  const max = Math.max(0, $("prompterText").scrollHeight - $("prompterViewport").clientHeight * 0.5);
  tpY = Math.min(max, tpY + dt * settings.tpSpeed * 12);
  $("prompterText").style.transform = `translateY(${-tpY}px)`;
  requestAnimationFrame(tpFrame);
}
function tpSetRunning(on) {
  if (on === tpRunning) return;
  tpRunning = on;
  tpLast = 0;
  if (on) requestAnimationFrame(tpFrame);
  tpRender();
}
// Scrolling follows the recording: starts with it, stops when paused.
function tpOnState() { if (tpOn) tpSetRunning(state === "recording"); }

$("btnPrompter").addEventListener("click", () => {
  tpOn = !tpOn;
  $("prompter").hidden = !tpOn;
  $("btnPrompter").classList.toggle("on", tpOn);
  if (!tpOn) tpSetRunning(false);
  tpRender();
});
$("tpPlay").addEventListener("click", () => tpSetRunning(!tpRunning));
$("prompterViewport").addEventListener("click", () => tpSetRunning(!tpRunning));
$("tpSlower").addEventListener("click", () => { settings.tpSpeed = Math.max(1, settings.tpSpeed - 1); saveSettings(); tpRender(); });
$("tpFaster").addEventListener("click", () => { settings.tpSpeed = Math.min(15, settings.tpSpeed + 1); saveSettings(); tpRender(); });
$("tpSmaller").addEventListener("click", () => { settings.tpSize = Math.max(16, settings.tpSize - 4); saveSettings(); tpRender(); });
$("tpBigger").addEventListener("click", () => { settings.tpSize = Math.min(64, settings.tpSize + 4); saveSettings(); tpRender(); });
$("tpRestart").addEventListener("click", () => { tpY = 0; $("prompterText").style.transform = "translateY(0)"; });
$("tpEdit").addEventListener("click", () => { $("scriptText").value = tpText(); openSheet("scriptSheet"); });
$("scriptText").addEventListener("input", () => { localStorage.setItem("camScript", $("scriptText").value); tpRender(); });

// ------------------------------------------------------------------ sheets, settings, guests

function openSheet(id) { $(id).hidden = false; }
document.querySelectorAll(".sheet").forEach((sh) => {
  sh.addEventListener("click", (e) => { if (e.target === sh || e.target.hasAttribute("data-close")) sh.hidden = true; });
});

const openNotes = () => { $("voiceTarget").textContent = voiceTargetText(); openSheet("notesSheet"); };
$("btnNotes").addEventListener("click", openNotes);
$("btnSettings").addEventListener("click", () => openSheet("settingsSheet"));

$("setBitrate").value = String(settings.bitrate);
$("setRes").value = String(settings.res);
$("setWarn").value = String(settings.warnMB);
$("setMic").value = String(settings.micBoost);
$("setMic").addEventListener("change", (e) => {
  settings.micBoost = Number(e.target.value); saveSettings();
  if (state === "idle" && stream) buildAudio();
});
$("setFormat").value = settings.format;
$("setFormat").addEventListener("change", async (e) => {
  settings.format = e.target.value; saveSettings();
  localStorage.removeItem("camBadMimes");    // a manual choice resets the crash guard
  localStorage.removeItem("camHwCap");
  chooseFormats();
  if (state === "idle") await openCamera().catch(() => {});
});
$("setBitrate").addEventListener("change", (e) => { settings.bitrate = Number(e.target.value); saveSettings(); });
$("setWarn").addEventListener("change", (e) => { settings.warnMB = Number(e.target.value); saveSettings(); });
$("setRes").addEventListener("change", async (e) => {
  settings.res = Number(e.target.value); saveSettings();
  if (state === "idle") await openCamera().catch((err) => showBanner("Camera: " + err.message));
});

let guestSeconds = 86400;
document.querySelectorAll("#guestLen .chip").forEach((c) => c.addEventListener("click", () => {
  document.querySelectorAll("#guestLen .chip").forEach((x) => x.classList.toggle("on", x === c));
  $("guestCustom").hidden = c.dataset.sec !== "custom";
  guestSeconds = c.dataset.sec === "custom" ? "custom" : Number(c.dataset.sec);
}));
$("btnGuest").addEventListener("click", async () => {
  const seconds = guestSeconds === "custom" ? Number($("guestNum").value) * Number($("guestUnit").value) : guestSeconds;
  $("btnGuest").disabled = true;
  try {
    const j = await api("POST", "/api/guest-codes", { seconds, label: $("guestLabel").value });
    $("guestOut").hidden = false;
    $("guestCode").textContent = j.code;
    const days = j.access_seconds / 86400;
    const len = days >= 1 ? `${+days.toFixed(1)} day${days === 1 ? "" : "s"}` : `${Math.round(j.access_seconds / 3600)} hours`;
    $("guestInfo").textContent = `Use within 30 minutes (by ${new Date(j.redeem_by * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}). Gives ${len} of access${j.label ? ` for ${j.label}` : ""}. Single use.`;
  } catch (e) {
    showBanner(e.message);
  } finally {
    $("btnGuest").disabled = false;
  }
});

// ------------------------------------------------------------------ controls

$("shutter").addEventListener("click", async () => {
  if (state === "idle") await startSession();
  else finishSession();
});
$("btnPause").addEventListener("click", () => (state === "recording" ? pause() : resume()));
$("btnDeleteLast").addEventListener("click", deleteLastPart);
$("btnFlip").addEventListener("click", async () => {
  if (state !== "idle") return;
  settings.facing = settings.facing === "user" ? "environment" : "user";
  saveSettings();
  await openCamera().catch((e) => showBanner("Camera: " + e.message));
});
document.querySelectorAll(".mode").forEach((b) => b.addEventListener("click", () => {
  if (state !== "idle") return;
  mode = b.dataset.mode;
  app.dataset.mode = mode;
  document.querySelectorAll(".mode").forEach((x) => x.classList.toggle("on", x === b));
}));

function notPaired() {
  if (state !== "idle") return;     // never yank the page mid-recording
  location.replace("/pair");
}

// ------------------------------------------------------------------ start

const IS_APPLE = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent) && !/Chrome|CriOS|Android/.test(navigator.userAgent) || /iPhone|iPad|iPod/.test(navigator.userAgent);
const MP4_VIDEO = ["video/mp4;codecs=avc1.42E01F,mp4a.40.2", "video/mp4;codecs=avc1.4d0028,mp4a.40.2", "video/mp4"];
// H.264 inside WebM: uses the phone's hardware video encoder, without Chrome's newer MP4 writer.
const WEBM_H264 = ["video/webm;codecs=h264,opus", "video/webm;codecs=avc1,opus", "video/x-matroska;codecs=avc1,opus"];
// VP8/VP9 are encoded in software on most phones: fine at 720p, too slow at 1080p (2.7 fps on a real phone).
const WEBM_SOFT = ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm"];
const MP4_AUDIO = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4"];
const WEBM_AUDIO = ["audio/webm;codecs=opus", "audio/webm"];

// Order of preference. Apple: MP4 (H.264). Others: H.264 in WebM, then VP8 at 720p, then MP4
// (Chrome's MP4 recorder crashed the page on a real Android phone). Settings can force one.
const isSoftwareCodec = (m) => /vp8|vp9/.test(m) || m === "video/webm";
const badMimes = () => JSON.parse(localStorage.getItem("camBadMimes") || "[]");
function chooseFormats() {
  const order = {
    h264: [...WEBM_H264, ...MP4_VIDEO, ...WEBM_SOFT],
    vp8: [...WEBM_SOFT, ...WEBM_H264, ...MP4_VIDEO],
    mp4: [...MP4_VIDEO, ...WEBM_H264, ...WEBM_SOFT],
    auto: IS_APPLE ? [...MP4_VIDEO, ...WEBM_H264, ...WEBM_SOFT] : [...WEBM_H264, ...WEBM_SOFT, ...MP4_VIDEO],
  }[settings.format] || [];
  const bad = badMimes();
  videoMime = pickMime(order.filter((m) => !bad.includes(m)));
  const audio = IS_APPLE || settings.format === "mp4" ? [...MP4_AUDIO, ...WEBM_AUDIO] : [...WEBM_AUDIO, ...MP4_AUDIO];
  audioMime = pickMime(audio.filter((m) => !bad.includes(m)));
}
// Crash guard: remember the format while a recording runs. If the page dies without the
// recorder stopping (a crash), the next visit skips that format.
function crashGuardCheck() {
  const was = localStorage.getItem("camRecording");
  if (!was) return;
  localStorage.removeItem("camRecording");
  // Skip the whole family (e.g. every H.264-in-WebM spelling), not just the one name.
  const family = [WEBM_H264, WEBM_SOFT, MP4_VIDEO].find((f) => f.includes(was)) || [was];
  localStorage.setItem("camBadMimes", JSON.stringify([...new Set([...badMimes(), ...family])]));
  diag(`previous recording with ${was} never stopped (crash?) - skipping that format from now on`);
  setTimeout(() => showBanner("The last recording crashed, so this phone will use a different video format now.", 8000), 500);
}

(async function init() {
  sessionStorage.removeItem("camReloaded");
  if (localStorage.getItem("camFormatVer") !== "2") {
    localStorage.removeItem("camBadMimes"); localStorage.removeItem("camHwCap");
    localStorage.setItem("camFormatVer", "2");
  }
  crashGuardCheck();
  chooseFormats();
  tpRender();
  setState("idle");
  updateStatus();
  try {
    me = await api("GET", "/api/me");
    $("whoami").textContent = me.role === "owner"
      ? `This device: ${me.name} (owner).`
      : `Guest access until ${new Date(me.expires_at * 1000).toLocaleString()}.`;
    $("guestSection").hidden = me.role !== "owner";
  } catch { return; }
  diag(`page loaded: ${navigator.userAgent} | video=${videoMime} audio=${audioMime} | ${screen.width}x${screen.height} mem=${navigator.deviceMemory || "?"}GB standalone=${matchMedia("(display-mode: standalone)").matches}`);
  try {
    await openCamera();
    diag("camera: " + $("codecInfo").textContent);
  } catch (e) {
    diag("camera failed: " + e.message);
    showBanner("Camera or microphone blocked: " + e.message + ". Allow access in the browser settings and reload.", 15000);
  }
})();

// Test hook (used by the automated browser test only; harmless otherwise).
window.__cam = { get state() { return state; }, totalWaiting, uploaders, get session() { return session; }, get last() { return lastFinishedSession; }, get mimes() { return { videoMime, audioMime }; } };
