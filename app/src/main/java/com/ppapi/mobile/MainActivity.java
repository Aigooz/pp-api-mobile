package com.ppapi.mobile;

import android.app.Activity;
import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.ContentValues;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.view.WindowInsets;
import android.animation.ArgbEvaluator;
import android.animation.ValueAnimator;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.ValueCallback;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.io.BufferedReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.atomic.AtomicLong;
import java.util.zip.GZIPInputStream;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Pp API Android shell.
 * The whole UI lives in assets/www (a single-page app) and talks to the
 * gateway through {@link Bridge}, which sidesteps WebView CORS limits.
 */
public class MainActivity extends Activity {

    private static final String START_URL = "file:///android_asset/www/index.html";
    static final String ACTION_UPDATE = "com.ppapi.mobile.UPDATE";
    private static final int NOTIFICATION_PERMISSION = 8101;
    private static final int INSTALL_PERMISSION = 8102;
    private static final int IMAGE_PICK = 8103;
    private static final int IMAGE_SAVE = 8104;
    private static final int MAX_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;
    private static final int MAX_REFERENCE_IMAGE_BYTES = 12 * 1024 * 1024;
    private static final int MAX_IMAGE_BYTES = 24 * 1024 * 1024;
    private static final int MAX_MULTIPART_FIELDS_BYTES = 64 * 1024;
    private static final int MAX_STREAM_ERROR_BYTES = 1024 * 1024;
    private static final Pattern MULTIPART_FIELD_NAME = Pattern.compile("^[A-Za-z0-9_.-]{1,64}$");
    private static final Pattern HTTP_HEADER_NAME = Pattern.compile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$");

