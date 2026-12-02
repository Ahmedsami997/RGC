# CaddX — Royal Golf Club AI kiosk

CaddX is a live voice AI golf concierge for the club's interactive screen.

- A guest walks up. The **camera** sees their face and CaddX **greets them out loud**.
- The guest **talks normally**, like on a phone call. CaddX listens, then answers by voice, in **English or Arabic**.
- While CaddX is talking, the guest can **interrupt just by speaking**. CaddX stops and listens.
- CaddX answers **any golf question**: rules, technique, equipment, etiquette and pro golf. It answers **club questions only from the club's own information file**, so it never makes up prices or opening hours.
- When the guest walks away, the conversation resets for the next person.
- **Wake word:** guests can just say **"Hi CaddX"**, or "Hi CaddX, what time do you open?", with no tapping. A simple "Hello" or "مرحبا" also works while the camera sees someone. On the Android app, the listening beep is muted.
- Guests can also tap the suggestion chips or type a question on the keyboard.
- **Big screens:** on landscape screens such as an 86" panel, the presenter is shown on the left and the conversation on the right. Android screens use a light graphics mode for smooth video (`performance` in `public/config.js`, or add `?perf=lite` or `?perf=full` to the address).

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

The APK is built automatically by GitHub Actions on every change. In GitHub, open **Actions → CaddX kiosk → latest run → Artifacts → CaddX-android-apk-&lt;build number&gt;**.
To bake your web address into the app, use **Run workflow** and enter your `https://...` address.
Each build has its own version (1.7.&lt;build number&gt;), shown in the diagnostics line of the chat drawer, so you can see which version each screen runs.
With the club signing key set up (section 5b), a new APK installs over the old one as an update. Without it, uninstall the old CaddX app first.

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

Vercel publishes every change to `main` straight away, and the screens pick up the new page by themselves.
The Android app is installed by hand. When a change touches both, publish the web page first, then install the new APK. (Old and new versions work together, so the order is not critical.)

### Lock the AI to the club's screens (recommended)

Anyone who finds the web address could otherwise chat with CaddX on the club's Claude credit. A kiosk key stops that. Do it in this order:

1. In GitHub → **Settings → Secrets and variables → Actions**, add a secret `CADDX_KIOSK_KEY` with a long random value.
2. Let GitHub build a new APK (any change, or **Run workflow**) and install it on every screen. The key is built into the app, so it never appears in the web page.
3. Then add the same `CADDX_KIOSK_KEY` in Vercel → Settings → Environment Variables and redeploy.
   If you do this step first, screens still running the old app stop getting answers until they are updated.

Windows screens (browser, no app): put the same value as `kioskKey` in `public/config.js`. There it is visible in the page source.

The key keeps casual visitors out. It is not a strong secret: someone who takes the APK apart can find it.
The server also limits how many questions one internet address can ask: 20 per minute and 1,500 per day.

### 5b. Same signing key on every build (recommended)

Android only installs a new APK over the old one if both are signed with the same key. Without the club's own key, every GitHub build gets a new throw-away key, so each update means uninstalling CaddX first (and allowing the camera and microphone again).

