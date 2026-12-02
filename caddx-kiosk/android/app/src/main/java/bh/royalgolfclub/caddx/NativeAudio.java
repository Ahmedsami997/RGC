package bh.royalgolfclub.caddx;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.util.Arrays;

/**
 * Native sound for CaddX: plays CaddX's voice and records the guest with Android's
 * own audio APIs instead of the WebView. Kiosk panels without Google services
 * often have unreliable WebView audio (silent playback, "call mode", unreadable
 * microphone levels); this path avoids all of that.
 *
 * Events to the page (through the same bridge as SpeechBridge):
 *   audio-start {id}, audio-done {id}
 *   rec-level {db}, rec-speech {id}, rec-done {id, wav(base64)}, rec-none {id}, rec-error {id, code}
 */
public class NativeAudio {

    interface Dispatcher { void send(String type, Object... kv); }

    private static final String TAG = "CaddX";
    private static final int RATE = 16000;

    private final Context context;
    private final Dispatcher out;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AudioManager audio;

    private MediaPlayer player;
    private String playingId;

    private volatile boolean recording = false;
    private volatile String recId = null;
    private Thread recThread;

    NativeAudio(Context context, Dispatcher out) {
        this.context = context.getApplicationContext();
        this.out = out;
        this.audio = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
    }

    /* ============================== playback ============================== */

