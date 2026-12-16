package dev.tunnelremote.assistant;

import android.app.*;
import android.app.role.RoleManager;
import android.content.*;
import android.database.Cursor;
import android.graphics.Color;
import android.net.*;
import android.os.*;
import android.provider.Settings;
import android.provider.ContactsContract.CommonDataKinds.Phone;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.view.*;
import android.webkit.*;
import dev.tunnelremote.shared.Invitation;
import java.io.*;
import java.net.*;
import java.util.*;
import org.json.JSONObject;

public final class AssistantActivity extends Activity {
    private static final int VOICE = 1, ROLE = 2, FILE = 3, SAVE = 4, CONTACT = 5;
    private static final Locale RU = Locale.forLanguageTag("ru-RU");
    private static final boolean EMULATOR = "ranchu".equals(Build.HARDWARE) && "emu64x".equals(Build.DEVICE);
    private WebView page;
    private final DirectoryAccess directory = new DirectoryAccess(this);
    private final FileExchange exchange = new FileExchange(this);
    private final DeviceTools tools = new DeviceTools(this);
    private final PhoneReview review = new PhoneReview(this, tools);
    private long switchUntil;
    private TextToSpeech speaker;
    private String utterance, shared;
    private byte[] saving;
    private boolean ready, foreground, listening, ttsReady, awaitingOffer;
    private volatile Closeable session;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        page = new WebView(this);
        page.setBackgroundColor(Color.BLACK);
        WebSettings settings = page.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setBlockNetworkLoads(true);
        settings.setJavaScriptEnabled(true);
        page.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true;
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (!"file:///android_asset/index.html".equals(url)) return;
                ready = true;
                deliverSharedText();
                roleStatus();
            }
        });
        page.addJavascriptInterface(directory, "DirectoryIO");
        page.addJavascriptInterface(exchange, "TransferIO");
        page.addJavascriptInterface(new Bridge(), "Phone");
        setContentView(page);
        readIntent(getIntent());
        page.loadUrl("file:///android_asset/index.html");
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        readIntent(intent);
    }

    private void readIntent(Intent intent) {
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_PROCESS_TEXT.equals(action)) {
            CharSequence data = intent.getCharSequenceExtra(Intent.ACTION_SEND.equals(action)
                ? Intent.EXTRA_TEXT : Intent.EXTRA_PROCESS_TEXT);
            if (data != null) {
                shared = data.subSequence(0, Math.min(8000, data.length())).toString();
                deliverSharedText();
            }
        }
    }

    private void deliverSharedText() {
        if (ready && shared != null) {
            emit("draft", shared);
            shared = null;
        }
    }

    void emit(String event, String value) {
        if (ready && !isDestroyed() && !isFinishing()) {
            page.evaluateJavascript("receive(" + JSONObject.quote(event) + "," + JSONObject.quote(value) + ")", null);
        }
    }

    boolean foregroundUnlocked() {
        return foreground && !isFinishing() && !isDestroyed() && !getSystemService(KeyguardManager.class).isDeviceLocked();
    }

    private final class Bridge {
        @JavascriptInterface public void sealAccess(boolean useSelection) {
            Closeable current = session;
            runOnUiThread(() -> {
                if (current != null && session == current) review.seal(useSelection);
            });
        }
        @JavascriptInterface public void revokeAuto() { runOnUiThread(review::revoke); }
        @JavascriptInterface public void review(String token, String action, String value) {
            Closeable current = session;
            runOnUiThread(() -> {
                if (current != null && session == current) review.begin(token,action,value);
            });
        }
        @JavascriptInterface public void cancelReview(String token) {
            runOnUiThread(() -> review.cancel(token));
        }
        @JavascriptInterface public void saveAttachment(String type, String data) {
            if (data == null || type == null || data.length() > 2796204) return;
            String mime;
            switch (type) {
                case "txt": mime = "text/plain"; break;
                case "pdf": mime = "application/pdf"; break;
                case "png": mime = "image/png"; break;
                case "jpg": mime = "image/jpeg"; break;
                default: return;
            }
            byte[] bytes;
            try { bytes = android.util.Base64.decode(data, android.util.Base64.NO_WRAP); }
            catch (IllegalArgumentException ex) { return; }
            if (bytes.length == 0 || bytes.length > 2097152) return;
            runOnUiThread(() -> {
                if (!foregroundUnlocked() || !hasWindowFocus() || saving != null) return;
                saving = bytes;
                try {
                    document(new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE).setType(mime)
                        .putExtra(Intent.EXTRA_TITLE, "Tunnel." + type), SAVE);
                } catch (RuntimeException e) {
                    saving = null;
                    emit("notice", "Не удалось открыть выбор файла.");
                }
            });
        }
        @JavascriptInterface public void request(String task, String value) {
            if (task == null || value == null || value.length() > 8000) return;
            runOnUiThread(() -> {
                if (!foregroundUnlocked() || !hasWindowFocus()) return;
                try {
                    switch (task) {
                        case "chooseAuto":
                            if (session != null && !awaitingOffer) review.choose();
                            break;
                        case "inbox": Inbox.show(tools); break;
                        case "apps": tools.apps(value); break;
                        case "analyze": tools.analyzeText(value); break;
                        case "share": tools.share(value); break;
                        case "role": requestRole(); break;
                        case "voice": listen(); break;
                        case "contact":
                            startActivityForResult(new Intent(Intent.ACTION_PICK).setType(Phone.CONTENT_TYPE), CONTACT);
                            break;
                        case "speak": speak(value); break;
                        case "save":
                            saving = value.getBytes(java.nio.charset.StandardCharsets.UTF_8);
                            document(new Intent(Intent.ACTION_CREATE_DOCUMENT)
                                .addCategory(Intent.CATEGORY_OPENABLE).setType("text/plain")
                                .putExtra(Intent.EXTRA_TITLE, "Tunnel.txt"), SAVE);
                            break;
                        case "copy":
                            if (session instanceof Invitation) {
                                ClipData clip = ClipData.newPlainText("Tunnel", ((Invitation)session).text);
                                PersistableBundle flags = new PersistableBundle();
                                flags.putBoolean("android.content.extra.IS_SENSITIVE", true);
                                clip.getDescription().setExtras(flags);
                                getSystemService(ClipboardManager.class).setPrimaryClip(clip);
                                emit("notice", "Приглашение скопировано. Передайте его только своему ПК.");
                            }
                            break;
                        case "file":
                            document(new Intent(Intent.ACTION_OPEN_DOCUMENT)
                                .addCategory(Intent.CATEGORY_OPENABLE).setType("text/*"), FILE);
                            break;
                        case "pair": pair(); break;
                        case "internet": internet(value); break;
                        case "battery":
                            int charge = getSystemService(BatteryManager.class).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
                            emit("result", charge >= 0 && charge <= 100 ? "Заряд батареи " + charge + " %" : "Уровень заряда недоступен.");
                            break;
                        default: Actions.preview(AssistantActivity.this, task, value);
                    }
                } catch (ActivityNotFoundException e) {
                    emit("result", "На устройстве нет приложения для этой команды.");
                } catch (Exception e) {
                    emit("result", "Android не смог выполнить команду. Проверьте настройки и попробуйте снова.");
                }
            });
        }
        @JavascriptInterface public void answer(String sdp) {
            Closeable current = session;
            if (current instanceof Invitation && sdp != null) ((Invitation)current).reply(sdp);
            if (current instanceof InternetLink) ((InternetLink)current).answer(sdp);
        }
        @JavascriptInterface public void route(boolean direct) {
            Closeable current = session;
            if (current instanceof InternetLink) ((InternetLink)current).route(direct);
        }
        @JavascriptInterface public boolean relay(String bytes) {
            Closeable current = session;
            return current instanceof InternetLink && ((InternetLink)current).write(bytes);
        }
        @JavascriptInterface public void disconnect() { runOnUiThread(() -> closeSession(false)); }
    }

    private void roleStatus() {
        RoleManager roles = getSystemService(RoleManager.class);
        boolean held = roles.isRoleHeld(RoleManager.ROLE_ASSISTANT);
        emit("role", held ? "held" : "available");
        emit("screenMode", Build.VERSION.SDK_INT < 31 ? "text" :
            android.service.voice.VoiceInteractionService.isActiveService(this,
                new ComponentName(this, AssistantService.class)) ? "active" : held ? "upgrade" : "setup");
    }

    private void requestRole() {
        // The assistant role can exist without supporting direct requests.
        try {
            startActivityForResult(new Intent(Settings.ACTION_VOICE_INPUT_SETTINGS), ROLE);
        } catch (ActivityNotFoundException e) {
            startActivityForResult(new Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS), ROLE);
        }
    }

    private void listen() {
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ru-RU")
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            .putExtra(RecognizerIntent.EXTRA_PROMPT, "Что сделать?");
        try {
            listening = true;
            startActivityForResult(intent, VOICE);
        } catch (RuntimeException e) {
            listening = false;
            emit("result", "Распознавание речи недоступно. Введите команду текстом.");
        }
    }

    private void speak(String text) {
        utterance = text.substring(0, Math.min(text.length(), TextToSpeech.getMaxSpeechInputLength()));
        if (speaker != null) {
            if (ttsReady) play();
            return;
        }
        speaker = new TextToSpeech(this, status -> runOnUiThread(() -> {
            if (isDestroyed() || speaker == null) return;
            ttsReady = status == TextToSpeech.SUCCESS && speaker.setLanguage(RU) >= 0;
            if (ttsReady && foreground) play();
            if (!ttsReady) {
                speaker.shutdown();
                speaker = null;
                emit("notice", "Русский голос недоступен. Проверьте настройки синтеза речи.");
            }
        }));
    }

    private void play() {
        if (speaker.speak(utterance, TextToSpeech.QUEUE_FLUSH, null, "answer") == TextToSpeech.ERROR)
            emit("notice", "Не удалось озвучить ответ.");
    }

    @Override protected void onActivityResult(int request, int status, Intent data) {
        super.onActivityResult(request, status, data);
        if (request == DirectoryAccess.TREE) { directory.selected(status,data); return; }
        if (request == FileExchange.PICK || request == FileExchange.SAVE) {
            exchange.result(request,status,data);
            return;
        }
        if (request == ROLE) roleStatus();
        if (request == VOICE) listening = false;
        if (request == SAVE) {
            byte[] text = saving;
            saving = null;
            if (text == null || status != RESULT_OK || data == null || data.getData() == null ||
                !"content".equals(data.getData().getScheme())) return;
            Uri file = data.getData();
            new Thread(() -> {
                try (OutputStream out = getContentResolver().openOutputStream(file, "wt")) {
                    out.write(text);
                } catch (Exception e) {
                    runOnUiThread(() -> emit("notice", "Не удалось сохранить ответ."));
                    return;
                }
                runOnUiThread(() -> emit("notice", "Ответ сохранён."));
            }, "save-answer").start();
            return;
        }
        if (status != RESULT_OK || data == null) return;
        if (request == CONTACT && data.getData() != null && "content".equals(data.getData().getScheme())) {
            try (Cursor cursor = getContentResolver().query(data.getData(), new String[] { Phone.NUMBER }, null, null, null)) {
                if (cursor == null || !cursor.moveToFirst()) throw new IllegalStateException();
                String number = cursor.getString(0).replaceAll("[ ()-]", "");
                if (!number.matches("\\+?\\d{3,15}")) throw new IllegalArgumentException();
                emit("draft", "Набери " + number);
            } catch (RuntimeException e) {
                emit("notice", "Не удалось прочитать выбранный номер.");
            }
        } else if (request == VOICE) {
            ArrayList<String> words = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (words != null && !words.isEmpty()) emit("voice", words.get(0));
        } else if (request == FILE && data.getData() != null && "content".equals(data.getData().getScheme())) {
            Uri file = data.getData();
            new Thread(() -> {
                try (Reader reader = new InputStreamReader(getContentResolver().openInputStream(file), "UTF-8")) {
                    char[] buf = new char[8001];
                    int n = 0, read;
                    while (n < buf.length && (read = reader.read(buf, n, buf.length - n)) > 0) n += read;
                    if (n > 8000 || n == 0) throw new IOException();
                    String content = new String(buf, 0, n);
                    runOnUiThread(() -> emit("draft", content));
                } catch (Exception e) {
                    runOnUiThread(() -> emit("notice", "Нужен непустой текстовый файл UTF-8 до 8 000 символов."));
                }
            }, "read-selection").start();
        }
    }

    private InetAddress localAddress() throws IOException {
        if (EMULATOR) return InetAddress.getByName("127.0.0.1");
        ConnectivityManager manager = getSystemService(ConnectivityManager.class);
        Network network = manager.getActiveNetwork();
        NetworkCapabilities caps = manager.getNetworkCapabilities(network);
        LinkProperties properties = manager.getLinkProperties(network);
        if (caps != null && properties != null &&
            (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) {
            for (LinkAddress link : properties.getLinkAddresses()) {
                InetAddress ip = link.getAddress();
                if (ip instanceof Inet4Address && ip.isSiteLocalAddress()) return ip;
            }
        }
        throw new IOException("No private Wi-Fi address");
    }

    private void pair() {
        if (session != null) return;
        try {
            Invitation invite = new Invitation(localAddress());
            session = invite;
            awaitingOffer = true;
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            emit("invitation", invite.text);
            page.postDelayed(() -> { if (session == invite) closeSession(true); }, 15 * 60000);
            new Thread(() -> {
                try {
                    invite.exchange((event, value) -> runOnUiThread(() -> {
                        if (session == invite) {
                            awaitingOffer = false;
                            emit(event, value);
                        }
                    }));
                } catch (Exception e) {
                    runOnUiThread(() -> {
                        if (session == invite) {
                            closeSession(true);
                            emit("notice", "Приглашение истекло или соединение прервано.");
                        }
                    });
                } finally { invite.close(); }
            }, "assistant-invite").start();
        } catch (Exception e) {
            emit("notice", "Подключите телефон и ПК к общей сети Wi-Fi с частным IPv4.");
        }
    }

    private void internet(String ticket) {
        if (session != null) return;
        InternetLink link = new InternetLink();
        session = link;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        page.postDelayed(() -> { if (session == link) closeSession(true); }, 15 * 60000);
        new Thread(() -> {
            try {
                link.exchange(ticket, EMULATOR, (event, data) -> {
                    // Bound the queue even when the WebView pauses or a peer floods it.
                    java.util.concurrent.CountDownLatch delivered = new java.util.concurrent.CountDownLatch(1);
                    runOnUiThread(() -> {
                        if (session != link || !ready || isDestroyed()) { delivered.countDown(); return; }
                        page.evaluateJavascript("receive(" + JSONObject.quote(event) + "," +
                            JSONObject.quote(data) + ")", ignored -> delivered.countDown());
                    });
                    if (!delivered.await(15, java.util.concurrent.TimeUnit.SECONDS) || session != link)
                        throw new IOException();
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    if (session == link) {
                        closeSession(false);
                        emit("internetClosed", "");
                    }
                });
            } finally { link.close(); }
        }, "phone-internet").start();
    }

    private void closeSession(boolean notify) {
        directory.reset();
        exchange.drop();
        review.disconnected();
        switchUntil = 0;
        Closeable current = session;
        session = null;
        awaitingOffer = false;
        if (current != null) {
            try { current.close(); } catch (IOException ignored) {}
            if (notify) emit("stop", "");
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        }
    }

    @Override protected void onResume() {
        super.onResume();
        if (switchUntil != 0 && SystemClock.elapsedRealtime() >= switchUntil) closeSession(true);
        foreground = true;
        documentPicker = false;
        switchUntil = 0;
        review.returned();
        roleStatus();
    }

    @Override protected void onPause() {
        foreground = false;
        if (speaker != null) speaker.stop();
        super.onPause();
    }

    // File pickers keep the link alive without authorizing device actions.
    private boolean documentPicker;
    long visitRemaining() { return documentPicker ? 0 : Math.max(0,switchUntil-SystemClock.elapsedRealtime()); }
    void document(Intent target, int request) {
        documentPicker = true;
        allowSwitch();
        try { startActivityForResult(target,request); }
        catch (RuntimeException e) { switchUntil = 0; documentPicker = false; throw e; }
    }
    void visit(Intent target) {
        allowSwitch();
        try { startActivity(target); }
        catch (RuntimeException e) { switchUntil = 0; throw e; }
    }
    private void allowSwitch() {
        long end = SystemClock.elapsedRealtime() + 90000;
        switchUntil = end;
        page.postDelayed(() -> {
            if (!foreground && switchUntil == end) closeSession(true);
        },90000);
    }

    @Override protected void onStop() {
        tools.close();
        // Allow switching to a trusted messenger to hand off a pending invitation.
        // After pairing, only dictation and an approved short switch can retain the link.
        if (!listening && !awaitingOffer && (SystemClock.elapsedRealtime() >= switchUntil ||
                getSystemService(KeyguardManager.class).isDeviceLocked())) closeSession(true);
        super.onStop();
    }

    @Override protected void onDestroy() {
        closeSession(false);
        if (speaker != null) speaker.shutdown();
        ready = false;
        directory.destroy();
        page.removeJavascriptInterface("DirectoryIO");
        page.removeJavascriptInterface("TransferIO");
        page.removeJavascriptInterface("Phone");
        page.destroy();
        super.onDestroy();
    }
}
