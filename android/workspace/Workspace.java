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
import android.system.Os;
import android.webkit.*;
import android.widget.FrameLayout;
import org.json.JSONObject;
import java.io.*;
import java.nio.file.Files;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

public final class Workspace extends Activity {
    private static final String HOME = "file:///android_asset/index.html";
    private final ExecutorService writer = Executors.newSingleThreadExecutor();
    private WebView launcher, chat;
    private FrameLayout root;
    private volatile Process process;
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
                if (v == launcher && HOME.equals(url) && process == null && !closed)
                    new Thread(Workspace.this::runEngine).start();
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

    private void copy(String asset, File dest) throws IOException {
        String[] children = getAssets().list(asset);
        if (children.length == 0) {
            try (InputStream stream = getAssets().open(asset)) { Files.copy(stream, dest.toPath()); }
        } else {
            Files.createDirectories(dest.toPath());
            for (String name : children) copy(asset + "/" + name, new File(dest, name));
        }
    }

    private void runEngine() {
        File runtime = null;
        try {
            runtime = Files.createTempDirectory(getCacheDir().toPath(), "workspace-").toFile();
            copy("engine", runtime);
            File bin = new File(runtime, "bin");
            Files.createDirectory(bin.toPath());
            JSONObject names = new JSONObject(new String(Files.readAllBytes(new File(runtime, "runtime.json").toPath())));
            for (var it = names.keys(); it.hasNext();) {
                String alias = it.next();
                Os.symlink(new File(getApplicationInfo().nativeLibraryDir, names.getString(alias)).getPath(),
                    new File(bin, alias).getPath());
            }
            File home = new File(getFilesDir(), "home");
            File projects = new File(home, "projects");
            Files.createDirectories(projects.toPath());
            ProcessBuilder pb = new ProcessBuilder(new File(bin,"node").getPath(), new File(runtime,"cli.mjs").getPath(),
                getPreferences(0).getString("project", ""));
            pb.directory(projects);
            Map<String,String> env = pb.environment();
            env.put("HOME", home.getPath());
            env.put("PATH", bin + ":/system/bin");
            env.put("LD_LIBRARY_PATH", bin.getPath());
            env.put("SHELL", "/system/bin/sh");
            env.put("TMPDIR", getCacheDir().getPath());
            env.put("LANG", "en_US.UTF-8");
            env.put("GIT_CONFIG_NOSYSTEM", "1");
            env.put("GIT_EXEC_PATH", bin.getPath());
            env.put("GIT_TEMPLATE_DIR", Files.createDirectory(new File(runtime,"templates").toPath()).toString());
            env.put("GIT_SSL_CAINFO", new File(runtime, "cert.pem").getPath());
            env.put("SSL_CERT_FILE", env.get("GIT_SSL_CAINFO"));
            env.put("TUNNEL_REMOTE_DATA_DIR", new File(home, ".tunnel").getPath());
            Process p = pb.start();
            process = p;
            if (closed) p.destroy();
            StringBuffer diagnostic = new StringBuffer();
            new Thread(() -> {
                try (BufferedReader errors = new BufferedReader(new InputStreamReader(p.getErrorStream()))) {
                    String line;
                    while ((line = errors.readLine()) != null)
                        if (diagnostic.length() < 600) diagnostic.append(line, 0, Math.min(240, line.length())).append('\n');
                } catch (IOException ignored) {}
            }).start();
            boolean started = false;
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(p.getInputStream()))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (line.startsWith("{")) {
                        try {
                            JSONObject event = new JSONObject(line);
                            if (event.has("state")) {
                                started = true;
                                runOnUiThread(() -> receive(event));
                                continue;
                            }
                        } catch (org.json.JSONException ignored) {}
                    }
                }
            }
            failure("Node.js (" + p.waitFor() + ") " + (started ? "" : diagnostic.toString()));
        } catch (Exception e) {
            failure(e.toString());
        } finally {
            if (runtime != null) {
                try (var paths = Files.walk(runtime.toPath())) {
                    paths.sorted(java.util.Comparator.reverseOrder()).forEach(path -> path.toFile().delete());
                } catch (IOException ignored) {}
            }
        }
    }

    private void failure(String message) {
        runOnUiThread(() -> {
            if (!closed) new AlertDialog.Builder(this).setTitle("Остановлена среда разработки")
                .setMessage(message).setCancelable(false).setPositiveButton("Закрыть", (d, i) -> finish()).show();
        });
    }

    private void receive(JSONObject event) {
        if (closed) return;
        String state = event.optString("state");
        if ("ready".equals(state)) getPreferences(0).edit().putString("project", event.optString("name")).apply();
        pairing = java.util.Arrays.asList("starting", "inviting", "verify", "waiting", "connected").contains(state);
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
            if (closed || process == null || data.length() > 1000000 || data.contains("\n")) return;
            writer.submit(() -> {
                try {
                    OutputStream out = process.getOutputStream();
                    out.write((data + "\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
                    out.flush();
                } catch (IOException ignored) {}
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
        writer.shutdownNow();
        Process p = process;
        if (p != null) {
            try { p.getOutputStream().close(); } catch (IOException ignored) {}
        }
        root.removeAllViews();
        if (chat != null) chat.destroy();
        launcher.destroy();
        super.onDestroy();
    }
}
