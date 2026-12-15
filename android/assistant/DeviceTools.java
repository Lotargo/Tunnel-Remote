package dev.tunnelremote.assistant;

import android.app.*;
import android.content.*;
import android.content.pm.*;
import android.net.Uri;
import android.provider.Settings;
import android.view.WindowManager;
import android.widget.*;
import java.util.*;

// Shared launcher lookup. Local menu actions stay separate from phone approvals.
final class DeviceTools {
    final AssistantActivity owner;
    private AlertDialog visible;

    DeviceTools(AssistantActivity owner) { this.owner = owner; }
    void close() {
        if (visible != null) visible.dismiss();
        visible = null;
    }
    void show(AlertDialog.Builder builder) {
        close();
        if (!owner.foregroundUnlocked()) return;
        visible = builder.create();
        visible.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        visible.setOnDismissListener(d -> { if (visible == d) visible = null; });
        visible.show();
    }
    void notice(String text) {
        Toast.makeText(owner, text, Toast.LENGTH_SHORT).show();
    }
    void open(Intent intent) {
        if (!owner.foregroundUnlocked()) return;
        try { owner.startActivity(intent); }
        catch (RuntimeException unavailable) { notice("Действие недоступно на этом устройстве."); }
    }
    TreeMap<String,ComponentName> findApps(String filter) {
        PackageManager pm = owner.getPackageManager();
        Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        TreeMap<String,ComponentName> items = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        for (ResolveInfo item : pm.queryIntentActivities(launcher, 0)) {
            ActivityInfo info = item.activityInfo;
            if (!info.exported || owner.getPackageName().equals(info.packageName)) continue;
            String name = label(item.loadLabel(pm)) + "\n" + info.packageName;
            if (name.toLowerCase(Locale.ROOT).contains(filter.trim().toLowerCase(Locale.ROOT))) {
                items.putIfAbsent(name, new ComponentName(info.packageName, info.name));
            }
        }
        return items;
    }
    void apps(String filter) {
        TreeMap<String,ComponentName> items = findApps(filter);
        if (items.isEmpty()) { notice("Приложение не найдено. Проверьте название."); return; }
        String[] names = items.keySet().toArray(new String[0]);
        show(new AlertDialog.Builder(owner).setTitle("Приложения")
            .setItems(names, (d,i) -> options(names[i], items.get(names[i]))).setNegativeButton("Отмена", null));
    }
    static String label(CharSequence text) {
        if (text == null) return "";
        String value = text.toString().replaceAll("[\\p{Cc}\\p{Cf}]", " ").trim();
        return value.length() > 55 ? value.substring(0,55) + "…" : value;
    }
    private void options(String name, ComponentName component) {
        String pkg = component.getPackageName();
        show(new AlertDialog.Builder(owner).setTitle(name)
            .setItems(new String[] { "Запустить", "Сведения и разрешения", "Настройки уведомлений" }, (d,i) -> {
                if (i == 0) open(Intent.makeMainActivity(component));
                if (i == 1) open(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", pkg, null)));
                if (i == 2) open(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, pkg));
            }).setNegativeButton("Назад", (d,i) -> apps("")));
    }
    void share(String value) {
        if (value.trim().isEmpty()) { notice("Введите текст для передачи в приложение."); return; }
        show(new AlertDialog.Builder(owner).setTitle("Передать текст в приложение?")
            .setMessage(value).setNegativeButton("Отмена", null).setPositiveButton("Выбрать приложение", (d,i) ->
                open(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType("text/plain")
                    .putExtra(Intent.EXTRA_TEXT, value), "Передать текст"))));
    }

    void analyzeText(String value) {
        if (value.trim().isEmpty()) {
            notice("Выделите текст и нажмите «Поделиться» или вставьте его в поле запроса.");
            return;
        }
        ScreenSummary summary = new ScreenSummary();
        for (String line : value.split("\\r?\\n")) summary.add(line, false);
        show(new AlertDialog.Builder(owner).setTitle("Разбор текста")
            .setMessage(summary.describe("В тексте")).setPositiveButton("Готово", null));
    }
}
