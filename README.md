# Video to R2: a private phone camera for an AI editing pipeline

A tiny website that opens straight to a camera on your phone. It records video (or audio), and streams the recording into Cloudflare R2 **while you are still recording**. Only devices you have paired can use it. There are no usernames, passwords or email logins.

It is the "capture" end of a bigger setup: footage lands in R2, then Claude (an AI assistant) picks it up from there. It cuts pauses and bad takes on cheap rented GPUs, puts clips in order, and can also turn footage into Gaussian splats (3D scenes). Nothing ever has to be copied to a personal computer.

## What it does

- **Camera first.** Open the page and you're looking at the camera. Tap the red button to record. Video only, no photos.
- **Buttons.** The middle button starts a recording and finishes it. The right button pauses and resumes.
- **Pause, and throw away the last part.** Pause ends the current part. While paused you can delete it, as many times back as you like, then resume. Every part has start and end timestamps, so everything can be put in order later.
- **Teleprompter overlay.** Paste a script, and it scrolls while you record and stops when you pause. Speed and text size are adjustable. It is only drawn on screen and never ends up in the video.
- **Audio mode** for audio-only recordings.
- **Notes (bottom left).** A voice note is saved *with* the recording it's about. Written notes are saved separately, as general notes.
- **Upload (bottom right).** Send existing videos and images from the phone. Big files go up in pieces.
- **Upload status on screen.** It shows how much is still waiting to upload, and turns red if the backlog grows past a limit (50 MB by default).
- **Keeps the screen awake** while recording, and warns that locking the phone or switching apps stops the recording.
- **Guest access.** The owner can make a one-time guest code for 1 day, 7 days, 30 days or a custom length. Guests can record and upload, nothing else.
- **Installable.** Use "Add to Home Screen" and it opens full-screen like an app.

## Why it's built this way

### One Cloudflare Worker instead of a server

The first plan was a small app on a VPS, reachable through a Cloudflare Tunnel. We moved everything into a **Cloudflare Worker**, with **D1** (SQLite) for devices and codes and **R2** for the files, for these reasons:

- The VPS in this setup is tiny (1 CPU, 1 GB RAM). If the camera depends on it, a busy or rebooting VPS breaks recordings. Workers run on Cloudflare's network, close to the phone.
- The Worker has a direct binding to the R2 bucket, so no storage keys ever reach the phone.
- It fits the free plan: Worker requests up to 100 MB (parts here are 5 MB), D1 limits that are plenty when "last seen" is written at most hourly, and R2 egress is free.
- There's no tunnel or server to keep running, and the free `workers.dev` address has HTTPS with a fixed name, so a custom domain is optional.

### Recording straight into R2 multipart uploads

R2 (like S3) accepts big files as a *multipart upload*. The phone cuts the recording into **parts of exactly 5 MiB**, sends each one through the Worker, and the Worker finishes the file at the end.

- **"Exactly", not "at least".** R2 requires every part except the last to be the same size. If they differ, joining the parts fails at the end. So the browser collects the recorder's one-second chunks and cuts them at exact byte boundaries. Only the final part is smaller.
- **Memory only, never the phone's storage.** Each chunk is kept in memory as plain bytes (not Blobs, which a browser may page to disk), and dropped as soon as R2 confirms that part. Nothing is written to the phone.
- **Uploading during recording** means that when you press Done, almost everything is already in R2. On a normal connection, at most about one part (around 5 MB) is ever waiting.
- **Retries are safe.** Sending the same part number again replaces it, so a dropped connection just means "try again". The page waits for the network to come back.
- **2.5 Mbps by default** (adjustable) keeps data use and upload backlog low. 1080p at that rate is fine for talking to camera.

Each pause starts a **new file** instead of using the recorder's built-in pause. That is what makes "delete last part" simple: the part is its own upload, so deleting it means cancelling that upload or deleting that file. It also matches how the editing works, where the last take wins.

### Pairing instead of accounts

- A command on the owner's machine (`pair <device-name>`) prints a code like `482-913`. It works **once**, expires after **10 minutes**, and the database stores only an HMAC of it, never the code itself.
- Entering it on the site swaps it for a **256-bit random session token**. The code is deleted in the same database statement (`DELETE ... RETURNING`), so two people can't both use it.
- **Pairing only works while a code is waiting.** Outside those windows the site doesn't check codes at all. The reply looks the same either way, so an outsider can't tell when a window is open.
- **Wrong codes are rate-limited**: 5 per IP address per 15 minutes, and 60 for the whole site per hour. A 6-digit code has a million possibilities, so without a limit it could be guessed within the window.
- `unpair <device-name>` revokes a device. `list-devices` shows every device with its type, when it was paired and when it was last seen.

