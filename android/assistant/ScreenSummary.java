package dev.tunnelremote.assistant;

import java.util.*;
import java.util.regex.*;

// Plain data only. No Android context, storage, network or executable suggestions.
final class ScreenSummary {
    private static final Pattern WHEN = Pattern.compile(
        "(?<!\\d)(?:(?:[01]?\\d|2[0-3]):[0-5]\\d|(?:0?[1-9]|[12]\\d|3[01])[./](?:0?[1-9]|1[0-2])[./](?:\\d{4}|\\d{2}))(?!\\d)");
    private final Set<String> times = new LinkedHashSet<>(), labels = new LinkedHashSet<>(), controls = new LinkedHashSet<>();
    private boolean truncated;

    void add(CharSequence source, boolean button) {
        if (source == null || source.length() == 0) return;
        String s = source.subSequence(0, Math.min(8000, source.length())).toString()
            .replaceAll("[\\p{Cf}]", "").replaceAll("\\s+", " ").trim();
        if (s.isEmpty()) return;
        Matcher match = WHEN.matcher(s);
        while (times.size() < 8 && match.find()) times.add(match.group());
        Set<String> list = button ? controls : labels;
        if (list.size() < 12) list.add(s.length() > 160 ? s.substring(0, 159) + "…" : s);
        else if (!list.contains(s)) truncated = true;
    }

    void limitReached() { truncated = true; }

    String describe(String heading) {
        if (controls.isEmpty() && labels.isEmpty()) return "Нет доступного текста. Можно выделить фрагмент в приложении и нажать «Поделиться».";
        StringBuilder out = new StringBuilder();
        if (!times.isEmpty()) out.append("Время и даты\n").append(String.join("  ·  ", times)).append("\n\n");
        if (!controls.isEmpty()) out.append("Элементы управления\n").append(String.join("  ·  ", controls)).append("\n\n");
        if (!labels.isEmpty()) out.append(heading).append("\n").append(String.join("\n", labels));
        if (truncated) out.append("\n\nПоказана часть содержимого.");
        return out.toString().trim();
    }
}
