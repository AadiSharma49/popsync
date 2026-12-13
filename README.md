# 🍿 Popsync

Watch together, anywhere. Everyone watches on their own device with their own earphones, kept in sync.

## Run it
```
npm install
npm start
```
- Landing page: http://localhost:3000
- App: http://localhost:3000/app · invite links look like `/join/ABC123`
- Phones on the same Wi-Fi: use the "Phones on Wi-Fi" address it prints (allow Node through Windows Firewall).

## Ways to watch
| Mode | How it works |
|---|---|
| **Free movies** | One tap. Open Blender films (CC BY). The server downloads each film once into `.cache/media/` and serves it to everyone with seeking support. |
| **Platform** (JioHotstar, Netflix, Prime, YouTube…) | Everyone opens the movie on their own account. Popsync gives a ready check, a 5-4-3-2-1 countdown (beeps and vibration), "pause everyone" / "go to 45:12" signals and a shared room clock. |
| **My file** | Everyone picks their own copy of the same file. Nothing is uploaded. |
| **Link** | A direct .mp4/.webm URL. |
| **Screen share** | Share one tab, one app window or the whole screen live (WebRTC, from Chrome/Edge on a computer). |

Streaming apps (JioHotstar, Netflix…) protect their video with DRM, so it can't be screen-shared or re-streamed. That's why platform mode syncs people instead of video.

## Features
- Host controls: "Only me" or "Everyone", give control to a person, transfer host, remove people
- Per-person: Fit / Crop / Stretch, volume, subtitles (.srt/.vtt), fullscreen
- Chat with download (.txt / .json)
- Auto-rejoin after refresh or network drop

## Files
- `server.js`: rooms, sync, chat, platform cues, WebRTC signaling
- `media-cache.js`: download-once cache for free movies (range requests)
- `public/index.html`, `landing.*`: landing page
- `public/app.html`, `app.js`, `style.css`: the app
- `public/catalog.js`: free movie list and streaming platforms

## Roadmap
- [ ] Put it online (https) so friends anywhere can join, plus a TURN relay for screen share
- [ ] AI watch notes from chat and movie
- [ ] Browser extension for automatic JioHotstar/Netflix sync on desktop
- [ ] Android app for sharing one app's screen from a phone
