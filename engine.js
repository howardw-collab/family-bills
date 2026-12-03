/* =====================================================================
   Family Bill Tracker — ENGINE (pure logic, no DOM, no storage)
   Exposed as window.FBT.engine. Tested by tests/engine.test.js, which
   pulls this <script id="engine"> block out of index.html and runs it
   in node. Dates are plain "YYYY-MM-DD" strings (calendar days, no
   time zone). Payment times are local "HH:MM" plus a UTC instant.
   ===================================================================== */
(function (root) {
  "use strict";
  var E = {};
  E.APP_NAME = "Family Bill Tracker";
  E.SCHEMA = 3; /* 2 (B1.1): payments keep userFull; bills carry rev + beforeTracking. 3 (B1.3): bills carry schedule segments */
  E.VERSION = "1.7.0"; /* stamped by assemble.py; checked by the service worker and the app (B1.3 R6) */
  E.BACKUP_FORMAT = "family-bill-tracker-backup";
  E.INTERVALS = ["once", "weekly", "biweekly", "monthly", "semimonthly", "yearly", "custom"];
  E.METHODS = ["Cash", "Card", "Bank / ACH", "Check", "App", "Money order", "Other"];
  E.COLORS = [
    { id: "blue", name: "Blue", css: "#2563eb" }, { id: "green", name: "Green", css: "#16a34a" },
    { id: "purple", name: "Purple", css: "#7c3aed" }, { id: "orange", name: "Orange", css: "#ea580c" },
    { id: "pink", name: "Pink", css: "#db2777" }, { id: "teal", name: "Teal", css: "#0d9488" },
    { id: "red", name: "Red", css: "#dc2626" }, { id: "gray", name: "Gray", css: "#64748b" }
  ];
  E.ICS_DESC = "Reminder from Family Bill Tracker. Check the app for the amount and to mark it paid.";
  E.UID_DOMAIN = "family-bill-tracker";

  /* ---------------- dates ---------------- */
  var pad = E.pad = function (n) { return (n < 10 ? "0" : "") + n; };
  E.validDate = function (s) {
    if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    var y = +s.slice(0, 4); if (y < 2000 || y > 2100) return false; /* B1.4 (L2): years 2000-2100 only */
    var d = new Date(s + "T00:00:00Z"); return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  };
  E.validTime = function (s) { return typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s); };
  E.addDays = function (iso, n) { var d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  E.lastDay = function (y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }; /* m = 1..12 */
  E.lastOf = function (iso) { return E.lastDay(+iso.slice(0, 4), +iso.slice(5, 7)); };
  E.dayOf = function (iso) { return parseInt(iso.slice(8, 10), 10); };
  E.monOf = function (iso) { return parseInt(iso.slice(5, 7), 10); };
  E.dow = function (iso) { return new Date(iso + "T00:00:00Z").getUTCDay(); };
  E.daysBetween = function (a, b) { return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000); };
  /* k months after iso, landing on the anchor day, clamped to the month's last day (31st -> Feb 28/29 -> Mar 31) */
  E.addMonthsAnchored = function (iso, k, anchor) {
    var y = +iso.slice(0, 4), m = +iso.slice(5, 7) - 1 + k;
    y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
    var d = Math.min(anchor, E.lastDay(y, m + 1));
    return y + "-" + pad(m + 1) + "-" + pad(d);
  };
  E.localDate = function (dt) { dt = dt || new Date(); return dt.getFullYear() + "-" + pad(dt.getMonth() + 1) + "-" + pad(dt.getDate()); };
  E.localTime = function (dt) { dt = dt || new Date(); return pad(dt.getHours()) + ":" + pad(dt.getMinutes()); };
  /* Local wall-clock date + time -> UTC instant. A time that does not exist (spring-forward gap) moves forward and is
     reported as adjusted; an ambiguous fall-back time takes the first (daylight) one. The day the user typed is kept. */
  E.localToUtc = function (date, time) {
    var y = +date.slice(0, 4), mo = +date.slice(5, 7), d = +date.slice(8, 10), h = +time.slice(0, 2), mi = +time.slice(3, 5);
    var dt = new Date(y, mo - 1, d, h, mi, 0, 0);
    var adjusted = E.localDate(dt) !== date || E.localTime(dt) !== time;
    return { iso: dt.toISOString(), adjusted: adjusted, shownAs: E.localDate(dt) + " " + E.localTime(dt) };
  };
  E.niceDate = function (iso) {
    if (!E.validDate(iso)) return "";
    var M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], W = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    return W[E.dow(iso)] + ", " + M[E.monOf(iso) - 1] + " " + E.dayOf(iso) + ", " + iso.slice(0, 4);
  };
  E.shortDate = function (iso) {
    if (!E.validDate(iso)) return "";
    var M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return M[E.monOf(iso) - 1] + " " + E.dayOf(iso);
  };
  E.niceTime = function (hm) { if (!E.validTime(hm)) return ""; var h = +hm.slice(0, 2), m = hm.slice(3); return ((h % 12) || 12) + ":" + m + (h < 12 ? " AM" : " PM"); };

  /* ---------------- money ---------------- */
  E.MAX_AMOUNT = 1000000;
  E.r2 = function (n) { return Math.round((Number(n) || 0) * 100 + (n >= 0 ? 1e-9 : -1e-9)) / 100; };
  E.money = function (n) {
    var v = E.r2(Math.abs(Number(n) || 0)), s = v.toFixed(2).split("."), w = s[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (Number(n) < 0 ? "-" : "") + "$" + w + "." + s[1];
  };
  E.parseAmount = function (raw, allowZero) {
    var s = String(raw === undefined || raw === null ? "" : raw).replace(/[$,\s]/g, "");
    if (!/^\d+(\.\d{1,2})?$/.test(s) && !/^\.\d{1,2}$/.test(s)) return { error: "Type the amount as a number, like 125.50." };
    var v = parseFloat(s);
    if (!(v > 0) && !(allowZero && v === 0)) return { error: "The amount has to be more than zero." };
    if (v > E.MAX_AMOUNT) return { error: "That amount is too large (the most is $1,000,000)." };
    return { value: E.r2(v) };
  };

  /* ---------------- schedule ---------------- */
  E.every = function (b) {
    var e = (b && b.every) || {}, unit = e.unit === "days" || e.unit === "weeks" ? e.unit : "months", n = parseInt(e.n, 10);
    var max = unit === "days" ? 365 : unit === "weeks" ? 52 : 24;
    return { n: n >= 1 && n <= max ? n : 1, unit: unit };
  };
  E.semiDays = function (days) {
    var a = (Array.isArray(days) ? days : []).map(function (x) { return parseInt(x, 10); }).filter(function (x) { return x >= 1 && x <= 31; });
    if (a.length !== 2 || a[0] === a[1]) a = [1, 15];
    return a.sort(function (x, y) { return x - y; });
  };
  /* next date strictly after iso that falls on one of the two days (each clamped to the month's last day) */
  E.semiNext = function (iso, days) {
    var ds = E.semiDays(days), y = +iso.slice(0, 4), m = +iso.slice(5, 7) - 1, best = null;
    for (var k = 0; k < 3 && !best; k++) {
      var yy = y + Math.floor((m + k) / 12), mm = (m + k) % 12, last = E.lastDay(yy, mm + 1);
      for (var i = 0; i < ds.length; i++) {
        var c = yy + "-" + pad(mm + 1) + "-" + pad(Math.min(ds[i], last));
        if (c > iso && (!best || c < best)) best = c;
      }
    }
    return best;
  };
  E.anchorOf = function (b) { var a = parseInt(b && b.anchorDay, 10); return a >= 1 && a <= 31 ? a : (b && E.validDate(b.firstDue) ? E.dayOf(b.firstDue) : 1); };
  E.advance = function (iso, b) {
    if (!iso || !b) return null;
    var iv = b.interval;
    if (iv === "once") return null;
    if (iv === "weekly") return E.addDays(iso, 7);
    if (iv === "biweekly") return E.addDays(iso, 14);
    if (iv === "semimonthly") return E.semiNext(iso, b.days);
    if (iv === "yearly") return E.addMonthsAnchored(iso, 12, E.anchorOf(b));
    if (iv === "custom") {
      var ev = E.every(b);
      if (ev.unit === "days") return E.addDays(iso, ev.n);
      if (ev.unit === "weeks") return E.addDays(iso, 7 * ev.n);
      return E.addMonthsAnchored(iso, ev.n, E.anchorOf(b));
    }
    return E.addMonthsAnchored(iso, 1, E.anchorOf(b)); /* monthly */
  };
  /* B1.1 (#4): the first date on/after iso whose day is the anchor day (clamped to the month's end).
     stepMonths = 1 for monthly / custom months, 12 for yearly. */
  E.alignFirst = function (iso, anchor, stepMonths) {
    var c = iso.slice(0, 8) + pad(Math.min(anchor, E.lastOf(iso)));
    if (c >= iso) return c;
    return E.addMonthsAnchored(iso.slice(0, 8) + "01", stepMonths || 1, anchor);
  };
  E.monthsUnit = function (b) { return b && (b.interval === "monthly" || (b.interval === "custom" && E.every(b).unit === "months")); };
  /* first date of ONE rule: firstDue, moved forward to the anchor day for monthly / custom-months / yearly,
     and for twice-a-month to the first chosen day on/after firstDue */
  E.ruleStart = function (b) {
    if (!b || !E.validDate(b.firstDue)) return null;
    if (E.monthsUnit(b)) return E.alignFirst(b.firstDue, E.anchorOf(b), 1);
    if (b.interval === "yearly") return E.alignFirst(b.firstDue, E.anchorOf(b), 12);
    if (b.interval === "semimonthly") {
      var ds = E.semiDays(b.days), f = b.firstDue, last = E.lastOf(f);
      var onDay = ds.some(function (d) { return Math.min(d, last) === E.dayOf(f); });
      return onDay ? f : E.semiNext(f, b.days);
    }
    return b.firstDue;
  };

  /* ---------------- schedule segments (B1.3) ----------------
     A bill is a list of segments [{ from, interval, anchorDay, days, every, amountType, amount, estimate, perDate,
     autopay, graceDays, kept }], sorted by from. Segment k's due dates are its rule's dates with from_k <= date < from_k+1.
     Amount, autopay and grace of a due date come from ITS segment, so an edit never changes the past.
     A bill without `segments` is one segment built from its own fields (older data, tests). */
  E.SEG_FIELDS = ["interval", "anchorDay", "days", "every", "amountType", "amount", "estimate", "perDate", "autopay", "graceDays"];
  /* a segment's `from` is its boundary; `start` (if set) is its rule's first date — later than `from` when an edit
     dropped the old due date C that sat between them */
  var ruleOf = function (src, from, id) {
    return { id: id, firstDue: src.start && src.start >= from ? src.start : from, from: from, interval: src.interval, anchorDay: src.anchorDay, days: src.days, every: src.every,
      amountType: src.amountType || "fixed", amount: src.amount, estimate: src.estimate, perDate: src.perDate, autopay: !!src.autopay, graceDays: src.graceDays,
      kept: Array.isArray(src.kept) ? src.kept : [] };
  };
  var SEGC = typeof WeakMap !== "undefined" ? new WeakMap() : null;
  E.segs = function (b) {
    if (!b) return [];
    var hasS = Array.isArray(b.segments) && b.segments.length;
    var sig = hasS ? b.segments.length : [b.id, b.firstDue, b.interval, b.anchorDay, JSON.stringify(b.days || null), JSON.stringify(b.every || null), b.amountType, b.amount, b.estimate, !!b.autopay, b.graceDays].join("|");
    var c = SEGC && SEGC.get(b);
    if (c && c.ref === b.segments && c.sig === sig && c.per === b.perDate && c.id === b.id) return c.v;
    var v = hasS ? b.segments.map(function (g) { return ruleOf(g, g.from, b.id); }) : [ruleOf(b, b.firstDue, b.id)];
    if (SEGC) SEGC.set(b, { ref: b.segments, sig: sig, per: b.perDate, id: b.id, v: v });
    return v;
  };
  /* the segment records as stored (an older bill gets its single implicit segment) */
  E.segOf = function (src, from) {
    var g = { from: from, interval: src.interval, anchorDay: E.anchorOf(src), amountType: src.amountType || "fixed", amount: E.r2(src.amount || 0), estimate: E.r2(src.estimate || 0),
      perDate: {}, autopay: !!src.autopay, graceDays: E.graceOf(src), kept: [] };
    if (src.interval === "semimonthly") g.days = E.semiDays(src.days);
    if (src.interval === "custom") g.every = E.every(src);
    if (g.amountType === "perdate" && src.perDate) Object.keys(src.perDate).forEach(function (k) { if (E.validDate(k) && Object.prototype.hasOwnProperty.call(src.perDate, k)) g.perDate[k] = E.r2(src.perDate[k]); });
    return g;
  };
  E.segRecords = function (b) { return Array.isArray(b.segments) && b.segments.length ? JSON.parse(JSON.stringify(b.segments)) : [E.segOf(b, b.firstDue)]; };
  E.cur = function (b) { var S = E.segs(b); return S[S.length - 1]; };
  E.segAt = function (b, d) { var S = E.segs(b); for (var k = S.length - 1; k > 0; k--) if (S[k].from <= d) return S[k]; return S[0]; };
  E.startOf = function (b) { var S = E.segs(b); return S.length ? E.ruleStart(S[0]) : null; };
  /* visit every scheduled date in order (all segments); stops when fn returns true (returns that date) */
  /* B1.7 (#5): `from` (optional) = the caller only needs dates on or after it; for day/week rules the walk jumps there by
     arithmetic instead of stepping (a daily bill that started in 2000 stays fast). The step cap is 50,000 (2000-2100 daily). */
  E.WALK_MAX = 50000;
  E.walk = function (b, fn, to, max, from) {
    var S = E.segs(b), g = 0; max = max || E.WALK_MAX;
    for (var k = 0; k < S.length; k++) {
      var r = S[k], end = k + 1 < S.length ? S[k + 1].from : null, d = E.ruleStart(r), L = from && d && d < from ? E.stepDays(r) : 0;
      if (L) { var j = Math.floor(E.daysBetween(d, from) / L); if (j > 0) d = E.addDays(d, j * L); }
      while (d && (!end || d < end) && g < max) {
        if (to && d > to) return null;
        if (fn(d, r) === true) return d;
        d = E.advance(d, r); g++;
      }
    }
    return null;
  };
  /* scheduled dates up to `to` (inclusive) */
  E.schedule = function (b, to, max) { var out = []; E.walk(b, function (d) { out.push(d); }, to, max); return out; };
  E.inSchedule = function (b, iso) { var hit = false; E.walk(b, function (d) { if (d === iso) hit = true; return d >= iso; }, iso, null, iso); return hit; };
  var arr = function (x) { return Array.isArray(x) ? x : []; };
  E.isSkipped = function (b, due) { return arr(b && b.skipped).indexOf(due) !== -1; };
  /* Payment index, cached per payments array (the app never mutates a payments array in place — it replaces it).
     The length is re-checked too, so a mutated array is simply re-indexed. */
  var PIDX = typeof WeakMap !== "undefined" ? new WeakMap() : null;
  E.payIndex = function (pays) {
    var a = arr(pays), c = PIDX && PIDX.get(a);
    if (c && c.len === a.length) return c;
    c = { len: a.length, byBill: new Map(), byKey: new Map() };
    a.forEach(function (p) {
      if (!p) return;
      var k = p.billId + "\u0000" + p.due;
      if (!c.byBill.has(p.billId)) c.byBill.set(p.billId, []); c.byBill.get(p.billId).push(p);
      if (!c.byKey.has(k)) c.byKey.set(k, []); c.byKey.get(k).push(p);
    });
    if (PIDX && Array.isArray(pays)) PIDX.set(a, c);
    return c;
  };
  E.paysFor = function (pays, billId, due) {
    var c = E.payIndex(pays), l = due === undefined ? c.byBill.get(billId) : c.byKey.get(billId + "\u0000" + due);
    return l ? l.slice() : [];
  };
  /* every due date of a bill in [from, to]: schedule + dates kept as owed + skipped + dates that have payments */
  E.occurrences = function (b, from, to, pays) {
    var seen = {}, out = [];
    var add = function (d) { if (E.validDate(d) && d >= from && d <= to && !seen[d]) { seen[d] = 1; out.push(d); } };
    E.walk(b, function (d) { add(d); }, to, null, from);
    arr(b.owed).forEach(add); arr(b.skipped).forEach(add);
    E.paysFor(pays, b.id).forEach(function (p) { add(p.due); });
    return out.sort();
  };
  E.isOccurrence = function (b, due, pays) { return E.occurrences(b, due, due, pays).length === 1; };

  /* ---------------- amounts & payments ---------------- */
  /* the amount of a due date comes from the segment that date belongs to */
  E.amountDue = function (b, due) {
    if (!b) return 0;
    /* B1.4 (H3): an amount the person changed for this one date (an explicit action on that due date) */
    if (due && b.dateAmounts && Object.prototype.hasOwnProperty.call(b.dateAmounts, due) && typeof b.dateAmounts[due] === "number") return E.r2(b.dateAmounts[due]);
    var r = due ? E.segAt(b, due) : E.cur(b);
    if (r.amountType === "perdate" && r.perDate && Object.prototype.hasOwnProperty.call(r.perDate, due) && typeof r.perDate[due] === "number") return E.r2(r.perDate[due]);
    if (r.amountType === "varies") return E.r2(r.estimate || 0);
    return E.r2(r.amount || 0);
  };
  E.isEstimate = function (b, due) {
    if (!b) return false;
    if (due && b.dateAmounts && Object.prototype.hasOwnProperty.call(b.dateAmounts, due)) return false; /* a set amount for that date */
    var r = due ? E.segAt(b, due) : E.cur(b); return r.amountType === "varies";
  };
  E.hasDateAmount = function (b, d) { return !!(b && b.dateAmounts && Object.prototype.hasOwnProperty.call(b.dateAmounts, d)); };
  E.paidInfo = function (b, due, pays) {
    var list = E.paysFor(pays, b.id, due), total = 0, full = false;
    var whole = false;
    list.forEach(function (p) { total += Number(p.amount) || 0; if (p.userFull === true) full = true; if (p.partOnly !== true && (Number(p.amount) || 0) > 0) whole = true; }); /* B1.1 (#1): only the person's own tick */
    total = E.r2(total);
    var expected = E.amountDue(b, due), estimate = E.isEstimate(b, due);
    /* B1.2 (N2): for an "it varies" bill the amount paid IS that date's bill — any payment settles it unless the person
       ticked "This was only part of the bill" (partOnly) */
    var paid = full || (estimate ? whole : expected > 0 && total >= expected - 0.005);
    var remaining = paid ? 0 : E.r2(Math.max(0, expected - total));
    return { total: total, expected: expected, remaining: remaining, paid: paid, partial: !paid && total > 0, count: list.length, estimate: estimate };
  };
  E.resolved = function (b, due, pays) { return E.isSkipped(b, due) || E.paidInfo(b, due, pays).paid; };
  /* the earliest due date that is neither paid nor skipped (owed dates included) */
  E.nextDue = function (b, pays) {
    if (!b || b.deletedAt) return null;
    var cands = arr(b.owed).filter(function (d) { return E.validDate(d) && !E.resolved(b, d, pays); }).sort();
    var d = E.walk(b, function (x) { return !E.resolved(b, x, pays); });
    if (d) cands.push(d);
    cands.sort(); return cands[0] || null;
  };
  E.remDays = function (r) { var n = parseInt(r && r.n, 10); if (!(n >= 0)) n = 0; return r && r.unit === "weeks" ? n * 7 : n; };
  E.reminders = function (b) {
    return arr(b && b.reminders).filter(function (r) { var n = parseInt(r && r.n, 10); return n >= 0 && n <= 52 * 7; })
      .map(function (r) { return { n: parseInt(r.n, 10), unit: r.unit === "weeks" ? "weeks" : "days" }; });
  };
  E.remLabel = function (r) { var n = r.n, u = r.unit === "weeks" ? "week" : "day"; return n === 0 ? "On the day" : n + " " + u + (n === 1 ? "" : "s") + " before"; };
  E.leadDays = function (b) { var r = E.reminders(b); if (!r.length) return 3; return Math.max.apply(null, r.map(E.remDays)); };
  E.graceOf = function (b) { var g = parseInt(b && b.graceDays, 10); return g >= 1 && g <= 60 ? g : 0; };
  E.snoozeKey = function (billId, due) { return billId + "|" + due; };
  E.snoozedUntil = function (b, due) { var s = b && b.snoozes && b.snoozes[due]; return s ? Date.parse(s) : 0; };
  /* status of one due date. now = { date: "YYYY-MM-DD", ms: epoch } */
  E.status = function (b, due, pays, now) {
    var today = now.date, pi = E.paidInfo(b, due, pays), st = { due: due, pi: pi, partial: pi.partial, attention: false };
    if (E.isSkipped(b, due)) { st.code = "skipped"; st.label = arr(b.beforeTracking).indexOf(due) !== -1 ? "Before tracking" : "Skipped"; return st; }
    if (pi.paid) { st.code = "paid"; st.label = "Paid"; return st; }
    var seg = E.segAt(b, due); /* autopay and grace of THIS date's segment */
    var lastOk = E.addDays(due, E.graceOf(seg)), days = E.daysBetween(today, due);
    st.daysAway = days;
    if (seg.autopay && due <= today) { st.code = "autopay"; st.label = "Autopay — confirm"; st.attention = true; }
    else if (lastOk < today) { st.code = "overdue"; st.label = "Overdue"; st.attention = true; }
    else if (due < today) { st.code = "grace"; st.label = "Late — grace until " + E.shortDate(lastOk); st.attention = true; st.graceUntil = lastOk; }
    else if (due === today) { st.code = "today"; st.label = "Due today"; st.attention = true; }
    else if (days <= E.leadDays(b)) { st.code = "soon"; st.label = "Due in " + days + " day" + (days === 1 ? "" : "s"); st.attention = true; }
    else { st.code = "upcoming"; st.label = "Upcoming"; }
    if (st.attention && E.snoozedUntil(b, due) > now.ms) { st.attention = false; st.snoozed = true; }
    return st;
  };
  /* snooze until: 1 hour / tomorrow 8:00 AM / 3 days from now at 8:00 AM (local) */
  E.snoozeUntil = function (kind, nowMs) {
    var n = new Date(nowMs);
    if (kind === "1h") return new Date(nowMs + 3600000).toISOString();
    var add = kind === "3d" ? 3 : 1;
    return new Date(n.getFullYear(), n.getMonth(), n.getDate() + add, 8, 0, 0, 0).toISOString();
  };
  /* everything that is open (not paid, not skipped) up to `to`, for active bills */
  E.openItems = function (bills, pays, now, to) {
    var out = [];
    arr(bills).forEach(function (b) {
      if (b.deletedAt) return;
      var from = E.startOf(b); if (!from) return;
      E.occurrences(b, "0000-01-01", to, pays).forEach(function (d) {
        var st = E.status(b, d, pays, now);
        if (st.code !== "paid" && st.code !== "skipped") out.push({ bill: b, due: d, st: st });
      });
    });
    return out.sort(function (x, y) { return x.due < y.due ? -1 : x.due > y.due ? 1 : String(x.bill.name).localeCompare(y.bill.name); });
  };
  E.checkup = function (bills, pays, now) {
    var today = now.date, in7 = E.addDays(today, 6), maxLead = 7; /* "next 7 days" = today and the 6 days after */
    arr(bills).forEach(function (b) { if (!b.deletedAt) maxLead = Math.max(maxLead, E.leadDays(b)); });
    var items = E.openItems(bills, pays, now, E.addDays(today, maxLead));
    var overdue = items.filter(function (i) { return i.st.code === "overdue"; });
    var week = items.filter(function (i) { return i.due >= today && i.due <= in7; });
    var attention = items.filter(function (i) { return i.st.attention; });
    var mFrom = today.slice(0, 8) + "01", mTo = today.slice(0, 8) + pad(E.lastOf(today)), due = 0, paid = 0;
    arr(bills).forEach(function (b) {
      E.occurrences(b, mFrom, mTo, pays).forEach(function (d) {
        if (E.isSkipped(b, d)) return;
        if (b.deletedAt && !E.paysFor(pays, b.id, d).length) return;
        var pi = E.paidInfo(b, d, pays);
        /* B1.5 (#8): a settled date counts what was paid (an "it varies" bill or a confirmed autopay is whatever posted) */
        due += pi.paid ? pi.total : pi.estimate ? Math.max(pi.expected, pi.total) : pi.expected; paid += pi.total;
      });
    });
    return { overdue: overdue, week: week, attention: attention, monthDue: E.r2(due), monthPaid: E.r2(paid), monthFrom: mFrom, monthTo: mTo };
  };
  /* Record a payment. Returns { ok, payment } or { ok:false, msg, dup }. Never auto-pays autopay. */
  /* o.editing: the payment being edited is already left out of pays; a date that is paid in full may still be edited (#6) */
  E.makePayment = function (b, due, pays, o, now, id) {
    o = o || {};
    if (!b) return { ok: false, msg: "That bill is not in your list anymore." };
    /* N8: an existing payment keeps its own due date even if the schedule has since moved */
    if (!o.editing && !E.isOccurrence(b, due, pays)) return { ok: false, msg: "That is not one of this bill's due dates." };
    if (!o.editing && E.isSkipped(b, due)) return { ok: false, msg: "That due date was skipped. Undo the skip first." };
    var pi = E.paidInfo(b, due, pays);
    if (pi.paid && !o.editing) return { ok: false, dup: true, msg: "Already paid. " + b.name + " for " + E.niceDate(due) + " is paid in full, so nothing was added twice. To change it, edit that payment." };
    var amt;
    if (o.amount === undefined || o.amount === null || String(o.amount).trim() === "") {
      if (!(pi.remaining > 0)) return { ok: false, field: "amount", msg: "Type the amount you paid." };
      amt = pi.remaining;
    } else { var a = E.parseAmount(o.amount); if (a.error) return { ok: false, field: "amount", msg: a.error }; amt = a.value; }
    var date = o.date || now.date;
    if (!E.validDate(date)) return { ok: false, field: "date", msg: "Pick the date you paid." };
    if (date > now.date) return { ok: false, field: "date", msg: "The date you paid can't be in the future." };
    var time = o.time || "12:00";
    if (!E.validTime(time)) return { ok: false, field: "time", msg: "Pick the time you paid." };
    var method = E.METHODS.indexOf(o.method) !== -1 ? o.method : "Other";
    var conf = String(o.conf || "").trim().slice(0, 60);
    var u = E.localToUtc(date, time);
    /* B1.1 (#15): a time that doesn't exist (spring-forward gap) is stored as the time it really became, so the
       toast, the history and the CSV all show the same value. The typed time is kept as enteredTime. */
    var sd = u.adjusted ? u.shownAs.slice(0, 10) : date, stime = u.adjusted ? u.shownAs.slice(11) : time;
    return { ok: true, payment: {
      id: id, billId: b.id, due: due, amount: amt, paidDate: sd, paidTime: stime, paidAtUtc: u.iso, timeAdjusted: u.adjusted, enteredTime: u.adjusted ? time : undefined,
      method: method, conf: conf, userFull: !pi.estimate && !!o.full, partOnly: pi.estimate && !!o.partOnly, fileIds: arr(o.fileIds).slice(), createdAt: new Date(now.ms).toISOString()
    } };
  };
  /* ---------------- editing a bill (B1.3: frozen past, new segment) ---------------- */
  var monthNo = function (d) { return +d.slice(0, 4) * 12 + (+d.slice(5, 7) - 1); };
  var fromMonthNo = function (m, day) { var y = Math.floor(m / 12), mo = m % 12 + 1; return y + "-" + pad(mo) + "-" + pad(Math.min(day, E.lastDay(y, mo))); };
  var maxOf = function () { var m = null; for (var i = 0; i < arguments.length; i++) if (arguments[i] && (!m || arguments[i] > m)) m = arguments[i]; return m; };
  E.stepDays = function (b) {
    if (b.interval === "weekly") return 7; if (b.interval === "biweekly") return 14;
    if (b.interval === "custom") { var ev = E.every(b); if (ev.unit === "days") return ev.n; if (ev.unit === "weeks") return 7 * ev.n; }
    return 0;
  };
  /* first date of rule r on or after a (the rule extended in both directions, keeping its phase) */
  E.onOrAfter = function (r, a) {
    var iv = r.interval, st = E.ruleStart(r); if (!st) return null;
    if (iv === "once") return st >= a ? st : null;
    var L = E.stepDays(r);
    if (L) { var k = Math.ceil(E.daysBetween(st, a) / L); return E.addDays(st, k * L); }
    if (iv === "monthly") return E.alignFirst(a, E.anchorOf(r), 1);
    if (iv === "semimonthly") return E.ruleStart(Object.assign({}, r, { firstDue: a }));
    if (iv === "yearly") {
      var mo = E.monOf(st), y = +a.slice(0, 4), d = y + "-" + pad(mo) + "-" + pad(Math.min(E.anchorOf(r), E.lastDay(y, mo)));
      return d >= a ? d : (y + 1) + "-" + pad(mo) + "-" + pad(Math.min(E.anchorOf(r), E.lastDay(y + 1, mo)));
    }
    var n = E.every(r).n, pm = monthNo(st), m = monthNo(a), kk = ((m - pm) % n + n) % n; /* every n months */
    if (kk) m += n - kk;
    var dd = fromMonthNo(m, E.anchorOf(r));
    return dd >= a ? dd : fromMonthNo(m + n, E.anchorOf(r));
  };
  /* the period of date x under rule r, as [start, end): a calendar month for monthly and one-time, a calendar year for
     yearly; otherwise the window (previous rule date, next rule date on/after x] — so a period always holds exactly one
     rule date (twice-a-month included). */
  E.periodOf = function (r, x) {
    var iv = r.interval;
    if (iv === "monthly" || iv === "once") { var m = monthNo(x); return [fromMonthNo(m, 1), fromMonthNo(m + 1, 1)]; }
    if (iv === "yearly") { var y = +x.slice(0, 4); return [y + "-01-01", (y + 1) + "-01-01"]; }
    var g = E.onOrAfter(r, x), prev;
    if (iv === "semimonthly") {
      var ds = E.semiDays(r.days), cands = [];
      for (var k = -2; k <= 0; k++) ds.forEach(function (d) { var c = fromMonthNo(monthNo(g) + k, d); if (c < g) cands.push(c); });
      prev = cands.sort().pop();
    } else if (E.stepDays(r)) prev = E.addDays(g, -E.stepDays(r));
    else prev = fromMonthNo(monthNo(g) - E.every(r).n, E.anchorOf(r));
    return [E.addDays(prev, 1), E.addDays(g, 1)];
  };
  E.hasHistory = function (b, d, pays) {
    return E.paysFor(pays, b.id, d).length > 0 || E.isSkipped(b, d) || arr(b.owed).indexOf(d) !== -1 || arr(b.beforeTracking).indexOf(d) !== -1 ||
      E.hasDateAmount(b, d); /* B1.5 (#6): an amount changed for this date freezes it exactly like a payment */
  };
  /* B1.5 (#6): amounts changed for dates that are not due dates of this bill are never shown or used, and are dropped */
  /* pays: payments (or a list of due dates) of this bill — B1.6 (#7): a changed amount on a date that has a payment is kept */
  E.pruneDateAmounts = function (b, pays) {
    var o = {}, src = b && b.dateAmounts && typeof b.dateAmounts === "object" ? b.dateAmounts : {}, pd = {};
    arr(pays).forEach(function (p) { if (typeof p === "string") pd[p] = 1; else if (p && p.billId === b.id) pd[p.due] = 1; });
    Object.keys(src).forEach(function (k) { if (Object.prototype.hasOwnProperty.call(src, k) && E.validDate(k) && (E.inSchedule(b, k) || arr(b.owed).indexOf(k) !== -1 || pd[k])) o[k] = src[k]; });
    b.dateAmounts = o; return b;
  };
  var schedKey = function (r) {
    var o = { iv: r.interval, at: r.amountType || "fixed", ap: !!r.autopay, gr: E.graceOf(r) };
    if (o.at === "varies") o.est = E.r2(r.estimate || 0); else o.amt = E.r2(r.amount || 0);
    if (o.at === "perdate") o.per = Object.keys(r.perDate || {}).filter(E.validDate).sort().map(function (k) { return k + "=" + E.r2(r.perDate[k]); });
    if (E.monthsUnit(r) || r.interval === "yearly") o.an = E.anchorOf(r);
    if (r.interval === "semimonthly") o.days = E.semiDays(r.days);
    if (r.interval === "custom") o.ev = E.every(r);
    return JSON.stringify(o);
  };
  /* Apply an edit. ob = the bill now; nb = ob with the form's fields (top level); typed = the person changed the first
     due date field. Returns { bill, changed, from, keptC, note } or { error }.
     - Only name / link / note / reminders / color changed: no new segment.
     - No history at all (no payments, skips, owed or before-tracking marks): the single segment is replaced
       (pastQuestion: the new first date is in the past, so the app asks the new-bill question).
     - Otherwise: C = the earliest current due date >= today with nothing on it. Every due date before C, and every one
       with history, is FROZEN. P = C's period. N = the new rule's date in P (>= today, after every frozen date, not on
       or before the typed first date). If N exists and P holds no frozen date, the new segment starts at N and C is
       dropped; else C stays due in the old segment and the new segment starts in a later period, after every frozen
       date (the old segment then ends the day after C or the last date with history). No past-dated due date is ever
       created and nothing frozen changes. */
  E.applyEdit = function (ob, nb, pays, today, typed) {
    nb = JSON.parse(JSON.stringify(nb));
    var oc = E.cur(ob);
    if (!typed || !E.validDate(nb.firstDue)) nb.firstDue = oc.firstDue;
    if (!E.monthsUnit(nb) && nb.interval !== "yearly") nb.anchorDay = E.dayOf(nb.firstDue);
    var changed = typed || schedKey(oc) !== schedKey(Object.assign({}, nb, { amountType: nb.amountType || "fixed" }));
    var keepTop = function (b) { /* top-level fields mirror the current (last) segment; firstDue = first segment's start */
      var S = b.segments, last = S[S.length - 1];
      E.SEG_FIELDS.forEach(function (f) { if (last[f] !== undefined) b[f] = JSON.parse(JSON.stringify(last[f])); });
      if (last.interval !== "semimonthly") delete b.days; if (last.interval !== "custom") delete b.every;
      b.firstDue = S[0].from; return b;
    };
    if (!changed) { nb.segments = E.segRecords(ob); return { bill: keepTop(nb), changed: false }; }
    var rule = ruleOf(nb, nb.firstDue, ob.id);
    var hist = E.paysFor(pays, ob.id).length || arr(ob.skipped).length || arr(ob.owed).length || arr(ob.beforeTracking).length ||
      Object.keys(ob.dateAmounts || {}).some(function (d) { return E.inSchedule(ob, d); }); /* B1.5 (#6) */
    if (!hist) {
      var st = E.ruleStart(rule); if (!st) return { error: "Pick the due date." };
      nb.segments = [E.segOf(nb, st)];
      return { bill: keepTop(nb), changed: true, replaced: true, from: st, pastQuestion: st < today, note: "" };
    }
    if (oc.interval === "once" && nb.interval === "once") return { error: "This one-time bill already has a payment or a skip, so its date can't be moved. Add a new bill for the new date." };
    var horizon = E.addDays(today, 1500);
    var hasH = function (d) { return E.hasHistory(ob, d, pays); };
    var C = E.walk(ob, function (d) { return d >= today && !hasH(d); }, horizon, null, today);
    var occ = E.occurrences(ob, "0000-01-01", horizon, pays);
    var F = occ.filter(function (d) { return (C ? d < C : d < today) || hasH(d); });
    var fMax = F.length ? F[F.length - 1] : null;
    var fEnd = fMax ? E.periodOf(E.segAt(ob, fMax), fMax)[1] : null;
    var lb = typed && nb.firstDue > today ? nb.firstDue : null;
    /* B1.4 (H2): which new date replaces which old one.
       L = the last frozen date, O = the OLD schedule's next date after it. The new first date N replaces O:
       - month / year rules (monthly, twice a month, every N months, yearly, one time): the new rule's date in O's month
         (clamped); if that is on or before L, the next new-rule date;
       - day / week rules (weekly, every 2 weeks, every N days / weeks): the new-rule date nearest O (a tie takes the later).
       N must also be after L's period, not in the past and not before a typed first date. If it can't be (e.g. day 31 -> 15
       on Feb 27: Feb 15 has passed), O stays due in the old schedule and the new one starts in the period after O. */
    var L0 = fMax, floor = maxOf(today, lb, fEnd), from = null, keepO = null, bound = null;
    var O = L0 ? E.walk(ob, function (d) { return d > L0; }, horizon, null, E.addDays(L0, 1)) : C;
    var okN = function (d) { return d && d >= floor && (!L0 || d > L0); };
    if (O) {
      var cand = null;
      if (E.stepDays(rule)) {
        var step = E.stepDays(rule), a = E.onOrAfter(rule, O), b2 = a && a !== O ? E.addDays(a, -step) : null;
        var order = !a ? [] : a === O ? [a] : (E.daysBetween(b2, O) < E.daysBetween(O, a) ? [b2, a] : [a, b2]);
        cand = order.filter(okN)[0] || null;
      } else {
        var c0 = E.onOrAfter(rule, O.slice(0, 8) + "01");
        if (c0 && L0 && c0 <= L0) c0 = E.onOrAfter(rule, E.addDays(L0, 1));
        cand = okN(c0) ? c0 : null;
      }
      if (cand) { from = cand; bound = from < O ? from : O; } /* O (and nothing else with history) leaves the old schedule */
      else { keepO = O; from = E.onOrAfter(rule, maxOf(E.periodOf(E.segAt(ob, O), O)[1], floor)); bound = E.addDays(O, 1); }
    } else { from = E.onOrAfter(rule, floor); bound = L0 ? E.addDays(L0, 1) : from; }
    if (from && bound > from) bound = from;
    if (!from) return { error: "The new schedule has no due date after your last payment. Pick a later first due date." };
    var recs = E.segRecords(ob).filter(function (g) { return g.from < bound; });
    if (!recs.length) recs = [E.segOf(oc, oc.from)];
    var seg = E.segOf(nb, bound); if (from !== bound) seg.start = from;
    Object.keys(seg.perDate).forEach(function (k) { if (k < from) delete seg.perDate[k]; }); /* B1.4 (H3): a new schedule's per-date amounts start with it */
    /* dates of the old schedule that stay due (nothing on them, before the boundary): C ... O */
    var first = C || keepO;
    seg.kept = first ? E.schedule(ob, E.addDays(bound, -1)).filter(function (d) { return d >= first && d >= today && !hasH(d); }) : [];
    nb.segments = recs.concat([seg]);
    /* B1.4 (M1) + B1.5 (#6): the note names every future date that stays due as it was — kept dates, and frozen dates that are
       still open (an amount changed for that date, or part paid) */
    var stay = seg.kept.concat(F.filter(function (d) { return d >= today && d < from && !E.isSkipped(ob, d) && !E.paidInfo(ob, d, pays).paid; }))
      .filter(function (d, i, a) { return a.indexOf(d) === i; }).sort();
    var k = stay, keptNote = !k.length ? "" : k.length === 1 ? " Your " + E.niceDate(k[0]) + " bill stays due as before."
      : " These stay as they were: " + E.niceDate(k[0]) + " through " + E.niceDate(k[k.length - 1]) + " (" + k.length + " dates).";
    return { bill: keepTop(nb), changed: true, from: from, keptC: seg.kept.length ? seg.kept[0] : null, kept: seg.kept.slice(),
      note: "Changes start " + E.niceDate(from) + ". Earlier due dates stay as they are." + keptNote };
  };

  /* ---------------- payment link ---------------- */
  E.checkLink = function (raw) {
    var s = String(raw === undefined || raw === null ? "" : raw).trim();
    if (!s) return { ok: true, url: "", host: "" };
    if (s.length > 2000) return { ok: false, msg: "That link is too long." };
    if (/[\s\x00-\x1f\x7f]/.test(s)) return { ok: false, msg: "That link has spaces in it. Copy it again from your browser's address bar." };
    var u; try { u = new URL(s); } catch (e) { return { ok: false, msg: "That is not a web address. It should start with https://" }; }
    if (u.protocol !== "https:") return { ok: false, msg: "Only safe links that start with https:// can be saved." };
    if (u.username || u.password) return { ok: false, msg: "That link has a user name or password inside it. Save the link without them." };
    var host = u.hostname.toLowerCase();
    if (!host || host.indexOf(".") === -1 || /^(127\.|10\.|192\.168\.|169\.254\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host.charAt(0) === "[") return { ok: false, msg: "That link does not go to a public website." };
    var dec = s; try { dec = decodeURIComponent(s); } catch (e2) { dec = s; }
    if (/[?&;#](password|passwd|pwd|pass|pin|cvv|cvc|ssn|secret)=/i.test(dec)) return { ok: false, msg: "That link has a password or PIN in it. Use the plain sign-in page link instead." };
    return { ok: true, url: u.href, host: host };
  };

  /* ---------------- labels ---------------- */
  var ORD = function (n) { var s = ["th", "st", "nd", "rd"], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };
  E.ordinal = ORD;
  E.repeatLabel = function (b0) {
    var b = E.cur(b0) || b0, iv = b.interval, a = E.anchorOf(b), W = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var M = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    var tail = function (d) { return d >= 29 ? " (or the last day of shorter months)" : ""; };
    if (iv === "once") return "One time";
    if (iv === "weekly") return "Every week" + (b.firstDue ? " on " + W[E.dow(b.firstDue)] : "");
    if (iv === "biweekly") return "Every 2 weeks" + (b.firstDue ? " on " + W[E.dow(b.firstDue)] : "");
    if (iv === "semimonthly") { var d = E.semiDays(b.days); return "Twice a month, on the " + ORD(d[0]) + " and " + ORD(d[1]) + tail(d[1]); }
    if (iv === "yearly") return "Every year" + (b.firstDue ? " on " + M[E.monOf(b.firstDue) - 1] + " " + a : "") + (a === 29 && b.firstDue && E.monOf(b.firstDue) === 2 ? " (Feb 28 in non-leap years)" : "");
    if (iv === "custom") { var ev = E.every(b); return "Every " + ev.n + " " + (ev.n === 1 ? ev.unit.slice(0, -1) : ev.unit) + (ev.unit === "months" ? ", on the " + ORD(a) + tail(a) : ""); }
    return "Every month on the " + ORD(a) + tail(a);
  };

  /* ---------------- calendar (RFC 5545 .ics) ---------------- */
  E.icsText = function (s) { return String(s === undefined || s === null ? "" : s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n"); };
  var utf8len = function (ch) { var c = ch.codePointAt(0); return c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; };
  /* fold to 75 octets per line (CRLF + one space), never splitting a UTF-8 character */
  E.fold = function (line) {
    var out = [], cur = "", bytes = 0, limit = 75;
    for (var i = 0; i < line.length; i++) {
      var ch = line.charAt(i), c = line.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < line.length) { ch += line.charAt(i + 1); i++; }
      var n = utf8len(ch);
      if (bytes + n > limit) { out.push(cur); cur = " "; bytes = 1; }
      cur += ch; bytes += n;
    }
    out.push(cur); return out.join("\r\n");
  };
  E.icsDate = function (iso) { return iso.replace(/-/g, ""); };
  E.BYDAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  /* VALARM trigger for an all-day event (which starts at 00:00 local): alarm at 9:00 AM local, n days before.
     0 days -> PT9H (9 AM on the day); 1 day -> -PT15H (9 AM the day before); n days -> -P{n-1}DT15H. */
  E.trigger = function (r) { var d = E.remDays(r); return d === 0 ? "PT9H" : d === 1 ? "-PT15H" : "-P" + (d - 1) + "DT15H"; };
  /* Calendar rules (B1.1 #4/#7). Months fall in three classes by length: 31 days, 30 days, February (28/29).
     For a schedule on chosen days D in every month, each class gets the exact BYMONTHDAY list the app uses:
       31-day months: d (31 written as -1)      30-day months: min(d, 30) (30 written as -1)
       February:      d if d <= 28, else -1 (the last day: 28, or 29 in a leap year)
     Classes with the same list share one rule; if all three agree it is one FREQ=MONTHLY rule. Duplicate days
     inside a class collapse, so 30 & 31 never give two events on Apr 30 or Feb 28. */
  var M31 = [1, 3, 5, 7, 8, 10, 12], M30 = [4, 6, 9, 11];
  var LEN = function (m) { return m === 2 ? 0 : M30.indexOf(m) !== -1 ? 30 : 31; };
  E.classDays = function (days, m) {
    var L = LEN(m), set = {};
    days.forEach(function (d) { var v = L === 0 ? (d <= 28 ? d : -1) : Math.min(d, L); if (v === L) v = -1; set[v] = 1; });
    return Object.keys(set).map(Number).sort(function (a, b) { return (a < 0 ? 99 : a) - (b < 0 ? 99 : b); });
  };
  /* months: the months the schedule can fall in; interval: months between (1, or k dividing 12 with YEARLY split) */
  E.groupRules = function (days, months, k) {
    var groups = [], all = function () { return true; };
    months.forEach(function (m) {
      var key = E.classDays(days, m).join(","), g = groups.filter(function (x) { return x.key === key; })[0];
      if (g) g.months.push(m); else groups.push({ key: key, months: [m] });
    });
    if (groups.length === 1) return [{ rrule: "FREQ=MONTHLY;" + (k > 1 ? "INTERVAL=" + k + ";" : "") + "BYMONTHDAY=" + groups[0].key, match: all }];
    return groups.map(function (g) {
      var ms = g.months.slice().sort(function (a, b) { return a - b; });
      return { rrule: "FREQ=YEARLY;BYMONTH=" + ms.join(",") + ";BYMONTHDAY=" + g.key, match: function (d) { return ms.indexOf(E.monOf(d)) !== -1; } };
    });
  };
  E.monthSeries = function (k, anchor, startIso) {
    var all = function () { return true; }, iv = k > 1 ? "INTERVAL=" + k + ";" : "";
    if (anchor <= 28) return [{ rrule: "FREQ=MONTHLY;" + iv + "BYMONTHDAY=" + anchor, match: all }];
    if (anchor >= 31) return [{ rrule: "FREQ=MONTHLY;" + iv + "BYMONTHDAY=-1", match: all }];
    if (12 % k !== 0) { var a = []; for (var x = 28; x <= anchor; x++) a.push(x); return [{ rrule: "FREQ=MONTHLY;" + iv + "BYMONTHDAY=" + a.join(",") + ";BYSETPOS=-1", match: all }]; }
    var m0 = E.monOf(startIso), months = []; for (var i = 0; i < 12 / k; i++) months.push(((m0 - 1 + i * k) % 12) + 1);
    return E.groupRules([anchor], months, k);
  };
  /* one or more recurring series for a bill: [{ n, start, rrule }] — n = 1 keeps the plain UID.
     Each series starts (DTSTART) on its own first date in the app's schedule. */
  E.series = function (b) {
    var start = E.startOf(b); if (!start) return [];
    var iv = b.interval, anchor = E.anchorOf(b), wd = E.BYDAY[E.dow(start)], all = function () { return true; }, S = [];
    var ALLM = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    if (iv === "once") S = [{ rrule: null, match: all }];
    else if (iv === "weekly") S = [{ rrule: "FREQ=WEEKLY;BYDAY=" + wd, match: all }];
    else if (iv === "biweekly") S = [{ rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=" + wd, match: all }];
    else if (iv === "yearly") { var m = E.monOf(start), v = m === 2 ? (anchor >= 29 ? -1 : anchor) : Math.min(anchor, LEN(m)); if (v === LEN(m)) v = -1; S = [{ rrule: "FREQ=YEARLY;BYMONTH=" + m + ";BYMONTHDAY=" + v, match: all }]; }
    else if (iv === "custom") {
      var ev = E.every(b);
      if (ev.unit === "days") S = [{ rrule: "FREQ=DAILY;INTERVAL=" + ev.n, match: all }];
      else if (ev.unit === "weeks") S = [{ rrule: "FREQ=WEEKLY;" + (ev.n > 1 ? "INTERVAL=" + ev.n + ";" : "") + "BYDAY=" + wd, match: all }];
      else S = E.monthSeries(ev.n, anchor, start);
    } else if (iv === "semimonthly") S = E.groupRules(E.semiDays(b.days), ALLM, 1);
    else S = E.groupRules([anchor], ALLM, 1);
    var occ = E.schedule(b, E.addDays(start, 800)), out = [];
    S.forEach(function (s) {
      var st = occ.filter(function (x) { return s.match(x); })[0];
      if (st) out.push({ n: out.length + 1, start: st, rrule: s.rrule, match: s.match });
    });
    return out;
  };
  /* B1.6 (#1) — what goes in the calendar. INVARIANT: after a send the calendar holds, for each bill, exactly the app's open
     due dates from today on: the CURRENT segment's recurring series (UIDs billId@ for a single-segment bill, billId-s<k>@
     after k edits; -2/-3 for month-length splits) plus a one-day event for EVERY other open due date >= today (not fully
     paid, not skipped) — kept dates, dates frozen by a changed amount or a part payment, owed dates — from any segment.
     One-day UIDs are billId-d<YYYYMMDD>@ (deterministic, the same on every phone). Everything sent before and not made now
     is cancelled in the same file (buildIcs oldUidsOf). */
  var curRuleHas = function (b, d) {
    var S = E.segs(b), cur = S[S.length - 1], st = E.ruleStart(cur);
    return !!st && d >= cur.from && d >= st && E.onOrAfter(cur, d) === d;
  };
  /* open due dates that the recurring series does not show; from = first date to consider (default: all) */
  E.singleDates = function (b, pays, from) {
    pays = arr(pays); var S = E.segs(b); if (!S.length) return [];
    var hi = S[S.length - 1].from;
    arr(b.owed).concat(E.paysFor(pays, b.id).map(function (p) { return p.due; })).forEach(function (d) { if (E.validDate(d) && d > hi) hi = d; });
    return E.occurrences(b, from || "0000-01-01", hi, pays).filter(function (d) { return !curRuleHas(b, d) && !E.resolved(b, d, pays); });
  };
  /* B1.7 (#3): future dates of the current recurring series that are skipped or fully paid — sent as EXDATE so they don't
     alarm. Candidates come only from skips and payments, so the list stays short. */
  E.exDates = function (b, pays, today) {
    pays = arr(pays); today = E.validDate(today) ? today : E.localDate(new Date());
    var seen = {}, out = [];
    arr(b.skipped).concat(E.paysFor(pays, b.id).map(function (p) { return p.due; })).forEach(function (d) {
      if (!E.validDate(d) || seen[d] || d < today) return; seen[d] = 1;
      if (curRuleHas(b, d) && E.inSchedule(b, d) && E.resolved(b, d, pays)) out.push(d);
    });
    return out.sort();
  };
  E.dateUid = function (b, d) { return E.uid({ id: b.id + "-d" + E.icsDate(d) }, 1); };
  E.calEvents = function (b, pays, today) {
    var S = E.segs(b); if (!S.length) return [];
    today = E.validDate(today) ? today : E.localDate(new Date());
    var K = S.length - 1, r = Object.assign({}, S[K], { id: K ? b.id + "-s" + K : b.id, name: b.name });
    var ex = E.exDates(b, pays, today);
    var out = E.series(r).filter(function (x) { return x.rrule || !(x.start >= today && E.resolved(b, x.start, pays)); }) /* B1.7 (#3): a paid / skipped one-time date isn't sent */
      .map(function (x) { return { uid: E.uid(r, x.n), start: x.start, rrule: x.rrule, seg: S[K], ex: x.rrule ? ex.filter(function (d) { return d >= x.start && x.match(d); }) : [] }; });
    E.singleDates(b, pays, today).forEach(function (d) { out.push({ uid: E.dateUid(b, d), start: d, rrule: null, seg: E.segAt(b, d), date: d }); });
    out.forEach(function (e, i) { e.n = i + 1; e.of = out.length; });
    return out;
  };
  /* B1.6 (#4): SEQUENCE never goes down, on any phone: at least one more than this phone sent, and at least the minutes
     since 2026-01-01 00:00 UTC (so a phone restored from an older backup still sends a higher number) */
  E.SEQ_EPOCH = Date.UTC(2026, 0, 1);
  E.nextSeq = function (stored, nowMs) { /* B1.7 (#4): seconds (was minutes) since 2026-01-01 00:00 UTC */
    var m = Math.max(0, Math.floor(((typeof nowMs === "number" ? nowMs : Date.now()) - E.SEQ_EPOCH) / 1000));
    return Math.max(typeof stored === "number" && stored >= 0 ? stored + 1 : 0, m);
  };
  /* B1.6 (#4): after a restore, the later schedule UIDs another phone may have sent (edits made there after the backup) */
  /* what an update cancels besides what it makes: every UID this phone sent, and after a restore the predicted ones */
  E.oldUidsFor = function (b) {
    var c = b.cal || {}, a = c.apple, sent = !!(a && a.lastSentAt);
    return E.cleanUids((sent ? (arr(a.uids).length ? a.uids : [E.uid(b, 1)]) : []).concat(c.restored || (a && a.restored) ? E.predictedUids(b) : []));
  };
  E.predictedUids = function (b) {
    var K = E.segs(b).length - 1, out = [];
    for (var k = K + 1; k <= K + 6; k++) for (var n = 1; n <= 3; n++) out.push(E.uid({ id: b.id + "-s" + k }, n));
    return out;
  };
  /* B1.6 (#3): a CANCEL file for events of bills that are no longer on this phone. entries: [{ name, uids, seq }] */
  E.cancelIcs = function (entries, nowMs) {
    var done = {}, t = new Date(typeof nowMs === "number" ? nowMs : Date.now()), stamp = t.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""), d = E.localDate(t), L = [], n = 0;
    L.push("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Family Bill Tracker//EN", "CALSCALE:GREGORIAN", "METHOD:CANCEL");
    arr(entries).forEach(function (x) {
      var seq = E.nextSeq(x.seq, t.getTime());
      E.cleanUids(x.uids).forEach(function (u) {
        if (done[u]) return; done[u] = 1; /* B1.7 (#1) */
        L.push("BEGIN:VEVENT", "UID:" + u, "SEQUENCE:" + seq, "DTSTAMP:" + stamp, "DTSTART;VALUE=DATE:" + E.icsDate(d), "DTEND;VALUE=DATE:" + E.icsDate(E.addDays(d, 1)),
          "SUMMARY:" + E.icsText(E.eventTitle({ name: x.name || "Bill" })), "STATUS:CANCELLED", "END:VEVENT"); n++;
      });
    });
    L.push("END:VCALENDAR");
    return { text: L.map(E.fold).join("\r\n") + "\r\n", events: n };
  };
  /* B1.4 (B3): sent-UID lists — deduped, checked, at most 2,000. When over, only one-day "kept" events whose date has
     passed are trimmed (oldest first); live recurring UIDs are never dropped. */
  E.UID_RE = /^[A-Za-z0-9_.-]{1,180}@family-bill-tracker$/;
  E.MAX_UIDS = 2000;
  E.cleanUids = function (list, today) {
    var seen = {}, out = arr(list).filter(function (u) { if (typeof u !== "string" || !E.UID_RE.test(u) || seen[u]) return false; seen[u] = 1; return true; });
    if (out.length <= E.MAX_UIDS) return out;
    var t = (today || "9999-12-31").replace(/-/g, ""), extra = out.length - E.MAX_UIDS;
    return out.filter(function (u) { var m = /-(?:s\d+-|d)(\d{8})@/.exec(u); if (extra > 0 && m && m[1] < t) { extra--; return false; } return true; });
  };
  E.uidsOf = function (b, pays, today) { return E.calEvents(b, pays, today).map(function (e) { return e.uid; }); };
  E.uid = function (b, n) { return String(b.id).replace(/[^A-Za-z0-9_.-]/g, "-") + (n > 1 ? "-" + n : "") + "@" + E.UID_DOMAIN; };
  E.amountText = function (b0) {
    var b = E.cur(b0) || b0;
    if (b.amountType === "varies") return b.estimate > 0 ? "about " + E.money(b.estimate) + " (amount varies)" : "amount varies";
    return E.money(b.amount || 0);
  };
  E.perDateText = function (b0) {
    var b = E.cur(b0) || b0;
    if (b.amountType !== "perdate" || !b.perDate) return "";
    var ks = Object.keys(b.perDate).filter(function (k) { return E.validDate(k) && (!b.from || k >= b.from); }).sort(); if (!ks.length) return ""; /* only this schedule's dates (B1.4 H3) */
    return "Amounts on certain dates: " + ks.map(function (k) { return k + " " + E.money(b.perDate[k]); }).join("; ") + ". Other dates: " + E.money(b.amount || 0) + ".";
  };
  E.eventDescription = function (b, seg, date) {
    var r = seg || E.cur(b), p = [E.ICS_DESC, "Amount: " + (date && E.hasDateAmount(b, date) ? E.money(E.amountDue(b, date)) : E.amountText(r)) + "."];
    var pd = E.perDateText(r); if (pd) p.push(pd);
    var ov = date ? [] : Object.keys(b.dateAmounts || {}).filter(function (d) { return E.validDate(d) && d >= r.from && E.segAt(b, d) && E.segAt(b, d).from === r.from && E.inSchedule(b, d); }).sort(); /* B1.5 (#6) */
    if (ov.length) p.push("Changed amounts: " + ov.map(function (d) { return d + " " + E.money(b.dateAmounts[d]); }).join("; ") + ".");
    if (r.autopay) p.push("Autopay is on. Confirm in the app when it posts.");
    var l = E.checkLink(b.payLink); if (l.ok && l.url) p.push("Pay online: " + l.url);
    return p.join("\n");
  };
  E.eventTitle = function (b) { return "Bill due: " + b.name; };
  /* opts: { method: "PUBLISH"|"CANCEL", seqOf(b) -> integer, stamp: Date } -> { text, events } */
  E.buildIcs = function (bills, opts) {
    opts = opts || {};
    var written = {}, cancel = opts.method === "CANCEL", stamp = (opts.stamp || new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""), L = [], events = 0;
    L.push("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Family Bill Tracker//EN", "CALSCALE:GREGORIAN", "METHOD:" + (cancel ? "CANCEL" : "PUBLISH"));
    arr(bills).forEach(function (b) {
      var seq = opts.seqOf ? (parseInt(opts.seqOf(b), 10) || 0) : 0, link = E.checkLink(b.payLink);
      /* B1.2 (N3): UIDs sent before that this schedule no longer makes are cancelled in the same file */
      var evs = E.calEvents(b, opts.pays, opts.today), made = evs.map(function (e) { return e.uid; }), first = evs[0];
      /* B1.7 (#1): a UID is written at most once per file */
      evs = evs.filter(function (e) { if (written[e.uid]) return false; written[e.uid] = 1; return true; });
      /* B1.7: cancellations don't need a live event (a paid one-time bill has none) — the date is only a placeholder */
      if (!first) first = { start: E.validDate(opts.today) ? opts.today : E.startOf(b) || E.localDate(new Date()) };
      if (!cancel && opts.oldUidsOf) arr(opts.oldUidsOf(b)).forEach(function (u) {
        if (made.indexOf(u) !== -1 || typeof u !== "string" || written[u]) return;
        written[u] = 1;
        L.push("BEGIN:VEVENT", "UID:" + u, "SEQUENCE:" + seq, "DTSTAMP:" + stamp, "DTSTART;VALUE=DATE:" + E.icsDate(first.start), "DTEND;VALUE=DATE:" + E.icsDate(E.addDays(first.start, 1)),
          "SUMMARY:" + E.icsText(E.eventTitle(b)), "STATUS:CANCELLED", "END:VEVENT");
        events++;
      });
      evs.forEach(function (s) {
        L.push("BEGIN:VEVENT", "UID:" + s.uid, "SEQUENCE:" + seq, "DTSTAMP:" + stamp,
          "DTSTART;VALUE=DATE:" + E.icsDate(s.start), "DTEND;VALUE=DATE:" + E.icsDate(E.addDays(s.start, 1)));
        if (s.rrule) L.push("RRULE:" + s.rrule);
        if (s.rrule && !cancel && s.ex && s.ex.length) L.push("EXDATE;VALUE=DATE:" + s.ex.map(E.icsDate).join(",")); /* B1.7 (#3) */
        L.push("SUMMARY:" + E.icsText(E.eventTitle(b)), "DESCRIPTION:" + E.icsText(E.eventDescription(b, s.seg, s.date)), "TRANSP:TRANSPARENT", "STATUS:" + (cancel ? "CANCELLED" : "CONFIRMED"));
        if (link.ok && link.url) L.push("URL:" + link.url);
        if (!cancel) E.reminders(b).forEach(function (r) {
          L.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + E.icsText(E.eventTitle(b) + " (" + E.remLabel(r).toLowerCase() + ")"), "TRIGGER;RELATED=START:" + E.trigger(r), "END:VALARM");
        });
        L.push("END:VEVENT"); events++;
      });
    });
    L.push("END:VCALENDAR");
    return { text: L.map(E.fold).join("\r\n") + "\r\n", events: events };
  };
  /* Google Calendar "add event" links — one per series. Google ignores our alarm times. */
  E.googleUrls = function (b, pays, today) {
    var S = E.calEvents(b, pays, today);
    return S.map(function (s) {
      var q = "action=TEMPLATE&text=" + encodeURIComponent(E.eventTitle(b)) +
        "&dates=" + E.icsDate(s.start) + "/" + E.icsDate(E.addDays(s.start, 1)) +
        "&details=" + encodeURIComponent(E.eventDescription(b, s.seg, s.date)) +
        (s.rrule ? "&recur=" + encodeURIComponent("RRULE:" + s.rrule) : "");
      return { uid: s.uid, n: s.n, of: S.length, start: s.start, rrule: s.rrule, url: "https://calendar.google.com/calendar/render?" + q };
    });
  };
  /* hash of everything that changes the calendar event */
  E.hash = function (str) { var h = 0x811c9dc5; for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return ("0000000" + h.toString(16)).slice(-8); };
  E.calVersion = function (b, pays) { /* B1.6: + the open one-day dates (paying one changes what the calendar should hold) */
    return E.hash(JSON.stringify([b.name, E.segRecords(b), b.payLink || "", E.reminders(b), b.dateAmounts || {}, E.singleDates(b, pays)]));
  };

  /* ---------------- CSV ---------------- */
  E.cell = function (v) {
    var s = String(v === undefined || v === null ? "" : v).replace(/\r\n|\r|\n/g, " ");
    if (/^[=+\-@\t]/.test(s)) s = "'" + s; /* stops spreadsheet formulas */
    return '"' + s.replace(/"/g, '""') + '"';
  };
  E.billsCsv = function (bills, pays, now) {
    var rows = [["Name", "Amount", "Amount type", "Repeats", "First due", "Next due", "Autopay", "Grace days", "Reminders", "Payment link", "Note", "Status"].map(E.cell).join(",")];
    arr(bills).forEach(function (b) {
      var nd = E.nextDue(b, pays);
      rows.push([b.name, E.r2(b.amountType === "varies" ? b.estimate || 0 : b.amount || 0).toFixed(2), b.amountType === "varies" ? "Varies (estimate)" : b.amountType === "perdate" ? "Changes by date" : "Same each time",
        E.repeatLabel(b), b.firstDue, nd || "", b.autopay ? "Yes" : "No", E.graceOf(b), E.reminders(b).map(E.remLabel).join("; "), b.payLink || "", b.note || "",
        b.deletedAt ? "Deleted (history kept)" : "Active"].map(E.cell).join(","));
    });
    return rows.join("\r\n") + "\r\n";
  };
  E.paymentsCsv = function (bills, pays, from, to) {
    var by = {}; arr(bills).forEach(function (b) { by[b.id] = b; });
    var rows = [["Bill", "Due date", "Paid date", "Paid time", "Amount", "Method", "Confirmation #", "Marked paid in full"].map(E.cell).join(",")];
    arr(pays).filter(function (p) { return p.paidDate >= from && p.paidDate <= to; }).sort(function (a, b) { return (a.paidDate + a.paidTime) < (b.paidDate + b.paidTime) ? -1 : 1; }).forEach(function (p) {
      var b = by[p.billId];
      rows.push([b ? b.name : "(deleted bill)", p.due, p.paidDate, p.paidTime, E.r2(p.amount).toFixed(2), p.method, p.conf || "", p.userFull ? "Yes" : "No"].map(E.cell).join(","));
    });
    return rows.join("\r\n") + "\r\n";
  };

  /* ---------------- backup ---------------- */
  E.makeBackup = function (data, now) {
    return { format: E.BACKUP_FORMAT, schema: data.schema || E.SCHEMA, app: E.APP_NAME, exportedAt: new Date(now ? now.ms : Date.now()).toISOString(),
      bills: arr(data.bills), payments: arr(data.payments), files: arr(data.files), settings: data.settings || {} };
  };
  E.MAX_FILE = 15 * 1024 * 1024;
  var own = function (o, k) { return o !== null && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k); };
  E.own = own;

  /* ---------------- attachments: allowed types, sniffed from the bytes (B1.1 #2) ---------------- */
  E.ALLOWED_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif", "application/pdf"];
  E.SHOWABLE_IMAGES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
  /* bytes: Uint8Array of the first 16+ bytes -> allowed MIME type or null. The label a file claims is never trusted. */
  E.sniffType = function (u) {
    if (!u || u.length < 4) return null;
    var str = function (a, b) { var r = ""; for (var i = a; i < b && i < u.length; i++) r += String.fromCharCode(u[i]); return r; };
    if (u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return "image/jpeg";
    if (u[0] === 0x89 && str(1, 4) === "PNG") return "image/png";
    if (str(0, 4) === "GIF8") return "image/gif";
    if (str(0, 4) === "RIFF" && str(8, 12) === "WEBP") return "image/webp";
    if (str(0, 5) === "%PDF-") return "application/pdf";
    if (u.length >= 12 && str(4, 8) === "ftyp") {
      var brand = str(8, 12);
      if (["heic", "heix", "hevc", "hevx", "heim", "heis"].indexOf(brand) !== -1) return "image/heic";
      if (["mif1", "msf1"].indexOf(brand) !== -1) return "image/heif";
    }
    return null;
  };
  E.EXT = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic", "image/heif": "heif", "application/pdf": "pdf" };
  /* B1.2 (N14): the file name's extension always matches the sniffed type */
  E.fixName = function (name, type) {
    var n = String(name || "attachment").replace(/[\u0000-\u001f<>"'`\\/:*?|]/g, "_").slice(0, 110) || "attachment", ext = E.EXT[type] || "bin";
    var m = n.match(/^(.*)\.([A-Za-z0-9]{1,5})$/), base = m ? m[1] : n, cur = m ? m[2].toLowerCase() : "";
    if (cur === ext || (ext === "jpg" && cur === "jpeg")) return n;
    return (base || "attachment") + "." + ext;
  };
  /* decode the first n bytes of a base64 string (no atob needed) */
  E.b64Head = function (b64, n) {
    var A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", out = [], buf = 0, bits = 0, s = String(b64 || "");
    for (var i = 0; i < s.length && out.length < n; i++) {
      var v = A.indexOf(s.charAt(i)); if (v < 0) break;
      buf = (buf << 6) | v; bits += 6;
      if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 0xff); }
    }
    return new Uint8Array(out);
  };

  /* ---------------- schema migration (stored data and backups) ---------------- */
  E.migrate = function (data, from) {
    var bills = arr(data.bills), pays = arr(data.payments);
    if (from < 2) {
      /* B1.2 (N6/N7): versions before 1.2.0 were never released, so nobody has ticked "Paid in full" yet. Every legacy
         full flag is dropped and status is worked out from the totals. */
      pays.forEach(function (p) { if (!p || typeof p !== "object") return; p.userFull = false; delete p.full; });
      bills.forEach(function (b) { if (!b || typeof b !== "object") return; if (!(b.rev >= 1)) b.rev = 1; if (!Array.isArray(b.beforeTracking)) b.beforeTracking = []; });
    }
    if (from < 3) {
      /* B1.3: every bill becomes one schedule segment from its first due date; the old per-date "keep paid" amounts and
         "moved" labels are dropped (nothing was released before 1.3.0) */
      bills.forEach(function (b) {
        if (!b || typeof b !== "object") return;
        if (!(Array.isArray(b.segments) && b.segments.length) && E.validDate(b.firstDue)) b.segments = [E.segOf(b, b.firstDue)];
        delete b.amountAt; delete b.moved;
      });
    }
    return data;
  };

  /* Check a parsed backup. Never changes anything. -> { ok, errors[], counts } */
  E.validateBackup = function (o) {
    var errs = [];
    var bad = function (m) { if (errs.length < 20) errs.push(m); };
    var NOT = ["This is not a Family Bill Tracker backup file."];
    if (!o || typeof o !== "object" || Array.isArray(o)) return { ok: false, errors: NOT };
    if (!own(o, "format") || o.format !== E.BACKUP_FORMAT) return { ok: false, errors: NOT };
    if (!own(o, "schema") || typeof o.schema !== "number" || !isFinite(o.schema) || o.schema < 1 || Math.floor(o.schema) !== o.schema) return { ok: false, errors: ["This backup has an unknown version number, so it can't be used."] };
    if (o.schema > E.SCHEMA) return { ok: false, errors: ["This backup is from a newer version of the app. Update the app (open it while online), then try again."] };
    if (!Array.isArray(o.bills) || !Array.isArray(o.payments) || !Array.isArray(o.files)) return { ok: false, errors: ["The backup is missing its bills, payments or attachments."] };
    var billIds = new Map(), fileIds = new Map(), payIds = new Map();
    o.files.forEach(function (f, i) {
      var n = "Attachment " + (i + 1);
      if (!f || typeof f !== "object" || typeof f.id !== "string" || !f.id) return bad(n + " has no id.");
      if (fileIds.has(f.id)) return bad(n + " is listed twice.");
      if (typeof f.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.data) || f.data.length % 4 !== 0) return bad(n + " is damaged.");
      if (f.data.length * 0.75 > E.MAX_FILE) return bad(n + " is too large.");
      fileIds.set(f.id, 1);
    });
    o.bills.forEach(function (b, i) {
      var n = "Bill " + (i + 1);
      if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.id !== "string" || !b.id) return bad(n + " has no id.");
      if (billIds.has(b.id)) return bad(n + " is listed twice.");
      billIds.set(b.id, 1);
      if (typeof b.name !== "string" || !b.name.trim()) bad(n + " has no name.");
      if (E.INTERVALS.indexOf(b.interval) === -1) bad(n + " has an unknown schedule.");
      if (!E.validDate(b.firstDue)) bad(n + " has a bad due date.");
      if (["fixed", "varies", "perdate"].indexOf(b.amountType) === -1) bad(n + " has an unknown amount type.");
      if ((b.skipped !== undefined && !Array.isArray(b.skipped)) || (b.owed !== undefined && !Array.isArray(b.owed))) bad(n + " has bad skip data.");
      if (b.fileIds !== undefined && !Array.isArray(b.fileIds)) bad(n + " has bad attachment data.");
    });
    o.payments.forEach(function (p, i) {
      var n = "Payment " + (i + 1);
      if (!p || typeof p !== "object" || Array.isArray(p) || typeof p.id !== "string" || !p.id) return bad(n + " has no id.");
      if (payIds.has(p.id)) return bad(n + " is listed twice.");
      payIds.set(p.id, 1);
      if (typeof p.billId !== "string" || !billIds.has(p.billId)) bad(n + " belongs to a bill that is not in the file.");
      if (!E.validDate(p.due) || !E.validDate(p.paidDate)) bad(n + " has a bad date.");
      if (!E.validTime(p.paidTime)) bad(n + " has a bad time.");
      if (p.fileIds !== undefined && !Array.isArray(p.fileIds)) bad(n + " has bad attachment data.");
    });
    return { ok: errs.length === 0, errors: errs, counts: { bills: o.bills.length, payments: o.payments.length, files: o.files.length } };
  };

  /* Normalise a VALIDATED backup into clean records (B1.1 #5, #2, #14). Unknown fields are dropped, every field gets
     its type and default, bad attachments are left out. -> { bills, payments, files, settings, notes[] } */
  E.sanitizeBackup = function (o, today) {
    today = E.validDate(today) ? today : E.localDate(new Date());
    var notes = [], badDates = 0, str = function (v, max) { return typeof v === "string" ? v.slice(0, max) : ""; };
    var num = function (v, min, max, dflt) { var n = Number(v); return typeof v === "number" && isFinite(n) && n >= min && n <= max ? n : dflt; };
    var int = function (v, min, max, dflt) { var n = parseInt(v, 10); return typeof v === "number" && n === v && n >= min && n <= max ? n : dflt; };
    var dates = function (a) { var seen = {}; return arr(a).filter(function (d) { if (!E.validDate(d)) { badDates++; return false; } if (seen[d]) return false; seen[d] = 1; return true; }).sort(); };
    var iso = function (v) { return typeof v === "string" && !isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null; };
    var files = [], dropped = 0, keepFile = new Map();
    o.files.forEach(function (f) {
      var t = E.sniffType(E.b64Head(f.data, 16));
      if (!t) { dropped++; return; }
      var name = E.fixName(str(f.name, 120), t);
      files.push({ id: f.id, name: name, type: t, size: Math.floor(f.data.length * 3 / 4) - (/==$/.test(f.data) ? 2 : /=$/.test(f.data) ? 1 : 0), createdAt: iso(f.createdAt) || new Date().toISOString(), original: f.original === true, data: f.data });
      keepFile.set(f.id, 1);
    });
    if (dropped) notes.push(dropped + " attachment" + (dropped === 1 ? " wasn't a photo or PDF, so it was" : "s weren't photos or PDFs, so they were") + " left out.");
    var fids = function (a) { return arr(a).filter(function (x) { return typeof x === "string" && keepFile.has(x); }); };
    var colorIds = E.COLORS.map(function (c) { return c.id; }), badLinks = 0;
    /* B1.2 (N12): money must be 0 to 1,000,000 (rounded to cents); a record outside that is left out */
    var okMoney = function (v, allowMissing) { return (allowMissing && (v === undefined || v === null)) || (typeof v === "number" && isFinite(v) && v >= 0 && v <= E.MAX_AMOUNT); };
    var dropBills = new Map(), droppedB = 0, droppedP = 0, badKept = 0, oldKept = 0, capKept = 0, badSegs = 0, payOnlyAmt = 0, payDues = {};
    arr(o.payments).forEach(function (p) { if (p && typeof p.billId === "string" && E.validDate(p.due)) { (payDues[p.billId] = payDues[p.billId] || []).push(p.due); payDues[p.billId + "|" + p.due] = 1; } });
    o.bills.forEach(function (b) {
      var bad = !okMoney(b.amount, true) || !okMoney(b.estimate, true);
      if (b.perDate && typeof b.perDate === "object") Object.keys(b.perDate).forEach(function (k) { if (own(b.perDate, k) && !okMoney(b.perDate[k])) bad = true; });
      arr(b.segments).forEach(function (g) { if (g && typeof g === "object" && (!okMoney(g.amount, true) || !okMoney(g.estimate, true))) bad = true;
        if (g && g.perDate && typeof g.perDate === "object") Object.keys(g.perDate).forEach(function (k) { if (own(g.perDate, k) && !okMoney(g.perDate[k])) bad = true; }); });
      if (bad) { dropBills.set(b.id, 1); droppedB++; }
    });
    var bills = o.bills.filter(function (b) { return !dropBills.has(b.id); }).map(function (b) {
      var nb = {
        id: b.id, rev: int(b.rev, 1, 1e9, 1), name: str(b.name, 80).trim() || "Bill",
        amountType: b.amountType, amount: E.r2(num(b.amount, 0, 1e7, 0)), estimate: E.r2(num(b.estimate, 0, 1e7, 0)), perDate: {},
        firstDue: b.firstDue, interval: b.interval, anchorDay: int(b.anchorDay, 1, 31, E.dayOf(b.firstDue)),
        autopay: b.autopay === true, graceDays: int(b.graceDays, 0, 60, 0), payLink: "", note: str(b.note, 500),
        reminders: E.reminders(b).filter(function (r) { return r.n <= 52; }).slice(0, 10), color: colorIds.indexOf(b.color) !== -1 ? b.color : "blue",
        skipped: dates(b.skipped), owed: dates(b.owed), beforeTracking: dates(b.beforeTracking), snoozes: {}, fileIds: fids(b.fileIds), cal: {},
        createdAt: iso(b.createdAt) || new Date().toISOString(), updatedAt: iso(b.updatedAt) || new Date().toISOString(),
        deletedAt: typeof b.deletedAt === "string" && iso(b.deletedAt) ? iso(b.deletedAt) : null
      };
      if (b.perDate && typeof b.perDate === "object") Object.keys(b.perDate).forEach(function (k) { if (!E.validDate(k)) badDates++; if (E.validDate(k) && own(b.perDate, k)) { var v = num(b.perDate[k], 0.01, 1e7, null); if (v !== null) nb.perDate[k] = E.r2(v); } });
      if (b.interval === "semimonthly") nb.days = E.semiDays(b.days);
      if (b.interval === "custom") nb.every = E.every(b);
      if (b.snoozes && typeof b.snoozes === "object") Object.keys(b.snoozes).forEach(function (k) { if (E.validDate(k) && own(b.snoozes, k) && iso(b.snoozes[k])) nb.snoozes[k] = iso(b.snoozes[k]); });
      var l = E.checkLink(b.payLink); if (l.ok) nb.payLink = l.url; else badLinks++;
      /* B1.3: schedule segments — each checked; a bad list falls back to one segment from the bill's own fields */
      /* B1.6 (#6): a bad schedule change is left out on its own — the others keep their own amounts and rules (the one before
         simply runs on until the next good one); only if none is usable does the bill fall back to its own fields */
      var last = "", goodSegs = [];
      if (Array.isArray(b.segments)) b.segments.slice(0, 60).forEach(function (g) {
        if (!g || typeof g !== "object" || !E.validDate(g.from) || g.from <= last || E.INTERVALS.indexOf(g.interval) === -1 || ["fixed", "varies", "perdate"].indexOf(g.amountType) === -1) { badSegs++; return; }
        last = g.from; goodSegs.push(g);
      });
      var segOk = goodSegs.length > 0;
      nb.segments = segOk ? goodSegs.map(function (g) {
        var r = E.segOf({ interval: g.interval, anchorDay: int(g.anchorDay, 1, 31, E.dayOf(g.from)), days: g.days, every: g.every, amountType: g.amountType, amount: num(g.amount, 0, E.MAX_AMOUNT, 0),
          estimate: num(g.estimate, 0, E.MAX_AMOUNT, 0), perDate: g.perDate && typeof g.perDate === "object" ? g.perDate : {}, autopay: g.autopay === true, graceDays: int(g.graceDays, 0, 60, 0) }, g.from);
        r.kept = dates(g.kept); if (E.validDate(g.start) && g.start >= g.from) r.start = g.start; return r;
      }) : [E.segOf(nb, nb.firstDue)];
      var lastSeg = nb.segments[nb.segments.length - 1];
      E.SEG_FIELDS.forEach(function (f) { if (lastSeg[f] !== undefined) nb[f] = JSON.parse(JSON.stringify(lastSeg[f])); });
      if (lastSeg.interval !== "semimonthly") delete nb.days; if (lastSeg.interval !== "custom") delete nb.every;
      nb.firstDue = nb.segments[0].from;
      /* B1.4 (M3) + B1.6 (#2): a kept date must be a real due date of ITS OWN (older) segment's rule — any older segment —
         before this segment starts, and no older than 400 days before today; deduped (dates()); at most 500 per bill.
         Each reason is counted on its own, so a real due date is never called "not a real due date". */
      var keptTotal = 0, oldest = E.addDays(today, -400);
      var bare = { id: nb.id, firstDue: nb.firstDue, segments: nb.segments.map(function (g) { return Object.assign({}, g, { kept: [] }); }) }; /* the rules alone */
      nb.segments.forEach(function (g, k) {
        g.kept = k === 0 ? (badKept += g.kept.length, []) : g.kept.filter(function (d) {
          if (!(d < g.from && E.inSchedule(bare, d))) { badKept++; return false; }
          if (d < oldest) { oldKept++; return false; }
          return true;
        });
        if (keptTotal + g.kept.length > 500) { capKept += keptTotal + g.kept.length - 500; g.kept = g.kept.slice(0, Math.max(0, 500 - keptTotal)); }
        keptTotal += g.kept.length;
      });
      /* B1.4 (H3): amounts changed for one date */
      nb.dateAmounts = {};
      if (b.dateAmounts && typeof b.dateAmounts === "object") Object.keys(b.dateAmounts).forEach(function (k) { if (!E.validDate(k)) badDates++; if (E.validDate(k) && own(b.dateAmounts, k) && okMoney(b.dateAmounts[k])) nb.dateAmounts[k] = E.r2(b.dateAmounts[k]); });
      var before6 = Object.keys(nb.dateAmounts).filter(function (d) { return !E.inSchedule(nb, d) && arr(nb.owed).indexOf(d) === -1 && payDues[nb.id + "|" + d]; }).length;
      E.pruneDateAmounts(nb, payDues[nb.id] || []); /* B1.5 (#6): only amounts for real due dates; B1.6 (#7): or a date that has a payment */
      payOnlyAmt += before6;
      ["apple", "google"].forEach(function (c) {
        var x = b.cal && own(b.cal, c) ? b.cal[c] : null;
        if (x && typeof x === "object" && iso(x.lastSentAt)) nb.cal[c] = { lastSentAt: iso(x.lastSentAt), sentVersion: str(x.sentVersion, 16), seq: int(x.seq, 0, 1e9, 0),
          uids: E.cleanUids(x.uids) }; /* B1.4 (B3): no 10-item cap */
        if (nb.cal[c] && c === "apple" && x.restored === true) nb.cal[c].restored = true;
        if (b.cal && b.cal.restored === true) nb.cal.restored = true;
        if (c === "google" && x && nb.cal[c] && x.parts && typeof x.parts === "object") { var pp = {}; E.cleanUids(Object.keys(x.parts)).forEach(function (u) { if (typeof x.parts[u] === "string") pp[u] = x.parts[u].slice(0, 16); }); nb.cal[c].parts = pp; }
      });
      return nb;
    });
    if (badLinks) notes.push(badLinks + " payment link" + (badLinks === 1 ? " wasn't" : "s weren't") + " safe (must start with https://) and " + (badLinks === 1 ? "was" : "were") + " removed.");
    var payments = o.payments.filter(function (p) {
      if (dropBills.has(p.billId)) { droppedP++; return false; }
      if (!(typeof p.amount === "number" && isFinite(p.amount) && p.amount > 0 && p.amount <= E.MAX_AMOUNT)) { droppedP++; return false; }
      return true;
    }).map(function (p) {
      return { id: p.id, billId: p.billId, due: p.due, amount: E.r2(p.amount), paidDate: p.paidDate, paidTime: p.paidTime,
        paidAtUtc: iso(p.paidAtUtc) || E.localToUtc(p.paidDate, p.paidTime).iso, method: E.METHODS.indexOf(p.method) !== -1 ? p.method : "Other",
        conf: str(p.conf, 60), userFull: p.userFull === true, partOnly: p.partOnly === true, fileIds: fids(p.fileIds), createdAt: iso(p.createdAt) || new Date().toISOString(), updatedAt: iso(p.updatedAt) || undefined };
    });
    if (badDates) notes.push(badDates + " date" + (badDates === 1 ? " was" : "s were") + " outside the years 2000 to 2100 and " + (badDates === 1 ? "was" : "were") + " left out."); /* B1.5 (#12/#15) */
    if (badSegs) notes.push(badSegs + " schedule change" + (badSegs === 1 ? " had a bad date and was" : "s had bad dates and were") + " left out."); /* B1.6 (#6) */
    if (oldKept) notes.push(oldKept + " calendar date" + (oldKept === 1 ? " more than 400 days old was" : "s more than 400 days old were") + " left out.");
    if (capKept) notes.push(capKept + " calendar date" + (capKept === 1 ? " was" : "s were") + " over the limit of 500 per bill and left out.");
    if (payOnlyAmt) notes.push(payOnlyAmt + " changed amount" + (payOnlyAmt === 1 ? " is for a date that has a payment but is no longer on the schedule; it was" : "s are for dates that have a payment but are no longer on the schedule; they were") + " kept."); /* B1.6 (#7) */
    if (badKept) notes.push(badKept + " calendar date" + (badKept === 1 ? " that wasn't a real due date was" : "s that weren't real due dates were") + " removed.");
    if (droppedB) notes.push(droppedB + " bill" + (droppedB === 1 ? " had an amount" : "s had amounts") + " outside $0 to $1,000,000 and " + (droppedB === 1 ? "was" : "were") + " left out.");
    if (droppedP) notes.push(droppedP + " payment" + (droppedP === 1 ? " was" : "s were") + " left out (amount outside $0.01 to $1,000,000, or its bill was left out).");
    var cal = o.settings && typeof o.settings === "object" && ["apple", "google", "both"].indexOf(o.settings.calendar) !== -1 ? o.settings.calendar : null;
    return { bills: bills, payments: payments, files: files, settings: { calendar: cal }, notes: notes };
  };
  /* payments in `incoming` for a bill + due date that already has a DIFFERENT payment in `existing` */
  /* B1.5: Merge was removed (restore = replace only), with possibleDuplicates / offSchedulePayments / nearestDue.
     When a backup replaces this phone, the calendar record of each bill = this phone's record for the same bill id + the
     backup's: every event either side sent (so the next update cancels all of them that are no longer made), SEQUENCE =
     the higher one (the next send is higher than anything sent before), and marked "needs updating". */
  E.restoreCal = function (local, inc) {
    var L = local && local.cal || {}, I = inc && inc.cal || {}, out = {};
    var later = function (a, b) { return !a ? b : !b ? a : a > b ? a : b; };
    var sent = function (x) { return x && typeof x === "object" && x.lastSentAt; };
    if (sent(L.apple) || sent(I.apple)) {
      var la = sent(L.apple) ? L.apple : {}, ia = sent(I.apple) ? I.apple : {};
      var lu = sent(L.apple) ? (arr(la.uids).length ? la.uids : [E.uid(local, 1)]) : [], iu = sent(I.apple) ? (arr(ia.uids).length ? ia.uids : [E.uid(inc, 1)]) : [];
      out.apple = { lastSentAt: later(la.lastSentAt, ia.lastSentAt), sentVersion: "", seq: Math.max(la.seq || 0, ia.seq || 0), uids: E.cleanUids(arr(lu).concat(arr(iu))),
        restored: true }; /* B1.6 (#4): updates from now on also cancel E.predictedUids (later edits on another phone) */
    }
    if (sent(L.google) || sent(I.google)) {
      var parts = {}, add = function (g) { if (!sent(g)) return; var p = g.parts && typeof g.parts === "object" ? Object.keys(g.parts) : arr(g.uids); E.cleanUids(p).forEach(function (u) { parts[u] = ""; }); };
      add(L.google); add(I.google); /* "" = sent for an older version: shown as old events to delete */
      out.google = { lastSentAt: later(sent(L.google) ? L.google.lastSentAt : null, sent(I.google) ? I.google.lastSentAt : null), sentVersion: "", parts: parts, uids: Object.keys(parts) };
    }
    out.restored = true; /* B1.7: even a bill never sent from these two phones may have been sent from another one after the backup */
    return out;
  };
  /* due dates of a new bill that are already past (before today) */
  E.pastDates = function (b, today) { return E.schedule(b, E.addDays(today, -1)); };

  root.FBT = root.FBT || {};
  root.FBT.engine = E;
})(typeof window !== "undefined" ? window : globalThis);
