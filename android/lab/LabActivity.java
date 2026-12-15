package dev.tunnelremote.lab;

import android.app.Activity;
import android.graphics.*;
import android.os.*;
import android.util.Base64;
import android.util.Log;
import android.webkit.*;
import java.io.ByteArrayOutputStream;
import org.json.JSONObject;
import dev.tunnelremote.shared.Invitation;

public final class LabActivity extends Activity {
    private WebView page;
    private volatile Invitation session;
    private volatile boolean active;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if (!"ranchu".equals(Build.HARDWARE) || !"emu64x".equals(Build.DEVICE)) {
            finish();
            return;
        }
        active = true;
        page = new WebView(this);
        page.setBackgroundColor(Color.BLACK);
        WebSettings settings = page.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setBlockNetworkLoads(true);
        settings.setJavaScriptEnabled(true);
        page.addJavascriptInterface(this, "Lab");
        setContentView(page);
        page.loadUrl("file:///android_asset/index.html");
        page.postDelayed(this::finish, 5 * 60000);
    }

    void dispatch(String event, String value) {
        runOnUiThread(() -> {
            if (active) page.evaluateJavascript("receive(" + JSONObject.quote(event) + "," + JSONObject.quote(value) + ")", null);
        });
    }

    @JavascriptInterface public synchronized void startSession() {
        if (!active || session != null) return;
        try {
            Invitation invite = new Invitation(java.net.InetAddress.getByName("127.0.0.1"));
            session = invite;
            dispatch("invitation", invite.text);
            new Thread(() -> {
                try { invite.exchange(this::dispatch); }
                catch (Exception e) {
                    if (active) failed(e.getClass().getSimpleName());
                } finally { invite.close(); }
            }, "lab-invite").start();
        } catch (Exception e) { failed("start"); }
    }

    @JavascriptInterface public void answer(String sdp) {
        Invitation invite = session;
        if (active && invite != null) invite.reply(sdp);
    }

    @JavascriptInterface public void failed(String reason) {
        String safe = reason.replaceAll("[^a-zA-Z0-9_]", "");
        Log.w("TunnelLab", safe.substring(0, Math.min(40, safe.length())));
        dispatch("failed", "");
    }

    // Only the activity's own view. No MediaProjection, system UI or other apps.
    @JavascriptInterface public void frame() {
        runOnUiThread(() -> {
            if (!active || !hasWindowFocus() || page.getWidth() == 0) return;
            Bitmap image = Bitmap.createBitmap(page.getWidth(), page.getHeight(), Bitmap.Config.ARGB_8888);
            page.draw(new Canvas(image));
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            image.compress(Bitmap.CompressFormat.PNG, 100, out);
            image.recycle();
            dispatch("frame", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
        });
    }

    @JavascriptInterface public void stopSession() { runOnUiThread(this::finish); }

    @Override public synchronized void onPause() {
        active = false;
        if (session != null) session.close();
        if (page != null) {
            page.removeJavascriptInterface("Lab");
            page.loadUrl("about:blank");
            page.onPause();
        }
        super.onPause();
        finish();
    }

    @Override public void onDestroy() {
        if (page != null) page.destroy();
        super.onDestroy();
    }
}
