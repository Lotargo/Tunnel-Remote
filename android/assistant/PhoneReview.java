package dev.tunnelremote.assistant;

import android.app.*;
import android.content.*;
import android.os.*;
import android.view.WindowManager;
import android.widget.*;
import java.util.*;
import org.json.JSONObject;

// Only a local picker can grant a component for this pairing. Remote requests
// cannot set the policy. Screen and notification previews are always manual.
final class PhoneReview {
    private static PhoneReview selector;
    private static PhoneReview visiting;
    private DirectPanel panel;
    private String target;
    private ComponentName chosen;
    private boolean sealed;
    private AlertDialog picker;

    void choose() {
        if (sealed || picker!=null || !owner.foregroundUnlocked()) return;
        Map<String,ComponentName> apps=tools.findApps("");
        if (apps.isEmpty()) { tools.notice("Нет доступных приложений."); return; }
        String[] names=apps.keySet().toArray(new String[0]);
        picker=new AlertDialog.Builder(owner)
            .setTitle("Без подтверждений до отключения ПК")
            .setItems(names,(d,i)->{
                if (d!=picker || sealed || !owner.foregroundUnlocked() ||
                    !picker.getWindow().getDecorView().hasWindowFocus()) return;
                chosen=apps.get(names[i]);
                owner.emit("auto",chosen.getPackageName());
            })
            .setNegativeButton("Отмена",null).create();
        picker.setOnDismissListener(d->{ if (picker==d) picker=null; });
        picker.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        picker.getListView().setFilterTouchesWhenObscured(true);
        picker.show();
    }
    void seal(boolean useSelection) {
        if (sealed) return;
        sealed=true;
        if (!useSelection || !owner.foregroundUnlocked() || !owner.hasWindowFocus()) revoke();
    }
    private boolean allows(ComponentName component) {
        return sealed && chosen!=null && chosen.equals(component);
    }
    boolean automatic() {
        return sealed && chosen!=null && chosen.getPackageName().equals(target);
    }
    void revoke() {
        if (chosen==null) return;
        chosen=null;
        if (panel!=null) panel.revoked();
        owner.emit("auto","");
    }
    void disconnected() {
        chosen=null;
        sealed=false;
        if (picker!=null) picker.dismiss();
        picker=null;
        close();
    }

    static PhoneReview visiting() { return visiting; }
    String pending() { return valid() ? token : null; }
    String target() { return target; }
    long remaining() { return owner.visitRemaining(); }
    void attach(DirectPanel p) { panel = p; }
    void release(DirectPanel p) {
        if (p != panel) return;
        panel = null;
        leave();
    }
    void complete(String id,String status,String data) {
        if (id != null && id.equals(pending())) finish(status,data);
    }
    private void leave() {
        if (visiting == this) visiting = null;
        target = null;
        if (panel != null) {
            DirectPanel p = panel;
            panel = null;
            p.dismiss();
        }
        finish("denied","");
    }
    private final AssistantActivity owner;
    private final DeviceTools tools;
    private final Handler timer = new Handler(Looper.getMainLooper());
    private String token, selected;
    private long deadline;
    private AlertDialog dialog;

    PhoneReview(AssistantActivity owner, DeviceTools tools) {
        this.owner = owner;
        this.tools = tools;
    }

    private boolean valid() {
        return token != null && SystemClock.elapsedRealtime() < deadline;
    }
    static boolean selecting() { return selector != null && selector.valid(); }
    static boolean offer(String summary) {
        if (!selecting() || summary.isEmpty() || summary.length() > 6000) return false;
        selector.selected = summary;
        selector = null;
        return true;
    }
    void returned() {
        if (visiting == this) leave();
        if (selector == this) { finish("denied",""); return; }
        if (selected == null) return;
        String snapshot = selected;
        selected = null;
        if (valid() && owner.foregroundUnlocked()) preview("Текст выбранного окна", snapshot);
        else finish("expired","");
    }
    void close() { reset(); leave(); }
    private void reset() {
        if (selector == this) selector = null;
        token = selected = null;
        timer.removeCallbacksAndMessages(null);
        if (dialog != null) dialog.dismiss();
        dialog = null;
    }
    void cancel(String id) { if (id != null && id.equals(token)) close(); }

