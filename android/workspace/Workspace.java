package dev.tunnelremote.workspace;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.provider.MediaStore;
import android.speech.RecognizerIntent;
import android.util.Base64;
import android.widget.Toast;
import android.os.Bundle;
import android.os.IBinder;
import android.content.ComponentName;
import android.content.ServiceConnection;
import android.webkit.*;
import android.widget.FrameLayout;
import org.json.JSONObject;
import java.io.*;


public final class Workspace extends Activity {
    private static final String HOME = "file:///android_asset/index.html";
    private WorkspaceService service;
    private boolean bound, loaded, started;
    private final ServiceConnection connection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            service = ((WorkspaceService.LocalBinder) binder).service();
            if (loaded) service.attach(Workspace.this);
        }
        @Override public void onServiceDisconnected(ComponentName name) { service = null; }
    };
    private WebView launcher, chat;
    private FrameLayout root;
    private volatile boolean closed;
    private boolean pairing;
    private static final int PICK = 31, CAMERA = 32, VOICE = 33;
    private ValueCallback<Uri[]> picker;
    private WebView recipient;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(0xff000000);
        getWindow().setNavigationBarColor(0xff000000);
        root = new FrameLayout(this);
        setContentView(root);
        launcher = view("file:///android_asset/");
        launcher.getSettings().setBlockNetworkLoads(true);
        launcher.addJavascriptInterface(new Controls(), "device");
        bound = bindService(new Intent(this, WorkspaceService.class), connection, BIND_AUTO_CREATE);
        if (!bound) failure("Не удалось запустить среду разработки.");
        launcher.loadUrl(HOME);
    }

    private WebView view(String origin) {
        WebView w = new WebView(this);
        w.setBackgroundColor(0xff000000);
        WebSettings settings = w.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        w.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                if (v == chat && r.hasGesture() && r.isForMainFrame()) {
                    switch (r.getUrl().toString()) {
                        case "workspace:disconnect": disconnect(); break;
                        case "workspace:camera": launch(new Intent(MediaStore.ACTION_IMAGE_CAPTURE), CAMERA); break;
                        case "workspace:voice":
                            launch(new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                                .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true), VOICE);
                            break;
                    }
                }
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                if (r.getUrl().toString().startsWith(origin)) return null;
                return new WebResourceResponse("text/plain", "utf-8", null);
            }
            @Override public void onPageFinished(WebView v, String url) {
                if (v == launcher && HOME.equals(url) && !closed) {
                    loaded = true;
                    if (service != null) service.attach(Workspace.this);
                }
            }
        });
        root.addView(w);
        return w;
    }

    private void launch(Intent intent, int code) {
        recipient = chat;
        try { startActivityForResult(intent, code); }
        catch (android.content.ActivityNotFoundException | SecurityException e) {
            recipient = null;
            if (picker != null) { picker.onReceiveValue(null); picker = null; }
            Toast.makeText(this, "На устройстве нет доступного приложения для этого действия.", Toast.LENGTH_SHORT).show();
        }
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        WebView target = recipient;
        recipient = null;
        boolean ok = target != null && target == chat && result == RESULT_OK && data != null;
        if (code == PICK && picker != null) {
            Uri uri = ok ? data.getData() : null;
            picker.onReceiveValue(uri != null && "content".equals(uri.getScheme()) ? new Uri[]{uri} : null);
            picker = null;
        } else if (ok && code == CAMERA && data.getExtras() != null) {
            Object value = data.getExtras().get("data");
            if (!(value instanceof Bitmap)) return;
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            ((Bitmap)value).compress(Bitmap.CompressFormat.JPEG, 92, bytes);
            String photo = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
            target.evaluateJavascript("mobilePhoto('" + photo + "')", null);
        } else if (ok && code == VOICE) {
            var texts = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (texts != null && !texts.isEmpty())
                target.evaluateJavascript("mobileVoice(" + JSONObject.quote(texts.get(0)) + ")", null);
        }
    }

    boolean visible() { return started && !closed; }

    @Override protected void onStart() {
        super.onStart();
        started = true;
        if (service != null) service.updateForeground();
        if (pairing) requestNotifications();
    }

    @Override protected void onStop() {
        started = false;
        super.onStop();
    }

    private void requestNotifications() {
        if (!visible() || android.os.Build.VERSION.SDK_INT < 33 ||
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED ||
            getPreferences(0).getBoolean("askedNotifications", false)) return;
        getPreferences(0).edit().putBoolean("askedNotifications", true).apply();
        requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 34);
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != 34) return;
        if (results.length == 0 || results[0] != android.content.pm.PackageManager.PERMISSION_GRANTED)
            Toast.makeText(this, "Чтобы отключаться из шторки, разрешите уведомления в настройках Android.", Toast.LENGTH_LONG).show();
        else if (service != null) service.refreshNotification();
    }

    void backgroundUnavailable() {
        Toast.makeText(this, "Не удалось запустить фоновую службу. Оставьте приложение открытым.", Toast.LENGTH_LONG).show();
    }

    void failure(String message) {
        if (!closed) new AlertDialog.Builder(this).setTitle("Остановлена среда разработки")
            .setMessage(message).setCancelable(false).setPositiveButton("Закрыть", (d, i) -> finish()).show();
    }

    void receive(JSONObject event) {
        if (closed) return;
        String state = event.optString("state");
        if ("devices".equals(state)) {
            JSONObject book = event.optJSONObject("book");
            if (book != null && book.has("alert")) Toast.makeText(this,book.optString("alert"),Toast.LENGTH_SHORT).show();
            launcher.evaluateJavascript("receive(" + event + ")", null);
            return;
        }
        pairing = event.optBoolean("pairing");
        if (pairing) requestNotifications();
        if ("connected".equals(state)) {
            String url = event.optString("workspaceUrl");
            if (!url.matches("http://127\\.0\\.0\\.1:[0-9]+/#[a-zA-Z0-9_-]{43}")) { stopPair(); return; }
            launcher.setVisibility(WebView.GONE);
            chat = view(url.substring(0, url.indexOf('#')));
            chat.setWebChromeClient(new WebChromeClient() {
                @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback, FileChooserParams params) {
                    if (v != chat || recipient != null) return false;
                    picker = callback;
                    boolean photo = java.util.Arrays.asList(params.getAcceptTypes()).contains("image/*");
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(photo ? "image/*" : "text/*");
                    if (photo) intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"image/jpeg","image/png"});
                    launch(intent, PICK);
                    return true;
                }
            });
            chat.loadUrl(url);
            return;
        }
        if (chat != null) {
            root.removeView(chat);
            chat.destroy();
            chat = null;
            launcher.setVisibility(WebView.VISIBLE);
        }
        launcher.evaluateJavascript("receive(" + event + ")", null);
    }

    private void stopPair() { new Controls().send("{\"action\":\"stop\"}"); }

    // Only the packaged launcher has a bridge. The paired workspace has its own WebView.
    public final class Controls {
        @JavascriptInterface public void send(String data) {
            runOnUiThread(() -> {
                if (!closed && service != null) service.send(data);
            });
        }
        @JavascriptInterface public void copyCode(String code) {
            runOnUiThread(() -> getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("Tunnel", code)));
        }
    }

    private void disconnect() {
        new AlertDialog.Builder(this).setTitle("Отключиться от ПК?")
                .setMessage("Файлы проекта останутся на телефоне.")
                .setNegativeButton("Отмена", null).setPositiveButton("Отключиться", (d, i) -> stopPair()).show();
    }

    @Override public void onBackPressed() {
        if (chat != null) {
            WebView target = chat;
            target.evaluateJavascript("window.mobileBack?.()", handled -> {
                if (!closed && chat == target && !"true".equals(handled)) disconnect();
            });
        } else if (pairing) stopPair();
        else launcher.evaluateJavascript("goBack()", result -> { if (!"true".equals(result)) finish(); });
    }

    @Override protected void onDestroy() {
        closed = true;
        if (service != null) service.detach(this);
        if (bound) unbindService(connection);
        root.removeAllViews();
        if (chat != null) chat.destroy();
        launcher.destroy();
        super.onDestroy();
    }
}
