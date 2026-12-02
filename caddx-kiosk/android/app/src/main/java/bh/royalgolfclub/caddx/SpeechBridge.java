package bh.royalgolfclub.caddx;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Native speech for the CaddX web app, exposed to JavaScript as window.CaddxNative.
 * Events go back to the page through window.CaddxBridge.dispatch(json).
 *
 *  JS -> native : startListening(lang), stopListening(), speak(id, text, lang),
 *                 stopSpeaking(), setBargeIn(on), info(), unmute(), kioskKey(), pageReady()
 *  native -> JS : stt-partial, stt-final, stt-speech, stt-error, stt-end,
 *                 tts-start, tts-word, tts-done, tts-error, tts-available, tts-unavailable,
 *                 barge-in, app-pause, app-resume
 */
public class SpeechBridge {

    private static final String TAG = "CaddX";

    private final Context context;
    private final WebView webView;
    private final Handler main = new Handler(Looper.getMainLooper());

    private SpeechRecognizer recognizer;
    private boolean listening = false;
    private boolean sessionEnded = true;
    private boolean gotFinal = false;

    private TextToSpeech tts;
    private boolean ttsReady = false;
    private boolean ttsFailed = false; // no text-to-speech engine on this screen
    private final List<String[]> pendingSpeech = new ArrayList<>();

    private volatile boolean bargeInRunning = false;

    // Android plays a "beep" every time speech recognition starts/stops. CaddX listens
    // all the time (wake word "Hi CaddX"), so it mutes those sounds while listening.
    private final AudioManager audio;
    private boolean quiet = false;
    private static final int[] QUIET_STREAMS = {
            AudioManager.STREAM_MUSIC, AudioManager.STREAM_NOTIFICATION, AudioManager.STREAM_SYSTEM };
    private final Runnable unquiet = this::setQuietNow;

    // Native playback + recording (used by the page's cloud voice inside this app).
    private final NativeAudio nativeAudio;

    // Offline speech recognition (Vosk) for screens without a speech recognition service.
    private final VoskStt vosk;
    private boolean usingVosk = false;

    // Free offline voice engine the club installs from F-Droid (preferred when present).
    private static final String SHERPA_TTS = "org.woheller69.ttsengine";
    private Thread bargeInThread;

    // If no voice engine starts, try again now and then (e.g. SherpaTTS was installed,
    // or its voice finished downloading, after CaddX started).
    private int ttsRetries = 0;
    private final Runnable retryTts = this::retryTtsNow;
    // Set once the app is closing: no voice engine may be started again after that.
    private boolean released = false;

    private final Runnable onPageReady;

