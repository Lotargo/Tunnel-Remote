package dev.tunnelremote.assistant;

import android.app.AlertDialog;
import android.content.*;
import android.content.pm.*;
import android.net.Uri;
import android.provider.*;
import android.view.WindowManager;
import java.util.*;
import org.json.JSONObject;

// Typed intent templates only. Never accept a raw intent, component, URL scheme or shell command.
final class Actions {
    static void preview(AssistantActivity owner, String task, String value) throws Exception {
        if (value.length() > 900 || value.matches("(?s).*[\\p{Cc}\\p{Cf}].*")) {
            owner.emit("result", "Сократите запрос или уберите специальные символы.");
            return;
        }
        Intent intent;
        String description;
        switch (task) {
            case "alarms":
                description = "Показать будильники";
                intent = new Intent(AlarmClock.ACTION_SHOW_ALARMS);
                break;
            case "downloads":
                description = "Открыть список загрузок";
                intent = new Intent(android.app.DownloadManager.ACTION_VIEW_DOWNLOADS);
                break;
            case "today":
                description = "Открыть сегодняшний день в календаре";
                intent = new Intent(Intent.ACTION_VIEW, CalendarContract.CONTENT_URI.buildUpon()
                    .appendPath("time").appendPath(Long.toString(System.currentTimeMillis())).build());
                break;
            case "timer": {
                int seconds = Integer.parseInt(value);
                if (seconds < 1 || seconds > 86400) throw new IllegalArgumentException();
                description = "Таймер на " + seconds / 60 + " мин " + seconds % 60 + " с";
                intent = new Intent(AlarmClock.ACTION_SET_TIMER).putExtra(AlarmClock.EXTRA_LENGTH, seconds);
                break;
            }
            case "alarm": {
                if (!value.matches("([01][0-9]|2[0-3]):[0-5][0-9]")) throw new IllegalArgumentException();
                description = "Будильник на " + value;
                intent = new Intent(AlarmClock.ACTION_SET_ALARM)
                    .putExtra(AlarmClock.EXTRA_HOUR, Integer.parseInt(value.substring(0, 2)))
                    .putExtra(AlarmClock.EXTRA_MINUTES, Integer.parseInt(value.substring(3)));
                break;
            }
            case "calendar":
                description = "Создать черновик события\n" + value;
                intent = new Intent(Intent.ACTION_INSERT, CalendarContract.Events.CONTENT_URI)
                    .putExtra(CalendarContract.Events.TITLE, value);
                break;
            case "wifi":
                description = "Открыть настройки Wi-Fi";
                intent = new Intent(Settings.ACTION_WIFI_SETTINGS);
                break;
            case "settings":
                description = "Открыть настройки устройства";
                intent = new Intent(Settings.ACTION_SETTINGS);
                break;
            case "bluetooth":
                description = "Открыть настройки Bluetooth";
                intent = new Intent(Settings.ACTION_BLUETOOTH_SETTINGS);
                break;
            case "camera":
                description = "Открыть камеру";
                intent = new Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA);
                break;
            case "search":
                description = "Найти в браузере\n" + value;
                intent = new Intent(Intent.ACTION_VIEW, Uri.parse("https://www.google.com/search?q=" + Uri.encode(value)));
                break;
            case "map":
                description = "Найти на карте\n" + value;
                intent = new Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=" + Uri.encode(value)));
                break;
            case "dial":
                if (!value.matches("\\+?\\d{3,15}")) throw new IllegalArgumentException();
                description = "Открыть номер в телефоне\n" + value;
                intent = new Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", value, null));
                break;
            case "sms": {
                JSONObject draft = new JSONObject(value);
                String number = draft.getString("number"), body = draft.getString("body");
                if (!number.matches("\\+?\\d{3,15}") || body.matches("(?s).*[\\p{Cc}\\p{Cf}].*"))
                    throw new IllegalArgumentException();
                description = "Открыть черновик SMS для " + number + "\n\n" + body;
                intent = new Intent(Intent.ACTION_SENDTO, Uri.fromParts("smsto", number, null)).putExtra("sms_body", body);
                break;
            }
            case "launch": {
                PackageManager pm = owner.getPackageManager();
                Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
                List<ResolveInfo> matches = new ArrayList<>();
                for (ResolveInfo item : pm.queryIntentActivities(launcher, 0)) {
                    if (value.equalsIgnoreCase(item.loadLabel(pm).toString().trim()) &&
                        item.activityInfo.exported && !owner.getPackageName().equals(item.activityInfo.packageName)) matches.add(item);
                }
                if (matches.size() != 1) {
                    owner.emit("result", matches.isEmpty() ? "Не нашёл приложение. Назовите его как в меню телефона." :
                        "Есть несколько приложений с таким именем. Откройте нужное вручную.");
                    return;
                }
                ActivityInfo app = matches.get(0).activityInfo;
                intent = Intent.makeMainActivity(new ComponentName(app.packageName, app.name));
                description = "Открыть " + value + "\n" + app.packageName;
                break;
            }
            default:
                owner.emit("result", "Эта команда недоступна.");
                return;
        }
        AlertDialog dialog = new AlertDialog.Builder(owner)
            .setTitle("Подтвердите действие")
            .setMessage(description)
            .setNegativeButton("Отмена", null)
            .setPositiveButton("Открыть", (d, which) -> {
                try { owner.startActivity(intent); }
                catch (RuntimeException e) { owner.emit("result", "Не найдено приложение для этой команды."); }
            }).create();
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.show();
    }
}
