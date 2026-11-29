# CaddX — Royal Golf Club AI kiosk

CaddX is a live voice AI golf concierge for the club's interactive screen.

- A guest walks up. The **camera** sees their face and CaddX **greets them out loud**.
- The guest **talks normally**, like on a phone call. CaddX listens, then answers by voice, in **English or Arabic**.
- While CaddX is talking, the guest can **interrupt just by speaking**. CaddX stops and listens.
- CaddX answers **any golf question**: rules, technique, equipment, etiquette and pro golf. It answers **club questions only from the club's own information file**, so it never makes up prices or opening hours.
- When the guest walks away, the conversation resets for the next person.
- Guests can also tap the suggestion chips or type a question on the keyboard.

The screen looks like the reference design: a hologram avatar that rises up from a glowing platform, a "Live · English · العربية" header, a status pill, captions, chips, and mic, keyboard and mute buttons.

---

## 1. What you need

| | |
|---|---|
| Anthropic API key | Create one at https://console.anthropic.com. It goes in the `.env` file. |
| Internet on the screen | The AI and the speech recognition both run online. |
| Camera + microphone + speakers | The screen's built-in ones work. |

## 2. Fill in the club information (important)

Open `knowledge/club-info.md` and replace every `[FILL IN]` with real details: opening hours, booking phone, prices, dress code, restaurants and so on.
CaddX ignores any line that still says `[FILL IN]`. If a guest asks about one of those topics, CaddX tells them to ask reception.

To change how CaddX talks, edit `knowledge/system-prompt.md`.
To change the greeting, the chips, the voices or the camera behaviour, edit `public/config.js`.

---

## 3. Windows screen (recommended setup)

1. Install **Node.js LTS** from https://nodejs.org (use the default options).
2. Copy the whole `caddx-kiosk` folder to the screen, for example to `C:\CaddX`.
3. In that folder, copy `.env.example` to `.env`. Open it in Notepad and set
   `ANTHROPIC_API_KEY=sk-ant-...` (your key).
4. Double-click **`windows\start-caddx.bat`**.
   - The first run installs everything, which takes about a minute.
   - CaddX then opens full-screen in Microsoft Edge (or Chrome, if Edge is missing).
   - Camera, microphone and sound are allowed automatically, so no pop-ups appear.
5. To make CaddX **start by itself when the screen turns on**, right-click
   **`windows\install-autostart.ps1`** and choose **Run with PowerShell**.
   This also stops Windows from sleeping or turning the screen off.

To exit kiosk mode, press **Alt+F4** twice quickly. The launcher reopens the browser after 3 seconds, so close the launcher window first.
For the most natural voices on Windows, use **Microsoft Edge**. CaddX picks Edge's "Natural" voices automatically, including the Bahraini Arabic voice.

## 4. Android screen

Android needs CaddX hosted on an **https** address, because Android only allows the camera and microphone on secure sites. Hosting is free on Vercel (see section 5).

### Option A: CaddX Android app (best)

The APK is built automatically by GitHub Actions on every change. In GitHub, open **Actions → CaddX kiosk → latest run → Artifacts → CaddX-android-apk**.
To bake your web address into the app, use **Run workflow** and enter your `https://...` address.

1. Install the APK on the screen. You may need to allow "Install unknown apps".
2. Open **CaddX** and allow **Camera** and **Microphone**.
3. If you didn't bake in an address, CaddX asks for it on first start. Enter your https address.
4. To make it start on power-up, press the Home button, choose **CaddX**, then choose **Always**. CaddX is now the screen's home app.
5. To lock guests inside the app, press **Volume-Up 5 times quickly** to open CaddX settings, then tap **Pin screen**.

The app uses Android's own speech recognition and text-to-speech, so it works well on kiosk hardware.
For Arabic, make sure the screen's **Speech Recognition & Synthesis by Google** app is installed and up to date, with Arabic downloaded.

### Option B: Chrome (no app install)