    /** Plays an MP3/WAV (base64) through the normal media speaker. Main thread. */
    void play(String id, String base64) {
        stopPlayback(false);
        try {
            byte[] data = Base64.decode(base64, Base64.DEFAULT);
            File f = new File(context.getCacheDir(), "caddx-voice-" + Math.abs(id.hashCode() % 8) + ".mp3");
            try (FileOutputStream fo = new FileOutputStream(f)) { fo.write(data); }
            prepareSpeaker();
            MediaPlayer mp = new MediaPlayer();
            mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build());
            mp.setDataSource(f.getAbsolutePath());
            mp.setOnPreparedListener(p -> {
                if (player != p) return;
                p.start();
                out.send("audio-start", "id", id);
            });
            mp.setOnCompletionListener(p -> finishPlayback(p, id));
            mp.setOnErrorListener((p, what, extra) -> {
                Log.w(TAG, "playback error " + what + "/" + extra);
                finishPlayback(p, id);
                return true;
            });
            player = mp;
            playingId = id;
            mp.prepareAsync();
        } catch (Exception e) {
            Log.w(TAG, "play failed", e);
            out.send("audio-done", "id", id, "error", String.valueOf(e.getMessage()));
        }
    }

    private void finishPlayback(MediaPlayer p, String id) {
        if (player == p) { player = null; playingId = null; }
        try { p.release(); } catch (Exception ignored) { }
        out.send("audio-done", "id", id);
    }

    /** Normal (not "call") audio mode, media volume not at zero. */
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

    void stopPlayback(boolean notify) {
        MediaPlayer p = player;
        String id = playingId;
        player = null;
        playingId = null;
        if (p != null) {
            try { p.stop(); } catch (Exception ignored) { }
            try { p.release(); } catch (Exception ignored) { }
            if (notify && id != null) out.send("audio-done", "id", id, "stopped", true);
        }
    }

    /* ============================== recording ============================== */

    /**
     * Records one utterance: from when the guest starts talking until they pause.
     * wake = waiting-screen mode (more sensitive, longer window).
     * Backup: after ~6 s without detected speech the recording is sent anyway
     * (always in a conversation; on the waiting screen only if there was sound).
     */
    @SuppressLint("MissingPermission")
    void startRecording(final String id, final boolean wake) {
        stopRecording();
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            out.send("rec-error", "id", id, "code", "not-allowed");
            return;
        }
        recording = true;
        recId = id;
        recThread = new Thread(() -> recordLoop(id, wake), "caddx-record");
        recThread.start();
    }

    void stopRecording() {
        recording = false;
        recId = null;
        Thread t = recThread;
        recThread = null;
        if (t != null && t != Thread.currentThread()) {
            try { t.join(500); } catch (InterruptedException ignored) { }
        }
    }

    @SuppressLint("MissingPermission")
    private void recordLoop(String id, boolean wake) {
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        if (min <= 0) { out.send("rec-error", "id", id, "code", "audio-capture"); return; }
        AudioRecord rec = null;
        // VOICE_RECOGNITION is tuned for speech-to-text (no call-style processing); MIC as fallback.
        int[] sources = { MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC };
        for (int src : sources) {
            try {
                AudioRecord r = new AudioRecord(src, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, RATE));
                if (r.getState() == AudioRecord.STATE_INITIALIZED) { rec = r; break; }
                r.release();
            } catch (Exception ignored) { }
        }
        if (rec == null) { out.send("rec-error", "id", id, "code", "audio-capture"); return; }

        final double startDb = wake ? 7 : 7;          // louder than the room by
        final double minDb = -62;                     // absolute minimum level (dBFS)
        final long startMs = 150, minVoicedMs = 200, silenceMs = 750, maxMs = 15000;
        final long timedMs = 6000, noSpeechMs = wake ? 20000 : 8000;

        ByteArrayOutputStream pcm = new ByteArrayOutputStream();
        short[] buf = new short[RATE / 20]; // 50 ms
        double[] hist = new double[60];
        int histN = 0;
        long t0 = System.currentTimeMillis();
        long speechAt = 0, loudSince = 0, lastLoud = 0, quietSince = 0, voicedMs = 0, lastLevelSent = 0;
        long speechStartByte = 0;
        double peak = -200, low = 0, floorAtSpeech = -70;
        boolean send = false, timed = false;
        try {
            rec.startRecording();
            while (recording && id.equals(recId)) {
                int n = rec.read(buf, 0, buf.length);
                // A negative value is a microphone error (e.g. the audio service restarted):
                // report it instead of spinning forever without a result.
                if (n < 0) throw new IllegalStateException("microphone read error " + n);
                if (n == 0) continue;
                byte[] bytes = new byte[n * 2];
                double sum = 0;
                for (int i = 0; i < n; i++) {
                    short s = buf[i];
                    bytes[i * 2] = (byte) (s & 0xff);
                    bytes[i * 2 + 1] = (byte) ((s >> 8) & 0xff);
                    double v = s / 32768.0;
                    sum += v * v;
                }
                pcm.write(bytes, 0, bytes.length);
                double db = 20 * Math.log10(Math.sqrt(sum / n) + 1e-9);
                long now = System.currentTimeMillis();
                peak = Math.max(peak, db);
                if (low == 0 || db < low) low = db;
                if (now - lastLevelSent > 100) { lastLevelSent = now; out.send("rec-level", "db", Math.round(db)); }

                int len = Math.min(histN, hist.length);
                double floor = -70;
                if (len > 0) {
                    double[] sorted = Arrays.copyOf(hist, len);
                    Arrays.sort(sorted);
                    floor = sorted[(int) (len * 0.3)];
                }
                if (speechAt == 0) {
                    boolean loud = db > floor + startDb && db > minDb;
                    if (loud) {
                        if (loudSince == 0) loudSince = now;
                        lastLoud = now;
                        if (now - loudSince >= startMs) {
                            speechAt = now;
                            voicedMs = now - loudSince;
                            floorAtSpeech = floor;
                            // keep ~0.5 s before the speech started
                            speechStartByte = Math.max(0, pcm.size() - (long) (RATE * 2 * ((now - loudSince) + 500) / 1000));
                            out.send("rec-speech", "id", id);
                        }
                    } else {
                        if (loudSince != 0 && now - lastLoud > 150) loudSince = 0;
                        hist[histN % hist.length] = db;
                        histN++;
                    }
                    if (speechAt == 0 && now - t0 > timedMs) {
                        boolean flat = peak - low < 1.5;
                        boolean something = peak > floor + 4;
                        if (!wake || flat || something) { send = true; timed = true; break; }
                    }
                    if (speechAt == 0 && now - t0 > noSpeechMs) break;
                    // keep memory bounded while waiting: last 8 s only
                    if (speechAt == 0 && pcm.size() > RATE * 2 * 8) {
                        byte[] all = pcm.toByteArray();
                        pcm.reset();
                        pcm.write(all, all.length - RATE * 2 * 6, RATE * 2 * 6);
                    }
                } else {
                    double quietLevel = Math.max(floorAtSpeech + startDb * 0.5, minDb);
                    if (db < quietLevel) { if (quietSince == 0) quietSince = now; }
                    else { quietSince = 0; voicedMs += 50; }
                    if ((quietSince != 0 && now - quietSince > silenceMs) || now - speechAt > maxMs) {
                        send = voicedMs >= minVoicedMs;
                        break;
                    }
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "recording failed", e);
            out.send("rec-error", "id", id, "code", "audio-capture");
            send = false;
        } finally {
            try { rec.stop(); } catch (Exception ignored) { }
            rec.release();
        }
        if (!id.equals(recId) && recId != null) return; // replaced by a newer recording
        if (!recording && !send) return;                   // stopped by the page
        recording = false;
        if (!send) { out.send("rec-none", "id", id); return; }
        byte[] all = pcm.toByteArray();
        int from = timed ? Math.max(0, all.length - RATE * 2 * 6) : (int) Math.min(speechStartByte, all.length);
        from -= from % 2;
        byte[] wav = toWav(all, from, all.length - from);
        out.send("rec-done", "id", id, "wav", Base64.encodeToString(wav, Base64.NO_WRAP), "timed", timed);
    }

    private static byte[] toWav(byte[] pcm, int off, int len) {
        ByteArrayOutputStream o = new ByteArrayOutputStream(len + 44);
        int byteRate = RATE * 2;
        writeStr(o, "RIFF"); writeInt(o, 36 + len); writeStr(o, "WAVE");
        writeStr(o, "fmt "); writeInt(o, 16); writeShort(o, 1); writeShort(o, 1);
        writeInt(o, RATE); writeInt(o, byteRate); writeShort(o, 2); writeShort(o, 16);
        writeStr(o, "data"); writeInt(o, len);
        o.write(pcm, off, len);
        return o.toByteArray();
    }
    private static void writeStr(ByteArrayOutputStream o, String s) { for (char c : s.toCharArray()) o.write(c); }
    private static void writeInt(ByteArrayOutputStream o, int v) { o.write(v); o.write(v >> 8); o.write(v >> 16); o.write(v >> 24); }
    private static void writeShort(ByteArrayOutputStream o, int v) { o.write(v); o.write(v >> 8); }

    void release() {
        stopRecording();
        stopPlayback(false);
    }

    /** Diagnostics: audio mode and media volume. */
    String info() {
        try {
            return "\"audioMode\":" + audio.getMode() + ",\"nativeAudio\":true";
        } catch (Exception e) { return "\"nativeAudio\":true"; }
    }
}