### The session cookie

- `__Host-cam`, with `HttpOnly; Secure; SameSite=Lax; Path=/`. The `__Host-` prefix means the browser only accepts it over HTTPS, for this exact host, on `/`.
- The server stores only a SHA-256 hash of the token. Every request (the page, its script, the API and each upload part) is checked against the database. Without a valid token you get the pairing page or a 401, and nothing else.
- **Owners:** 400 days, which is Chrome's maximum cookie lifetime, renewed on each visit, so it never expires while you keep using it.
- **Guests:** a hard expiry set by the owner. It is never renewed, and the server enforces it rather than trusting the cookie's lifetime.
- **Why `Lax` and not `Strict`:** we started with `Strict`. But opening the site from the home-screen icon or a link in another app counts as coming from outside, so the browser left the cookie off, and a paired phone saw the pairing screen flash on every launch. `Lax` sends the cookie on those top-level visits, but still not on cross-site form posts or embedded requests. Every API write also requires a custom `X-Cam: 1` header, which another site can't send without a CORS preflight that this site never allows. So cross-site request forgery stays blocked.
- As a backup, the pairing page stays blank while it quietly checks `/api/me`. A paired device goes straight to the camera, and the code form only appears if the device really isn't paired.

### Installable app (PWA)

The page has a web app manifest and icons, so "Add to Home Screen" opens it full-screen. Browsers fetch the manifest **without cookies**, so the manifest and icons are the only files served without a session. They contain nothing private. There is deliberately **no service worker**: caching pages offline would fight the "check every request" rule, and recordings must not be stored on the phone anyway.

On iPhone, a Home Screen app keeps **its own cookies**, separate from Safari. Pair once inside the Home Screen app too.

## How files are laid out in R2

```
camera/2026-12-15/153012_video_my-phone/
    part-01_153012.mp4
    part-03_153140.mp4        <- part 02 was deleted
    voicenote_153301.m4a
    session.json              <- parts with timestamps, durations, deleted flags, voice notes, the teleprompter script
uploads/2026-12-15/101500_my-phone_IMG_0042.jpg     <- name uses the file's own date
notes/2026-12-15/160200_my-phone.md
```

Folder and file names are local time, which sorts in recording order. `session.json` also records the time zone. Each object also stores the device name and both the phone's and the server's clock in its metadata.

## Microphone boost

Recording with echo cancellation off keeps voices natural. But on Android it also opens the microphone in a low-gain mode and ignores the browser's auto-gain, so recordings came out 30–45 dB quieter than the phone's own camera app. Very quiet audio also compresses worse, so boosting it later brings up hiss.

The page therefore runs the microphone through Web Audio before recording: a gain stage (+24 dB by default; Off, +12 or +30 in Settings), then a fast limiter, so loud moments don't distort. In testing, a −43 dB signal (about the test phone's level) came out at −16 dB, and a loud signal was held to a −4 dB peak with no clipping. If the audio engine isn't running when you press record, the page records the raw microphone rather than silence, and logs it.

## Picking a video format

This took real-phone testing to get right:

