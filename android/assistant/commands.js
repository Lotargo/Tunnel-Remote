"use strict";

// Parse only complete, unambiguous local commands. Other text stays editable.
function command(input) {
  const clean = input.trim().replace(/^(?:(?:пожалуйста|давай)[ ,]+)+/iu, "").replace(/[.?!]+$/, "");
  const text = clean.toLowerCase().replace(/ё/g, "е");
  const task = (kind, value = "") => ({ kind, value: String(value) });
  const result = text => ({ text });
  const direct = [
    [/^(?:покажи |открой )?(?:мои )?уведомления$/, "inbox"],
    [/^(?:покажи |открой )?(?:мои )?приложения$/, "apps"],
    [/^(?:что на экране|разбери экран|анализ экрана)$/, "screen"],
    [/^(?:покажи|открой) (?:мои )?будильники$/, "alarms"],
    [/^(?:покажи|открой) (?:мои )?загрузки$/, "downloads"],
    [/^(?:покажи|открой) календарь(?: на сегодня)?$/, "today"],
    [/^(?:сколько времени|который час|время|время сейчас|сколько сейчас времени)$/, "time"],
    [/^(?:какая сегодня дата|какой сегодня день|дата|дата сегодня)$/, "date"],
    [/^(?:(?:какой|покажи|проверь) )?(?:заряд(?: батареи| аккумулятора)?|батарея|аккумулятор)$/, "battery"],
    [/^(?:открой )?(?:настройки )?(?:wi-?fi|вай[- ]?фай)$/, "wifi"],
    [/^(?:открой )?(?:настройки )?(?:bluetooth|блюту[зс])$/, "bluetooth"],
    [/^(?:открой )?настройки(?: телефона| устройства)?$/, "settings"],
    [/^(?:открой |запусти )?камер[уа]$/, "camera"],
    [/^(?:выбери|открой) файл$/, "file"],
    [/^(?:выбери контакт|позвони контакту|телефонная книга)$/, "contact"],
  ];
  for (const [pattern, kind] of direct) if (pattern.test(text)) return task(kind);
  const schedule = text.replace(/^(поставь|установи|включи|запусти|заведи) /, "");
  const alarm = schedule.match(/^будильник (?:на |в )?([0-9]{1,2})(?:[:. ]([0-9]{1,2}))?$/);
  if (alarm) {
    if (+alarm[1] > 23 || +alarm[2] > 59) return result("Укажите время от 00:00 до 23:59.");
    return task("alarm", alarm[1].padStart(2, "0") + ":" + (alarm[2] || "00").padStart(2, "0"));
  }
  if (schedule.startsWith("таймер ")) {
    const words = { одну:1, один:1, одна:1, два:2, две:2, три:3, четыре:4, пять:5, шесть:6,
      семь:7, восемь:8, девять:9, десять:10, пятнадцать:15, двадцать:20, тридцать:30, сорок:40 };
    const part = schedule.replace(/^таймер (?:на )?/, "").replace(/^[а-я]+(?= )/, w => words[w] || w);
    const m = part.match(/^(\d+) *(ч|час|часа|часов|мин|минут[ау]?|с|сек|секунд[ау]?)$/);
    if (!m) return result("Например, «Таймер на 5 минут».");
    const seconds = +m[1] * ({ ч:3600, м:60, с:1 }[m[2][0]]);
    return seconds > 0 && seconds <= 86400 ? task("timer", seconds) : result("Укажите от секунды до суток.");
  }
  const dial = text.match(/^(?:позвони|набери)(?: на номер)? (\+?[\d ()-]+)$/);
  if (dial) {
    const number = dial[1].replace(/[ ()-]/g, "");
    return /^\+?\d{3,15}$/.test(number) ? task("dial", number) : result("Проверьте номер.");
  }
  const sms = clean.match(/^(?:напиши )?(?:смс|sms) (\+?\d{3,15}) (.+)$/i);
  if (sms) return task("sms", JSON.stringify({ number: sms[1], body: sms[2] }));
  for (const [prefix, kind] of [
    [/^(?:управление приложением|настройки приложения|покажи приложение) /, "apps"],
    [/^(?:найди|покажи) на карте /, "map"],
    [/^(?:поищи|найди)(?: в интернете)? /, "search"],
    [/^(?:добавь в календарь|создай событие) /, "calendar"],
    [/^(?:открой|запусти)(?: приложение)? /, "launch"],
  ]) {
    const match = text.match(prefix);
    if (match && clean.length > match[0].length) return task(kind, clean.slice(match[0].length));
  }
  return null;
}

// Private phone tools are available by local command or touch only.
function canSuggest(text) {
  const kind = command(text)?.kind;
  return !!kind && !["inbox", "apps", "screen"].includes(kind);
}