    public SpeechBridge(Context context, WebView webView, Runnable onPageReady) {
        this.context = context.getApplicationContext();
        this.webView = webView;
        this.onPageReady = onPageReady;
        this.audio = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
        this.nativeAudio = new NativeAudio(this.context, this::dispatch);
        this.vosk = new VoskStt(this.context, this::dispatch);
        main.post(() -> {
            boolean system = false;
            try { system = SpeechRecognizer.isRecognitionAvailable(this.context); } catch (Exception ignored) { }
            if (!system) vosk.load(); // prepare offline recognition in the background
        });
        // Safety: make sure media sound is not left muted (e.g. if the app was closed while listening).
        if (audio != null) {
            try { audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, 0); } catch (Exception ignored) { }
        }
        main.post(this::initTts);
        // If no engine answers within 6 seconds, treat text-to-speech as unavailable.
        // Offline voice engines can take a while to load their voice: wait up to 20 s.
        main.postDelayed(() -> { if (!ttsReady && !ttsFailed) failTts(); }, 20000);
    }

    /* ======================= events to JavaScript ======================= */

    private void dispatch(String type, Object... kv) {
        JSONObject o = new JSONObject();
        try {
            o.put("type", type);
            for (int i = 0; i + 1 < kv.length; i += 2) o.put(String.valueOf(kv[i]), kv[i + 1]);
        } catch (JSONException ignored) { }
        final String js = "window.CaddxBridge && window.CaddxBridge.dispatch(" + JSONObject.quote(o.toString()) + ")";
        main.post(() -> webView.evaluateJavascript(js, null));
    }

    /* ======================= beep muting (main thread) ======================= */

    private void quietOn() {
        main.removeCallbacks(unquiet);
        if (quiet || audio == null) return;
        quiet = true;
        for (int st : QUIET_STREAMS) {
            try { audio.adjustStreamVolume(st, AudioManager.ADJUST_MUTE, 0); } catch (Exception ignored) { }
        }
    }

    /** Unmute after a short delay (the "end" beep plays right after recognition stops). */
    private void quietOffLater() {
        main.removeCallbacks(unquiet);
        main.postDelayed(unquiet, 700);
    }

    private void setQuietNow() {
        main.removeCallbacks(unquiet);
        if (!quiet || audio == null) return;
        quiet = false;
        for (int st : QUIET_STREAMS) {
            try { audio.adjustStreamVolume(st, AudioManager.ADJUST_UNMUTE, 0); } catch (Exception ignored) { }
        }
    }

    /* ============================ listening ============================ */

    @JavascriptInterface
    public void startListening(final String lang) {
        main.post(() -> {
            stopBargeInBlocking();
            if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                dispatch("stt-error", "code", "not-allowed");
                dispatch("stt-end", "gotFinal", false);
                return;
            }
            if (!SpeechRecognizer.isRecognitionAvailable(context)) {
                // No Google speech service on this screen: recognise offline with Vosk.
                usingVosk = true;
                listening = true;
                vosk.start();
                return;
            }
            usingVosk = false;
            if (recognizer == null) {
                recognizer = SpeechRecognizer.createSpeechRecognizer(context);
                recognizer.setRecognitionListener(listener);
            } else if (listening) {
                recognizer.cancel();
            }
            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, lang);
            intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
            intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.getPackageName());
            intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1200L);
            gotFinal = false;
            sessionEnded = false;
            listening = true;
            quietOn();
            try {
                recognizer.startListening(intent);
            } catch (Exception e) {
                Log.w(TAG, "startListening failed", e);
                endSession();
            }
        });
    }

    @JavascriptInterface
    public void stopListening() {
        main.post(() -> {
            listening = false;
            sessionEnded = true; // the page asked to stop: no stt-end needed
            vosk.stop();
            if (recognizer != null) recognizer.cancel();
            quietOffLater();
        });
    }

    private void endSession() {
        listening = false;
        quietOffLater();
        if (sessionEnded) return;
        sessionEnded = true;
        dispatch("stt-end", "gotFinal", gotFinal);
    }

    private final RecognitionListener listener = new RecognitionListener() {
        @Override public void onReadyForSpeech(Bundle params) { }
        @Override public void onBeginningOfSpeech() { if (!sessionEnded) dispatch("stt-speech"); }
        @Override public void onRmsChanged(float rmsdB) { }
        @Override public void onBufferReceived(byte[] buffer) { }
        @Override public void onEndOfSpeech() { }
        @Override public void onEvent(int eventType, Bundle params) { }

        @Override
        public void onPartialResults(Bundle partialResults) {
            if (sessionEnded) return;
            String text = first(partialResults);
            if (text != null && !text.isEmpty()) dispatch("stt-partial", "text", text);
        }

        @Override
        public void onResults(Bundle results) {
            if (sessionEnded) return;
            String text = first(results);
            if (text != null && !text.trim().isEmpty()) {
                gotFinal = true;
                dispatch("stt-final", "text", text.trim());
            }
            endSession();
        }

        @Override
        public void onError(int error) {
            if (sessionEnded) return;
            String code;
            switch (error) {
                case SpeechRecognizer.ERROR_NO_MATCH:
                case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                    code = "no-speech"; break;
                case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                    code = "not-allowed"; break;
                case SpeechRecognizer.ERROR_NETWORK:
                case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                case SpeechRecognizer.ERROR_SERVER:
                    code = "network"; break;
                case SpeechRecognizer.ERROR_AUDIO:
                    code = "audio-capture"; break;
                case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
                    code = "busy";
                    // Reset the recognizer; the page will retry.
                    if (recognizer != null) { recognizer.destroy(); recognizer = null; }
                    break;
                default:
                    code = "error-" + error;
            }
            if (!"no-speech".equals(code)) dispatch("stt-error", "code", code);
            endSession();
        }
    };

    private static String first(Bundle b) {
        if (b == null) return null;
        ArrayList<String> list = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        return (list == null || list.isEmpty()) ? null : list.get(0);
    }

    /* ============================ speaking ============================ */

    private void initTts() {
        if (released) return;
        String engine = null;
        try { context.getPackageManager().getPackageInfo(SHERPA_TTS, 0); engine = SHERPA_TTS; } catch (Exception ignored) { }
        TextToSpeech.OnInitListener onInit = status -> {
            ttsReady = status == TextToSpeech.SUCCESS;
            if (!ttsReady) {
                Log.w(TAG, "Text-to-speech engine failed to start");
                main.post(this::failTts);
                return;
            }
            try {
                if (tts.getEngines() == null || tts.getEngines().isEmpty()) { ttsReady = false; main.post(this::failTts); return; }
            } catch (Exception ignored) { }
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) { dispatch("tts-start", "id", id); }
                @Override public void onDone(String id) { dispatch("tts-done", "id", id); }
                @Override @SuppressWarnings("deprecation") public void onError(String id) { dispatch("tts-done", "id", id); }
                @Override public void onError(String id, int errorCode) { dispatch("tts-done", "id", id); }
                // Always close the sentence, so the page never waits for it (the page
                // ignores a "done" for a sentence it already stopped).
                @Override public void onStop(String id, boolean interrupted) { dispatch("tts-done", "id", id); }
                @Override public void onRangeStart(String id, int start, int end, int frame) { dispatch("tts-word"); }
            });
            main.post(() -> {
                main.removeCallbacks(retryTts);
                if (ttsFailed) { ttsFailed = false; dispatch("tts-available"); } // engine came up late
                for (String[] p : pendingSpeech) speakNow(p[0], p[1], p[2]);
                pendingSpeech.clear();
            });
        };
        tts = engine != null ? new TextToSpeech(context, onInit, engine) : new TextToSpeech(context, onInit);
    }

    /** No voice engine: tell the page, and finish anything waiting so nothing hangs. */
    private void failTts() {
        if (released) return;
        if (!ttsFailed) {
            ttsFailed = true;
            dispatch("tts-unavailable");
        }
        for (String[] p : pendingSpeech) dispatch("tts-done", "id", p[0]);
        pendingSpeech.clear();
        scheduleTtsRetry();
    }

    private void scheduleTtsRetry() {
        main.removeCallbacks(retryTts);
        if (!released && ttsRetries < 60) main.postDelayed(retryTts, 120_000); // every 2 minutes, for about 2 hours
    }

    private void retryTtsNow() {
        if (ttsReady || released) return;
        ttsRetries++;
        Log.i(TAG, "Retrying text-to-speech (attempt " + ttsRetries + ")");
        try { if (tts != null) tts.shutdown(); } catch (Exception ignored) { }
        tts = null;
        initTts();
        main.postDelayed(() -> { if (!ttsReady) scheduleTtsRetry(); }, 20000);
    }

    /** Make sure the speaker can be heard: normal audio mode, media not muted or at 0. */
    private void prepareSpeaker() {
        if (audio == null) return;
        try {
            if (audio.getMode() != AudioManager.MODE_NORMAL) audio.setMode(AudioManager.MODE_NORMAL);
            audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, 0);
            int max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            if (audio.getStreamVolume(AudioManager.STREAM_MUSIC) == 0) {
                audio.setStreamVolume(AudioManager.STREAM_MUSIC, Math.max(1, (int) (max * 0.6)), 0);
            }
        } catch (Exception ignored) { }
    }

    @JavascriptInterface
    public void speak(final String id, final String text, final String lang) {
        main.post(() -> {
            setQuietNow();
            if (ttsFailed || tts == null) { dispatch("tts-done", "id", id); return; }
            if (!ttsReady) {
                pendingSpeech.add(new String[]{id, text, lang});
                return;
            }
            speakNow(id, text, lang);
        });
    }

    private void speakNow(String id, String text, String lang) {
        if (tts == null) { dispatch("tts-done", "id", id); return; }
        prepareSpeaker();
        Locale locale = Locale.forLanguageTag(lang);
        Voice voice = pickVoice(locale);
        if (voice != null) {
            tts.setVoice(voice);
        } else {
            int r = tts.setLanguage(locale);
            if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) {
                r = tts.setLanguage(new Locale(locale.getLanguage()));
            }
            boolean missing = r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED;
            // No voice for this language (e.g. an Arabic answer but only an English voice
            // installed): reading it with the wrong voice gives noise or silence, so tell
            // the page instead. English is always tried, since it is the last resort.
            if (missing && !"en".equals(locale.getLanguage())) {
                Log.w(TAG, "No voice installed for " + lang);
                dispatch("tts-error", "code", "lang-missing", "lang", lang);
                dispatch("tts-done", "id", id);
                return;
            }
        }
        Bundle params = new Bundle();
        params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f);
        int res = tts.speak(text, TextToSpeech.QUEUE_ADD, params, id);
        if (res != TextToSpeech.SUCCESS) dispatch("tts-done", "id", id);
    }

    /** Prefers a male, high-quality, installed voice for the language. */
    private Voice pickVoice(Locale locale) {
        Set<Voice> voices;
        try { voices = tts.getVoices(); } catch (Exception e) { return null; }
        if (voices == null) return null;
        String lang = locale.getLanguage();
        List<String> preferredCountries = "ar".equals(lang)
                ? Arrays.asList("BH", "AE", "SA", "KW", "QA", "")
                : Arrays.asList("GB", "US", "");
        Voice best = null;
        int bestScore = Integer.MIN_VALUE;
        for (Voice v : voices) {
            Locale vl = v.getLocale();
            if (vl == null || !lang.equals(vl.getLanguage())) continue;
            Set<String> features = v.getFeatures();
            if (features != null && features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)) continue;
            int score = v.getQuality() / 10;
            if (!v.isNetworkConnectionRequired()) score += 20; // no lag, works offline
            String name = v.getName().toLowerCase(Locale.ROOT);
            if (name.contains("male") && !name.contains("female")) score += 15;
            int ci = preferredCountries.indexOf(vl.getCountry());
            if (ci >= 0) score += 10 - ci;
            if (score > bestScore) { bestScore = score; best = v; }
        }
        return best;
    }

    /* ===================== native sound for the cloud voice ===================== */

    /** Plays CaddX's voice (base64 MP3/WAV) through the media speaker. */
    @JavascriptInterface
    public void playAudio(final String id, final String base64) {
        main.post(() -> { setQuietNow(); nativeAudio.play(id, base64); });
    }

    @JavascriptInterface
    public void stopAudio() {
        main.post(() -> nativeAudio.stopPlayback(true));
    }

    /** Records one utterance with the device microphone; result arrives as rec-done (WAV). */
    @JavascriptInterface
    public void startRecording(final String id, final boolean wake) {
        main.post(() -> { stopBargeInBlocking(); nativeAudio.startRecording(id, wake); });
    }

    @JavascriptInterface
    public void stopRecording() {
        main.post(nativeAudio::stopRecording);
    }

    /** Diagnostics for the page: app version, voice and listening status, media volume (0 = silent). */
    @JavascriptInterface
    public String info() {
        int vol = -1, max = -1;
        try { vol = audio.getStreamVolume(AudioManager.STREAM_MUSIC); max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC); } catch (Exception ignored) { }
        boolean stt = false;
        try { stt = SpeechRecognizer.isRecognitionAvailable(context); } catch (Exception ignored) { }
        String ttsState = ttsFailed ? "failed" : ttsReady ? "ready" : "starting";
        // Languages the installed voices can speak (only en/ar matter to CaddX).
        boolean en = false, ar = false;
        try {
            TextToSpeech t = tts;
            Set<Voice> voices = (t != null && ttsReady) ? t.getVoices() : null;
            if (voices != null) {
                for (Voice v : voices) {
                    Set<String> f = v.getFeatures();
                    if (f != null && f.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)) continue;
                    String l = v.getLocale() == null ? "" : v.getLocale().getLanguage();
                    if ("en".equals(l)) en = true;
                    if ("ar".equals(l)) ar = true;
                }
            }
        } catch (Exception ignored) { }
        String ttsLangs = "[" + (en ? "\"en\"" : "") + (en && ar ? "," : "") + (ar ? "\"ar\"" : "") + "]";
        // The system recogniser handles every language; offline Vosk only has the English model.
        String sttLangs = stt ? "[\"en\",\"ar\"]" : (vosk.available() ? "[\"en\"]" : "[]");
        return "{\"app\":" + JSONObject.quote(BuildConfig.VERSION_NAME + " (" + BuildConfig.VERSION_CODE + ")")
                + ",\"mediaVolume\":" + vol + ",\"mediaMax\":" + max
                + ",\"tts\":" + (ttsReady && !ttsFailed) + ",\"ttsState\":\"" + ttsState + "\",\"ttsLangs\":" + ttsLangs
                + ",\"stt\":" + stt + ",\"sttLangs\":" + sttLangs + "," + nativeAudio.info() + "}";
    }

    /** Key for the CaddX AI server (CADDX_KIOSK_KEY), built into the app; "" if not set. */
    @JavascriptInterface
    public String kioskKey() {
        return BuildConfig.CADDX_KIOSK_KEY;
    }

    /** The CaddX page started (it is not an error or login page). */
    @JavascriptInterface
    public void pageReady() {
        if (onPageReady != null) main.post(onPageReady);
    }

    /** Called by the page before it plays sound itself (e.g. the live avatar). */
    @JavascriptInterface
    public void unmute() {
        main.post(this::setQuietNow);
    }

    @JavascriptInterface
    public void stopSpeaking() {
        main.post(() -> { if (tts != null) tts.stop(); pendingSpeech.clear(); });
    }

    /* ============== barge-in: guest talks while CaddX speaks ============== */

    @JavascriptInterface
    public void setBargeIn(final boolean on) {
        main.post(() -> {
            if (on) startBargeIn();
            else stopBargeInBlocking();
        });
    }

    @SuppressLint("MissingPermission")
    private void startBargeIn() {
        if (bargeInRunning) return;
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return;
        if (listening) return; // recognizer owns the mic
        bargeInRunning = true;
        bargeInThread = new Thread(() -> {
            final int rate = 16000;
            int min = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (min <= 0) { bargeInRunning = false; return; }
            AudioRecord rec;
            try {
                // VOICE_COMMUNICATION enables the device echo canceller, so CaddX's own voice is reduced.
                rec = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, rate,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, rate / 5));
            } catch (Exception e) { bargeInRunning = false; return; }
            if (rec.getState() != AudioRecord.STATE_INITIALIZED) { rec.release(); bargeInRunning = false; return; }
            AcousticEchoCanceler aec = null;
            NoiseSuppressor ns = null;
            try {
                if (AcousticEchoCanceler.isAvailable()) { aec = AcousticEchoCanceler.create(rec.getAudioSessionId()); if (aec != null) aec.setEnabled(true); }
                if (NoiseSuppressor.isAvailable()) { ns = NoiseSuppressor.create(rec.getAudioSessionId()); if (ns != null) ns.setEnabled(true); }
            } catch (Exception ignored) { }

            short[] buf = new short[rate / 20]; // 50 ms
            double[] history = new double[50];   // ~2.5 s
            int count = 0;
            long start = System.currentTimeMillis();
            long loudSince = 0;
            boolean triggered = false;
            try {
                rec.startRecording();
                while (bargeInRunning) {
                    int n = rec.read(buf, 0, buf.length);
                    if (n < 0) break; // microphone error: stop instead of spinning
                    if (n == 0) continue;
                    double sum = 0;
                    for (int i = 0; i < n; i++) { double s = buf[i] / 32768.0; sum += s * s; }
                    double db = 20 * Math.log10(Math.sqrt(sum / n) + 1e-8);
                    history[count % history.length] = db;
                    count++;
                    int len = Math.min(count, history.length);
                    double[] sorted = Arrays.copyOf(history, len);
                    Arrays.sort(sorted);
                    double floor = sorted[len / 2];
                    long now = System.currentTimeMillis();
                    if (now - start < 700) continue; // warm-up
                    if (db > floor + 14 && db > -50) {
                        if (loudSince == 0) loudSince = now;
                        if (now - loudSince > 280) { triggered = true; break; }
                    } else {
                        loudSince = 0;
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "barge-in monitor stopped", e);
            } finally {
                try { rec.stop(); } catch (Exception ignored) { }
                rec.release();
                if (aec != null) aec.release();
                if (ns != null) ns.release();
                bargeInRunning = false;
            }
            if (triggered) dispatch("barge-in");
        }, "caddx-barge-in");
        bargeInThread.start();
    }

    private void stopBargeInBlocking() {
        bargeInRunning = false;
        Thread t = bargeInThread;
        bargeInThread = null;
        if (t != null && t != Thread.currentThread()) {
            try { t.join(400); } catch (InterruptedException ignored) { }
        }
    }

    /* ============================ lifecycle ============================ */

    /** The app went to the background: stop the microphone and voice, and tell the page. */
    public void stopAll() {
        main.post(() -> {
            dispatch("app-pause");
            setQuietNow();
            nativeAudio.release();
            stopBargeInBlocking();
            vosk.stop();
            if (recognizer != null) recognizer.cancel();
            listening = false;
            sessionEnded = true;
            if (tts != null) tts.stop();
        });
    }

    /** The app is back in front: the page restarts listening where it left off. */
    public void onResume() {
        main.post(() -> dispatch("app-resume"));
    }

    /** Vosk's recording thread crashed (caught in MainActivity): end the session cleanly. */
    public void onVoskCrash() {
        main.post(() -> {
            if (!usingVosk) return;
            listening = false;
            vosk.onCrash();
        });
    }

    public void release() {
        main.post(() -> {
            released = true;
            main.removeCallbacks(retryTts);
            setQuietNow();
            nativeAudio.release();
            stopBargeInBlocking();
            vosk.shutdown();
            if (recognizer != null) { recognizer.destroy(); recognizer = null; }
            if (tts != null) { tts.shutdown(); tts = null; }
            ttsReady = false;
            pendingSpeech.clear();
        });
    }
}
