# SyncWave v2.0 — Live Host Audio Broadcast & Multi-Device Sync

**SyncWave v2.0** makes **live host system-audio broadcast** (any non-DRM audio playing on an Android 10+ phone or Windows/macOS/ChromeOS laptop) the primary room feature via peer-to-peer WebRTC Stereo Opus, while preserving 100% of v1.0 (Pre-Loaded Track URL Mode, 800 ms fade-in / 600 ms fade-out ramping, Stereo Left/Right/Mono zones, Mute / Timed Mute / Disconnect, Atomic Host Handoff, Native Share-to-Laptop Sheet, Pocket Speaker OLED Mode, Guest DJ Queue, Auto-Quarantine, and all SyncWave logos/icons).

## Pre-Configured for Your Live Deployment

- `server/wrangler.toml` is set to `name = "syncwave"` (matches `syncwave.swarajkhadge.workers.dev`).
- `web/index.html` and `mobile/App.tsx` are pre-filled with `wss://syncwave.swarajkhadge.workers.dev`.

## Quick Update Steps (Zero Local Installs)

1. **Upload v2.0 to GitHub (`SwarajKhadge/SyncWave`):** Replace `server/`, `web/`, and `mobile/` with the files in this archive and commit. Cloudflare Workers will auto-redeploy your v2.0 signaling server.
2. **Update Companion Web App:** Drag-and-drop the updated `web/` folder onto Netlify Drop (or your connected Netlify site).
3. **Build Your Standalone v2.0 Android `.apk` in GitHub Codespaces:**
   - Open `SwarajKhadge/SyncWave` on GitHub -> **Code -> Codespaces -> Create codespace on main**.
   - Run:
     ```bash
     cd mobile
     npx eas-cli login
     npx eas-cli build -p android --profile preview
     ```
   - Press **Y** when Expo offers to create/link your project and generate your Android signing keystore, then download the signed `.apk` from the link printed in the terminal (or from `expo.dev`).