1. Open your https CaddX address in **Google Chrome**.
2. Open the menu (⋮) and tap **Add to Home screen → Install**.
3. Open CaddX from the home screen and allow the camera and microphone.
4. Turn on **Settings → Security → App pinning** and pin CaddX.

With Chrome, guests must touch the screen once after each restart before CaddX can speak. This is a browser rule.

---

## 5. Hosting on Vercel (needed for Android, optional for Windows)

1. In Vercel, click **Add New → Project** and import this GitHub repository.
2. Set **Root Directory** to `caddx-kiosk` and leave the framework on **Other**.
3. Under **Environment Variables**, add `ANTHROPIC_API_KEY`.
4. Deploy. Your address is `https://<your-project>.vercel.app/`.

Optional: set `CADDX_KIOSK_KEY` on Vercel and the same value as `kioskKey` in `public/config.js`.
This stops casual use of your address, but the key is still visible in the page source.

---

## 6. Using your own avatar video (optional)

The avatar is the photo from the reference design, animated with a hologram effect: it materialises, breathes, and moves while talking.
For full motion, add two short looping videos (MP4, portrait, dark background):

- `public/assets/avatar-idle.mp4`: the presenter standing naturally
- `public/assets/avatar-talking.mp4`: the presenter talking with gestures

CaddX detects them automatically and switches between them as it listens and talks.
For true lip-sync, a streaming avatar service such as HeyGen or D-ID can be added later.

---

## 7. Settings reference (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | (required) | Your Claude API key |
| `CADDX_MODEL` | `claude-opus-5-5` | Claude model. Use `claude-fable-5-2` for the most capable model, which costs more and replies more slowly. |
| `CADDX_EFFORT` | `low` | `low` gives the fastest spoken replies. `medium` or `high` think longer. |
| `CADDX_KIOSK_KEY` | (empty) | Optional shared key between the screen and the server |
| `CADDX_MOCK` | (empty) | `1` turns on demo mode with no AI calls, for testing the screen |
| `PORT` | `8787` | Local server port |

## 8. Troubleshooting

| Problem | Fix |
|---|---|
| "Microphone access is blocked" | Windows: run CaddX with `start-caddx.bat`. Android: Settings → Apps → CaddX (or Chrome) → Permissions → Microphone → Allow. |
| CaddX doesn't greet people | Check that the camera preview (top right of the avatar) shows the guest. Its ring turns green when a face is seen. Guests need to be within about 2 m. |
| CaddX interrupts itself | Lower the speaker volume a little, or raise `voice.bargeInDb` in `public/config.js` (for example to 18). |
| CaddX doesn't stop when interrupted | Lower `voice.bargeInDb` (for example to 10). Tapping the mic always interrupts. |
| No Arabic voice | Windows: use Edge. Android: install Arabic in Google's speech services (Settings → System → Languages → Text-to-speech). |
| "trouble connecting" | Check the internet connection and the API key in `.env` (or on Vercel). Open `http://localhost:8787/api/health` to check the server. |

## 9. For developers

```
npm install          # also copies the face-detection files into public/vendor and public/models
npm start            # http://localhost:8787  (add ?kiosk=1 to skip the "touch to start" screen)
CADDX_MOCK=1 npm start   # demo mode without API calls
npm test
```

- `server.js` runs the local server (Windows). `api/chat.js` is the Vercel function. Both use `lib/chat.js`, which calls Claude with streaming and sends the text as Server-Sent Events.
- `public/js/app.js` runs the conversation loop. `speech.js` handles listening, talking and interruptions, using the Web Speech API in browsers or the native bridge in the Android app. `presence.js` handles camera face detection with MediaPipe, which runs locally on the screen, and falls back to motion detection. `avatar.js` animates the hologram.
- `android/` contains the Android kiosk app (Java, no extra libraries). `SpeechBridge.java` provides native speech recognition, text-to-speech and echo-cancelled barge-in.
- Privacy: camera frames are only analysed on the screen to detect a face. No image or video is stored or sent anywhere. Only the guest's spoken or typed text is sent to Claude to get an answer.
