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
 *                 stopSpeaking(), setBargeIn(on)
 *  native -> JS : stt-partial, stt-final, stt-speech, stt-error, stt-end,
 *                 tts-start, tts-word, tts-done, barge-in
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

    public SpeechBridge(Context context, WebView webView) {
        this.context = context.getApplicationContext();
        this.webView = webView;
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
                if (tts.getEngines() == null || tts.getEngines().isEmpty()) { main.post(this::failTts); return; }
            } catch (Exception ignored) { }
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) { dispatch("tts-start", "id", id); }
                @Override public void onDone(String id) { dispatch("tts-done", "id", id); }
                @Override @SuppressWarnings("deprecation") public void onError(String id) { dispatch("tts-done", "id", id); }
                @Override public void onError(String id, int errorCode) { dispatch("tts-done", "id", id); }
                @Override public void onStop(String id, boolean interrupted) { }
                @Override public void onRangeStart(String id, int start, int end, int frame) { dispatch("tts-word"); }
            });
            main.post(() -> {
                if (ttsFailed) { ttsFailed = false; dispatch("tts-available"); } // engine came up late
                for (String[] p : pendingSpeech) speakNow(p[0], p[1], p[2]);
                pendingSpeech.clear();
            });
        };
        tts = engine != null ? new TextToSpeech(context, onInit, engine) : new TextToSpeech(context, onInit);
    }

    /** No voice engine: tell the page, and finish anything waiting so nothing hangs. */
    private void failTts() {
        ttsFailed = true;
        dispatch("tts-unavailable");
        for (String[] p : pendingSpeech) dispatch("tts-done", "id", p[0]);
        pendingSpeech.clear();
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
        Locale locale = Locale.forLanguageTag(lang);
        Voice voice = pickVoice(locale);
        if (voice != null) {
            tts.setVoice(voice);
        } else {
            int r = tts.setLanguage(locale);
            if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) {
                tts.setLanguage(new Locale(locale.getLanguage()));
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

    /** Diagnostics for the page: media volume level (0 = silent). */
    @JavascriptInterface
    public String info() {
        int vol = -1, max = -1;
        try { vol = audio.getStreamVolume(AudioManager.STREAM_MUSIC); max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC); } catch (Exception ignored) { }
        boolean stt = false;
        try { stt = SpeechRecognizer.isRecognitionAvailable(context); } catch (Exception ignored) { }
        return "{\"mediaVolume\":" + vol + ",\"mediaMax\":" + max + ",\"tts\":" + (ttsReady && !ttsFailed) + ",\"stt\":" + stt + "," + nativeAudio.info() + "}";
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
                    if (n <= 0) continue;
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

    public void stopAll() {
        main.post(() -> {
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

    public void release() {
        main.post(() -> {
            setQuietNow();
            nativeAudio.release();
            stopBargeInBlocking();
            vosk.shutdown();
            if (recognizer != null) { recognizer.destroy(); recognizer = null; }
            if (tts != null) { tts.shutdown(); tts = null; }
            ttsReady = false;
        });
    }
}
