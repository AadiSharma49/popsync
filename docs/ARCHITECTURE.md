# Popsync: how it is built

**One line:** watch any movie, series or anime together from different places, each on your own device and earphones, kept in sync, with the host in control.

## The idea (USP)
Most tools are either screen share (blurry, one person's bandwidth) or a browser extension (one site, desktop only). Popsync works three ways in the same room, so friends are never blocked by their device or service:
1. **Hosted** movie: host uploads once, everyone streams it from the server (browser, Windows app, Android app). Sharp, nothing to install.
2. **Sync mode** for DRM services (JioHotstar, Netflix, Prime...): everyone plays it in their own account. Popsync gives ready check, countdown, pause/seek cues, shared clock.
3. **Live share** for anything else (NetMirror-style sites): screen share through the Windows or Android app.
On top of that: a per-person language layer (subtitles for everyone, plus on-device Hindi voice "Dub"), scheduled party lobby, Sync button for late joiners, local watch history.

## Files
| File | Purpose |
|---|---|
| `server.js` | Express + Socket.IO. Rooms in memory, playback clock, host/controller rules, chat, platform cues, WebRTC signalling, uploads (`/api/upload`, `/u/:file`), subtitles (`/api/subtitle`, `/s/:room/:id`), AI subtitles, schedule, rate limit |
| `ai-subs.js` | SRT/VTT parsing; optional AI subtitles: ffmpeg -> Whisper -> translate. Uses `GROQ_API_KEY` (free) or `OPENAI_API_KEY` |
| `media-cache.js` | Downloads the free open movies once, serves them with range requests |
| `public/index.html`, `landing.*`, `theme.js`, `base.css` | Landing page, theme |
| `public/app.html`, `app.js`, `style.css` | The app (all modes, controls, chat, dub, history). Used unchanged by browser, Windows and Android |
| `public/catalog.js` | Free film list and platform list |
| `electron/*` | Popsync Host for Windows: web app plus a capturable "site" window with remote play/pause/seek |
| `android/*` | Popsync Cast: native app that shares one app's screen and audio into a room (MediaProjection + WebRTC) |
| `.github/workflows` | Builds the Windows installer and Android APK |
| `render.yaml` | Hosting on Render |

## How sync works
The server holds each room's playback as `{playing, position, updatedAt, rate}`. Clients compute the live position from that plus a measured clock offset, and correct drift by nudging or seeking. Only the host (or people the host gives control) can change it.

## Dub (lightweight by design)
No server GPU. The AI step only makes a translated subtitle track (cheap, one pass). "Dub" then runs on each viewer's own device: the browser's built-in speech voice reads the cues at the right time, speeding up for long lines and lowering the movie's original volume. Tradeoffs: voice quality is the device's voice, one voice for all characters.

## Production gaps (honest list)
- Rooms and uploads live in server memory/disk: one server, lost on restart. Next: Redis + object storage (R2/S3) + CDN.
- No accounts: history is per device. Next: Google login.
- Screen share needs a TURN relay on strict networks (only STUN today).
- Uploads: 3 GB cap, no virus/format transcoding, no HLS yet.
- No automated tests, no error monitoring.
- Streaming copyrighted films you do not own rights to is the host's responsibility; add terms and a takedown contact before public launch.

## Accounts, devices, private library, AI story
- `auth.js`: Clerk sign-in on the website. Apps (Windows) never ask for a password: they show a code, the user approves it on `/link` in their browser, and the app gets its own revocable device token (stored hashed in `.data/devices.json`). `LOGIN_REQUIRED=1` forces sign-in for everyone; `APPS_NEED_PRO=1` makes the apps need a Clerk user whose `publicMetadata.plan` is `"pro"`.
- `library.js`: each account has a private library (`.data/library/<hash of user>/`, 2 GB default quota via `LIB_QUOTA_MB`). Only the owner can list, delete or play it. When the owner puts an item on in a room, people in that room can stream it only while it is the room's current movie.
- AI story (`story:make`): host gives an idea, the AI writes a 6-scene original story in the chosen language, everyone follows scene by scene and each device can read it aloud. Needs `GROQ_API_KEY` or `OPENAI_API_KEY`.
- Android: the native app still joins without an account. Adding the same device-link sign-in to the Kotlin app is the next step.

## Environment variables
`CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` (from the Clerk dashboard; `.env.local` locally, Render env on the server), `GROQ_API_KEY`, optional `LOGIN_REQUIRED`, `APPS_NEED_PRO`, `LIB_QUOTA_MB`.

## Stories platform (`/stories`)
- `stories.js` + `public/discover.*`: people generate a story series with AI (idea, language, genre, rating), review the draft, publish, add episodes, and others browse Hot/New rows, filter by genre, like, report, listen (device voice) or "Watch together" (`/app?story=ID` opens a room with the story loaded for everyone).
- Safety: the writer prompt forbids explicit sexual content, anything sexual involving under-18s, non-consent as romance, real people, copyrighted characters, hate and crime/self-harm instructions. An AI moderation check runs before publishing and fails closed. Three reports hide a story pending review. There is no human review tool yet: build one before a public launch.
- 18+ section: only signed-in users who confirmed they are adults (stored server-side in `.data/stories.json`) can list, open or load mature stories. This is self-declaration, not ID verification.
- Covers are generated gradients, not images. Real poster art needs an image service (paid) or creator uploads.
- Data lives in `.data/` on one server's disk. Move to a database (Neon Postgres is available to you) before real traffic.