1. **MP4 on Android** (Chrome's newer MP4 recorder) crashed the page as soon as recording started or stopped.
2. **WebM with VP8** worked, but VP8 is encoded by the phone's CPU in software. At 1080×1920 the phone managed only **2.7 frames per second**, a slideshow, although the sound was perfect.
3. **H.264 inside WebM** uses the phone's hardware video encoder without the MP4 writer. In testing it held a steady 30 fps with no gaps, even while uploading.

So the order is: Apple devices use MP4 (H.264). Everything else uses H.264-in-WebM, then VP8 (capped at 720p so the CPU can keep up), then MP4.

**Encoder refusals:** some phone video chips refuse a format at a certain size. The test phone's chip accepted H.264 but refused it at 1080×1920 ("encoder configuration not supported"). When a recording fails right at the start with nothing recorded, the page quietly retries without you tapping again: first the same format at 720p, then the next format. It remembers what worked for next time. `test/encoder-refusal.mjs` simulates both cases.

**Crash guard:** while a recording runs, the page notes the format in local storage, and clears the note when the recorder stops or the tab closes normally. If a visit starts and the note is still there, the last recording crashed. The page then skips that whole format family (every spelling of H.264-in-WebM, for example) and shows a short message. Choosing a format by hand in Settings resets this.

## Diagnostics

The page reports its own events (no audio or video) to the server: which format it chose, the browser, when recording starts and stops, chunk sizes, confirmed parts, retries and any JavaScript errors. Each line is sent right away with `keepalive`, so the last lines still arrive if the tab crashes. Read them with `bin/cam logs` (they're kept for 14 days). The Worker also has Cloudflare's Workers Logs turned on for server-side errors.

## Testing, and what it showed

`test/e2e.mjs` drives real Chrome with a fake camera and microphone. It checks pairing (including single use), cookie flags and lifetimes, recording with pauses, deleting a part, voice and written notes, file uploads (small and multipart), the teleprompter, guest codes and guest limits, and that missing or forged tokens get nothing. `test/analyze.py` checks recordings for frame gaps, audio holes and decode errors.

All of those checks pass. One finding worth knowing, from before H.264 became the default:

- On a 1-CPU, 1 GB VPS running Chrome with a software video encoder, the video froze for about 1.5 s whenever a 5 MB part was sent.
- A control test showed it is not the upload code itself: a plain 5 MB upload, with none of this code involved, caused the same freeze while the software encoder was running.
- It turned out to be the software VP8/VP9 encoder competing for the CPU. With H.264 the same test on the same machine runs at a steady 30 fps with no gaps.
- Every part also holds its first frame for about half a second while the browser's recorder starts.

## Setup

You need a Cloudflare account, an R2 bucket, Node.js 22+, and an API token with these account permissions: **Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, Account Settings Read**.

```bash
npm install
export CLOUDFLARE_API_TOKEN=...   CLOUDFLARE_ACCOUNT_ID=...

npx wrangler d1 create camera            # put the printed database_id into wrangler.toml
# also set bucket_name in wrangler.toml to your R2 bucket
npx wrangler d1 execute camera --remote --file schema.sql
npx wrangler deploy

# secret used to hash pairing codes; the pair command needs the same value
mkdir -p ~/.config/camera ~/.config/cloudflare
head -c 32 /dev/urandom | base64 > ~/.config/camera/pepper
npx wrangler secret put CODE_PEPPER < ~/.config/camera/pepper

# the pair command reads your Cloudflare credentials from here
printf %s "$CLOUDFLARE_API_TOKEN" > ~/.config/cloudflare/api_token
printf %s "$CLOUDFLARE_ACCOUNT_ID" > ~/.config/cloudflare/account_id
chmod 600 ~/.config/camera/pepper ~/.config/cloudflare/*
```

Then pair your phone:

```bash
bin/cam pair my-phone        # prints a code, valid 10 minutes
bin/cam list-devices
bin/cam unpair my-phone
bin/cam logs 100         # the page's own event log, for debugging
```

You can link these as plain `pair`, `unpair` and `list-devices` commands. Add `--local` to any of them to work against `wrangler dev` instead of the live database.

**Local testing:** create a `.dev.vars` file containing `CODE_PEPPER=<same value>`, run `npm run db:local`, then `npx wrangler dev`. For the browser test, put a fake camera clip at `test/media/fake.y4m` and fake audio at `test/media/fake.wav`, for example made with ffmpeg's `testsrc` and `sine` sources. Then run `node test/e2e.mjs`.

## Known limits

- Phone browsers stop recording when the screen locks or you switch apps. The page keeps the screen awake, pauses cleanly if that happens, and keeps everything recorded so far.
- If the browser tab is closed while parts are still waiting, those parts are lost, because they only existed in memory. That is the trade-off for never writing recordings to the phone. The status line shows when everything is safely uploaded.
- **Format** (also covered under "Picking a video format" above): Apple devices record MP4; Android and Chrome record H.264 inside WebM. Settings can force a format.
  - Browser-made WebM files don't store their total length in the header. ffmpeg handles them fine; remux with `-c copy` if a tool wants the duration.

## Files

| Path | What it is |
|---|---|
| `src/worker.js` | The Worker: session checks, pairing, guest codes, uploads, and the pairing page |
| `public/` | The camera page (`index.html`, `app.js`, `style.css`), manifest and icons |
| `schema.sql` | D1 tables: devices, codes, rate-limit counters, uploads, diagnostics log |
| `bin/cam`, `bin/cam.mjs` | The `pair` / `unpair` / `list-devices` command line |
| `test/` | Browser end-to-end test and recording analyzer |