    private void send(String id, String status, String text) {
        try {
            owner.emit("device",new JSONObject().put("token",id).put("status",status).put("text",text).toString());
        } catch (org.json.JSONException ignored) {}
    }
    private void finish(String status, String text) {
        if (token == null) return;
        String id = token;
        reset();
        if (panel!=null && status.equals("expired")) panel.expired();
        send(id,status,text);
    }

    private void show(AlertDialog.Builder builder, String accept, Runnable approved) {
        if (!valid() || !owner.foregroundUnlocked()) { finish("denied",""); return; }
        if (dialog != null) dialog.dismiss();
        String id = token;
        dialog = builder.setNegativeButton("Отклонить",(d,i)-> {
            if (d == dialog) finish("denied","");
        }).setPositiveButton(accept,(d,i)-> {
            if (d != dialog || !id.equals(token)) return;
            if (!valid() || !owner.foregroundUnlocked() || !dialog.getWindow().getDecorView().hasWindowFocus()) {
                finish("denied",""); return;
            }
            try { approved.run(); }
            catch (RuntimeException e) { finish("unavailable",""); }
        }).create();
        dialog.setOnCancelListener(d->{ if (d == dialog) finish("denied",""); });
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setFilterTouchesWhenObscured(true);
    }

    private void preview(String title, String value) {
        show(new AlertDialog.Builder(owner).setTitle(title)
            .setMessage("Этот текст получит агент на ПК. Проверьте личные данные.\n\n" + value),
            "Передать один раз", ()-> finish("approved",value));
    }

    void begin(String id,String action,String value) {
        if (id == null || !id.matches("[0-9a-f]{32}")) return;
        if (!sealed) { send(id,"denied",""); return; }
        boolean activePanel = visiting == this && panel != null && panel.ready();
        if (token != null || !(activePanel || owner.foregroundUnlocked())) {
            send(id,"busy",""); return;
        }
        token = id;
        deadline = SystemClock.elapsedRealtime() + 85000;
        timer.postDelayed(()->finish("expired",""),85000);
        if (activePanel) {
            deadline = Math.min(deadline,SystemClock.elapsedRealtime()+remaining());
            try { panel.request(id,action,value); }
            catch (RuntimeException invalid) { finish("unavailable",""); }
        } else prepare(id,action,value,8);
    }

