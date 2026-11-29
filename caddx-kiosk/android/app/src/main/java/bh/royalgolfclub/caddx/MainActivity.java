package bh.royalgolfclub.caddx;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

/**
 * CaddX kiosk app: a full-screen WebView that shows the CaddX web app and gives it
 * native Android speech recognition + text-to-speech through {@link SpeechBridge}.
 *
 * Hidden settings: press Volume-Up 5 times quickly.
 */
public class MainActivity extends Activity {

    private static final int REQ_PERMS = 42;
    private static final String PREFS = "caddx";
    private static final String KEY_URL = "url";

    private final Handler main = new Handler(Looper.getMainLooper());
    private FrameLayout root;
    private WebView webView;
    private SpeechBridge speech;
    private PermissionRequest pendingWebPermission;
    private final long[] volumePresses = new long[5];
    private int volumeIndex = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        setContentView(root);
        hideSystemBars();
        createWebView();
        requestNeededPermissions();
        loadCaddx();
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    private void createWebView() {
        if (webView != null) {
            root.removeView(webView);
            webView.destroy();
        }
        if (speech != null) speech.release();

        webView = new WebView(this);
        webView.setBackgroundColor(Color.BLACK);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setLongClickable(false);
        webView.setOnLongClickListener(v -> true);

        speech = new SpeechBridge(this, webView);
        webView.addJavascriptInterface(speech, "CaddxNative");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                main.post(() -> handleWebPermission(request));
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Stay inside the CaddX site; ignore links to other sites.
                Uri target = request.getUrl();
                Uri home = Uri.parse(getUrl());
                return target.getHost() == null || !target.getHost().equals(home.getHost());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    view.loadData(offlinePage(), "text/html", "UTF-8");
                    main.removeCallbacks(retryLoad);
                    main.postDelayed(retryLoad, 10_000);
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // The page crashed: rebuild the WebView and reload instead of closing the app.
                main.post(() -> {
                    createWebView();
                    loadCaddx();
                });
                return true;
            }
        });

        root.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
    }

    private final Runnable retryLoad = this::loadCaddx;

    private String offlinePage() {
        return "<html><body style='background:#040b06;color:#a6e07c;font-family:sans-serif;"
                + "display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center'>"
                + "<div><h1 style='color:#fff'>CaddX</h1><p>Connecting&hellip; / &#1580;&#1575;&#1585;&#1613; &#1575;&#1604;&#1575;&#1578;&#1589;&#1575;&#1604;&hellip;</p></div>"
                + "</body></html>";
    }

    private String getUrl() {
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        String saved = p.getString(KEY_URL, "");
        if (saved != null && !saved.isEmpty()) return saved;
        return BuildConfig.CADDX_URL;
    }

    private void loadCaddx() {
        String url = getUrl();
        if (url == null || url.isEmpty() || url.contains("YOUR-CADDX-SITE")) {
            showSettings();
            return;
        }
        webView.loadUrl(url);
    }

    /* ---------------- permissions ---------------- */

    private void requestNeededPermissions() {
        List<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.CAMERA);
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.RECORD_AUDIO);
        if (!need.isEmpty()) requestPermissions(need.toArray(new String[0]), REQ_PERMS);
    }

    private void handleWebPermission(PermissionRequest request) {
        List<String> grant = new ArrayList<>();
        boolean missing = false;
        for (String r : request.getResources()) {
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) {
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) grant.add(r);
                else missing = true;
            } else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) {
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) grant.add(r);
                else missing = true;
            }
        }
        if (missing) {
            pendingWebPermission = request;
            requestNeededPermissions();
            return;
        }
        if (grant.isEmpty()) request.deny();
        else request.grant(grant.toArray(new String[0]));
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_PERMS) return;
        if (pendingWebPermission != null) {
            PermissionRequest r = pendingWebPermission;
            pendingWebPermission = null;
            handleWebPermission(r);
        } else if (webView != null) {
            webView.reload(); // let the page start the camera now that it is allowed
        }
    }

    /* ---------------- kiosk behaviour ---------------- */

    private void hideSystemBars() {
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemBars();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        // Kiosk: the Back button does nothing.
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_VOLUME_UP) {
            long now = SystemClock.elapsedRealtime();
            volumePresses[volumeIndex % 5] = now;
            volumeIndex++;
            long oldest = volumePresses[volumeIndex % 5];
            if (volumeIndex >= 5 && now - oldest < 3000) {
                volumeIndex = 0;
                showSettings();
                return true;
            }
        }
        return super.onKeyDown(keyCode, event);
    }

    private void showSettings() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad / 2, pad, 0);
        TextView label = new TextView(this);
        label.setText("CaddX web address (https://...)");
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        String current = getUrl();
        input.setText(current != null && !current.contains("YOUR-CADDX-SITE") ? current : "https://");
        box.addView(label);
        box.addView(input);

        new AlertDialog.Builder(this)
                .setTitle("CaddX settings")
                .setView(box)
                .setCancelable(false)
                .setPositiveButton("Save", (d, w) -> {
                    String url = input.getText().toString().trim();
                    if (!url.startsWith("https://")) {
                        // Camera and microphone only work on secure (https) pages.
                        main.post(this::showSettings);
                        return;
                    }
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, url).apply();
                    webView.loadUrl(url);
                })
                .setNeutralButton("Pin screen", (d, w) -> {
                    try { startLockTask(); } catch (Exception ignored) { }
                    loadCaddx();
                })
                .setNegativeButton("Reload", (d, w) -> loadCaddx())
                .show();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (speech != null) speech.stopAll();
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        if (speech != null) speech.release();
        if (webView != null) webView.destroy();
        super.onDestroy();
    }
}
