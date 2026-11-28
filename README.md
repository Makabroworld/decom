# DeCom: your computers, in your pocket

Open DeCom on a computer and it shows a QR code. Scan it with your Android phone: it offers the **DeCom app** (served straight from the computer, no store, no account), and the app connects to that computer as soon as it opens. Then just **tell it what to do**, like "open Spotify and play some jazz", and the voice assistant does it on the computer. You can also **see the screen live, tap to click, type, open any installed app, send files and control media**. Add more computers the same way and switch between them, watch them all on one screen, or type into several at once.

Everything travels **directly over your Wi-Fi, end-to-end encrypted**. There is no cloud server.

## Run it

```powershell
npm install
npm start                 # builds, then opens the DeCom window with the QR code
```

Or build the Windows app:

```powershell
npm run dist              # -> release\DeCom-Setup-0.1.0.exe (installer: Start menu + desktop shortcut)
                          #    release\DeCom-Portable-0.1.0.exe (no install)
```

`npm run dist` bundles `vendor\cloudflared.exe`, which is not in the repo. Before building, download `cloudflared-windows-amd64.exe` from the [cloudflared releases](https://github.com/cloudflare/cloudflared/releases) and save it as `vendor\cloudflared.exe`.

DeCom is a desktop app: its window only works inside the app. `npm run headless` is a developer server without the window.

Build the Android app once (needs Android Studio's SDK and JDK 21) so the computer can hand it out to phones:

```powershell
npm run apk               # -> apk\decom.apk, served at http://<pc>:8642/decom.apk and bundled into the .exe
```

**Turn on the voice assistant:** in the DeCom window, paste your OpenAI API key into the **Assistant** card. It's stored encrypted with Windows DPAPI on that computer and never sent to phones. Optionally add an ElevenLabs key for a nicer voice; without one, DeCom uses OpenAI's voices.

The first time, **Windows Firewall asks whether DeCom may use the network. Allow it on Private networks**, otherwise phones can't reach it. The phone and computer must be on the same Wi-Fi.

Useful flags (after `npm run app --` or on the .exe): `--dry-run` logs input instead of performing it, `--local` listens on 127.0.0.1 only, `--port N`, `--hidden` starts in the tray.

## Demo script (about 3 minutes)

1. Start DeCom on the laptop. Point at the QR code: it's single-use and expires after 10 minutes.
2. Scan it with an Android phone, tap **Download for Android**, install, then **Open in DeCom app**. It's connected a second later.
3. **Assist**: tap the orb and say "open Spotify and play some jazz". The phone shows each step ("Opening Spotify", "Typing 'jazz'") as the laptop does it, and the assistant answers out loud. The laptop window shows the same live feed.
4. **Screen**: tap a desktop icon to click it, long-press to right-click, pinch to zoom, two fingers to scroll. Open the keyboard button and type.
5. **Apps**: search "calc", tap it, and Calculator opens on the laptop. **More → Presenter** turns the phone into a slide clicker.
6. **More → Send files**: send a photo from the phone; it lands in `Downloads\DeCom`.
7. Start DeCom on a second computer. On the phone, go to **Add a computer**. It's discovered automatically; both screens show the same 6-digit code, then click **Allow**.
8. The home screen shows live thumbnails of both. Tap **Control all**, type a sentence, and it appears on both. Press **Lock all**.
9. Back on the laptop window: **Pause remote control** (kill switch), the activity log (no typed text is ever logged), and **Remove** a phone, whose key stops working instantly.

## Features

| | |
|---|---|
| Voice assistant | Talk or type a request; GPT plans it with tool calls (open app, open link, click on screenshot coordinates, type, shortcuts, scroll, media) and looks at the screen after each step. Speech-to-text and the spoken reply come from OpenAI (or ElevenLabs). Stop any time. |
| Android app | Capacitor app served by the PC at `/decom.apk`; in-app QR scanner, `decom://` deep links, microphone for voice |
| Live screen | WebRTC video from the PC (DTLS-SRTP), tuned for sharp text. Falls back to JPEG snapshots. Multi-monitor picker. |
| Touch control | Tap = click, long-press = right-click, drag = drag, two-finger tap = right-click, pinch = zoom, two-finger swipe = scroll |
| Touchpad | Laptop-style gestures, tap-and-drag, adjustable speed and natural scrolling, hold-able buttons |
| Keyboard | Live typing (works with autocorrect, voice typing and IME), modifiers, arrows, F-keys, 26 shortcuts |
| Apps | Every Start-menu app (desktop and Store), searchable, with recents; open a link on the PC |
| Media and presenter | Play/pause, tracks, volume, slide next/back, black screen |
| Files and clipboard | Phone → PC files (encrypted, with Mark-of-the-Web); PC clipboard ↔ phone |
| System | Lock, screen off, sleep (with confirmation) |
| Many computers | Home wall with live thumbnails; LAN discovery; mirror typing and shortcuts to several PCs; "Control all" |

## Security model

Remote-control apps are a juicy target, so the design assumes a hostile Wi-Fi network:

- **Pairing secret travels optically.** The QR code carries the PC's public identity key and a one-time token in the URL `#fragment`, which browsers never send over the network. The token is single-use and expires.
- **Handshake**: ephemeral X25519 plus the PC's static key, mixed with the QR token (first pairing) or a per-device key (reconnects), then HKDF-SHA256. The phone pins the PC's identity key, so an impostor PC is refused.
- **Channel**: ChaCha20-Poly1305 with per-direction keys and counter nonces. A replayed, reordered or modified message fails to decrypt and drops the connection. Every connection gets fresh keys.
- **Pairing without the QR** (adding a discovered computer): the PC must click **Allow**, and both screens show a 6-digit code derived from the session keys, so a man in the middle is visible.
- **Least authority**: the phone can't run commands. Keys come from an allowlist, apps only from the PC's own Start-menu list, links only `http(s)`, and system actions are limited to lock, screen off and sleep.
- **PC side**: the desktop window's API only accepts loopback connections with a per-launch token and the right Host and Origin, which blocks DNS rebinding and other websites. Pages send CSP and `frame-ancestors 'none'`. Handshake failures are rate-limited. Received files get safe names and Mark-of-the-Web.
- **AI keys stay on the PC**, encrypted with Windows DPAPI (Electron `safeStorage`). The phone only sends the request; the PC calls OpenAI. The assistant drives the PC through the same allowlisted input layer as the phone, and the pause switch stops it mid-task.
- **Visibility**: a pause kill switch, per-device removal, an activity log that counts typed characters but never records them, and notifications for new pairing requests.

Libraries: [`@noble/curves`, `@noble/ciphers`, `@noble/hashes`](https://paulmillr.com/noble/) (audited, pure JS), so it works on plain-HTTP LAN pages where WebCrypto is unavailable.

## How it fits together

```
 Phone: Android app or browser                PC: Electron app
 ───────────────────                           ─────────────────────────────────────────
 src/phone/*  React UI       ws://pc:8642/ws    agent/agent.ts   HTTP + WebSocket server,
 src/phone/conn.ts  ───────── encrypted ──────▶                  pairing, sessions, desk API
   handshake, reconnect,      channel           agent/input.ts   PowerShell-hosted C#: SendInput,
   saved computers                                               clipboard, ShellExecute (no native modules)
                            ◀── WebRTC video ── src/streamer/*   hidden window: screen → WebRTC
                                                src/desk/*       the window with the QR code
                             UDP 8643           agent/discovery.ts  finds other PCs on the LAN
 src/phone/AssistTab.tsx ─ voice / text ──────▶ agent/assistant.ts  OpenAI STT → tool-calling loop
                         ◀─ steps + mp3 reply ─                     with screenshots → TTS
 android/  Capacitor shell (npm run apk)
```

`shared/secure.ts` is the protocol used by both sides; `test/` covers it (`npm test`).

## Testing

- `npm test`: 17 tests, covering the handshake, tampering, replay and reordering, an impostor PC, single-use QR codes, input allowlists, pause and revoke, approval codes, file-name safety and Mark-of-the-Web, and the desk endpoint lockdown.
- Opt-in hardware checks: `PD_SMOKE=1 npx vitest run test/helper.smoke.test.ts` (real cursor move and back), and `test/tapmap.smoke.test.ts` (a tap lands within 4 px on a 150%-scaled 2560×1600 screen).

## Limitations and roadmap

- **Same network only.** Remote access over the internet would need a relay (e.g. TURN plus a small rendezvous server); the end-to-end encryption already makes that safe to add.
- **The APK is debug-signed** and installed by sideloading (Android asks to allow installs from the browser). A store release would need a release keystore. iPhone isn't packaged yet; it can use the browser version (no voice: browsers block the microphone on plain-HTTP LAN pages).
- **The assistant sees only the main screen** and acts one step at a time, so complex tasks take a few seconds per step. Each step costs one OpenAI call with a screenshot.
- Windows only for input (macOS/Linux run in dry-run). Apps running as administrator can't be controlled from a normal-privilege app (Windows UIPI). Sleeping PCs can't be woken.
- No audio streaming yet; no PC → phone file transfer yet.

## Internet mode ("Anywhere")

On networks that block device-to-device traffic (campus Wi-Fi, hotels), switch **Connect → Anywhere**.
DeCom asks a free, account-less relay for a public `https://` address and puts it in the QR:

1. **Cloudflare quick tunnel** (`*.trycloudflare.com`, cloudflared is bundled), then
2. **localhost.run** over the SSH client built into Windows (`*.lhr.life`) if Cloudflare is unavailable.

The relay only forwards bytes; pairing and all traffic stay end-to-end encrypted between phone and PC,
and the desk window can never be reached through it. The address changes each time, so re-scan after a restart.
Some networks block these relays too: if so, put the **phone on mobile data** (the PC can stay on the Wi-Fi).
Free relays are slow for big downloads such as the APK.
