package bh.royalgolfclub.caddx;

import android.content.Context;
import android.util.Log;

import org.json.JSONObject;
import org.vosk.LibVosk;
import org.vosk.LogLevel;
import org.vosk.Model;
import org.vosk.Recognizer;
import org.vosk.android.RecognitionListener;
import org.vosk.android.SpeechService;
import org.vosk.android.StorageService;

/**
 * Offline speech recognition on the screen itself (Vosk), used when the device has
 * no Android speech recognition service (kiosk panels without Google services).
 * Free, no account, works without internet. The English model is bundled in the
 * app (assets/model-en-us) and unpacked on first start.
 *
 * Sends the same events as SpeechBridge: stt-partial, stt-final, stt-speech, stt-error, stt-end.
 */
class VoskStt {

    private static final String TAG = "CaddX";
    // How long one listening session lasts before it restarts. Longer = fewer gaps
    // where a word can be missed; whatever was heard is kept when it runs out.
    private static final int LISTEN_WINDOW_MS = 15000;

    private final Context context;
    private final NativeAudio.Dispatcher out;
    private Model model;
    private boolean loading = false;
    private boolean failed = false;
    private boolean pendingStart = false;
    private SpeechService service;
    private Recognizer recognizer;
    private int session = 0;
    private boolean sessionEnded = true;

    VoskStt(Context context, NativeAudio.Dispatcher out) {
        this.context = context.getApplicationContext();
        this.out = out;
    }

    boolean available() { return !failed; }

    /** Unpack and load the bundled model (once). Main thread. */
    void load() {
        if (model != null || loading || failed) return;
        loading = true;
        try { LibVosk.setLogLevel(LogLevel.WARNINGS); } catch (Throwable ignored) { }
        StorageService.unpack(context, "model-en-us", "model",
                m -> {
                    model = m;
                    loading = false;
                    Log.i(TAG, "Vosk model ready");
                    if (pendingStart) { pendingStart = false; begin(); }
                },
                e -> {
                    loading = false;
                    failed = true;
                    Log.w(TAG, "Vosk model failed", e);
                    if (pendingStart) {
                        pendingStart = false;
                        out.send("stt-error", "code", "not-supported");
                        out.send("stt-end", "gotFinal", false);
                    }
                });
    }

    /** Listen for one sentence. Main thread. */
    void start() {
        stop();
        sessionEnded = false;
        if (failed) {
            sessionEnded = true;
            out.send("stt-error", "code", "not-supported");
            out.send("stt-end", "gotFinal", false);
            return;
        }
        if (model == null) { pendingStart = true; load(); return; }
        begin();
    }

    private void begin() {
        final int my = ++session;
        try {
            recognizer = new Recognizer(model, 16000.0f);
            service = new SpeechService(recognizer, 16000.0f);
            service.startListening(new RecognitionListener() {
                boolean spoke = false;
                String lastPartial = "";

                @Override public void onPartialResult(String hypothesis) {
                    if (my != session || sessionEnded) return;
                    String t = field(hypothesis, "partial");
                    if (!t.isEmpty()) {
                        if (!spoke) { spoke = true; out.send("stt-speech"); }
                        lastPartial = t;
                        out.send("stt-partial", "text", t);
                    }
                }

                @Override public void onResult(String hypothesis) {
                    if (my != session || sessionEnded) return;
                    String t = field(hypothesis, "text");
                    if (t.isEmpty()) { lastPartial = ""; return; } // silence segment: keep listening
                    out.send("stt-final", "text", t);
                    end(my, true);
                }

                @Override public void onFinalResult(String hypothesis) {
                    if (my != session || sessionEnded) return;
                    String t = field(hypothesis, "text");
                    if (!t.isEmpty()) out.send("stt-final", "text", t);
                    end(my, !t.isEmpty());
                }

                @Override public void onError(Exception e) {
                    if (my != session || sessionEnded) return;
                    Log.w(TAG, "Vosk error", e);
                    out.send("stt-error", "code", "audio-capture");
                    end(my, false);
                }

                @Override public void onTimeout() {
                    if (my != session || sessionEnded) return;
                    // The listening window ran out while someone was still talking (or a
                    // "Hi CaddX" fell right at the end). Vosk gives no final text on a
                    // timeout, so use what it heard so far instead of throwing it away.
                    if (!lastPartial.isEmpty()) {
                        out.send("stt-final", "text", lastPartial);
                        end(my, true);
                    } else {
                        end(my, false);
                    }
                }
            }, LISTEN_WINDOW_MS);
        } catch (Exception e) {
            Log.w(TAG, "Vosk start failed", e);
            out.send("stt-error", "code", "audio-capture");
            end(my, false);
        }
    }

    private void end(int my, boolean gotFinal) {
        if (my != session || sessionEnded) return;
        sessionEnded = true;
        release();
        out.send("stt-end", "gotFinal", gotFinal);
    }

    /**
     * Vosk's own recording thread died with an error (it throws on a microphone read
     * error). MainActivity catches that so the app doesn't close; here the current
     * session is ended so the page retries. Main thread.
     */
    void onCrash() {
        if (sessionEnded) { release(); return; }
        final int my = session;
        out.send("stt-error", "code", "audio-capture");
        end(my, false);
    }

    /** Stop listening without reporting (the page asked). Main thread. */
    void stop() {
        session++;
        sessionEnded = true;
        pendingStart = false;
        release();
    }

    private void release() {
        SpeechService s = service;
        Recognizer r = recognizer;
        service = null;
        recognizer = null;
        if (s != null) { try { s.stop(); } catch (Exception ignored) { } try { s.shutdown(); } catch (Exception ignored) { } }
        if (r != null) { try { r.close(); } catch (Exception ignored) { } }
    }

    void shutdown() {
        stop();
        if (model != null) { try { model.close(); } catch (Exception ignored) { } model = null; }
    }

    private static String field(String json, String key) {
        try { return new JSONObject(json).optString(key, "").trim(); } catch (Exception e) { return ""; }
    }
}
