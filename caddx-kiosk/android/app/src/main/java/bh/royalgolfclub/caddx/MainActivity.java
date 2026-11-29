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
                Uri target = request.getUrl();
                if ("caddx".equals(target.getScheme())) {
                    // Buttons on CaddX's own help pages
                    if ("settings".equals(target.getHost())) main.post(MainActivity.this::showSettings);
                    else main.post(MainActivity.this::loadCaddx);
                    return true;
                }
                Uri home = Uri.parse(getUrl());
                boolean sameSite = target.getHost() != null && target.getHost().equals(home.getHost());
                if (sameSite) return false;
                if (request.isForMainFrame()) {
                    // The site sent us somewhere else (for example a Vercel login page).
                    // Show why, instead of a black screen.
                    String host = target.getHost() == null ? "" : target.getHost();
                    main.removeCallbacks(loadTimeout);
                    if (host.endsWith("vercel.com")) {
                        showHelp("The CaddX website is locked by Vercel",
                                "Vercel asks for a login before showing the site, so the screen cannot open it.<br><br>"
                                + "Fix: Vercel &rarr; your CaddX project &rarr; Settings &rarr; <b>Deployment Protection</b> &rarr; "
                                + "set <b>Vercel Authentication</b> to <b>Disabled</b> &rarr; Save. Then tap Try again.");
                    } else {
                        showHelp("The CaddX website redirected to another site",
                                "It tried to open: " + android.text.Html.escapeHtml(host)
                                + "<br><br>Check the web address in CaddX settings.");
                    }
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (url != null && url.startsWith("http")) main.removeCallbacks(loadTimeout);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    main.removeCallbacks(loadTimeout);
                    showHelp("Connecting&hellip; / &#1580;&#1575;&#1585;&#1613; &#1575;&#1604;&#1575;&#1578;&#1589;&#1575;&#1604;&hellip;",
                            "CaddX could not reach " + android.text.Html.escapeHtml(getUrl())
                            + "<br>(" + android.text.Html.escapeHtml(String.valueOf(error.getDescription())) + ")"
                            + "<br><br>Check the internet connection. Retrying automatically&hellip;");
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
        addSecretCorner();
    }

    private final long[] cornerTaps = new long[5];
    private int cornerIndex = 0;

    /** Invisible square in the bottom-left corner: tap it 5 times quickly to open CaddX settings. */
    private void addSecretCorner() {
        View corner = new View(this);
        int size = (int) (56 * getResources().getDisplayMetrics().density);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(size, size);
        lp.gravity = android.view.Gravity.BOTTOM | android.view.Gravity.START;
        corner.setOnClickListener(v -> {
            long now = SystemClock.elapsedRealtime();
            cornerTaps[cornerIndex % 5] = now;
            cornerIndex++;
            if (cornerIndex >= 5 && now - cornerTaps[cornerIndex % 5] < 3000) {
                cornerIndex = 0;
                showSettings();
            }
        });
        root.addView(corner, lp);
    }

    private final Runnable retryLoad = this::loadCaddx;

    /** If the site shows nothing for 25 seconds, explain instead of leaving a black screen. */
    private final Runnable loadTimeout = () -> showHelp("CaddX is taking too long to open",
            "The page at " + android.text.Html.escapeHtml(getUrl()) + " did not load.<br><br>"
                    + "Check the internet connection and that this web address is correct.");

    /** A simple CaddX-styled page with Try again / Settings buttons. */
    private void showHelp(String title, String bodyHtml) {
        String html = "<html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head>"
                + "<body style='background:#040b06;color:#cfe8c4;font-family:sans-serif;display:flex;align-items:center;"
                + "justify-content:center;min-height:100vh;margin:0;text-align:center'>"
                + "<div style='max-width:640px;padding:24px'><h1 style='color:#fff'>CaddX</h1>"
                + "<h2 style='color:#a6e07c'>" + title + "</h2><p style='font-size:20px;line-height:1.5'>" + bodyHtml + "</p>"
                + "<p style='margin-top:32px'>"
                + "<a href='caddx://reload' style='display:inline-block;margin:8px;padding:16px 28px;border-radius:40px;background:#6cc046;color:#062010;text-decoration:none;font-size:20px'>Try again</a>"
                + "<a href='caddx://settings' style='display:inline-block;margin:8px;padding:16px 28px;border-radius:40px;background:#183021;color:#a6e07c;text-decoration:none;font-size:20px'>Settings</a>"
                + "</p></div></body></html>";
        webView.loadDataWithBaseURL("https://caddx.local/", html, "text/html", "UTF-8", null);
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
        main.removeCallbacks(loadTimeout);
        main.postDelayed(loadTimeout, 25_000);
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