    private void prepare(String id,String action,String value,int remaining) {
        if (!id.equals(token)) return;
        if (!valid() || !owner.foregroundUnlocked()) { finish("denied",""); return; }
        // A dismissed dialog may still own focus when the next request arrives.
        if (!owner.hasWindowFocus()) {
            if (remaining == 0) finish("busy","");
            else timer.postDelayed(()->prepare(id,action,value,remaining-1),100);
            return;
        }
        try {
            if (action == null || value == null || value.length() > 180) { finish("denied",""); return; }
            switch (action) {
                case "battery":
                    int charge = owner.getSystemService(BatteryManager.class).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
                    if (charge < 0 || charge > 100) finish("unavailable","");
                    else if (chosen!=null) finish("approved","Заряд батареи " + charge + " %");
                    else preview("Заряд батареи", "Заряд батареи " + charge + " %");
                    break;
                case "apps":
                    List<String> rows = new ArrayList<>();
                    for (Map.Entry<String,ComponentName> app : tools.findApps(value).entrySet()) {
                        if (chosen!=null && !allows(app.getValue())) continue;
                        if (rows.size() == 16) break;
                        rows.add(app.getKey());
                    }
                    if (chosen!=null) {
                        finish("approved",rows.isEmpty() ? "Нет совпадений в выбранном приложении" : rows.get(0));
                        return;
                    }
                    preview("Приложения · до 16", rows.isEmpty() ? "Нет совпадений" : String.join("\n\n",rows));
                    break;
                case "controls":
                    if (Build.VERSION.SDK_INT < 31 || !android.service.voice.VoiceInteractionService.isActiveService(
                            owner,new ComponentName(owner,AssistantService.class))) {
                        tools.notice("Выберите Tunnel системным помощником на Android 12 или новее.");
                        finish("unavailable",""); return;
                    }
                    for (Map.Entry<String,ComponentName> app : tools.findApps("").entrySet()) {
                        if (!app.getValue().getPackageName().equals(value)) continue;
                        Runnable start = ()->{
                            owner.visit(Intent.makeMainActivity(app.getValue()));
                            target = value;
                            visiting = this;
                        };
                        if (allows(app.getValue())) {
                            start.run();
                            tools.notice("Вызовите помощника жестом Android для управления.");
                            return;
                        }
                        show(new AlertDialog.Builder(owner).setTitle("Открыть для управления?")
                            .setMessage(app.getKey() + "\n\nПосле запуска вызовите помощника жестом Android. Проверьте доступные команды. Каждое действие требует подтверждения. Вернитесь в Tunnel в течение 90 секунд."),
                            "Открыть панель",start);
                        return;
                    }
                    finish("unavailable",""); break;
                case "open":
                    for (Map.Entry<String,ComponentName> app : tools.findApps("").entrySet()) {
                        if (!app.getValue().getPackageName().equals(value)) continue;
                        Runnable start=()->{
                            owner.visit(Intent.makeMainActivity(app.getValue()));
                            finish("approved","Android принял запрос запуска " + value);
                        };
                        if (allows(app.getValue())) { start.run(); return; }
                        show(new AlertDialog.Builder(owner).setTitle("Открыть по запросу ПК?")
                            .setMessage(app.getKey() + "\n\nВернитесь в Tunnel в течение 90 секунд, чтобы сохранить связь."),
                            "Открыть один раз",start);
                        return;
                    }
                    finish("unavailable","");
                    break;
                case "notifications": notifications(); break;
                case "screen":
                    if (Build.VERSION.SDK_INT < 31 || !android.service.voice.VoiceInteractionService.isActiveService(
                            owner,new ComponentName(owner,AssistantService.class))) {
                        tools.notice("Выберите Tunnel системным помощником на Android 12 или новее.");
                        finish("unavailable",""); return;
                    }
                    show(new AlertDialog.Builder(owner).setTitle("Агент запрашивает текст окна")
                        .setMessage("Откройте нужное приложение, вызовите помощника и нажмите «Разобрать экран», затем «Проверить в Tunnel». Вы увидите текст перед отправкой. На выбор и проверку есть 85 секунд."),
                        "Выбрать окно",()-> {
                            selector = this;
                            owner.visit(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME));
                        });
                    break;
                default: finish("denied","");
            }
        } catch (RuntimeException failure) { finish("unavailable",""); }
    }

    private void notifications() {
        if (!Inbox.available(owner)) {
            tools.notice("Откройте «Уведомления» на телефоне и проверьте доступ.");
            finish("unavailable",""); return;
        }
        List<String> rows = Inbox.previews(owner);
        if (rows.isEmpty()) { preview("Уведомления","Нет доступных уведомлений"); return; }
        boolean[] checked = new boolean[rows.size()];
        show(new AlertDialog.Builder(owner).setTitle("Выберите до 5 уведомлений")
            .setMultiChoiceItems(rows.toArray(new String[0]), checked, (d,i,on)->checked[i]=on),
            "Проверить",()-> {
                List<String> chosen = new ArrayList<>();
                for (int i=0;i<checked.length;i++) if (checked[i]) chosen.add(rows.get(i));
                if (chosen.isEmpty() || chosen.size()>5) { finish("denied",""); return; }
                String value = String.join("\n\n",chosen);
                show(new AlertDialog.Builder(owner).setTitle("Передать агенту на ПК?")
                    .setMessage("Не передавайте пароли и коды подтверждения.\n\n"+value),
                    "Передать один раз",()-> {
                        if (!Inbox.available(owner) || !Inbox.previews(owner).containsAll(chosen)) finish("unavailable","");
                        else finish("approved",value);
                    });
            });
    }
}
