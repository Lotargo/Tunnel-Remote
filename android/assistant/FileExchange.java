package dev.tunnelremote.assistant;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import java.io.*;
import java.security.MessageDigest;
import org.json.JSONObject;

// The WebView never receives paths or Android URIs. Only the system picker
// grants access. Unverified bytes live in private cache until SHA-256 matches.
final class FileExchange {
    static final int PICK = 21, SAVE = 22;
    static final long LIMIT = 256L * 1024 * 1024;
    private final AssistantActivity owner;
    private InputStream source;
    private OutputStream sink;
    private MessageDigest hash;
    private File temp;
    private String name;
    private long remaining;
    private boolean verified;
    private int generation;
    private int picker = -1;

    FileExchange(AssistantActivity owner) { this.owner = owner; }

    @JavascriptInterface public synchronized void drop() {
        generation++;
        try { if (source != null) source.close(); } catch (IOException ignored) {}
        try { if (sink != null) sink.close(); } catch (IOException ignored) {}
        if (temp != null) temp.delete();
        source = null;
        sink = null;
        hash = null;
        temp = null;
        verified = false;
        name = null;
    }
    private void dialog(boolean save) {
        owner.runOnUiThread(() -> {
            synchronized (this) {
                if (!owner.foregroundUnlocked() || !owner.hasWindowFocus() || (save && !verified)) return;
                picker = generation;
                Intent intent = new Intent(save ? Intent.ACTION_CREATE_DOCUMENT : Intent.ACTION_OPEN_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
                if (save) intent.putExtra(Intent.EXTRA_TITLE, name);
                try { owner.document(intent, save ? SAVE : PICK); }
                catch (RuntimeException e) { owner.emit("fileNotice","Не удалось открыть выбор файла."); }
            }
        });
    }
    @JavascriptInterface public void pick() { dialog(false); }
    @JavascriptInterface public void save() { dialog(true); }

    synchronized void result(int request, int status, Intent data) {
        if (picker != generation) return;
        picker = -1;
        Uri uri = data == null ? null : data.getData();
        if (status != Activity.RESULT_OK || uri == null || !"content".equals(uri.getScheme())) return;
        if (request == SAVE && verified) {
            final int pickerGeneration = generation;
            final File file = temp;
            temp = null;
            verified = false;
            new Thread(() -> {
                boolean success = false;
                try (InputStream in = new FileInputStream(file);
                     OutputStream out = owner.getContentResolver().openOutputStream(uri,"wt")) {
                    if (out == null) throw new IOException();
                    byte[] bytes = new byte[65536];
                    for (int n; (n = in.read(bytes)) != -1;) out.write(bytes,0,n);
                    out.flush();
                    success = true;
                } catch (Exception e) { success = false; }
                final boolean ok = success;
                owner.runOnUiThread(() -> {
                    synchronized (this) {
                        if (!ok && generation == pickerGeneration && temp == null) {
                            temp = file;
                            verified = true;
                        } else file.delete();
                        if (generation == pickerGeneration) owner.emit("fileSaved",ok ? "ok" : "error");
                    }
                });
            }, "transfer-save").start();
        } else if (request == PICK) {
            final int epoch = generation;
            new Thread(() -> select(uri,epoch),"transfer-pick").start();
        }
    }

    private void select(Uri uri,int epoch) {
        try (Cursor cursor = owner.getContentResolver().query(uri,
                new String[]{OpenableColumns.DISPLAY_NAME,OpenableColumns.SIZE},null,null,null)) {
            if (cursor == null || !cursor.moveToFirst() || cursor.isNull(1)) throw new IOException();
            String title = cursor.getString(0);
            long length = cursor.getLong(1);
            if (title == null || length < 0 || length > LIMIT) throw new IOException();
            String meta = new JSONObject().put("name",title).put("size",length).toString();
            InputStream in = owner.getContentResolver().openInputStream(uri);
            if (in == null) throw new IOException();
            synchronized (this) {
                if (generation != epoch || source != null || temp != null) { in.close(); return; }
                source = in;
                hash = MessageDigest.getInstance("SHA-256");
                remaining = length;
            }
            owner.runOnUiThread(() -> {
                synchronized (this) { if (generation == epoch) owner.emit("filePicked",meta); }
            });
        } catch (Exception e) {
            owner.runOnUiThread(() -> owner.emit("fileNotice","Выберите доступный файл известного размера до 256 МиБ."));
        }
    }

    @JavascriptInterface public synchronized boolean start(String title,long size) {
        if (source != null || temp != null || size < 0 || size > LIMIT) return false;
        try {
            temp = File.createTempFile("exchange-",".part",owner.getCacheDir());
            hash = MessageDigest.getInstance("SHA-256");
            sink = new FileOutputStream(temp);
            remaining = size;
            name = title;
            return true;
        } catch (Exception e) { drop(); return false; }
    }
    @JavascriptInterface public synchronized String read() {
        if (source == null || remaining == 0) return "";
        byte[] bytes = new byte[(int)Math.min(30720L,remaining)];
        try {
            new DataInputStream(source).readFully(bytes);
            remaining -= bytes.length;
            hash.update(bytes);
            return Base64.encodeToString(bytes,Base64.NO_WRAP);
        } catch (Exception e) { drop(); return ""; }
    }
    @JavascriptInterface public synchronized boolean write(String data) {
        if (sink == null || remaining == 0 || data.length() > 40960) return false;
        try {
            byte[] bytes = Base64.decode(data,Base64.NO_WRAP);
            if (bytes.length != Math.min(30720L,remaining)) return false;
            sink.write(bytes);
            hash.update(bytes);
            remaining -= bytes.length;
            return true;
        } catch (Exception e) { drop(); return false; }
    }
    @JavascriptInterface public synchronized String finish(String expected) {
        if (hash == null || remaining != 0) return "";
        try {
            if (source != null) {
                if (source.read() != -1) throw new IOException();
                source.close();
                source = null;
            }
            if (sink != null) { sink.close(); sink = null; }
            StringBuilder sum = new StringBuilder();
            for (byte b : hash.digest()) sum.append(String.format(java.util.Locale.ROOT,"%02x",b & 255));
            hash = null;
            verified = temp != null && sum.toString().equals(expected);
            if (temp != null && !verified) { drop(); return ""; }
            return sum.toString();
        } catch (Exception e) { drop(); return ""; }
    }
}