One-time setup (needs Java's `keytool`, which comes with Android Studio or any JDK):

```
keytool -genkeypair -v -keystore caddx.keystore -alias caddx -keyalg RSA -keysize 2048 -validity 10000
```

Then turn the file into text. On Windows, in PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("caddx.keystore")) | Set-Clipboard`. On Mac or Linux: `base64 -w0 caddx.keystore`.

Add these GitHub secrets (Settings → Secrets and variables → Actions):

| Secret | Value |
|---|---|
| `CADDX_KEYSTORE_B64` | the text from the step above |
| `CADDX_KEYSTORE_PASSWORD` | the keystore password you chose |
| `CADDX_KEY_ALIAS` | `caddx` (the `-alias` above) |
| `CADDX_KEY_PASSWORD` | the key password; leave it out if it is the same as the keystore password |

Keep `caddx.keystore` and its passwords somewhere safe, such as the club's password manager. If they are lost, every screen needs one more uninstall.
The first APK signed with the club key still needs one last uninstall of the old app. After that, every build installs as an update.
The build log warns when the key is missing or incomplete.

---

## 6. Free offline voice on Android screens (recommended for Dahua / Huawei IdeaHub)

Screens without Google services can't recognise speech or speak by themselves. The **CaddX app** handles both for free and offline:

- **Listening:** offline speech recognition (Vosk) is built into the app, using an English model of about 40 MB. It's used automatically when the screen has no speech service.
- **Speaking:** install the free voice app **SherpaTTS** once per screen:
  1. Open **https://f-droid.org/en/packages/org.woheller69.ttsengine/** on the screen and tap **Download APK**. Install it, allowing "unknown apps" if asked.
  2. Open **SherpaTTS** and download a voice: an English male voice (for example *en_US ryan* or *en_GB alan*), and an Arabic voice (*ar_JO kareem*) if you want Arabic.
  3. Optional: in **Android Settings → Text-to-speech output**, choose **SherpaTTS** as the preferred engine. CaddX uses it automatically anyway.
  4. CaddX notices the new voice by itself within about 2 minutes. To use it straight away, close CaddX and open it again.

The ElevenLabs cloud voice is switched off (`cloudVoice: false` in `public/config.js`, and the server only uses it when `CADDX_CLOUD_VOICE=1`).

**Arabic:** offline listening understands **English only**. When a guest taps العربية, CaddX says so and opens the keyboard, so the guest can type in Arabic. CaddX answers in Arabic, spoken aloud if an Arabic SherpaTTS voice is installed.
Spoken Arabic questions need either a larger offline Arabic model in the app or a paid cloud service. That is a decision for the club.

## 6b. ElevenLabs cloud voice (for screens without built-in speech)

Some Android panels, such as the Dahua 86", have no Google services. They can't recognise speech or speak by themselves.
With an ElevenLabs key, CaddX hears and speaks through ElevenLabs instead, in natural English and Arabic. The language is detected automatically.

1. Create an account at **https://elevenlabs.io** and create an **API key**.
2. In Vercel (or `.env` on Windows), add `ELEVENLABS_API_KEY` **and** `CADDX_CLOUD_VOICE=1`, then redeploy. Also set `cloudVoice: true` in `public/config.js`.
   The key alone does nothing, so a key left in Vercel by mistake can't run up a bill.
3. Optional: choose a voice in ElevenLabs and add its ID as `ELEVENLABS_VOICE_ID`, plus `ELEVENLABS_VOICE_ID_AR` for Arabic. Without these, the first male voice on your account is used.

How a conversation works:
- The guest starts talking in front of the camera, and CaddX wakes up.
- CaddX records until the guest pauses. ElevenLabs turns that into text, Claude answers, and ElevenLabs speaks the answer.
- The guest can interrupt by talking.
- The presenter is the animated hologram photo. LiveAvatar is off (`liveAvatar.enabled` in `public/config.js`).

## 6c. Real lip-sync avatar with HeyGen LiveAvatar (optional)

With LiveAvatar, the presenter is a live video whose **mouth moves exactly with every word**.
Claude still writes every answer. HeyGen only gives the presenter a face and a voice and hears the guest.
HeyGen's own AI is switched off (CaddX starts sessions in "restricted mode", with no context).

1. Create an account at **https://app.liveavatar.com** and copy your **API key**.
2. **Create your avatar.** To look like the reference picture, create a **custom avatar** from a short video of the presenter in the Royal Golf Club polo. Use a plain dark or green background. Copy its **avatar ID**.
   To test first, use **sandbox mode** (`LIVEAVATAR_SANDBOX=1`). It's free, uses HeyGen's demo avatar "Wayne", and each session stops after about 1 minute.
3. Optionally, pick voices in LiveAvatar (one for English, one for Arabic) and copy their **voice IDs**. If you leave them empty, the avatar's default voice is used.
4. Add these settings to `.env` (Windows) or to Vercel → Settings → Environment Variables, then restart or redeploy:

   ```
   CADDX_LIVE_AVATAR=1
   LIVEAVATAR_API_KEY=...
   LIVEAVATAR_AVATAR_ID=...
   LIVEAVATAR_VOICE_ID_EN=...      (optional)
   LIVEAVATAR_VOICE_ID_AR=...      (optional)
   ```

   Also set `liveAvatar.enabled: true` in `public/config.js`. Without `CADDX_LIVE_AVATAR=1`, the server ignores the key, so a leftover key costs nothing.

How it works on the screen:
- When a guest walks up, CaddX shows "Connecting…" and the live presenter rises up from the platform within a few seconds.
- The guest talks normally. HeyGen hears them, Claude answers, and the presenter says the answer with exact lip-sync.
- The guest can interrupt by talking. The presenter stops and listens.
- When the guest leaves, or after 2 minutes of silence, the live session is closed, so you only pay while someone is talking.
- If HeyGen isn't set up, is unreachable, or doesn't speak, CaddX switches to the animated photo and the built-in voice. The screen never goes dead.

Cost: LiveAvatar charges **2 credits per minute** while a session is open (see the plans on liveavatar.com).
Tapping **English / العربية** reconnects the presenter in the other language, which takes a few seconds.

### Without HeyGen: your own avatar videos

Without LiveAvatar, the avatar is the reference photo with a hologram effect: it materialises, breathes, and moves while talking.
You can add two looping MP4 videos (portrait, dark background) for more movement:
`public/assets/avatar-idle.mp4` and `public/assets/avatar-talking.mp4`. CaddX detects them automatically.
These are not lip-synced.

---

## 7. Settings reference (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | (required) | Your Claude API key |
| `CADDX_MODEL` | `claude-haiku-5-5` | Claude model. Haiku is the fastest for live voice. `claude-sonnet-5-5` or `claude-opus-5-5` are smarter but reply more slowly. |
| `CADDX_EFFORT` | `low` | `low` gives the fastest spoken replies. `medium` or `high` think longer. |
| `CADDX_KIOSK_KEY` | (empty) | Key the screens must send; see "Lock the AI to the club's screens" |
| `CADDX_MOCK` | (empty) | `1` turns on demo mode with no AI calls, for testing the screen |
| `PORT` | `8787` | Local server port |
| `CADDX_CLOUD_VOICE` | (empty) | `1` allows the paid ElevenLabs voice (also needs `ELEVENLABS_API_KEY`) |
| `ELEVENLABS_API_KEY` | (empty) | ElevenLabs key, used only with `CADDX_CLOUD_VOICE=1` |
| `CADDX_LIVE_AVATAR` | (empty) | `1` allows the paid HeyGen live avatar (also needs `LIVEAVATAR_API_KEY`) |
| `LIVEAVATAR_API_KEY` | (empty) | HeyGen LiveAvatar API key, used only with `CADDX_LIVE_AVATAR=1` |
| `LIVEAVATAR_AVATAR_ID` | (empty) | Your LiveAvatar avatar ID |
| `LIVEAVATAR_VOICE_ID_EN` / `_AR` | (empty) | Voices for English / Arabic (optional) |
| `LIVEAVATAR_SANDBOX` | (empty) | `1` = free test mode with the demo avatar, about 1-minute sessions |
| `LIVEAVATAR_MAX_SESSION_SECONDS` | (plan limit) | Hard cap per live session |

## 8. Troubleshooting

| Problem | Fix |
|---|---|
| "Microphone access is blocked" | Windows: run CaddX with `start-caddx.bat`. Android: Settings → Apps → CaddX (or Chrome) → Permissions → Microphone → Allow. |
| CaddX doesn't greet people | Check that the camera preview (top right of the avatar) shows the guest. Its ring turns green when a face is seen. Guests need to be within about 2 m. |
| CaddX interrupts itself | Lower the speaker volume a little, or raise `voice.bargeInDb` in `public/config.js` (for example to 18). |
| CaddX doesn't stop when interrupted | Lower `voice.bargeInDb` (for example to 10). Tapping the mic always interrupts. |
| No Arabic voice | Windows: use Edge. Android kiosk app: download the Arabic voice (*ar_JO kareem*) in SherpaTTS. Other Android screens: install Arabic in Google's speech services (Settings → System → Languages → Text-to-speech). |
| "This screen has no voice installed" | Install SherpaTTS and a voice (section 6). CaddX keeps checking every 2 minutes, so no restart is needed. |
| New APK won't install ("App not installed") | It was signed with a different key. Uninstall CaddX once, then set up the club signing key (section 5b) so it doesn't happen again. |
| "trouble connecting" | Check the internet connection and the API key in `.env` (or on Vercel). Open `http://localhost:8787/api/health` to check the server. If you use a kiosk key, the screen's app and Vercel must have the same one. |
| An answer ends with "I lost the connection" | The internet dropped, or the server stopped answering, part-way through. CaddX gives up after 30 seconds instead of waiting forever. Ask again. |