    private WebView web;
    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    private final ExecutorService streamPool = Executors.newCachedThreadPool();
    private final Map<String, FutureTask<Void>> streamJobs = new ConcurrentHashMap<>();
    private final Map<String, HttpURLConnection> active = new ConcurrentHashMap<String, HttpURLConnection>();
    private final Handler ui = new Handler(Looper.getMainLooper());
    private long lastBackPress = 0L;
    private long backNavigationPendingUntil = 0L;
    private volatile String trustedPageUrl;
    private volatile boolean pageReady;
    private String lastExternalUrl;
    private long lastExternalOpen = 0L;
    private boolean openUpdatesOnLoad;
    private final AtomicLong updateCheckSequence = new AtomicLong();
    private final AtomicLong activeUpdateCheck = new AtomicLong();
    private Boolean lastKeyboardVisible;
    private int lastKeyboardOverlap = -1;
    private Uri pendingImageUri;
    private volatile String pendingSaveId;
    private volatile String pendingPickId;
    private volatile byte[] pendingSaveBytes;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window w = getWindow();
        w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        w.setStatusBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            w.setNavigationBarColor(Color.TRANSPARENT);
            w.setStatusBarColor(Color.TRANSPARENT);
            w.getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN |
                    View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            w.setNavigationBarDividerColor(Color.TRANSPARENT);
        }

        web = new WebView(this);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        openUpdatesOnLoad = ACTION_UPDATE.equals(getIntent().getAction());
        web.setBackgroundColor(Color.parseColor("#0E1113"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setLoadWithOverviewMode(false);
        s.setUseWideViewPort(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setTextZoom(100);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }

        web.setWebViewClient(new WebViewClient() {
            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return shouldOverrideExternalNavigation(Uri.parse(url));
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return shouldOverrideExternalNavigation(request.getUrl());
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                pageReady = false;
                updateCheckSequence.set(0);
                activeUpdateCheck.set(0);
                if (isTrustedWebContent(url)) {
                    trustedPageUrl = START_URL;
                    return;
                }
                trustedPageUrl = null;
                view.stopLoading();
                if (isExternalNavigation(url)) {
                    try { openExternal(Uri.parse(url)); } catch (Exception ignored) {}
                }
                view.loadUrl(START_URL);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                trustedPageUrl = isTrustedWebContent(url) ? START_URL : null;
                pageReady = trustedPageUrl != null;
                // Work out how much (if any) the window already insets the WebView.
                // With targetSdk 34 the system normally places the view below the
                // status bar, so no extra CSS padding is needed.
                try {
                    int[] loc = new int[2];
                    view.getLocationOnScreen(loc);
                    float d = getResources().getDisplayMetrics().density;
                    int statusBar = 0;
                    int id = getResources().getIdentifier("status_bar_height", "dimen", "android");
                    if (id > 0) statusBar = getResources().getDimensionPixelSize(id);
                    float cssTop = loc[1] > 0 ? 0f : statusBar / (d == 0 ? 1 : d);
                    int navigationBar = 0;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && view.getRootWindowInsets() != null) {
                        navigationBar = view.getRootWindowInsets().getSystemWindowInsetBottom();
                    } else {
                        int navId = getResources().getIdentifier("navigation_bar_height", "dimen", "android");
                        if (navId > 0) navigationBar = getResources().getDimensionPixelSize(navId);
                    }
                    int[] windowLoc = new int[2];
                    view.getLocationInWindow(windowLoc);
                    int alreadyInset = Math.max(0, w.getDecorView().getHeight() - windowLoc[1] - view.getHeight());
                    float cssBottom = Math.max(0, navigationBar - alreadyInset) / (d == 0 ? 1 : d);
                    view.evaluateJavascript("window.__applyInsets && window.__applyInsets("
                            + cssTop + "," + cssBottom + ")", null);
                    lastKeyboardVisible = null;
                    syncKeyboardState();
                    if (openUpdatesOnLoad) {
                        openUpdatesOnLoad = false;
                        view.evaluateJavascript("window.App && window.App.go('#/updates', true)", null);
                    }
                } catch (Exception ignored) {}
            }
        });

        web.setWebChromeClient(new WebChromeClient());
        web.addJavascriptInterface(new Bridge(), "Native");
        trustedPageUrl = START_URL;
        web.loadUrl(START_URL);

        setContentView(web);
        web.getViewTreeObserver().addOnGlobalLayoutListener(this::syncKeyboardState);
        UpdateJobService.schedule(this);
    }

    private boolean shouldOverrideExternalNavigation(Uri uri) {
        if (isTrustedWebContent(uri)) return false;
        if (isExternalNavigation(uri)) openExternal(uri);
        return true;
    }

    private static boolean isTrustedWebContent(String url) {
        return url != null && (url.equals(START_URL) || url.startsWith(START_URL + "#"));
    }

    private static boolean isTrustedWebContent(Uri uri) {
        return uri != null && isTrustedWebContent(uri.toString());
    }

    private static boolean isExternalNavigation(String url) {
        if (url == null) return false;
        try { return isExternalNavigation(Uri.parse(url)); } catch (Exception ignored) { return false; }
    }

    private static boolean isExternalNavigation(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        return "https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme)
                || "mailto".equalsIgnoreCase(scheme);
    }

    private void openExternal(Uri uri) {
        if (!isExternalNavigation(uri)) return;
        String url = uri.toString();
        long now = System.currentTimeMillis();
        if (url.equals(lastExternalUrl) && now - lastExternalOpen < 1000) return;
        lastExternalUrl = url;
        lastExternalOpen = now;
        try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); } catch (Exception ignored) {}
    }

    private boolean isTrustedBridgeSource() {
        return START_URL.equals(trustedPageUrl);
    }

    private void syncKeyboardState() {
        if (web == null || web.getHeight() == 0) return;
        Rect frame = new Rect();
        web.getWindowVisibleDisplayFrame(frame);
        int[] location = new int[2];
        web.getLocationOnScreen(location);
        float density = Math.max(1f, getResources().getDisplayMetrics().density);
        boolean visible;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && web.getRootWindowInsets() != null) {
            visible = web.getRootWindowInsets().isVisible(WindowInsets.Type.ime());
        } else {
            visible = web.getRootView().getHeight() - frame.height() > 120f * density;
        }
        // adjustResize may already end the WebView at the keyboard edge. Only
        // send the still-covered portion, never the full IME height twice.
        int overlap = visible ? Math.max(0, Math.round((location[1] + web.getHeight() - frame.bottom) / density)) : 0;
        if (lastKeyboardVisible != null && lastKeyboardVisible == visible && lastKeyboardOverlap == overlap) return;
        lastKeyboardVisible = visible;
        lastKeyboardOverlap = overlap;
        web.evaluateJavascript("window.__ppKeyboard={visible:" + visible + ",overlap:" + overlap
                + "};window.__applyKeyboard&&window.__applyKeyboard(window.__ppKeyboard)", null);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (ACTION_UPDATE.equals(intent.getAction())) {
            openUpdatesOnLoad = true;
            if (pageReady) {
                openUpdatesOnLoad = false;
                callJs("window.App && window.App.go('#/updates', true)");
            }
        }
    }

    private String jsStr(String s) {
        if (s == null) return "null";
        return JSONObject.quote(s);
    }

    private void callJs(final String js) {
        ui.post(new Runnable() {
            @Override public void run() {
                if (web != null) {
                    try { web.evaluateJavascript(js, null); } catch (Exception ignored) {}
                }
            }
        });
    }

    private static String b64(String s) {
        return Base64.encodeToString(s.getBytes(java.nio.charset.Charset.forName("UTF-8")), Base64.NO_WRAP);
    }

    private HttpURLConnection openConn(String method, String url, String headersJson, String body) throws Exception {
        URL target = new URL(url);
        String host = target.getHost();
        String path = target.getPath();
        boolean supportedMethod = "GET".equalsIgnoreCase(method)
                || "POST".equalsIgnoreCase(method)
                || "PUT".equalsIgnoreCase(method)
                || "PATCH".equalsIgnoreCase(method)
                || "DELETE".equalsIgnoreCase(method);
        boolean allowedPath = false;
        if ("ipkey.vip".equalsIgnoreCase(host)) {
            allowedPath = path.startsWith("/api/v1/")
                    || ("/api/public/channel-status".equals(path) && "GET".equalsIgnoreCase(method))
                    || ("/api/rankings".equals(path) && "GET".equalsIgnoreCase(method))
                    || ("/rankings.html".equals(path) && "GET".equalsIgnoreCase(method))
                    || ("/api/daycard/info".equals(path) && "GET".equalsIgnoreCase(method))
                    || ("/api/daycard/buy".equals(path) && "POST".equalsIgnoreCase(method));
        } else if ("api.ipkey.vip".equalsIgnoreCase(host)) {
            allowedPath = path.startsWith("/v1/");
        } else if ("canvas.ipkey.vip".equalsIgnoreCase(host)) {
            allowedPath = path.equals("/api/v1/canvas/image-tasks")
                    || path.startsWith("/api/v1/canvas/image-tasks/")
                    || path.equals("/api/v1/user-config")
                    || path.equals("/api/settings")
                    || path.startsWith("/api/prompts/")
                    || path.equals("/api/prompts")
                    || path.equals("/api/auth/me")
                    || path.equals("/sso/api");
        }
        if (!"https".equalsIgnoreCase(target.getProtocol())
                || !allowedPath || !supportedMethod
                || target.getUserInfo() != null || (target.getPort() != -1 && target.getPort() != 443)) {
            throw new SecurityException("Unsupported network destination");
        }
        HttpURLConnection c = (HttpURLConnection) target.openConnection();
        c.setRequestMethod(method);
        c.setConnectTimeout(20000);
        c.setReadTimeout(120000);
        c.setInstanceFollowRedirects(false);
        c.setRequestProperty("Accept-Encoding", "gzip");
        c.setRequestProperty("User-Agent", "PpAPI-Android/1.0");
        if (headersJson != null && headersJson.length() > 2) {
            JSONObject h = new JSONObject(headersJson);
            Iterator<String> it = h.keys();
            while (it.hasNext()) {
                String k = it.next();
                String v = h.optString(k, null);
                if (v != null) setSafeHeader(c, k, v);
            }
        }
        if (body != null && body.length() > 0 && !"GET".equalsIgnoreCase(method)) {
            c.setDoOutput(true);
            byte[] bytes = body.getBytes("UTF-8");
            c.setFixedLengthStreamingMode(bytes.length);
            c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            OutputStream os = c.getOutputStream();
            os.write(bytes);
            os.flush();
            os.close();
        }
        return c;
    }

    private static void setSafeHeader(HttpURLConnection connection, String name, String value) {
        if (name == null || !HTTP_HEADER_NAME.matcher(name).matches() ||
                value == null || value.indexOf('\r') >= 0 || value.indexOf('\n') >= 0) {
            throw new SecurityException("HTTP header 不合法");
        }
        connection.setRequestProperty(name, value);
    }

    private static String readAll(InputStream raw) throws Exception {
        return readAll(raw, MAX_HTTP_RESPONSE_BYTES);
    }

    private static String readAll(InputStream raw, int maxBytes) throws Exception {
        if (raw == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        readAllInto(raw, out, maxBytes, "网络响应");
        return out.toString("UTF-8");
    }

    private static String readBody(HttpURLConnection c) throws Exception {
        int code = c.getResponseCode();
        if (c.getContentLength() > MAX_HTTP_RESPONSE_BYTES) {
            throw new java.io.IOException("网络响应过大");
        }
        String enc = c.getContentEncoding();
        InputStream raw = code >= 400 ? c.getErrorStream() : c.getInputStream();
        if (raw != null && enc != null && enc.toLowerCase().contains("gzip")) {
            raw = new GZIPInputStream(new BufferedInputStream(raw));
        }
        return readAll(raw);
    }

    private static String headersJson(HttpURLConnection c) {
        JSONObject o = new JSONObject();
        try {
            for (Map.Entry<String, java.util.List<String>> e : c.getHeaderFields().entrySet()) {
                if (e.getKey() == null || e.getValue() == null || e.getValue().isEmpty()) continue;
                try { o.put(e.getKey().toLowerCase(java.util.Locale.ROOT), e.getValue().get(0)); } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}
        return o.toString();
    }

    private void pickImageResult(String id, JSONObject value) {
        if (id == null || value == null) return;
        callJs("window.__nativeImagePickResult && window.__nativeImagePickResult("
                + jsStr(id) + "," + jsStr(value.toString()) + ")");
    }

    private void saveImageResult(String id, JSONObject value) {
        if (id == null || value == null) return;
        callJs("window.__nativeImageSaveResult && window.__nativeImageSaveResult("
                + jsStr(id) + "," + jsStr(value.toString()) + ")");
    }

    private void shareImageResult(String id, JSONObject value) {
        if (id == null || value == null) return;
        callJs("window.__nativeImageShareResult && window.__nativeImageShareResult("
                + jsStr(id) + "," + jsStr(value.toString()) + ")");
    }

    private static String mimeFromName(String name) {
        String lower = name == null ? "" : name.toLowerCase(java.util.Locale.ROOT);
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".gif")) return "image/gif";
        if (lower.endsWith(".heic") || lower.endsWith(".heif")) return "image/heic";
        return "image/jpeg";
    }

    private static String uploadMime(String mime, String name) {
        String normalized = mime == null ? "" : mime.trim().toLowerCase(java.util.Locale.ROOT);
        if (normalized.isEmpty()) {
            String lower = name == null ? "" : name.toLowerCase(java.util.Locale.ROOT);
            if (lower.endsWith(".png")) normalized = "image/png";
            else if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) normalized = "image/jpeg";
            else if (lower.endsWith(".webp")) normalized = "image/webp";
        }
        if (!isAllowedUploadMime(normalized)) throw new SecurityException("上传图片格式不支持");
        return normalized;
    }

    private static boolean isAllowedUploadMime(String mime) {
        return "image/png".equals(mime) || "image/jpeg".equals(mime) || "image/webp".equals(mime);
    }

    private static String imageExtension(String mime, String name) {
        String lower = name == null ? "" : name.toLowerCase(java.util.Locale.ROOT);
        if (lower.endsWith(".png")) return "png";
        if (lower.endsWith(".webp")) return "webp";
        if (lower.endsWith(".gif")) return "gif";
        if (lower.endsWith(".heic") || lower.endsWith(".heif")) return "heic";
        if ("image/png".equalsIgnoreCase(mime)) return "png";
        if ("image/webp".equalsIgnoreCase(mime)) return "webp";
        if ("image/gif".equalsIgnoreCase(mime)) return "gif";
        if ("image/heic".equalsIgnoreCase(mime) || "image/heif".equalsIgnoreCase(mime)) return "heic";
        return "jpg";
    }

    private static String safeImageName(String name, String mime) {
        String base = name == null ? "" : new File(name).getName();
        if (base.isEmpty()) base = "Pp-" + System.currentTimeMillis() + "." + imageExtension(mime, "");
        return base.replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_");
    }

    private static byte[] decodeImageBytes(String base64, int maxDecodedBytes) throws Exception {
        if (base64 == null || base64.trim().isEmpty()) throw new IllegalArgumentException("图片内容为空");
        String raw = base64.trim();
        int comma = raw.indexOf(',');
        if (comma >= 0 && raw.substring(0, comma).toLowerCase(java.util.Locale.ROOT).startsWith("data:")) {
            raw = raw.substring(comma + 1);
        }
        long maxEncoded = ((long) maxDecodedBytes + 2L) / 3L * 4L + 8L;
        if (raw.length() > maxEncoded + 4096L) throw new IllegalArgumentException("图片文件过大");
        byte[] decoded = Base64.decode(raw, Base64.DEFAULT);
        if (decoded.length > maxDecodedBytes) throw new IllegalArgumentException("图片文件过大");
        return decoded;
    }

    private static Bitmap decodeBoundedBitmap(byte[] bytes, int maxSide) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
        int sample = 1;
        int side = Math.max(bounds.outWidth, bounds.outHeight);
        while (side / sample > maxSide && sample < 16) sample *= 2;
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = sample;
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
    }

    @Override
    public void onBackPressed() {
        if (web != null) {
            long now = System.currentTimeMillis();
            if (now < backNavigationPendingUntil) {
                return;
            }
            backNavigationPendingUntil = now + 120L;
            web.evaluateJavascript("window.__ppBack ? window.__ppBack() : false", new ValueCallback<String>() {
                @Override public void onReceiveValue(String handled) {
                    if ("true".equals(handled)) return;
                    exitAfterBack();
                }
            });
            return;
        }
        exitAfterBack();
    }

    private void exitAfterBack() {
        long now = System.currentTimeMillis();
        if (now - lastBackPress < 2000) {
            super.onBackPressed();
        } else {
            lastBackPress = now;
            Toast.makeText(this, "再按一次退出", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onDestroy() {
        pageReady = false;
        activeUpdateCheck.set(0);
        pool.shutdownNow();
        streamPool.shutdownNow();
        for (FutureTask<Void> task : streamJobs.values()) task.cancel(true);
        streamJobs.clear();
        for (HttpURLConnection c : active.values()) {
            try { c.disconnect(); } catch (Exception ignored) {}
        }
        if (web != null) web.destroy();
        super.onDestroy();
    }

    static File updateFile(Context context) {
        File dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        return dir == null ? null : new File(dir, UpdateClient.ASSET_NAME);
    }

    private void updateCallback(String state, JSONObject data) {
        if ("downloading".equals(state) && data != null && !data.has("version")) {
            // Progress snapshots only carry numbers; merge in the release the page needs.
            try {
                JSONObject release = savedRelease(UpdateClient.DOWNLOAD_RELEASE_KEY);
                for (String key : new String[]{"version", "tag", "notes", "url", "size"}) {
                    if (release.has(key)) data.put(key, release.get(key));
                }
            } catch (Exception ignored) {}
        }
        callJs("window.__nativeUpdate && window.__nativeUpdate(" + jsStr(state) + "," + jsStr(data == null ? "{}" : data.toString()) + ")");
    }

    private void updateError(String message) {
        JSONObject result = new JSONObject();
        try { result.put("message", message); } catch (Exception ignored) {}
        updateCallback("error", result);
    }

    private void updateCheckCallback(String state, JSONObject data, long checkId) {
        if (checkId <= 0 || activeUpdateCheck.get() != checkId) return;
        JSONObject payload = data == null ? new JSONObject() : data;
        try { payload.put("check_id", checkId); } catch (Exception ignored) {}
        updateCallback(state, payload);
    }

    private void updateCheckError(String message, long checkId) {
        JSONObject result = new JSONObject();
        try { result.put("message", message); } catch (Exception ignored) {}
        updateCheckCallback("error", result, checkId);
    }

    private boolean isActiveUpdateCheck(long checkId) {
        return checkId > 0 && activeUpdateCheck.get() == checkId;
    }

    private synchronized long beginUpdateCheck(long requestedCheckId) {
        long checkId = requestedCheckId > 0
                ? requestedCheckId
                : updateCheckSequence.incrementAndGet();
        if (checkId > updateCheckSequence.get()) updateCheckSequence.set(checkId);
        activeUpdateCheck.set(checkId);
        return checkId;
    }

    private JSONObject savedRelease(String key) throws Exception {
        String raw = UpdateClient.prefs(MainActivity.this).getString(key, "");
        JSONObject release = new JSONObject(raw);
        UpdateClient.validateRelease(release);
        return release;
    }

    private void checkUpdate(final boolean notifyIfCurrent, final long checkId) {
        updateCheckCallback("checking", null, checkId);
        pool.execute(new Runnable() {
            @Override public void run() {
                try {
                    if (!isActiveUpdateCheck(checkId) || Thread.currentThread().isInterrupted()) return;
                    JSONObject release = UpdateClient.fetchLatest();
                    if (!isActiveUpdateCheck(checkId) || Thread.currentThread().isInterrupted()) return;
                    if (release != null && UpdateClient.compareVersions(release.getString("version"), UpdateClient.currentVersion(MainActivity.this)) > 0) {
                        if (!UpdateClient.prefs(MainActivity.this).edit().putString(UpdateClient.RELEASE_KEY, release.toString()).commit()) {
                            throw new IllegalStateException("无法保存更新信息");
                        }
                        updateCheckCallback("available", release, checkId);
                    } else {
                        UpdateClient.prefs(MainActivity.this).edit().remove(UpdateClient.RELEASE_KEY).apply();
                        updateCheckCallback("current", null, checkId);
                    }
                } catch (Exception e) {
                    updateCheckError(e.getMessage() == null ? "检查更新失败" : e.getMessage(), checkId);
                }
            }
        });
    }

    static void notifyDownloadFinished(Context context, JSONObject release, String message) {
        MainActivity activity = mainActivity(context);
        if (activity == null) return; // The page polls a service progress snapshot.
        activity.ui.post(new Runnable() {
            @Override public void run() {
                if (release != null) activity.updateCallback("ready", release);
                else activity.updateError(message == null ? "下载失败" : message);
            }
        });
    }

    static void notifyDownloadCancelled(Context context) {
        MainActivity activity = mainActivity(context);
        if (activity != null) activity.updateError("已取消下载");
    }

    private static MainActivity mainActivity(Context context) {
        return context instanceof MainActivity ? (MainActivity) context : null;
    }

    private void downloadUpdate() {
        try {
            JSONObject release = savedRelease(UpdateClient.RELEASE_KEY);
            if (UpdateClient.compareVersions(release.getString("version"), UpdateClient.currentVersion(this)) <= 0) throw new IllegalStateException("当前已是最新版本");
            File target = updateFile(this);
            if (target == null) throw new IllegalStateException("下载目录不可用");
            if (target.exists() && !target.delete()) throw new IllegalStateException("无法清理旧安装包");
            File part = UpdateDownloader.partFile(target);
            if (part.isFile() && part.length() > release.getLong("size") && !part.delete()) throw new IllegalStateException("无法清理临时文件");
            if (!UpdateClient.prefs(MainActivity.this).edit().putString(UpdateClient.DOWNLOAD_RELEASE_KEY, release.toString()).commit()) {
                throw new IllegalStateException("无法保存下载任务");
            }
            Intent service = new Intent(this, UpdateService.class)
                    .setAction(UpdateService.ACTION_START)
                    .putExtra(UpdateService.EXTRA_RELEASE, release.toString());
            if (Build.VERSION.SDK_INT >= 26) {
                startForegroundService(service);
            } else {
                startService(service);
            }
            updateCallback("downloading", release);
        } catch (Exception e) { updateError(e.getMessage() == null ? "下载失败" : e.getMessage()); }
    }

    /** Live progress snapshot for the WebView; polled while the update page is open. */
    private JSONObject progressSnapshot() {
        JSONObject data = new JSONObject();
        try {
            data.put("downloaded", UpdateService.dlDone);
            data.put("total", UpdateService.dlTotal);
            data.put("speed", UpdateService.dlSpeed);
            data.put("attempt", UpdateService.dlAttempt);
            data.put("state", UpdateService.dlState);
            data.put("message", UpdateService.dlMessage);
            data.put("running", UpdateService.running());
        } catch (Exception ignored) {}
        return data;
    }

    private void installUpdate() {
        File file = updateFile(this);
        if (file == null || !file.isFile()) { updateError("请先下载更新"); return; }
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            try {
                startActivityForResult(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())), INSTALL_PERMISSION);
            } catch (Exception e) { updateError("请在系统设置中允许本应用安装更新"); }
            return;
        }
        pool.execute(new Runnable() {
            @Override public void run() {
                try {
                    final File verifiedFile = updateFile(MainActivity.this);
                    if (verifiedFile == null) throw new IllegalStateException("安装包目录不可用");
                    UpdateClient.verifyApk(MainActivity.this, verifiedFile, savedRelease(UpdateClient.DOWNLOAD_RELEASE_KEY));
                    final long verifiedLength = verifiedFile.length();
                    final long verifiedModified = verifiedFile.lastModified();
                    ui.post(new Runnable() { @Override public void run() {
                        try {
                            File current = updateFile(MainActivity.this);
                            if (current == null || !current.isFile() ||
                                    current.length() != verifiedLength || current.lastModified() != verifiedModified) {
                                updateError("安装包已变化，请重新下载");
                                return;
                            }
                            Uri uri = UpdateFileProvider.uriFor(MainActivity.this);
                            Intent install = new Intent(Intent.ACTION_VIEW)
                                    .setDataAndType(uri, "application/vnd.android.package-archive")
                                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                            install.setClipData(ClipData.newRawUri("update apk", uri));
                            ComponentName installer = resolveSystemInstaller(install);
                            if (installer == null) {
                                updateError("未找到可信的系统安装器");
                                return;
                            }
                            install.setComponent(installer);
                            try {
                                grantUriPermission(installer.getPackageName(), uri,
                                        Intent.FLAG_GRANT_READ_URI_PERMISSION);
                            } catch (Exception ignored) {}
                            startActivity(install);
                            // The installer is a separate task; keep the app task out of
                            // the foreground until the user returns to it explicitly.
                            // This prevents Android from recreating a blank activity when
                            // the package replacement completes.
                            moveTaskToBack(true);
                        }
                        catch (Exception e) { updateError("无法打开系统安装器"); }
                    } });
                } catch (Exception e) { updateError(e.getMessage() == null ? "无法打开安装器" : e.getMessage()); }
            }
        });
    }

    private ComponentName resolveSystemInstaller(Intent intent) {
        List<ResolveInfo> handlers = getPackageManager().queryIntentActivities(
                intent, 0);
        if (handlers == null) return null;
        ComponentName fallback = null;
        for (ResolveInfo handler : handlers) {
            if (handler == null || handler.activityInfo == null || handler.activityInfo.applicationInfo == null) continue;
            ApplicationInfo application = handler.activityInfo.applicationInfo;
            int systemFlags = ApplicationInfo.FLAG_SYSTEM | ApplicationInfo.FLAG_UPDATED_SYSTEM_APP;
            if ((application.flags & systemFlags) == 0) continue;
            String packageName = handler.activityInfo.packageName;
            if (packageName == null || handler.activityInfo.name == null) continue;
            ComponentName component = new ComponentName(packageName, handler.activityInfo.name);
            if ("com.google.android.packageinstaller".equals(packageName) ||
                    "com.android.packageinstaller".equals(packageName)) {
                return component;
            }
            if (fallback == null && packageName.toLowerCase(java.util.Locale.ROOT).contains("packageinstaller")) {
                fallback = component;
            }
        }
        return fallback;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == IMAGE_PICK) {
            final Uri uri = resultCode == RESULT_OK && data != null ? data.getData() : null;
            final boolean canPersist = data != null
                    && (data.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0;
            ui.post(new Runnable() {
                @Override public void run() {
                    if (uri != null && canPersist) {
                        try {
                            getContentResolver().takePersistableUriPermission(
                                    uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        } catch (Exception ignored) {}
                    }
                    finishImagePick(uri);
                }
            });
            return;
        }
        if (requestCode == INSTALL_PERMISSION) {
            if (Build.VERSION.SDK_INT < 26 || getPackageManager().canRequestPackageInstalls()) installUpdate();
            else updateError("未允许安装更新，可稍后在系统设置中开启");
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != IMAGE_SAVE) return;
        final String id;
        final byte[] bytes;
        synchronized (this) {
            id = pendingSaveId;
            bytes = pendingSaveBytes;
            pendingSaveId = null;
            pendingSaveBytes = null;
        }
        final String name = "Pp-" + System.currentTimeMillis() + ".png";
        if (id == null || bytes == null) return;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            pool.execute(new Runnable() {
                @Override public void run() { saveImageBytes(bytes, name, "image/png", id); }
            });
        } else {
            try {
                saveImageResult(id, new JSONObject().put("ok", false).put("error", "未获得相册写入权限"));
            } catch (Exception ignored) {}
        }
    }

    private void finishImagePick(Uri uri) {
        String id = pendingPickId;
        pendingPickId = null;
        if (id == null) return;
        if (uri == null) {
            try {
                JSONObject value = new JSONObject().put("cancelled", true);
                pickImageResult(id, value);
            } catch (Exception ignored) {}
            return;
        }
        final Uri selectedUri = uri;
        pendingImageUri = selectedUri;
        pool.execute(new Runnable() {
            @Override public void run() {
                try {
                    String mime = getContentResolver().getType(selectedUri);
                    if (mime == null) mime = "image/jpeg";
                    if (!mime.startsWith("image/")) throw new SecurityException("图片格式不支持");
                    mime = mime.toLowerCase(java.util.Locale.ROOT);
                    if (!mime.matches("image/(png|jpe?g|webp)")) {
                        Bitmap source = decodeBoundedBitmap(readImageBytes(selectedUri), 4096);
                        if (source == null) throw new SecurityException("图片格式不支持");
                        ByteArrayOutputStream converted = new ByteArrayOutputStream();
                        try {
                            if (!source.compress(Bitmap.CompressFormat.JPEG, 92, converted)) {
                                throw new SecurityException("图片转换失败");
                            }
                        } finally {
                            source.recycle();
                        }
                        mime = "image/jpeg";
                        String name = "reference.jpg";
                        String encoded = Base64.encodeToString(converted.toByteArray(), Base64.NO_WRAP);
                        JSONObject image = new JSONObject()
                                .put("dataUrl", "data:" + mime + ";base64," + encoded)
                                .put("mime", mime)
                                .put("name", name)
                                .put("size", converted.size());
                        pickImageResult(id, image);
                        return;
                    }
                    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                    InputStream raw = getContentResolver().openInputStream(selectedUri);
                    readAllInto(raw, bytes, MAX_REFERENCE_IMAGE_BYTES, "参考图");
                    String encoded = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
                    String name = "reference." + (mime.contains("png") ? "png" : mime.contains("webp") ? "webp" : "jpg");
                    try (Cursor cursor = getContentResolver().query(selectedUri, new String[]{OpenableColumns.DISPLAY_NAME},
                            null, null, null)) {
                        if (cursor != null && cursor.moveToFirst()) {
                            String display = cursor.getString(0);
                            if (display != null && !display.trim().isEmpty()) name = display;
                        }
                    } catch (Exception ignored) {}
                    JSONObject image = new JSONObject()
                            .put("dataUrl", "data:" + mime + ";base64," + encoded)
                            .put("mime", mime)
                            .put("name", name)
                            .put("size", bytes.size());
                    pickImageResult(id, image);
                } catch (Exception e) {
                    String msg = e.getMessage() == null ? "参考图读取失败" : e.getMessage();
                    try {
                        pickImageResult(id, new JSONObject().put("error", msg));
                    } catch (Exception ignored) {}
                } finally {
                    pendingImageUri = null;
                }
            }
        });
    }

    private static long readAllInto(InputStream raw, OutputStream out, long maxBytes, String label) throws Exception {
        if (raw == null) throw new java.io.FileNotFoundException(label + "不存在");
        long total = 0L;
        try (InputStream in = new BufferedInputStream(raw)) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = in.read(buffer)) != -1) {
                if (total > maxBytes - count) throw new java.io.IOException(label + "过大");
                out.write(buffer, 0, count);
                total += count;
            }
        }
        return total;
    }

    private byte[] readImageBytes(Uri uri) throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        InputStream raw = getContentResolver().openInputStream(uri);
        readAllInto(raw, bytes, MAX_IMAGE_BYTES, "图片");
        return bytes.toByteArray();
    }

    private static void applyImageHeaders(HttpURLConnection connection, URL target, String rawHeaders) {
        if (!"canvas.ipkey.vip".equalsIgnoreCase(target.getHost())) return;
        try {
            JSONObject headers = new JSONObject(rawHeaders == null || rawHeaders.isEmpty() ? "{}" : rawHeaders);
            String authorization = headers.optString("Authorization", "").trim();
            if (authorization.startsWith("Bearer ") && authorization.length() > 7) {
                setSafeHeader(connection, "Authorization", authorization);
            }
        } catch (Exception ignored) {}
    }

    private static byte[] fetchImageBytes(String url, String rawHeaders) throws Exception {
        if (url != null && url.toLowerCase(java.util.Locale.ROOT).startsWith("da" + "ta:")) {
            byte[] bytes = decodeImageBytes(url, MAX_IMAGE_BYTES);
            if (bytes.length <= 0) throw new java.io.IOException("图片内容为空");
            return bytes;
        }
        if (url != null && url.toLowerCase(java.util.Locale.ROOT).startsWith("data:image/")) {
            byte[] bytes = decodeImageBytes(url, MAX_IMAGE_BYTES);
            if (bytes.length <= 0) throw new java.io.IOException("图片内容为空");
            return bytes;
        }
        URL target = new URL(url);
        if (!"https".equalsIgnoreCase(target.getProtocol())
                || target.getUserInfo() != null
                || (target.getPort() != -1 && target.getPort() != 443)) {
            throw new SecurityException("不支持的图片地址");
        }
        HttpURLConnection c = (HttpURLConnection) target.openConnection();
        try {
            c.setConnectTimeout(20000);
            c.setReadTimeout(90000);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("Accept", "image/*");
            c.setRequestProperty("User-Agent", "PpAPI-Android/1.0");
            applyImageHeaders(c, target, rawHeaders);
            int status = c.getResponseCode();
            if (status < 200 || status >= 300) throw new java.io.IOException("图片下载失败（" + status + "）");
            if (c.getContentLength() > MAX_IMAGE_BYTES) throw new java.io.IOException("图片文件过大");
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            readAllInto(c.getInputStream(), bytes, MAX_IMAGE_BYTES, "图片");
            if (bytes.size() <= 0) throw new java.io.IOException("图片内容为空");
            return bytes.toByteArray();
        } finally {
            c.disconnect();
        }
    }

    private void saveImageBytes(byte[] bytes, String name, String mime, String id) {
        JSONObject result = new JSONObject();
        try {
            String safeName = safeImageName(name, mime);
            Uri target;
            ContentValues values = new ContentValues();
            values.put(MediaStore.Images.Media.DISPLAY_NAME, safeName);
            values.put(MediaStore.Images.Media.MIME_TYPE, mime);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Pp API");
                values.put(MediaStore.Images.Media.IS_PENDING, 1);
                target = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                if (target == null) throw new java.io.IOException("无法创建相册文件");
                try {
                    OutputStream out = getContentResolver().openOutputStream(target, "w");
                    if (out == null) throw new java.io.IOException("无法写入相册");
                    try { out.write(bytes); out.flush(); } finally { out.close(); }
                    values.clear();
                    values.put(MediaStore.Images.Media.IS_PENDING, 0);
                    getContentResolver().update(target, values, null, null);
                } catch (Exception e) {
                    try { getContentResolver().delete(target, null, null); } catch (Exception ignored) {}
                    throw e;
                }
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_PICTURES), "Pp API");
                if (!dir.exists() && !dir.mkdirs()) throw new java.io.IOException("相册目录不可用");
                File file = new File(dir, safeName);
                try (FileOutputStream out = new FileOutputStream(file)) {
                    out.write(bytes);
                }
                values.put(MediaStore.Images.Media.DATA, file.getAbsolutePath());
                target = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
            }
            result.put("ok", true);
            result.put("completed", true);
            if (target != null) result.put("uri", target.toString());
            saveImageResult(id, result);
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("error", e.getMessage() == null ? "图片保存失败" : e.getMessage());
            } catch (Exception ignored) {}
            saveImageResult(id, result);
        }
    }

    private void saveImageForSdk(byte[] bytes, String name, String mime, String id) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            saveImageBytes(bytes, name, mime, id);
            return;
        }
        if (hasImageSavePermission()) {
            saveImageBytes(bytes, name, mime, id);
            return;
        }
        synchronized (MainActivity.this) {
            if (pendingSaveId != null) {
                try {
                    saveImageResult(id, new JSONObject().put("ok", false)
                            .put("error", "已有图片正在请求相册权限"));
                } catch (Exception ignored) {}
                return;
            }
            pendingSaveId = id;
            pendingSaveBytes = bytes;
        }
        ui.post(new Runnable() {
            @Override public void run() {
                requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, IMAGE_SAVE);
            }
        });
    }

    private boolean hasImageSavePermission() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                || checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    private void shareImagePng(byte[] bytes, String name, String id) {
        JSONObject result = new JSONObject();
        try {
            Bitmap bitmap = decodeBoundedBitmap(bytes, 2048);
            if (bitmap == null) throw new java.io.IOException("图片格式无法识别");
            File dir = new File(getCacheDir(), "shared-images");
            if (!dir.exists() && !dir.mkdirs()) throw new java.io.IOException("分享缓存不可用");
            File file = new File(dir, safeImageName(name, "image/png").replaceAll("\\.[^.]+$", "") + ".png");
            try (FileOutputStream out = new FileOutputStream(file)) {
                if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) throw new java.io.IOException("图片转换失败");
            } finally {
                bitmap.recycle();
            }
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("image/png");
            Uri imageUri = UpdateFileProvider.uriForImage(this, file);
            send.putExtra(Intent.EXTRA_STREAM, imageUri);
            send.setClipData(ClipData.newRawUri("generated image", imageUri));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            result.put("ok", true);
            result.put("completed", true);
            shareImageResult(id, result);
            ui.post(new Runnable() {
                @Override public void run() {
                    try {
                        startActivity(Intent.createChooser(send, "分享图片"));
                    } catch (Exception e) {
                        try { shareImageResult(id, new JSONObject().put("ok", false).put("error", "没有可用的分享应用")); } catch (Exception ignored) {}
                    }
                }
            });
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("error", e.getMessage() == null ? "图片分享失败" : e.getMessage());
            } catch (Exception ignored) {}
            shareImageResult(id, result);
        }
    }

    /** JS <-> native bridge. Every method runs on the WebView's JS thread. */
    public class Bridge {

        private static final String AUTH_KEY_ALIAS = "ppapi.auth.v1";
        private static final String AUTH_PREFERENCES = "ppapi_secure";
        private static final String AUTH_VALUE = "auth_vault";

        private SecretKey authKey() throws Exception {
            KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
            keyStore.load(null);
            if (keyStore.containsAlias(AUTH_KEY_ALIAS)) {
                return (SecretKey) keyStore.getKey(AUTH_KEY_ALIAS, null);
            }
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(AUTH_KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true)
                    .build());
            return generator.generateKey();
        }

        @JavascriptInterface
        public String secureMode() { return isTrustedBridgeSource() ? "sync" : "unavailable"; }

        @JavascriptInterface
        public synchronized String secureGet() {
            if (!isTrustedBridgeSource()) return null;
            String stored = getSharedPreferences(AUTH_PREFERENCES, MODE_PRIVATE).getString(AUTH_VALUE, "");
            if (stored.isEmpty()) return "";
            try {
                byte[] combined = Base64.decode(stored, Base64.NO_WRAP);
                if (combined.length <= 12) return null;
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, authKey(), new GCMParameterSpec(128, combined, 0, 12));
                byte[] plain = cipher.doFinal(combined, 12, combined.length - 12);
                return new String(plain, "UTF-8");
            } catch (Exception e) {
                return null;
            }
        }

        @JavascriptInterface
        public synchronized boolean secureSet(String value) {
            if (!isTrustedBridgeSource()) return false;
            if (value == null) return false;
            try {
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, authKey());
                byte[] iv = cipher.getIV();
                byte[] encrypted = cipher.doFinal(value.getBytes("UTF-8"));
                byte[] combined = new byte[iv.length + encrypted.length];
                System.arraycopy(iv, 0, combined, 0, iv.length);
                System.arraycopy(encrypted, 0, combined, iv.length, encrypted.length);
                return getSharedPreferences(AUTH_PREFERENCES, MODE_PRIVATE).edit()
                        .putString(AUTH_VALUE, Base64.encodeToString(combined, Base64.NO_WRAP)).commit();
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public void http(final String id, final String method, final String url,
                         final String headers, final String body) {
            if (!isTrustedBridgeSource()) return;
            pool.execute(new Runnable() {
                @Override public void run() {
                    HttpURLConnection c = null;
                    try {
                        c = openConn(method, url, headers, body);
                        active.put(id, c);
                        String text = readBody(c);
                        int status = c.getResponseCode();
                        String h = headersJson(c);
                        callJs("window.__nativeHttp(" + jsStr(id) + "," + status + ","
                                + jsStr(b64(text)) + "," + jsStr(h) + ")");
                    } catch (Exception e) {
                        String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                        callJs("window.__nativeHttp(" + jsStr(id) + ",0," + jsStr(b64("")) + ","
                                + jsStr("{\"error\":" + JSONObject.quote(msg) + "}") + ")");
                    } finally {
                        active.remove(id);
                        if (c != null) c.disconnect();
                    }
                }
            });
        }

        @JavascriptInterface
        public void stream(final String id, final String method, final String url,
                           final String headers, final String body) {
            if (!isTrustedBridgeSource()) return;
            FutureTask<Void> task = new FutureTask<Void>(new Runnable() {
                @Override public void run() {
                    HttpURLConnection c = null;
                    try {
                        if (Thread.currentThread().isInterrupted()) return;
                        c = openConn(method, url, headers, body);
                        active.put(id, c);
                        if (Thread.currentThread().isInterrupted()) return;
                        c.setReadTimeout(300000);
                        int status = c.getResponseCode();
                        if (status >= 400) {
                            String err = readAll(c.getErrorStream(), MAX_STREAM_ERROR_BYTES);
                            callJs("window.__nativeEnd(" + jsStr(id) + "," + jsStr(err) + ","
                                    + status + ")");
                            return;
                        }
                        String enc = c.getContentEncoding();
                        InputStream raw = c.getInputStream();
                        if (enc != null && enc.toLowerCase().contains("gzip")) {
                            raw = new GZIPInputStream(new BufferedInputStream(raw));
                        }
                        BufferedReader br = new BufferedReader(new InputStreamReader(raw, "UTF-8"), 8192);
                        String line;
                        while ((line = br.readLine()) != null) {
                            if (!active.containsKey(id)) break;
                            callJs("window.__nativeChunk(" + jsStr(id) + "," + jsStr(b64(line)) + ")");
                        }
                        callJs("window.__nativeEnd(" + jsStr(id) + ",null," + status + ")");
                    } catch (Exception e) {
                        String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                        callJs("window.__nativeEnd(" + jsStr(id) + "," + jsStr(msg) + ",0)");
                    } finally {
                        active.remove(id);
                        if (c != null) c.disconnect();
                    }
                }
            }, null) {
                @Override protected void done() { streamJobs.remove(id); }
            };
            streamJobs.put(id, task);
            streamPool.execute(task);
        }

        @JavascriptInterface
        public void abort(final String id) {
            if (!isTrustedBridgeSource()) return;
            FutureTask<Void> task = streamJobs.remove(id);
            if (task != null) task.cancel(true);
            HttpURLConnection c = active.remove(id);
            if (c != null) {
                try { c.disconnect(); } catch (Exception ignored) {}
            }
        }

        @JavascriptInterface
        public void toast(final String msg) {
            if (!isTrustedBridgeSource()) return;
            ui.post(new Runnable() {
                @Override public void run() {
                    Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public void copy(final String text) {
            if (!isTrustedBridgeSource()) return;
            ui.post(new Runnable() {
                @Override public void run() {
                    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("Pp API", text));
                }
            });
        }

        @JavascriptInterface
        public void pickImage(final String id) {
            if (!isTrustedBridgeSource()) return;
            if (id == null || id.isEmpty()) return;
            if (pendingPickId != null) {
                try {
                    pickImageResult(id, new JSONObject().put("error", "已有图片选择正在进行"));
                } catch (Exception ignored) {}
                return;
            }
            pendingPickId = id;
            ui.post(new Runnable() {
                @Override public void run() {
                    try {
                        Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                        pick.addCategory(Intent.CATEGORY_OPENABLE);
                        pick.setType("image/*");
                        pick.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                                "image/png", "image/jpeg", "image/webp"});
                        pick.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                        try {
                            startActivityForResult(pick, IMAGE_PICK);
                        } catch (Exception noDocuments) {
                            Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
                            fallback.addCategory(Intent.CATEGORY_OPENABLE);
                            fallback.setType("image/*");
                            fallback.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                                    "image/png", "image/jpeg", "image/webp"});
                            fallback.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                            startActivityForResult(fallback, IMAGE_PICK);
                        }
                    } catch (Exception e) {
                        pendingPickId = null;
                        try {
                            pickImageResult(id, new JSONObject().put("error", "无法打开系统图片选择器"));
                        } catch (Exception ignored) {}
                    }
                }
            });
        }

        @JavascriptInterface
        public void canvasUpload(final String id, final String url, final String headers,
                                 final String fields, final String base64,
                                 final String mime, final String name) {
            if (!isTrustedBridgeSource()) return;
            pool.execute(new Runnable() {
                @Override public void run() {
                    HttpURLConnection c = null;
                    try {
                        URL target = new URL(url);
                        if (!"https".equalsIgnoreCase(target.getProtocol())
                                || !"canvas.ipkey.vip".equalsIgnoreCase(target.getHost())
                                || !"/api/v1/canvas/image-tasks".equals(target.getPath())
                                || target.getUserInfo() != null
                                || (target.getPort() != -1 && target.getPort() != 443)) {
                            throw new SecurityException("不支持的上传地址");
                        }
                        if (fields != null && fields.length() > MAX_MULTIPART_FIELDS_BYTES) {
                            throw new SecurityException("上传字段过大");
                        }
                        if (headers != null && headers.length() > MAX_MULTIPART_FIELDS_BYTES) {
                            throw new SecurityException("上传请求头过大");
                        }
                        byte[] imageBytes = decodeImageBytes(base64, MAX_REFERENCE_IMAGE_BYTES);
                        String boundary = "----PpCanvas" + UUID.randomUUID().toString().replace("-", "");
                        String contentType = "multipart/form-data; boundary=" + boundary;
                        JSONObject fieldsJson = new JSONObject(fields == null || fields.isEmpty() ? "{}" : fields);
                        JSONObject headersJson = new JSONObject(headers == null || headers.isEmpty() ? "{}" : headers);
                        String imageName = safeImageName(name, mime);
                        String imageMime = uploadMime(mime, imageName);

                        ByteArrayOutputStream body = new ByteArrayOutputStream();
                        Iterator<String> names = fieldsJson.keys();
                        while (names.hasNext()) {
                            String key = names.next();
                            if (!MULTIPART_FIELD_NAME.matcher(key).matches()) {
                                throw new SecurityException("上传字段名不合法");
                            }
                            String value = fieldsJson.optString(key, "");
                            body.write(("--" + boundary + "\r\n"
                                    + "Content-Disposition: form-data; name=\"" + key + "\"\r\n\r\n"
                                    + value + "\r\n").getBytes(StandardCharsets.UTF_8));
                        }
                        body.write(("--" + boundary + "\r\n"
                                + "Content-Disposition: form-data; name=\"image\"; filename=\"" + imageName + "\"\r\n"
                                + "Content-Type: " + imageMime + "\r\n\r\n").getBytes(StandardCharsets.UTF_8));
                        body.write(imageBytes);
                        body.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));

                        c = (HttpURLConnection) target.openConnection();
                        c.setRequestMethod("POST");
                        c.setConnectTimeout(20000);
                        c.setReadTimeout(180000);
                        c.setInstanceFollowRedirects(false);
                        c.setDoOutput(true);
                        c.setFixedLengthStreamingMode(body.size());
                        c.setRequestProperty("Content-Type", contentType);
                        c.setRequestProperty("Accept", "application/json");
                        c.setRequestProperty("User-Agent", "PpAPI-Android/1.0");
                        c.setRequestProperty("Accept-Encoding", "gzip");
                        Iterator<String> headerNames = headersJson.keys();
                        while (headerNames.hasNext()) {
                            String key = headerNames.next();
                            String value = headersJson.optString(key, null);
                            if (value != null && !"content-type".equalsIgnoreCase(key)
                                    && !"content-length".equalsIgnoreCase(key)) {
                                setSafeHeader(c, key, value);
                            }
                        }
                        active.put(id, c);
                        try (OutputStream out = c.getOutputStream()) { body.writeTo(out); }
                        int status = c.getResponseCode();
                        String text = readBody(c);
                        String responseHeaders = headersJson(c);
                        callJs("window.__nativeHttp(" + jsStr(id) + "," + status + ","
                                + jsStr(b64(text)) + "," + jsStr(responseHeaders) + ")");
                    } catch (Exception e) {
                        String error = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                        try {
                            callJs("window.__nativeHttp(" + jsStr(id) + ",0," + jsStr(b64("")) + ","
                                    + jsStr(new JSONObject().put("error", error).toString()) + ")");
                        } catch (Exception ignored) {}
                    } finally {
                        active.remove(id);
                        if (c != null) c.disconnect();
                    }
                }
            });
        }

        @JavascriptInterface
        public void saveImage(final String url, final String name, final String id, final String headers) {
            if (!isTrustedBridgeSource()) return;
            if (id == null || id.isEmpty()) return;
            pool.execute(new Runnable() {
                @Override public void run() {
                    try {
                        byte[] bytes = fetchImageBytes(url, headers);
                        saveImageForSdk(bytes, name, mimeFromName(name), id);
                    } catch (Exception e) {
                        try {
                            JSONObject result = new JSONObject().put("ok", false)
                                    .put("error", e.getMessage() == null ? "图片保存失败" : e.getMessage());
                            saveImageResult(id, result);
                        } catch (Exception ignored) {}
                    }
                }
            });
        }

        @JavascriptInterface
        public void shareImage(final String url, final String name, final String id, final String headers) {
            if (!isTrustedBridgeSource()) return;
            if (id == null || id.isEmpty()) return;
            pool.execute(new Runnable() {
                @Override public void run() {
                    try {
                        shareImagePng(fetchImageBytes(url, headers), name, id);
                    } catch (Exception e) {
                        try {
                            JSONObject result = new JSONObject().put("ok", false)
                                    .put("error", e.getMessage() == null ? "图片分享失败" : e.getMessage());
                            shareImageResult(id, result);
                        } catch (Exception ignored) {}
                    }
                }
            });
        }

        @JavascriptInterface
        public void open(final String url) {
            if (!isTrustedBridgeSource()) return;
            ui.post(new Runnable() {
                @Override public void run() {
                    try {
                        Uri uri = Uri.parse(url);
                        String scheme = uri.getScheme();
                        if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme)
                                && !"mailto".equalsIgnoreCase(scheme)) return;
                        openExternal(uri);
                    } catch (Exception ignored) {}
                }
            });
        }

        @JavascriptInterface
        public void vibrate(final int ms) {
            if (!isTrustedBridgeSource()) return;
            try {
                android.os.Vibrator v = (android.os.Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
                if (v != null) v.vibrate(ms);
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public String device() {
            if (!isTrustedBridgeSource()) return "{}";
            JSONObject o = new JSONObject();
            try {
                o.put("model", Build.MODEL);
                o.put("brand", Build.BRAND);
                o.put("release", Build.VERSION.RELEASE);
                o.put("sdk", Build.VERSION.SDK_INT);
                o.put("app", UpdateClient.currentVersion(MainActivity.this));
                o.put("platform", "android");
            } catch (Exception ignored) {}
            return o.toString();
        }

        @JavascriptInterface
        public void updateCheck(final boolean notifyIfCurrent) {
            if (!isTrustedBridgeSource()) return;
            checkUpdate(notifyIfCurrent, beginUpdateCheck(0));
        }

        @JavascriptInterface
        public void updateCheck(final boolean notifyIfCurrent, final int requestedCheckId) {
            if (!isTrustedBridgeSource()) return;
            checkUpdate(notifyIfCurrent, beginUpdateCheck(requestedCheckId));
        }

        @JavascriptInterface
        public void updateDownload() {
            if (!isTrustedBridgeSource()) return;
            downloadUpdate();
        }

        @JavascriptInterface
        public void updateInstall() {
            if (!isTrustedBridgeSource()) return;
            ui.post(new Runnable() { @Override public void run() { installUpdate(); } });
        }

        @JavascriptInterface
        public void updateResume() {
            if (!isTrustedBridgeSource()) return;
            if (UpdateService.running()) { updateCallback("downloading", progressSnapshot()); return; }
            try {
                JSONObject release = savedRelease(UpdateClient.DOWNLOAD_RELEASE_KEY);
                if (UpdateClient.compareVersions(release.getString("version"), UpdateClient.currentVersion(MainActivity.this)) <= 0) {
                    UpdateClient.prefs(MainActivity.this).edit().remove(UpdateClient.DOWNLOAD_RELEASE_KEY)
                            .remove(UpdateClient.READY_VERSION_KEY).apply();
                    return;
                }
                File file = updateFile(MainActivity.this);
                if (file != null && file.isFile() && release.getString("version").equals(
                        UpdateClient.prefs(MainActivity.this).getString(UpdateClient.READY_VERSION_KEY, ""))) {
                    pool.execute(new Runnable() {
                        @Override public void run() {
                            try {
                                UpdateClient.verifyApk(MainActivity.this, file, release);
                                updateCallback("ready", release);
                            } catch (Exception e) { updateError(e.getMessage() == null ? "安装包校验失败" : e.getMessage()); }
                        }
                    });
                    return;
                }
                File part = file == null ? null : UpdateDownloader.partFile(file);
                if (part != null && part.isFile() && part.length() > 0) {
                    updateCallback("downloading", progressSnapshot());
                }
            } catch (Exception e) { updateError("更新下载记录无效，请重新检查更新"); }
        }

        @JavascriptInterface
        public String updateProgress() {
            return isTrustedBridgeSource() ? progressSnapshot().toString() : "{}";
        }

        @JavascriptInterface
        public void updateCancel() {
            if (!isTrustedBridgeSource()) return;
            UpdateService.requestCancel();
        }

        @JavascriptInterface
        public String updateNotificationState() {
            if (!isTrustedBridgeSource()) return "disabled";
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return "disabled";
            NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (manager == null) return "disabled";
            if (Build.VERSION.SDK_INT >= 24 && !manager.areNotificationsEnabled()) return "disabled";
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel channel = manager.getNotificationChannel("ppapi_updates");
                if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return "disabled";
            }
            return "enabled";
        }

        @JavascriptInterface
        public void updateEnableNotifications() {
            if (!isTrustedBridgeSource()) return;
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
                    !UpdateClient.prefs(MainActivity.this).getBoolean("notification_asked", false)) {
                UpdateClient.prefs(MainActivity.this).edit().putBoolean("notification_asked", true).apply();
                ui.post(new Runnable() { @Override public void run() { requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATION_PERMISSION); } });
            } else {
                ui.post(new Runnable() { @Override public void run() {
                    Intent settings = Build.VERSION.SDK_INT >= 26
                            ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
                            : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()));
                    try { startActivity(settings); } catch (Exception ignored) {}
                } });
            }
        }

        @JavascriptInterface
        public void statusBar(final String color, final boolean darkIcons) {
            if (!isTrustedBridgeSource()) return;
            ui.post(new Runnable() {
                @Override public void run() {
                    try {
                        Window w = getWindow();
                        final int target = Color.parseColor(color);
                        ValueAnimator animator = ValueAnimator.ofObject(new ArgbEvaluator(), w.getStatusBarColor(), target);
                        animator.setDuration(280);
                        animator.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
                            @Override public void onAnimationUpdate(ValueAnimator valueAnimator) {
                                int tint = (Integer) valueAnimator.getAnimatedValue();
                                getWindow().setStatusBarColor(tint);
                                getWindow().setNavigationBarColor(tint);
                            }
                        });
                        animator.start();
                        View dv = w.getDecorView();
                        int flags = dv.getSystemUiVisibility();
                          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                              flags |= View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN |
                                      View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
                          }
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                            if (darkIcons) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                            else flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                          }
                          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                              if (darkIcons) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                              else flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                          }
                          dv.setSystemUiVisibility(flags);
                    } catch (Exception ignored) {}
                }
            });
        }

        @JavascriptInterface
        public void keepAwake(final boolean on) {
            if (!isTrustedBridgeSource()) return;
            ui.post(new Runnable() {
                @Override public void run() {
                    if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }
    }
}
