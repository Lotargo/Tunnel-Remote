package dev.tunnelremote.assistant;

import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.provider.Settings;
import android.service.notification.*;
import java.util.*;

// Android binds this service only after the owner enables notification access.
// No event history. Only the local, unlocked picker queries active notifications.
public final class Inbox extends NotificationListenerService {
    private static Inbox connected;

    @Override public void onListenerConnected() { connected = this; }
    @Override public void onListenerDisconnected() { if (connected == this) connected = null; }
    @Override public void onDestroy() { onListenerDisconnected(); super.onDestroy(); }

    private static boolean allowed(Context c) {
        return c.getSystemService(NotificationManager.class)
            .isNotificationListenerAccessGranted(new ComponentName(c, Inbox.class));
    }

    private static void settings(DeviceTools ui) {
        ui.open(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS));
    }

    static void show(DeviceTools ui) {
        if (!ui.owner.foregroundUnlocked()) return;
        Inbox service = connected;
        if (!allowed(ui.owner) || service == null) {
            ui.show(new AlertDialog.Builder(ui.owner).setTitle("Доступ к уведомлениям")
                .setMessage(allowed(ui.owner) ? "Служба ещё не подключилась. Повторите через несколько секунд." :
                    "Android разрешит читать уведомления, включая личные сообщения. На ПК можно передать только выбранные уведомления после проверки.\n\nВыберите Tunnel Assistant в настройках, затем вернитесь и снова откройте «Уведомления». В настройках можно отозвать доступ.")
                .setPositiveButton("Настройки", (d,i) -> settings(ui)).setNegativeButton("Отмена", null));
            return;
        }
        try { service.list(ui); }
        catch (RuntimeException unavailable) { ui.notice("Не удалось открыть список. Проверьте доступ к уведомлениям."); }
    }

    private static final class Entry {
        final String key, label;
        final long posted;
        Entry(StatusBarNotification item, String source) {
            key = item.getKey();
            posted = item.getPostTime();
            label = source + "  ·  " + new java.text.SimpleDateFormat("HH:mm", Locale.ROOT).format(new Date(posted));
        }
    }

    private boolean eligible(StatusBarNotification item) {
        return item != null && item.getUser().equals(android.os.Process.myUserHandle())
            && (item.getNotification().flags & Notification.FLAG_GROUP_SUMMARY) == 0;
    }

    static boolean available(Context owner) { return connected != null && allowed(owner); }

    // The local picker and the approval preview use exactly the same frozen text.
    static List<String> previews(AssistantActivity owner) {
        List<String> rows = new ArrayList<>();
        Inbox service = connected;
        if (!owner.foregroundUnlocked() || !available(owner)) return rows;
        StatusBarNotification[] all = service.getActiveNotifications();
        if (all == null) return rows;
        Arrays.sort(all, Comparator.comparingLong(StatusBarNotification::getPostTime).reversed());
        for (StatusBarNotification item : all) {
            if (!service.eligible(item)) continue;
            Notification n = item.getNotification();
            if (n.visibility == Notification.VISIBILITY_SECRET) continue;
            String title = DeviceTools.label(n.extras.getCharSequence(Notification.EXTRA_TITLE));
            String text = DeviceTools.label(n.extras.getCharSequence(Notification.EXTRA_TEXT));
            if (title.isEmpty() && text.isEmpty()) continue;
            rows.add(new Entry(item,item.getPackageName()).label + "\n" + title + "\n" + text);
            if (rows.size() == 30) break;
        }
        return rows;
    }

    private void list(DeviceTools ui) {
        StatusBarNotification[] all = getActiveNotifications();
        if (all == null) { ui.notice("Список временно недоступен."); return; }
        Arrays.sort(all, Comparator.comparingLong(StatusBarNotification::getPostTime).reversed());
        List<Entry> entries = new ArrayList<>();
        PackageManager pm = getPackageManager();
        for (StatusBarNotification item : all) {
            if (!eligible(item)) continue;
            String source = item.getPackageName();
            try { source = DeviceTools.label(pm.getApplicationLabel(pm.getApplicationInfo(source, 0))); }
            catch (PackageManager.NameNotFoundException ignored) {}
            entries.add(new Entry(item, source));
            if (entries.size() == 50) break;
        }
        AlertDialog.Builder panel = new AlertDialog.Builder(ui.owner).setTitle("Уведомления · " + entries.size())
            .setNeutralButton("Доступ", (d,i) -> settings(ui)).setNegativeButton("Закрыть", null);
        if (entries.isEmpty()) panel.setMessage("Сейчас нет доступных уведомлений.");
        else panel.setItems(entries.stream().map(e -> e.label).toArray(String[]::new),
            (d,i) -> detail(ui, entries.get(i)));
        ui.show(panel);
    }

    private StatusBarNotification current(DeviceTools ui, Entry entry) {
        if (connected != this || !ui.owner.foregroundUnlocked() || !allowed(ui.owner)) return null;
        StatusBarNotification[] items = getActiveNotifications(new String[]{entry.key});
        if (items == null || items.length != 1 || !eligible(items[0]) ||
            !entry.key.equals(items[0].getKey()) || items[0].getPostTime() != entry.posted) return null;
        return items[0];
    }

    private void detail(DeviceTools ui, Entry entry) {
        try {
            StatusBarNotification item = current(ui, entry);
            if (item == null) { ui.notice("Уведомление изменилось. Откройте список заново."); return; }
            Notification n = item.getNotification();
            String text = "Содержимое скрыто.";
            if (n.visibility != Notification.VISIBILITY_SECRET) {
                String title = DeviceTools.label(n.extras.getCharSequence(Notification.EXTRA_TITLE));
                CharSequence body = n.extras.getCharSequence(Notification.EXTRA_TEXT);
                if (body == null) body = n.extras.getCharSequence(Notification.EXTRA_BIG_TEXT);
                String preview = (title + "\n" + (body == null ? "" : body.subSequence(0, Math.min(body.length(), 500)))).trim();
                if (!preview.isEmpty()) text = preview;
            }
            AlertDialog.Builder panel = new AlertDialog.Builder(ui.owner).setTitle(entry.label)
                .setMessage(item.getPackageName() + "\n\n" + text)
                .setNegativeButton("Назад", (d,i) -> show(ui));
            if (n.contentIntent != null && (android.os.Build.VERSION.SDK_INT < 31 || n.contentIntent.isActivity()))
                panel.setPositiveButton("Открыть", (d,i) -> act(ui, entry, false));
            if (item.isClearable() && !item.isOngoing())
                panel.setNeutralButton("Отложить на час", (d,i) -> act(ui, entry, true));
            ui.show(panel);
        } catch (RuntimeException ex) { ui.notice("Уведомление недоступно."); }
    }

    private void act(DeviceTools ui, Entry entry, boolean later) {
        try {
            StatusBarNotification item = current(ui, entry);
            if (item == null) { ui.notice("Уведомление больше не актуально."); return; }
            Notification n = item.getNotification();
            if (later) {
                if (item.isClearable() && !item.isOngoing()) snoozeNotification(entry.key, 3600000L);
            } else if (n.contentIntent != null && (android.os.Build.VERSION.SDK_INT < 31 || n.contentIntent.isActivity())) {
                n.contentIntent.send();
                if ((n.flags & Notification.FLAG_AUTO_CANCEL) != 0) cancelNotification(entry.key);
            }
        } catch (PendingIntent.CanceledException | RuntimeException e) { ui.notice("Действие недоступно."); }
    }
}
