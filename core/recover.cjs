const RECOVER = {
  tries: 3,
  backoff: [30e3, 2 * 60e3, 10 * 60e3],
  quotaTries: 3,
  quotaDefault: 30 * 60e3,
  quotaSlack: 60e3,
};

const QUOTA =
  /quota|\bresets?\s+(in|at|\d)|rate.?limit|\b429\b|resource.?exhausted|usage limit|limit reached|hit your\b.{0,40}\blimit/i;
const FATAL = /not (logged|signed) in(to)?\b|unauthori[sz]ed|\b401\b|\b403\b|invalid (api )?key|unknown model|model \S+ (is )?not (found|available)|install \S+ first|requires [a-z0-9_]+ capability|\binvalid params\b|\bunknown field\b/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const HALF_YEAR = 182 * 24 * 3600e3;
const RESET_AT = new RegExp(
  "(?:resets?|try again)(?: (?:at|on))?\\s+" +
    "(?:(" + MONTHS.join("|") + ")[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?,?(?:\\s+at)?\\s+)?" +
    "(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)\\b(?:\\s*\\(([A-Za-z0-9_./+-]+)\\))?",
  "i",
);
function zonedTimestamp(year, month, day, hour, minute, timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const wanted = Date.UTC(year, month, day, hour, minute, 0, 0);
    let guess = wanted;
    for (let i = 0; i < 3; i++) {
      const p = Object.fromEntries(fmt.formatToParts(new Date(guess)).map((x) => [x.type, Number(x.value)]));
      const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second, 0);
      const diff = wanted - seen;
      if (!diff) break;
      guess += diff;
    }
    const p = Object.fromEntries(fmt.formatToParts(new Date(guess)).map((x) => [x.type, Number(x.value)]));
    if (p.year === year && p.month - 1 === month && p.day === day && p.hour % 24 === hour && p.minute === minute)
      return guess;
  } catch {}
  return null;
}
function resetWait(text, now = Date.now()) {
  const rel = text.match(/resets? in\s+((?:\d+\s*(?:h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?![a-z])[\s,]*(?:and\s+)?){1,3})/i);
  if (rel) {
    let seconds = 0;
    for (const [, n, unit] of rel[1].matchAll(/(\d+)\s*([hms])/gi))
      seconds += Number(n) * { h: 3600, m: 60, s: 1 }[unit.toLowerCase()];
    return seconds * 1000;
  }
  const at = text.match(RESET_AT);
  if (!at) return 0;
  const [, month, day, year, hour, minute = 0, half, zone] = at;
  if (+hour < 1 || +hour > 12 || +minute > 59) return 0;
  const h24 = (+hour % 12) + (/pm/i.test(half) ? 12 : 0),
    min = +minute;
  if (zone) {
    try {
      const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" })
          .formatToParts(new Date(now))
          .map((x) => [x.type, Number(x.value)]),
      );
      if (!month) {
        let target = zonedTimestamp(parts.year, parts.month - 1, parts.day, h24, min, zone);
        if (target != null && target <= now) {
          const next = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
          target = zonedTimestamp(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate(), h24, min, zone);
        }
        if (target != null) return target - now;
      } else {
        const m = MONTHS.indexOf(month.toLowerCase());
        const asked = +year || parts.year;
        let target = zonedTimestamp(asked, m, +day, h24, min, zone);
        if (target != null && !year && now - target > HALF_YEAR)
          target = zonedTimestamp(asked + 1, m, +day, h24, min, zone);
        if (target != null) return Math.max(0, target - now);
      }
    } catch {}
  }
  const d = new Date(now);
  d.setHours(h24, min, 0, 0);
  if (!month) {
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime() - now;
  }
  const m = MONTHS.indexOf(month.toLowerCase());
  const asked = +year || d.getFullYear();
  d.setFullYear(asked, m, +day);
  if (!year && now - d.getTime() > HALF_YEAR) d.setFullYear(asked + 1, m, +day);
  return d.getMonth() === m && d.getDate() === +day ? Math.max(0, d.getTime() - now) : 0;
}

function classify(error, now = Date.now()) {
  const e = String(error || "");
  if (QUOTA.test(e)) {
    const wait = resetWait(e, now) || RECOVER.quotaDefault;
    return { kind: "quota", wait: wait + RECOVER.quotaSlack };
  }
  if (FATAL.test(e)) return { kind: "fatal" };
  return { kind: "transient" };
}
function plan({ error, stopped, userStopped }, attempt = 0, now = Date.now()) {
  if (userStopped) return { action: "none" };
  if (!error && !stopped) return { action: "none" };
  const reason = oneLine(error || "The turn stopped before finishing.");
  const how = classify(error || "", now);
  if (how.kind === "fatal")
    return { action: "note", text: "Not resumed automatically: " + reason };
  const limit = how.kind === "quota" ? RECOVER.quotaTries : RECOVER.tries;
  const next = attempt + 1;
  if (next > limit)
    return { action: "note", text: "Stopped retrying after " + limit + " tries: " + reason + ". Reply here to continue.", giveUp: true };
  const wait = how.kind === "quota" ? how.wait : RECOVER.backoff[next - 1] ?? RECOVER.backoff.at(-1);
  return { action: "retry", wait, attempt: next, kind: how.kind, reason };
}

const oneLine = (e) => String(e).replace(/\s+/g, " ").trim().slice(0, 240);

module.exports = { plan, classify, resetWait, RECOVER };
