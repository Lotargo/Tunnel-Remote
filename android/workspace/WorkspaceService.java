package dev.tunnelremote.workspace;

import android.app.*;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.system.Os;
import org.json.JSONObject;
import java.io.*;
import java.nio.file.Files;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

// Bound while editing locally. Started as well while pairing or talking to a PC.
public final class WorkspaceService extends Service {
    private static final String CHANNEL = "workspace-tunnel";
    private static final String STOP = "dev.tunnelremote.workspace.DISCONNECT";
    private static final int NOTICE = 34;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService writer = Executors.newSingleThreadExecutor();
    private volatile Process process;
    private volatile boolean closed;
    private Workspace listener;
    private JSONObject ready, session;
    private String error, notificationText;
    private boolean pending, launched;
    private PowerManager.WakeLock cpu;
    private PendingIntent disconnect;

    final class LocalBinder extends Binder {
        WorkspaceService service() { return WorkspaceService.this; }
    }

    @Override public IBinder onBind(Intent intent) {
        if (!launched) {
            launched = true;
            new Thread(this::runEngine, "Workspace engine").start();
        }
        return new LocalBinder();
    }

    void attach(Workspace activity) {
        if (listener == activity) return;
        listener = activity;
        if (error != null) { activity.failure(error); return; }
        if (ready != null) activity.receive(ready);
        if (session != null) activity.receive(session);
        updateForeground();
    }

    void detach(Workspace activity) {
        if (listener == activity) listener = null;
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (notificationText == null) stopSelf(startId);
        else if (intent != null && STOP.equals(intent.getAction())) send("{\"action\":\"stop\"}");
        return START_NOT_STICKY;
    }

    private Notification notification(String text) {
        NotificationManager notices = getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(CHANNEL, "Соединение с ПК", NotificationManager.IMPORTANCE_LOW);
        channel.setShowBadge(false);
        notices.createNotificationChannel(channel);
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, Workspace.class), flags);
        if (disconnect == null) disconnect = PendingIntent.getService(this, 1,
            new Intent(this, WorkspaceService.class).setAction(STOP), flags);
        Notification.Builder builder = new Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setContentTitle("Tunnel Workspace").setContentText(text)
            .setContentIntent(open).setCategory(Notification.CATEGORY_SERVICE)
            .setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false)
            .addAction(new Notification.Action.Builder(null, "Отключить", disconnect).build());
        if (Build.VERSION.SDK_INT >= 31)
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return builder.build();
    }

    void refreshNotification() {
        if (notificationText != null)
            getSystemService(NotificationManager.class).notify(NOTICE, notification(notificationText));
    }

    void updateForeground() {
        if (closed || (session == null && !pending)) { endForeground(); return; }
        boolean connected = session != null && "connected".equals(session.optString("state"));
        String text = connected ? "Соединение с ПК активно" : "Подключение к ПК…";
        if (text.equals(notificationText)) return;
        // Incoming requests can arrive after Android has backgrounded the launcher.
        // Retry on resume instead of starting a new service from the background.
        if (notificationText == null && (listener == null || !listener.visible())) return;
        try {
            if (notificationText == null) startService(new Intent(this, WorkspaceService.class));
            startForeground(NOTICE, notification(text), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
            notificationText = text;
        } catch (IllegalStateException | SecurityException e) {
            endForeground();
            stopSelf();
            if (listener != null) listener.backgroundUnavailable();
            return;
        }
        if (connected) {
            cpu = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,
                "TunnelWorkspace:session");
            // Match the server's hard session lifetime. Never hold a lock for an idle address book.
            cpu.acquire((session.optBoolean("full") ? 12L : 1L) * 3600000L);
        } else releaseCpu();
    }

    private void releaseCpu() {
        if (cpu != null && cpu.isHeld()) cpu.release();
        cpu = null;
    }

    private void endForeground() {
        releaseCpu();
        if (disconnect != null) { disconnect.cancel(); disconnect = null; }
        if (notificationText != null) {
            notificationText = null;
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
        }
    }

    private void receive(JSONObject event) {
        if (closed) return;
        String state = event.optString("state");
        if ("ready".equals(state)) {
            ready = event;
            getSharedPreferences("Workspace", MODE_PRIVATE).edit().putString("project", event.optString("name")).apply();
        } else if ("devices".equals(state)) {
            JSONObject book = event.optJSONObject("book");
            pending = book != null && book.optBoolean("pending");
        } else if (event.has("pairing")) {
            session = event.optBoolean("pairing") ? event : null;
        }
        updateForeground();
        if (listener != null) listener.receive(event);
    }

    void send(String data) {
        Process p = process;
        if (closed || p == null || data.length() > 1000000 || data.contains("\n")) return;
        writer.submit(() -> {
            try {
                OutputStream out = p.getOutputStream();
                out.write((data + "\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
                out.flush();
            } catch (IOException ignored) {}
        });
    }

    private void failure(String message) {
        main.post(() -> {
            if (closed) return;
            error = message;
            session = null;
            pending = false;
            endForeground();
            if (listener != null) listener.failure(message);
        });
    }

    @Override public void onDestroy() {
        closed = true;
        listener = null;
        endForeground();
        Process p = process;
        if (p != null) {
            writer.submit(() -> {
                try { p.getOutputStream().close(); } catch (IOException ignored) {}
            });
            main.postDelayed(() -> { if (p.isAlive()) p.destroy(); }, 5000);
        }
        writer.shutdown();
        super.onDestroy();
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
                getSharedPreferences("Workspace", MODE_PRIVATE).getString("project", ""));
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
                                main.post(() -> receive(event));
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
}