## 9. For developers

```
npm install          # also copies the face-detection files into public/vendor and public/models
npm start            # http://localhost:8787  (add ?kiosk=1 to skip the "touch to start" screen)
CADDX_MOCK=1 npm start   # demo mode without API calls
npm test
```

- `server.js` runs the local server (Windows). `api/chat.js` is the Vercel function. Both use `lib/chat.js`, which calls Claude with streaming and sends the text as Server-Sent Events.
- `public/js/app.js` runs the conversation loop. `speech.js` handles listening, talking and interruptions, using the Web Speech API in browsers or the native bridge in the Android app. `presence.js` handles camera face detection with MediaPipe, which runs locally on the screen, and falls back to motion detection. `avatar.js` animates the hologram.
- `android/` contains the Android kiosk app (Java; Vosk for offline listening). `SpeechBridge.java` provides native speech recognition, text-to-speech and echo-cancelled barge-in. `VoskStt.java` is the offline recogniser. `MainActivity.java` hosts the page and shows a help page instead of a black screen if the page doesn't start.
- `public/js/liveavatar.js` connects HeyGen LiveAvatar. `lib/liveavatar.js` creates the session token on the server (`/api/avatar-token`), so the HeyGen key never reaches the screen. `SpeechRouter` in `speech.js` switches between the live avatar and the backup voice.
- Privacy: camera frames are only analysed on the screen to detect a face. No image or video is stored or sent anywhere. Only the guest's spoken or typed text is sent to Claude to get an answer. With LiveAvatar on, the guest's voice is streamed to HeyGen so it can be transcribed.
