/* =====================================================================
   Family Bill Tracker — APP (screens, storage, files). Uses FBT.engine.
   Storage: IndexedDB "family-bill-tracker" (stores: bills, payments,
   files, meta). Every user action is written in ONE transaction.
   ===================================================================== */
(function () {
  "use strict";
  var E = window.FBT.engine;
  var VERSION = "1.7.0";
  var DB_NAME = "family-bill-tracker", DB_VER = 1, STORES = ["bills", "payments", "files", "meta"];
  var IMG_MAX = 1600, IMG_INPUT_MAX = 30 * 1024 * 1024, PDF_MAX = 10 * 1024 * 1024, FILE_KEEP_MAX = E.MAX_FILE;

  var S = {
    db: null, storageOk: true, storageMsg: "", readOnly: false, readOnlyMsg: "",
    bills: [], pays: [], files: {}, settings: {},
    tab: "home", calView: "month", calCursor: null, calSel: null, search: "", notified: {}
  };
  window.FBT.app = { state: S, version: VERSION };

  /* ---------------- small helpers ---------------- */
  var $ = function (sel, el) { return (el || document).querySelector(sel); };
  var $$ = function (sel, el) { return Array.prototype.slice.call((el || document).querySelectorAll(sel)); };
  var esc = function (s) { return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var now = function () { var d = new Date(); return { date: E.localDate(d), ms: d.getTime() }; };
  var uid = function (p) { return p + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); };
  var clone = function (o) { return JSON.parse(JSON.stringify(o)); };
  var billById = function (id) { return S.bills.filter(function (b) { return b.id === id; })[0] || null; };
  var activeBills = function () { return S.bills.filter(function (b) { return !b.deletedAt; }); };
  var colorOf = function (b) { var c = E.COLORS.filter(function (x) { return x.id === b.color; })[0]; return c ? c.css : "#2563eb"; };
  var isIOS = function () { var ua = navigator.userAgent || ""; return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1); };
  var isAndroid = function () { return /Android/i.test(navigator.userAgent || ""); };
  var isStandalone = function () { try { return window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true; } catch (e) { return false; } };

  /* ---------------- storage (IndexedDB) ---------------- */
  /* schema migrations: MIGRATIONS[n] turns schema n data into schema n+1 */
  var MIGRATIONS = { 1: function (data) { E.migrate(data, 1); }, 2: function (data) { E.migrate(data, 2); } };
  var TAB_ID = uid("tab_"), BC = null;
  try { BC = new BroadcastChannel("fbt"); } catch (e) { BC = null; }
  function openDb() {
    return new Promise(function (res, rej) {
      var r;
      try { r = indexedDB.open(DB_NAME, DB_VER); } catch (e) { rej(e); return; }
      r.onupgradeneeded = function () {
        var d = r.result;
        STORES.forEach(function (n) { if (!d.objectStoreNames.contains(n)) d.createObjectStore(n, { keyPath: n === "meta" ? "key" : "id" }); });
      };
      r.onsuccess = function () {
        var d = r.result;
        d.onversionchange = function () { /* another window is upgrading the app: let it, and stop writing here */
          try { d.close(); } catch (e) { /* closed */ }
          S.db = null; setReadOnly("This app was updated in another window. Reload this page to keep going.");
        };
        res(d);
      };
      r.onerror = function () { rej(r.error || new Error("open failed")); };
      r.onblocked = function () { rej(new Error("blocked")); };
    });
  }
  function getAll(store) {
    return new Promise(function (res, rej) {
      var t = S.db.transaction(store, "readonly"), q = t.objectStore(store).getAll();
      q.onsuccess = function () { res(q.result || []); }; q.onerror = function () { rej(q.error); };
    });
  }
  function getOne(store, key) {
    return new Promise(function (res, rej) {
      if (!S.db) { rej(new Error("no storage")); return; }
      var t = S.db.transaction(store, "readonly"), q = t.objectStore(store).get(key);
      q.onsuccess = function () { res(q.result || null); }; q.onerror = function () { rej(q.error); };
    });
  }
  /* ops: [{ store, put }] | [{ store, del }] | [{ store, clear: true }] — all in ONE transaction; all or nothing.
     guard (optional): { reads: [{ store, key } | { store, all: true }], test(results) -> error message | null }.
     The reads happen INSIDE the same transaction, before any write; a message aborts the whole transaction. This is
     what stops a second open window from paying twice or overwriting a newer edit (B1.1 #3). */
  function GuardError(msg) { var e = new Error(msg); e.guard = true; return e; }
  /* B1.5 (#11): "1 bill", "2 bills" */
  function plural(n, w, ws) { return n + " " + (n === 1 ? w : ws || w + "s"); }
  function write(ops, guard) {
    return new Promise(function (res, rej) {
      if (S.readOnly) { rej(GuardError(S.readOnlyMsg)); return; }
      if (!S.db || !S.storageOk) { rej(new Error("This browser isn't saving right now.")); return; }
      var names = []; ops.concat(guard ? guard.reads : []).forEach(function (o) { if (names.indexOf(o.store) === -1) names.push(o.store); });
      var t, failed = null;
      try { t = S.db.transaction(names, "readwrite"); } catch (e) { rej(e); return; }
      t.oncomplete = function () { res(); announce(); };
      t.onerror = function () { /* onabort reports it */ };
      t.onabort = function () { rej(failed || t.error || new Error("The save was cancelled.")); };
      var run = function () {
        ops.forEach(function (o) {
          var st = t.objectStore(o.store);
          if (o.clear) st.clear(); else if (o.del !== undefined) st.delete(o.del); else st.put(o.put);
        });
      };
      var fail = function (e) { failed = e; try { t.abort(); } catch (e2) { /* already finished */ } };
      try {
        if (!guard || !guard.reads.length) { run(); return; }
        var results = [], left = guard.reads.length;
        guard.reads.forEach(function (r, i) {
          var st = t.objectStore(r.store), q = r.all ? st.getAll() : st.get(r.key);
          q.onsuccess = function () {
            results[i] = q.result === undefined ? null : q.result;
            if (--left) return;
            var msg = null; try { msg = guard.test(results); } catch (e) { msg = e.message; }
            if (msg) fail(GuardError(msg)); else { try { run(); } catch (e) { fail(e); } }
          };
        });
      } catch (e) { fail(e); }
    });
  }
  function announce() { try { if (BC) BC.postMessage({ from: TAB_ID, type: "changed" }); } catch (e) { /* closed */ } }
  var revOf = function (b) { return b && b.rev >= 1 ? b.rev : 1; };
  function revCheck(cur, base) {
    if (!base) return cur ? "That bill already exists." : null;
    if (!cur) return "This bill was deleted in another window. Reload and try again.";
    if (revOf(cur) !== revOf(base)) return "This bill changed in another window. Reload and try again.";
    return null;
  }
  /* write bills (each [newBill, theBillTheChangeStartedFrom | null]) + extra ops, refusing if any bill changed meanwhile */
  function billWrite(list, extraOps, extra, opt) {
    var reads = [];
    list.forEach(function (x) { x[0].rev = x[1] ? revOf(x[1]) + 1 : 1; reads.push({ store: "bills", key: x[0].id }); });
    var ops = list.map(function (x) { return { store: "bills", put: x[0] }; }).concat(extraOps || []);
    var guard = { reads: reads.concat(extra ? extra.reads : []), test: function (r) {
      for (var i = 0; i < list.length; i++) { var m = revCheck(r[i], list[i][1]); if (m) return m; }
      return extra ? extra.test(r.slice(list.length)) : null;
    } };
    if (opt && opt.quiet) return write(ops, guard).then(function () { return true; }, function (e) { if (!e || !e.guard) return reportSaveError(e).then(function () { return false; }); return e; });
    return safeWrite(ops, guard);
  }
  function setReadOnly(msg) { S.readOnly = true; S.readOnlyMsg = msg; showBanner(); }
  function storageFailed(err) {
    S.storageOk = false; S.storageMsg = String(err && err.message || err || "");
    showBanner();
  }
  function showBanner() {
    var b = $("#banner");
    if (S.readOnly) { b.hidden = false; b.textContent = S.readOnlyMsg; return; }
    if (!S.storageOk) {
      b.hidden = false;
      b.innerHTML = "This browser isn't saving. Add this app to your Home Screen, or turn off private browsing, then open it again. Anything you type now may be lost.";
    } else b.hidden = true;
  }
  async function saveSettings(patch) {
    var next = Object.assign({}, S.settings, patch);
    await write([{ store: "meta", put: Object.assign({ key: "settings" }, next) }]);
    S.settings = next;
  }
  async function askPersist() {
    if (S.settings.persistAsked) return;
    try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* not supported */ }
    try { await saveSettings({ persistAsked: true }); } catch (e) { /* banner already shown by caller */ }
  }
  async function loadAll() {
    try {
      if (S.db) { try { S.db.close(); } catch (e0) { /* closed */ } }
      S.db = await openDb();
      await write([{ store: "meta", put: { key: "probe", at: new Date().toISOString() } }]);
    } catch (e) { storageFailed(e); S.settings = { createdAt: new Date().toISOString() }; return; }
    try {
      var meta = await getAll("meta"), bills = await getAll("bills"), pays = await getAll("payments");
      var fileMeta = await readFileMeta();
      var set = meta.filter(function (m) { return m.key === "settings"; })[0] || null;
      var sch = meta.filter(function (m) { return m.key === "schema"; })[0];
      var from = sch ? sch.v : E.SCHEMA;
      S.storedSchema = from;
      if (from > E.SCHEMA) { /* saved by a newer version: show it, change nothing */
        S.bills = bills; S.pays = pays; S.files = fileMeta; S.settings = set ? Object.assign({}, set) : {};
        setReadOnly("Your bills were saved by a newer version of this app. Reload the page while online to update it. Nothing will be changed until then.");
        return;
      }
      var data = { bills: bills, payments: pays };
      for (var v = from; v < E.SCHEMA; v++) if (MIGRATIONS[v]) MIGRATIONS[v](data);
      S.bills = data.bills; S.pays = data.payments; S.files = fileMeta;
      S.settings = set ? (function () { var x = Object.assign({}, set); delete x.key; return x; })() : { createdAt: new Date().toISOString() };
      if (!set || !sch || from !== E.SCHEMA) {
        var ops = [{ store: "meta", put: { key: "schema", v: E.SCHEMA } }, { store: "meta", put: Object.assign({ key: "settings" }, S.settings) }];
        if (from !== E.SCHEMA) { data.bills.forEach(function (b) { ops.push({ store: "bills", put: b }); }); data.payments.forEach(function (p) { ops.push({ store: "payments", put: p }); }); }
        await write(ops);
      }
    } catch (e) { storageFailed(e); }
  }

  function readFileMeta() {
    return new Promise(function (res, rej) {
      var out = {}, t = S.db.transaction("files", "readonly"), c = t.objectStore("files").openCursor();
      c.onsuccess = function () { var cur = c.result; if (cur) { var v = cur.value; out[v.id] = { id: v.id, name: v.name, type: v.type, size: v.size, createdAt: v.createdAt }; cur.continue(); } else res(out); };
      c.onerror = function () { rej(c.error); };
    });
  }
  /* B1.1 (#3): re-read everything from storage (another window saved, or the app came back to the front) */
  var reloading = null;
  function reloadState() {
    if (!S.db || reloading) return reloading;
    reloading = (async function () {
      try {
        var bills = await getAll("bills"), pays = await getAll("payments"), meta = await getAll("meta"), fm = await readFileMeta();
        var sch = meta.filter(function (m) { return m.key === "schema"; })[0];
        if (sch && sch.v > E.SCHEMA) setReadOnly("Your bills were saved by a newer version of this app. Reload the page while online to update it. Nothing will be changed until then.");
        var set = meta.filter(function (m) { return m.key === "settings"; })[0];
        S.bills = bills; S.pays = pays; S.files = fm;
        if (set) { var x = Object.assign({}, set); delete x.key; S.settings = x; }
      } catch (e) { /* keep what we have */ }
      reloading = null;
      /* B1.2 (N13): refresh the data underneath; keep every open sheet where it is, keep the scroll */
      var y = window.scrollY;
      render(); window.scrollTo(0, y);
      stack.forEach(function (sh) {
        if (sh.billId) { redrawBillSheet(sh); return; }
        if (sh.preview) try { sh.preview(); } catch (e) { /* keep the form */ }
        var changed = false;
        if (sh.formBillId) { var fb = billById(sh.formBillId); changed = !fb || revOf(fb) !== sh.formRev; }
        if (sh.payBillId) changed = JSON.stringify(E.paysFor(S.pays, sh.payBillId, sh.payDue)) !== sh.paySig;
        if (changed && !sh.el.querySelector("[data-note=other]")) {
          var note = document.createElement("p"); note.className = "card soft small"; note.setAttribute("data-note", "other"); note.setAttribute("role", "status");
          note.textContent = sh.formBillId ? "Updated in another window. Your typing is kept; when you save you can reload the bill and keep your changes." : "Payments for this bill were updated in another window. Check before saving.";
          sh.body.insertBefore(note, sh.body.firstChild);
        }
      });
    })();
    return reloading;
  }

  /* ---------------- files (attachments) ---------------- */
  /* first bytes of a blob -> allowed MIME type (sniffed) or null (B1.1 #2) */
  async function sniffBlob(blob) {
    try { var buf = await blob.slice(0, 16).arrayBuffer(); return E.sniffType(new Uint8Array(buf)); } catch (e) { return null; }
  }
  /* a stored attachment as a blob whose type comes from its own bytes; null if it isn't a photo or PDF */
  async function safeBlob(rec) {
    if (!rec || !(rec.blob instanceof Blob)) return null;
    var t = await sniffBlob(rec.blob); if (!t) return null;
    return { blob: new Blob([rec.blob], { type: t }), type: t };
  }
  var safeName = function (n) { return String(n || "attachment").replace(/[\u0000-\u001f<>"'`\\/:*?|]/g, "_").slice(0, 120) || "attachment"; };
  function blobFromCanvas(c, type, q) { return new Promise(function (res) { c.toBlob(function (b) { res(b); }, type, q); }); }
  function loadImage(file) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () { res({ img: img, url: url }); };
      img.onerror = function () { URL.revokeObjectURL(url); rej(new Error("decode")); };
      img.src = url;
    });
  }
  /* -> [{ id, blob, name, type, size, createdAt }] ready to store (downscaled photo; original only if asked).
     The type is sniffed from the file's own bytes; only photos (JPEG, PNG, GIF, WebP, HEIC/HEIF) and PDFs are kept. */
  async function prepareFiles(fileList, keepOriginal) {
    var out = [], list = Array.prototype.slice.call(fileList || []);
    for (var i = 0; i < list.length; i++) {
      var f = list[i], kind = await sniffBlob(f), name = kind ? E.fixName(f.name, kind) : safeName(f.name); /* N14: extension follows the real type */
      if (!kind) throw new Error("“" + name + "” isn't a photo or PDF. Only photos and PDF files can be attached.");
      var mk = function (blob, nm, type, extra) { return Object.assign({ id: uid("f_"), blob: blob, name: nm, type: type, size: blob.size, createdAt: new Date().toISOString() }, extra || {}); };
      if (kind === "application/pdf") {
        if (f.size > PDF_MAX) throw new Error("“" + name + "” is too big (over 10 MB). Try a smaller PDF or a photo of the page.");
        out.push(mk(new Blob([f], { type: kind }), name, kind)); continue;
      }
      if (f.size > IMG_INPUT_MAX) throw new Error("“" + name + "” is too big (over 30 MB).");
      var small = null, sc = 1;
      try {
        var li = await loadImage(new Blob([f], { type: kind })), w = li.img.naturalWidth, h = li.img.naturalHeight; sc = Math.min(1, IMG_MAX / Math.max(w, h));
        var c = document.createElement("canvas"); c.width = Math.max(1, Math.round(w * sc)); c.height = Math.max(1, Math.round(h * sc));
        var ctx = c.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(li.img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(li.url);
        small = await blobFromCanvas(c, "image/jpeg", 0.85);
      } catch (e) { small = null; }
      if (small && (small.size < f.size || sc < 1)) {
        out.push(mk(small, name.replace(/\.[^.]+$/, "") + ".jpg", "image/jpeg"));
        if (keepOriginal) {
          if (f.size > FILE_KEEP_MAX) throw new Error("The full-size original of “" + name + "” is over 15 MB, so it can't be kept. Untick \"keep the full-size original\".");
          out.push(mk(new Blob([f], { type: kind }), name, kind, { original: true }));
        }
      } else {
        if (f.size > FILE_KEEP_MAX) throw new Error("“" + name + "” could not be made smaller and is over 15 MB.");
        out.push(mk(new Blob([f], { type: kind }), name, kind));
      }
    }
    return out;
  }
  /* Opens an attachment: photos inside the app, PDFs as application/pdf only. Anything else is never opened. */
  async function openFile(id) {
    var rec; try { rec = await getOne("files", id); } catch (e) { rec = null; }
    if (!rec || !rec.blob) { toast("That attachment could not be found."); return; }
    var sb = await safeBlob(rec);
    if (!sb) { toast("This attachment isn't a photo or PDF, so it can't be opened."); return; }
    var name = safeName(rec.name), url = URL.createObjectURL(sb.blob);
    if (sb.type !== "application/pdf") {
      var sh = sheet("Attachment", '<div class="viewer"><img alt="' + esc(name) + '" src="' + url + '"></div><p class="muted small">' + esc(name) + " · " + Math.round(sb.blob.size / 1024) + " KB" +
        (E.SHOWABLE_IMAGES.indexOf(sb.type) === -1 ? " · If the picture doesn't show, save a copy and open it in Photos." : "") + '</p>' +
        '<div class="actions"><a class="btn" download="' + esc(name) + '" href="' + url + '">Save a copy</a></div>');
      sh.onClose = function () { URL.revokeObjectURL(url); };
    } else {
      var w = null; try { w = window.open(url, "_blank", "noopener"); } catch (e) { w = null; }
      var sh2 = sheet("Attachment", '<p>' + esc(name) + '</p><p class="muted small">If it did not open, use the button.</p><div class="actions"><a class="btn primary" target="_blank" rel="noopener" href="' + url + '">Open PDF</a><a class="btn" download="' + esc(name) + '" href="' + url + '">Download</a></div>');
      sh2.onClose = function () { setTimeout(function () { URL.revokeObjectURL(url); }, 60000); };
    }
  }
  function thumbsHtml(ids, ownerKind, ownerId, canDelete) {
    ids = (ids || []).filter(function (id) { return S.files[id]; });
    if (!ids.length) return '<p class="muted small">No attachments.</p>';
    return '<div class="thumbs">' + ids.map(function (id) {
      var f = S.files[id];
      return '<span class="row" style="gap:4px"><button type="button" class="thumb" data-act="view-file" data-id="' + esc(id) + '" aria-label="View ' + esc(f.name) + '" data-thumb="' + esc(id) + '">' + (/^image\//.test(f.type) ? "" : "PDF") + '</button>' +
        (canDelete ? '<button type="button" class="link small-link" data-act="del-file" data-id="' + esc(id) + '" data-kind="' + ownerKind + '" data-owner="' + esc(ownerId) + '" aria-label="Remove ' + esc(f.name) + '">Remove</button>' : "") + '</span>';
    }).join("") + "</div>";
  }
  async function fillThumbs(root) {
    var els = $$("[data-thumb]", root);
    for (var i = 0; i < els.length; i++) {
      var el = els[i], f = S.files[el.getAttribute("data-thumb")];
      if (!f || !/^image\//.test(f.type)) continue;
      try { var sb = await safeBlob(await getOne("files", f.id)); if (sb && E.SHOWABLE_IMAGES.indexOf(sb.type) !== -1) { var u = URL.createObjectURL(sb.blob); el.innerHTML = '<img alt="" src="' + u + '">'; } } catch (e) { /* leave placeholder */ }
    }
  }

  /* ---------------- downloads ---------------- */
  function saveFile(name, type, data) {
    var blob = data instanceof Blob ? data : new Blob([data], { type: type });
    var url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = name; a.rel = "noopener"; a.style.display = "none";
    document.body.appendChild(a); a.click();
    setTimeout(function () { a.remove(); URL.revokeObjectURL(url); }, 30000);
    /* iPhone: a Home Screen app can't always download; offer the Share sheet too */
    if (isIOS() && navigator.canShare) {
      try {
        var file = new File([blob], name, { type: type });
        if (navigator.canShare({ files: [file] })) {
          var sh = sheet("Saved", '<p>If nothing opened, tap <b>Share</b> and pick where it should go (for a calendar file, pick <b>Calendar</b>; for a backup, pick <b>Save to Files</b>).</p><div class="actions"><button class="primary" data-act="share-file">Share…</button><button data-act="close">Done</button></div>');
          sh.el.querySelector('[data-act="share-file"]').onclick = function (ev) { ev.stopPropagation(); navigator.share({ files: [file], title: name }).catch(function () {}); };
        }
      } catch (e) { /* share not available */ }
    }
  }
  var stamp = function () { return E.localDate(new Date()); };
  var slug = function (s) { return String(s || "bill").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "bill"; };

  /* ---------------- sheets, dialogs, toast ---------------- */
  var stack = [];
  var FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  function sheet(title, html, opts) {
    opts = opts || {};
    var wrap = document.createElement("div");
    wrap.className = "sheet-wrap";
    wrap.innerHTML = '<div class="sheet' + (opts.full ? " full" : "") + '" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><div class="sheet-head"><h2>' + esc(title) + "</h2>" +
      (opts.noClose ? "" : '<button type="button" data-act="close" aria-label="Close">✕</button>') + '</div><div class="sheet-body">' + html + "</div></div>";
    var opener = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    document.body.appendChild(wrap);
    var api = { el: wrap, body: wrap.querySelector(".sheet-body"), onClose: null, dirty: false, noClose: !!opts.noClose, opener: opener, close: function () { closeSheet(api, true); } };
    wrap.addEventListener("click", function (e) { if (e.target === wrap && !opts.noClose) requestClose(api); });
    /* keep keyboard focus inside the top sheet (B1.1 #17) */
    wrap.addEventListener("keydown", function (e) {
      if (e.key !== "Tab" || topSheet() !== api) return;
      var f = $$(FOCUSABLE, wrap).filter(function (x) { return x.offsetParent !== null || x === document.activeElement; });
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    stack.push(api);
    document.body.style.overflow = "hidden";
    /* move focus into the sheet right away, so a fast Tab can never land on the page behind it */
    var f0 = wrap.querySelector("[autofocus]") || wrap.querySelector(".sheet-head button") || wrap.querySelector("button");
    if (f0) try { f0.focus({ preventScroll: true }); } catch (e) { /* ok */ }
    fillThumbs(wrap);
    return api;
  }
  /* close because the person asked (✕, Escape, backdrop, Cancel): a form with unsaved changes asks first (#18) */
  async function requestClose(api) {
    if (!api || api.noClose) return;
    if (api.dirty) {
      var a = await ask("Discard changes?", "<p>You have changes that aren't saved yet.</p>", [{ label: "Discard changes", value: 1, kind: "danger" }, { label: "Keep editing", value: 0, kind: "primary" }]);
      if (!a) return;
    }
    closeSheet(api, true);
  }
  function closeSheet(api) {
    var i = stack.indexOf(api); if (i === -1) return;
    stack.splice(i, 1); api.el.remove();
    if (api.onClose) try { api.onClose(); } catch (e) { /* ignore */ }
    if (!stack.length) document.body.style.overflow = "";
    var back = api.opener && document.body.contains(api.opener) ? api.opener : (stack.length ? stack[stack.length - 1].el.querySelector(FOCUSABLE) : null);
    if (back) try { back.focus({ preventScroll: true }); } catch (e) { /* ok */ }
  }
  function topSheet() { return stack[stack.length - 1] || null; }
  function closeAll() { while (stack.length) closeSheet(stack[stack.length - 1]); }
  /* in-app question; buttons: [{ label, value, kind }] -> Promise(value | null) */
  function ask(title, msgHtml, buttons) {
    return new Promise(function (res) {
      var done = false;
      var sh = sheet(title, '<div class="stack">' + msgHtml + '</div><div class="actions col">' + buttons.map(function (b, i) {
        return '<button type="button" class="block ' + (b.kind || "") + '" data-ask="' + i + '">' + esc(b.label) + "</button>";
      }).join("") + "</div>");
      sh.onClose = function () { if (!done) { done = true; res(null); } };
      $$("[data-ask]", sh.el).forEach(function (btn) {
        btn.addEventListener("click", function (e) { e.stopPropagation(); done = true; var v = buttons[+btn.getAttribute("data-ask")].value; closeSheet(sh); res(v); });
      });
    });
  }
  var toastTimer = null;
  function toast(msg, ms) {
    var t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, ms || 4500);
  }
  async function safeWrite(ops, guard) {
    try { await write(ops, guard); return true; }
    catch (e) {
      if (e && e.guard) {
        await ask("Not saved", "<p>" + esc(e.message) + "</p><p class=\"small muted\">Nothing was changed.</p>", [{ label: "Reload", value: 1, kind: "primary" }]);
        await reloadState(); return false;
      }
      await reportSaveError(e); return false;
    }
  }
  async function reportSaveError(e) {
    {
      console.warn("[FBT] save failed", e);
      if (!S.db) storageFailed(e);
      await ask("Not saved", "<p>That change could not be saved on this phone, so nothing was changed.</p><p class=\"muted small\">" + esc(e && e.message || e) + "</p><p>If this keeps happening, add the app to your Home Screen or turn off private browsing.</p>", [{ label: "OK", value: 1, kind: "primary" }]);
    }
  }

  /* ---------------- status helpers ---------------- */
  function chipFor(st) {
    var k = st.code === "overdue" ? "bad" : st.code === "paid" ? "ok" : (st.code === "grace" || st.code === "today" || st.code === "soon" || st.code === "autopay") ? "warn" : "";
    return '<span class="chip ' + k + '">' + esc(st.label) + (st.partial ? " · part paid" : "") + (st.snoozed ? " · snoozed" : "") + "</span>";
  }
  function amountLine(b, due) {
    var pi = E.paidInfo(b, due, S.pays);
    if (pi.estimate) return pi.expected > 0 ? "about " + E.money(pi.expected) : "amount varies";
    return E.money(pi.expected);
  }
  function calTargets() { var c = S.settings.calendar; return c === "both" ? ["apple", "google"] : c === "apple" || c === "google" ? [c] : []; }
  /* B1.3 (R7): Google is recorded per event button: parts = { uid: calendar version when that button was tapped } */
  function gParts(b) {
    var g = b.cal && b.cal.google; if (!g) return {};
    if (g.parts && typeof g.parts === "object") return g.parts;
    var o = {}; (g.uids || []).forEach(function (u) { o[u] = g.sentVersion; }); return o; /* older record */
  }
  function gState(b) {
    var v = E.calVersion(b, S.pays), us = E.uidsOf(b, S.pays, now().date), parts = gParts(b), done = us.filter(function (u) { return parts[u] === v; }).length;
    var stale = Object.keys(parts).filter(function (u) { return parts[u] !== v; });
    return { total: us.length, done: done, complete: done === us.length, stale: stale, any: Object.keys(parts).length > 0 };
  }
  function calNeeds(b) {
    var v = E.calVersion(b, S.pays);
    return calTargets().filter(function (c) {
      var x = b.cal && b.cal[c]; if (!x || !x.lastSentAt) return false;
      if (c === "google") { var gs = gState(b); return gs.stale.length > 0 && !gs.complete; }
      if (x.sentVersion !== v) return true;
      /* B1.7 (#3): a future date of the series was paid or skipped (or un-paid / un-skipped) since the last send */
      var t = now().date, sent = (x.ex || []).filter(function (d) { return d >= t; }).join(), want = E.exDates(b, S.pays, t).join();
      return sent !== want;
    });
  }
  function calSentAny(b) { return ["apple", "google"].filter(function (c) { return b.cal && b.cal[c] && b.cal[c].lastSentAt; }); }
  /* B1.1 (#10): one check-up and one next-due map per render, shared by every view */
  var SNAP = null;
  function snap() {
    if (SNAP) return SNAP;
    var n = now(), next = new Map();
    S.bills.forEach(function (b) { if (!b.deletedAt) next.set(b.id, E.nextDue(b, S.pays)); });
    SNAP = { n: n, c: E.checkup(S.bills, S.pays, n), next: next };
    return SNAP;
  }
  function attentionCount() { return snap().c.attention.length; }
  function statusSig(c) { c = c || E.checkup(S.bills, S.pays, now()); return now().date + "|" + c.attention.map(function (i) { return i.bill.id + i.due + i.st.code; }).join(",") + "|" + c.week.length + "|" + c.overdue.length; }

  /* ---------------- rendering ---------------- */
  function render() {
    SNAP = null;
    showBanner();
    var n = attentionCount(), bd = $("#homeBadge");
    bd.textContent = n; bd.hidden = !n;
    try { if (navigator.setAppBadge) { if (n) navigator.setAppBadge(n).catch(function () {}); else navigator.clearAppBadge().catch(function () {}); } } catch (e) { /* ok */ }
    $$(".tabs button").forEach(function (b) { if (b.getAttribute("data-tab") === S.tab) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); });
    var v = $("#view");
    var html = S.tab === "bills" ? viewBills() : S.tab === "calendar" ? viewCalendar() : S.tab === "more" ? viewMore() : viewHome();
    v.innerHTML = html;
    $("#title").textContent = S.tab === "bills" ? "My bills" : S.tab === "calendar" ? "Calendar" : S.tab === "more" ? "Settings & help" : "Family Bill Tracker";
    if (S.tab === "bills") {
      renderBillList(); var si = $("#search"), tmr = null;
      if (si) si.addEventListener("input", function () { clearTimeout(tmr); tmr = setTimeout(function () { S.search = si.value; renderBillList(); }, 150); });
    }
    lastSig = statusSig(snap().c);
    checkNotify();
  }
  function itemRow(i, opts) {
    opts = opts || {};
    var b = i.bill, st = i.st;
    var btn = st.code === "autopay" ? '<button class="primary" data-act="pay" data-id="' + esc(b.id) + '" data-due="' + i.due + '">Confirm</button>' :
      '<button data-act="pay" data-id="' + esc(b.id) + '" data-due="' + i.due + '">Mark paid</button>'; /* B1.5 (#11) */
    return '<div class="item"><span class="dot" style="background:' + colorOf(b) + '"></span><div class="main"><button class="namebtn" data-act="open-bill" data-id="' + esc(b.id) + '">' + esc(b.name) + "</button>" +
      '<div class="small muted">' + esc(E.niceDate(i.due)) + " · " + esc(amountLine(b, i.due)) + "</div>" + chipFor(st) +
      (st.code === "autopay" ? '<div class="small">Will be paid automatically — confirm when it posts.</div>' : "") +
      '</div><div class="side stack">' + btn + (opts.snooze && st.attention ? '<button class="link" data-act="snooze" data-id="' + esc(b.id) + '" data-due="' + i.due + '">Snooze</button>' : "") + "</div></div>";
  }
  function viewHome() {
    var sn = snap(), c = sn.c, h = "";
    if (!activeBills().length) {
      return '<div class="card soft"><h2>Welcome!</h2><p>Add the bills you pay. The app shows what is due soon and can put reminders in your phone\'s calendar.</p><button id="fab" class="primary block" data-act="add-bill">Add my first bill</button></div>' +
        (S.bills.length ? '<p class="muted small center">You have past bills on the Bills tab.</p>' : "") + backupCard();
    }
    h += '<button id="fab" class="primary block" style="margin-bottom:12px" data-act="add-bill">+ Add a bill</button>';
    h += '<div class="card"><h2>Check-up</h2><div class="stats">' +
      '<button class="stat ' + (c.overdue.length ? "bad" : "") + '" data-act="list" data-which="overdue"><b id="stOverdue">' + c.overdue.length + "</b>Overdue</button>" +
      '<button class="stat ' + (c.week.length ? "warn" : "") + '" data-act="list" data-which="week"><b id="stWeek">' + c.week.length + "</b>Due in next 7 days</button>" +
      '<button class="stat wide ' + (c.attention.length ? "warn" : "") + '" data-act="list" data-which="attention"><b id="stAttn">' + c.attention.length + "</b>Need attention</button>" +
      '<div class="stat wide"><span class="small muted">This month\'s bills</span><b id="stMonth">' + E.money(c.monthPaid) + ' <span class="small muted" style="font-size:16px;font-weight:500">paid toward ' + E.money(c.monthDue) + " due this month</span></b></div>" +
      "</div></div>";
    h += backupCard();
    var shown = {}; c.overdue.concat(c.week).forEach(function (i) { shown[i.bill.id + "|" + i.due] = 1; });
    var other = c.attention.filter(function (i) { return !shown[i.bill.id + "|" + i.due]; });
    if (!c.attention.length) h += '<div class="card"><p class="muted" style="margin:0">Nothing needs you right now.</p></div>';
    else if (other.length) h += '<div class="card"><h2>Also needs attention</h2>' + other.map(function (i) { return itemRow(i, { snooze: true }); }).join("") + "</div>";
    if (c.overdue.length) h += '<div class="card"><h2>Overdue</h2>' + c.overdue.map(function (i) { return itemRow(i, { snooze: true }); }).join("") + "</div>";
    h += '<div class="card"><h2>Due in the next 7 days</h2>' + (c.week.length ? c.week.map(function (i) { return itemRow(i, { snooze: true }); }).join("") : '<p class="muted">Nothing due in the next 7 days.</p>') + "</div>";
    return h;
  }
  function backupCard() {
    if (!S.bills.length) return "";
    var last = S.settings.lastBackupAt ? Date.parse(S.settings.lastBackupAt) : 0, since = Math.max(last, Date.parse(S.settings.createdAt || 0) || 0);
    if (Date.now() - since < 30 * 86400000) return "";
    return '<div class="card soft" id="backupNudge"><h3>Time for a backup?</h3><p class="small">' + (last ? "Your last backup was " + esc(E.niceDate(E.localDate(new Date(last)))) + "." : "You haven't saved a backup yet.") +
      " Bills are kept only on this phone. A backup file keeps them safe if the phone is lost or its browser data is cleared.</p><button class=\"primary\" data-act=\"export\">Save a backup</button></div>";
  }
  function showList(which) {
    var c = snap().c, list = which === "overdue" ? c.overdue : which === "week" ? c.week : c.attention;
    var t = which === "overdue" ? "Overdue" : which === "week" ? "Due in the next 7 days" : "Needs attention";
    sheet(t, list.length ? '<div class="card">' + list.map(function (i) { return itemRow(i, { snooze: true }); }).join("") + "</div>" : '<p class="muted">Nothing here right now.</p>');
  }
  function billCard(b) {
    var sn = snap(), nd = sn.next.has(b.id) ? sn.next.get(b.id) : E.nextDue(b, S.pays), st = nd ? E.status(b, nd, S.pays, sn.n) : null, needs = calNeeds(b);
    return '<button class="tapcard" data-act="open-bill" data-id="' + esc(b.id) + '"><div class="row"><span class="dot" style="width:14px;height:14px;border-radius:50%;flex:none;background:' + colorOf(b) + '"></span>' +
      '<b class="grow" style="overflow-wrap:anywhere">' + esc(b.name) + '</b><span>' + esc(nd ? amountLine(b, nd) : "") + "</span></div>" +
      '<div class="small muted">' + (nd ? "Next due " + esc(E.niceDate(nd)) : "No more due dates") + " · " + esc(E.repeatLabel(b)) + (b.autopay ? " · Autopay" : "") + "</div>" +
      '<div class="row" style="margin-top:4px">' + (st ? chipFor(st) : '<span class="chip ok">All done</span>') + (needs.length ? ' <span class="chip cal">Calendar needs updating</span>' : "") + "</div></button>";
  }
  function viewBills() {
    var h = '<label for="search" class="sr">Search bills</label><input id="search" type="search" placeholder="Search bills" value="' + esc(S.search) + '" autocomplete="off">';
    h += '<div class="actions" style="margin:10px 0"><button id="fab" class="primary" data-act="add-bill">+ Add a bill</button><button data-act="cal-all">Add all bills to my calendar</button></div>';
    h += '<div id="billList"></div>';
    return h + '<div id="pastList"></div>';
  }
  function renderBillList() {
    var q = S.search.trim().toLowerCase(), el = $("#billList"), pe = $("#pastList"); if (!el) return;
    var match = function (b) { return !q || (b.name + " " + (b.note || "")).toLowerCase().indexOf(q) !== -1; };
    var nx = snap().next, act = activeBills().filter(match).sort(function (a, b) { var x = nx.get(a.id) || "9999", y = nx.get(b.id) || "9999"; return x < y ? -1 : x > y ? 1 : a.name.localeCompare(b.name); });
    el.innerHTML = act.length ? act.map(billCard).join("") : '<p class="muted">' + (q ? "No bills match “" + esc(S.search) + "”." : "No bills yet. Tap “Add a bill”.") + "</p>";
    var past = S.bills.filter(function (b) { return b.deletedAt && match(b) && E.paysFor(S.pays, b.id).length; }); /* #19: only bills with history */
    pe.innerHTML = past.length ? '<details class="card"><summary>Past bills (' + past.length + ")</summary>" + past.map(function (b) {
      var n = E.paysFor(S.pays, b.id).length;
      return '<div class="item"><div class="main"><b>' + esc(b.name) + '</b><div class="small muted">Deleted ' + esc(E.niceDate(b.deletedAt.slice(0, 10))) + " · " + n + " payment" + (n === 1 ? "" : "s") + ' kept</div></div><div class="side"><button data-act="open-bill" data-id="' + esc(b.id) + '">View</button></div></div>';
    }).join("") + "</details>" : "";
  }
  /* ---- calendar tab ---- */
  function occInRange(from, to) {
    var n = now(), out = [];
    S.bills.forEach(function (b) {
      if (b.deletedAt) return;
      E.occurrences(b, from, to, S.pays).forEach(function (d) { out.push({ bill: b, due: d, st: E.status(b, d, S.pays, n) }); });
    });
    return out.sort(function (a, b) { return a.due < b.due ? -1 : a.due > b.due ? 1 : a.bill.name.localeCompare(b.bill.name); });
  }
  function viewCalendar() {
    var today = now().date; if (!S.calCursor) S.calCursor = today; if (!S.calSel) S.calSel = today;
    var cur = S.calCursor, h = '<div class="seg" role="group" aria-label="Calendar view">' + ["month", "week", "list"].map(function (v) {
      return '<button data-act="cal-view" data-v="' + v + '" aria-pressed="' + (S.calView === v) + '">' + v.charAt(0).toUpperCase() + v.slice(1) + "</button>";
    }).join("") + "</div>";
    var M = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    if (S.calView === "month") {
      var y = +cur.slice(0, 4), m = +cur.slice(5, 7), first = y + "-" + E.pad(m) + "-01", last = y + "-" + E.pad(m) + "-" + E.pad(E.lastDay(y, m));
      var gs = E.addDays(first, -E.dow(first)), ge = E.addDays(last, 6 - E.dow(last)), occ = occInRange(gs, ge), by = {};
      occ.forEach(function (o) { (by[o.due] = by[o.due] || []).push(o); });
      h += '<div class="row" style="margin:10px 0"><button class="cal-nav" data-act="cal-move" data-d="-1" aria-label="Previous month">‹</button><h2 class="grow center" style="margin:0">' + M[m - 1] + " " + y + '</h2><button class="cal-nav" data-act="cal-move" data-d="1" aria-label="Next month">›</button></div>';
      h += '<div class="cal-grid">' + ["S", "M", "T", "W", "T", "F", "S"].map(function (d) { return '<div class="dow">' + d + "</div>"; }).join("");
      for (var d = gs; d <= ge; d = E.addDays(d, 1)) {
        var list = by[d] || [];
        h += '<button class="cal-day' + (d.slice(0, 7) !== cur.slice(0, 7) ? " other" : "") + (d === today ? " today" : "") + (d === S.calSel ? " sel" : "") + '" data-act="cal-day" data-d="' + d + '" aria-label="' + esc(E.niceDate(d)) + (list.length ? ", " + list.length + " bill" + (list.length === 1 ? "" : "s") : "") + '">' + E.dayOf(d) +
          '<span class="dots">' + list.slice(0, 4).map(function (o) { return '<i style="background:' + (o.st.code === "paid" ? "var(--ok)" : o.st.code === "overdue" ? "var(--bad)" : colorOf(o.bill)) + '"></i>'; }).join("") + "</span></button>";
      }
      h += "</div>";
      var sel = (by[S.calSel] || []);
      h += '<div class="card" style="margin-top:12px"><h3>' + esc(E.niceDate(S.calSel)) + "</h3>" + (sel.length ? sel.map(function (o) { return calRow(o); }).join("") : '<p class="muted">No bills due this day.</p>') + "</div>";
    } else if (S.calView === "week") {
      var ws = E.addDays(cur, -E.dow(cur)), we = E.addDays(ws, 6), occ2 = occInRange(ws, we);
      h += '<div class="row" style="margin:10px 0"><button class="cal-nav" data-act="cal-move" data-d="-1" aria-label="Previous week">‹</button><h2 class="grow center" style="margin:0;font-size:17px">' + esc(E.shortDate(ws)) + " – " + esc(E.shortDate(we)) + '</h2><button class="cal-nav" data-act="cal-move" data-d="1" aria-label="Next week">›</button></div>';
      for (var dd = ws; dd <= we; dd = E.addDays(dd, 1)) {
        var l2 = occ2.filter(function (o) { return o.due === dd; });
        h += '<div class="card"><h3' + (dd === today ? ' style="color:var(--brand)"' : "") + ">" + esc(E.niceDate(dd)) + (dd === today ? " (today)" : "") + "</h3>" + (l2.length ? l2.map(calRow).join("") : '<p class="muted small">Nothing due.</p>') + "</div>";
      }
    } else {
      var from = E.addDays(today, -31), to = E.addDays(today, 60), occ3 = occInRange(from, to).filter(function (o) { return o.due >= today || (o.st.code !== "paid" && o.st.code !== "skipped"); });
      h += '<p class="muted small" style="margin-top:10px">Unpaid bills from the past month and everything due in the next 60 days.</p>';
      var lastD = null, body = "";
      occ3.forEach(function (o) { if (o.due !== lastD) { if (lastD) body += "</div>"; body += '<div class="card"><h3>' + esc(E.niceDate(o.due)) + "</h3>"; lastD = o.due; } body += calRow(o); });
      if (lastD) body += "</div>";
      h += body || '<p class="muted">Nothing due in the next 60 days.</p>';
    }
    return h;
  }
  function calRow(o) {
    var b = o.bill, st = o.st, done = st.code === "paid" || st.code === "skipped";
    return '<div class="item"><span class="dot" style="background:' + colorOf(b) + '"></span><div class="main"><button class="namebtn" data-act="open-bill" data-id="' + esc(b.id) + '">' + esc(b.name) + '</button><div class="small muted">' + esc(amountLine(b, o.due)) + "</div>" + chipFor(st) + "</div>" +
      (done ? "" : '<div class="side"><button ' + (st.code === "autopay" ? 'class="primary" ' : "") + 'data-act="pay" data-id="' + esc(b.id) + '" data-due="' + o.due + '">' + (st.code === "autopay" ? "Confirm" : "Mark paid") + "</button></div>") + "</div>";
  }
  /* B1.6 (#3): bills that were in the calendar but are not in a restored backup — kept here until the person taps Done */
  function orphanCalHtml() {
    var o = S.settings.orphanCal; if (!o || !o.length) return "";
    var ap = o.filter(function (x) { return x.apple && x.apple.length; }), gg = o.filter(function (x) { return x.google; });
    return '<div class="card soft" id="orphanCal"><h3>Old reminders from before the restore</h3>' +
      (ap.length ? '<p class="small">' + esc(plural(ap.length, "bill")) + " that " + (ap.length === 1 ? "isn't" : "aren't") + ' in the backup may still be in your iPhone calendar.</p><button class="primary block" data-act="orphan-apple">Remove ' + esc(plural(ap.length, "bill")) + " that " + (ap.length === 1 ? "isn't" : "aren't") + " in this backup from your iPhone calendar</button>" : "") +
      (gg.length ? '<p class="small">Delete these events in Google Calendar: ' + gg.map(function (x) { return "“" + esc(E.eventTitle({ name: x.name })) + "”"; }).join(", ") + ".</p>" : "") +
      '<div class="actions"><button data-act="orphan-done">Done</button></div></div>';
  }
  function orphanAppleFile() {
    var o = (S.settings.orphanCal || []).filter(function (x) { return x.apple && x.apple.length; });
    var r = E.cancelIcs(o.map(function (x) { return { name: x.name, uids: x.apple, seq: x.seq }; }), Date.now());
    saveFile("remove-old-bills.ics", "text/calendar", r.text); toast("Calendar file ready (" + plural(r.events, "event") + " to remove).", 6000);
  }
  /* ---- settings / help ---- */
  function viewMore() {
    var c = S.settings.calendar, h = "";
    h += '<div class="card"><h2>My calendar</h2><p class="small muted">Where should “Add to my calendar” put your bill reminders?</p><div class="choice">' +
      [["apple", "Apple / iPhone (iCloud)"], ["google", "Google"], ["both", "Both"]].map(function (x) {
        return '<label><input type="radio" name="calchoice" value="' + x[0] + '" data-act="cal-choice"' + (c === x[0] ? " checked" : "") + "> " + x[1] + "</label>";
      }).join("") + '</div><div class="actions"><button data-act="cal-all">Add all bills to my calendar</button></div>' + orphanCalHtml() + "</div>";
    var perm = typeof Notification === "undefined" ? "unsupported" : Notification.permission;
    h += '<div class="card"><h2>Phone alerts</h2><p class="small">The <b>calendar alarms</b> are the dependable reminder. Alerts from this app only show while the app is open — phones often block web alerts when the app is closed.</p>' +
      (perm === "unsupported" ? '<p class="small muted">This browser does not offer alerts. Use calendar reminders.</p>' :
        perm === "granted" ? '<label class="check"><input type="checkbox" data-act="notify-toggle"' + (S.settings.notify ? " checked" : "") + "> Show alerts while the app is open</label>" :
          perm === "denied" ? '<p class="small muted">Alerts are blocked in your phone\'s settings for this app. Calendar reminders still work.</p>' :
            '<button data-act="notify-on">Turn on alerts while the app is open</button>') + "</div>";
    var last = S.settings.lastBackupAt;
    h += '<div class="card"><h2>Backup</h2><p class="small">Your bills are kept only on this phone. Save a backup file now and then — for example to Files, iCloud Drive or Google Drive.</p>' +
      '<p class="small muted" id="lastBackup">' + (last ? "Last backup: " + esc(E.niceDate(E.localDate(new Date(last)))) : "No backup yet.") + "</p>" +
      '<div class="actions"><button class="primary" data-act="export">Save a backup</button><button data-act="import">Restore from a backup</button></div><input type="file" id="importFile" accept=".json,application/json" hidden></div>';
    var y = now().date.slice(0, 4);
    h += '<div class="card"><h2>Spreadsheet (CSV)</h2><div class="actions"><button data-act="csv-bills">Bills list</button></div>' +
      '<div class="row" style="margin-top:8px"><div class="grow"><label for="csvFrom">Payments from</label><input type="date" id="csvFrom" value="' + y + '-01-01"></div><div class="grow"><label for="csvTo">to</label><input type="date" id="csvTo" value="' + y + '-12-31"></div></div>' +
      '<div class="actions"><button data-act="csv-pays">Payments list</button></div></div>';
    h += '<div class="card help" id="help"><h2>Help</h2>' + helpHtml() + "</div>";
    h += '<div class="card"><h2>Add to Home Screen</h2>' + a2hsHtml() + "</div>";
    h += '<div class="card"><h2>Start over</h2><p class="small">Erase every bill, payment and attachment on this phone.</p><button class="danger" data-act="erase">Erase everything on this phone</button></div>';
    h += '<p class="muted small center">Family Bill Tracker ' + VERSION + " · " + (S.storageOk ? "Saving on this phone" : "Not saving — see the red note") + "</p>";
    return h;
  }
  function helpHtml() {
    return "<h3>Reminders</h3><ul><li>Reminders only work if your calendar alerts or notifications are turned on.</li><li>This app can't promise you won't miss a bill. Check it often.</li><li>The calendar alarms are the dependable reminder. Alerts from this app only show while it is open.</li></ul>" +
      "<h3>Your privacy</h3><ul><li>Your bills stay on this phone only. No one else — not even the family member who shared the link — can see them.</li>" +
      "<li>Clearing Safari or Chrome data, or deleting the Home Screen app, can erase them. Save a backup now and then.</li>" +
      "<li>On iPhone, open it from the Home Screen icon. Safari may clear data for websites you haven't used in a while.</li></ul>" +
      "<h3>What it does not do</h3><ul><li>The app does not pay bills or connect to your bank. You type in each bill and each payment yourself.</li><li>It never sends email or messages.</li></ul>" +
      "<h3>Changing a bill</h3><ul><li>When you change a bill's amount or schedule, the change starts with its next due date that has nothing on it. Earlier due dates — paid, skipped or still owed — stay exactly as they were.</li>" +
      "<li>Your calendar then shows the new schedule from that date. Older past dates may disappear from the calendar; this app keeps the full record.</li></ul>" +
      /* B1.5 (#11) */
      "<h3>Change amount</h3><ul><li>Open a bill and tap <b>Change amount</b> on one due date to set a different amount for just that date. Other dates keep their amount. <b>Use the normal amount</b> undoes it.</li>" +
      "<li>If that date is already paid and the new amount is higher, the app asks first, because the rest will show as owed.</li></ul>" +
      "<h3>Restore from a backup</h3><ul><li>Restoring <b>replaces</b> everything on this phone with the backup. Save a backup of this phone first if you might want what is on it.</li>" +
      "<li>Bills that were in your calendar then say <b>Calendar needs updating</b>. Tap <b>Update my calendar</b> so the calendar matches.</li></ul>" +
      /* B1.7 (#3) */
      "<h3>Paid or skipped dates in your calendar</h3><ul><li>When you pay or skip a future due date, tap <b>Update my calendar</b> and your iPhone calendar drops that date's reminder.</li>" +
      "<li>Google Calendar links can't leave out single dates, so Google may still show a date you already paid or skipped. You can delete that one day in Google Calendar.</li></ul>" +
      "<h3>Autopay</h3><ul><li>Autopay bills are never marked paid on their own. When the money comes out, tap <b>Confirm</b>.</li></ul>";
  }
  function a2hsHtml() {
    if (isStandalone()) return "<p>You're using it from your Home Screen. 👍</p>";
    if (isIOS()) return '<ol class="steps"><li>Open this page in <b>Safari</b>.</li><li>Tap the <b>Share</b> button (square with an arrow).</li><li>Scroll down and tap <b>Add to Home Screen</b>.</li><li>Tap <b>Add</b>. Then always open the app from that icon.</li></ol>';
    if (isAndroid()) return '<ol class="steps"><li>Open this page in <b>Chrome</b>.</li><li>Tap the <b>⋮</b> menu (top right).</li><li>Tap <b>Install app</b> or <b>Add to Home screen</b>.</li><li>Tap <b>Install</b> / <b>Add</b>. Then open the app from that icon.</li></ol>';
    return '<p>On a phone, open this link and add it to your Home Screen. On a computer, use the browser\'s <b>Install</b> icon in the address bar, or bookmark this page.</p>';
  }

  /* ---------------- bill detail ---------------- */
  function openBill(id) {
    var b = billById(id); if (!b) return;
    var existing = topSheet(); if (existing && existing.billId === id) closeSheet(existing);
    var sh = sheet(b.name, billDetailHtml(b)); sh.billId = id; sh.sig = billSig(b);
    bindBillDetail(sh, id);
  }
  /* what the bill sheet shows depends on the bill and its payments */
  function billSig(b) { return b ? JSON.stringify([b, E.paysFor(S.pays, b.id)]) : ""; }
  /* B1.2 (N10/N13): redraw an open bill sheet IN PLACE (same position in the stack, same scroll) */
  function redrawBillSheet(sh) {
    var b = billById(sh.billId);
    if (!b) { var t = sh.el.querySelector(".sheet-body"); if (t) t.innerHTML = '<div class="card soft"><p>This bill was deleted in another window.</p></div>'; return; }
    var sig = billSig(b); if (sig === sh.sig) return;
    var box = sh.el.querySelector(".sheet"), top = box.scrollTop;
    sh.body.innerHTML = billDetailHtml(b); sh.sig = sig;
    var h2 = sh.el.querySelector(".sheet-head h2"); if (h2) h2.textContent = b.name;
    bindBillDetail(sh, sh.billId); fillThumbs(sh.el);
    box.scrollTop = top;
  }
  /* B1.3: when a bill was changed, say from when the current schedule runs and what it was before */
  function segHistory(b) {
    var S = E.segs(b); if (S.length < 2) return "";
    var cur = S[S.length - 1], prev = S[S.length - 2];
    return '<p class="small muted" id="segHist">This schedule starts ' + esc(E.niceDate(cur.firstDue)) + ". Before that: " + esc(E.amountText(prev)) + " · " + esc(E.repeatLabel(prev)) + ".</p>";
  }
  function billDetailHtml(b) {
    var n = now(), h = "", nd = E.nextDue(b, S.pays);
    if (b.deletedAt) h += '<div class="card soft"><b>This bill was deleted.</b> Its payment history is kept here.</div>';
    h += '<div class="card"><div class="row"><span class="dot" style="width:16px;height:16px;border-radius:50%;background:' + colorOf(b) + '"></span><h2 class="grow" style="margin:0">' + esc(b.name) + "</h2></div>" +
      '<p>' + esc(E.amountText(b)) + " · " + esc(E.repeatLabel(b)) + "</p>" + segHistory(b) +
      (b.autopay ? '<p class="small">Autopay is on. It will be paid automatically — confirm when it posts.</p>' : "") +
      (E.graceOf(b) ? '<p class="small muted">Grace period: ' + E.graceOf(b) + " day" + (E.graceOf(b) === 1 ? "" : "s") + "</p>" : "") +
      (E.reminders(b).length ? '<p class="small muted">Reminders: ' + esc(E.reminders(b).map(E.remLabel).join(", ")) + "</p>" : "") +
      (b.note ? '<p class="small">' + esc(b.note) + "</p>" : "") +
      (b.amountType === "perdate" && E.perDateText(b) ? '<p class="small muted">' + esc(E.perDateText(b)) + "</p>" : "");
    if (!b.deletedAt) {
      var needs = calNeeds(b);
      var lk = b.payLink ? E.checkLink(b.payLink) : null;
      if (lk && !lk.ok) h += '<p class="small err">This link isn\'t safe to open (must start with https://).</p>';
      h += '<div class="actions">' + (lk && lk.ok && lk.url ? '<button data-act="open-link" data-id="' + esc(b.id) + '">Pay online…</button>' : "") +
        '<button data-act="cal-one" data-id="' + esc(b.id) + '">' + (needs.length ? "Update my calendar" : "Add to my calendar") + "</button>" +
        '<button data-act="edit-bill" data-id="' + esc(b.id) + '">Edit</button><button class="danger" data-act="del-bill" data-id="' + esc(b.id) + '">Delete</button></div>' +
        (needs.length ? '<p class="small"><span class="chip cal">Calendar needs updating</span> You changed this bill after adding it to your calendar.</p>' : "");
    } else {
      h += '<div class="actions"><button class="danger" data-act="purge-bill" data-id="' + esc(b.id) + '">Delete it and its payments for good</button></div>';
    }
    h += "</div>";
    if (!b.deletedAt) {
      var to = nd ? E.addDays(nd > n.date ? nd : n.date, 120) : n.date;
      var occ = E.occurrences(b, E.addDays(n.date, -400), to, S.pays);
      var upcoming = occ.filter(function (d) { return d >= (nd || "0000"); }).slice(0, 6), earlierOpen = occ.filter(function (d) { return nd && d < nd && !E.resolved(b, d, S.pays); });
      var skippedOld = occ.filter(function (d) { return E.isSkipped(b, d) && (!nd || d < nd); }).slice(-3);
      var paidRecent = occ.filter(function (d) { return (!nd || d < nd) && E.paidInfo(b, d, S.pays).paid; }).slice(-2);
      var dates = earlierOpen.concat(skippedOld).concat(paidRecent).concat(upcoming).filter(function (d, i, a) { return a.indexOf(d) === i; }).sort();
      h += '<div class="card"><h3>Due dates</h3>' + (dates.length ? dates.map(function (d) { return occRow(b, d, n); }).join("") : '<p class="muted">No upcoming due dates.</p>') + "</div>";
    }
    var ps = E.paysFor(S.pays, b.id).sort(function (x, y) { return (y.paidDate + y.paidTime).localeCompare(x.paidDate + x.paidTime); });
    h += '<div class="card"><h3>Payments</h3>' + (ps.length ? ps.map(function (p) {
      return '<div class="item"><div class="main"><b>' + E.money(p.amount) + (E.paidInfo(b, p.due, S.pays).paid ? "" : ' <span class="chip">part paid</span>') + '</b><div class="small muted">For ' + esc(E.shortDate(p.due)) + (!E.inSchedule(b, p.due) && (b.owed || []).indexOf(p.due) === -1 ? " (old due date)" : "") + " · paid " + esc(E.niceDate(p.paidDate)) + " " + esc(E.niceTime(p.paidTime)) + " · " + esc(p.method) + (p.conf ? " · #" + esc(p.conf) : "") + "</div>" +
        ((p.fileIds || []).length ? thumbsHtml(p.fileIds, "pay", p.id, false) : "") + '</div><div class="side"><button data-act="edit-pay" data-id="' + esc(p.id) + '">Edit</button></div></div>';
    }).join("") : '<p class="muted">No payments yet.</p>') + "</div>";
    h += '<div class="card"><h3>Copy of the bill</h3>' + thumbsHtml(b.fileIds, "bill", b.id, !b.deletedAt) +
      (b.deletedAt ? "" : '<label for="billAttach" class="btn" style="margin-top:8px;font-weight:500">Attach a photo or PDF</label><input type="file" id="billAttach" accept="image/*,application/pdf" hidden>') + "</div>";
    return h;
  }
  function bindBillDetail(sh, id) {
    var inp = sh.el.querySelector("#billAttach");
    if (inp) inp.addEventListener("change", async function () {
      if (!inp.files || !inp.files.length) return;
      var files; try { files = await prepareFiles(inp.files, false); } catch (e) { toast(e.message, 7000); return; }
      var base = billById(id), nb = clone(base); nb.fileIds = (nb.fileIds || []).concat(files.map(function (f) { return f.id; })); nb.updatedAt = new Date().toISOString();
      if (await billWrite([[nb, base]], files.map(function (f) { return { store: "files", put: f }; }))) { replaceBill(nb); files.forEach(function (f) { S.files[f.id] = { id: f.id, name: f.name, type: f.type, size: f.size, createdAt: f.createdAt }; }); toast("Attached."); refreshOpenBill(id); }
    });
  }
  function occRow(b, d, n) {
    var st = E.status(b, d, S.pays, n), pi = st.pi, acts = "";
    var amtBtn = '<button data-act="amt-date" data-id="' + esc(b.id) + '" data-due="' + d + '">Change amount</button>'; /* B1.4 (H3) */
    if (st.code === "skipped") acts = '<button data-act="unskip" data-id="' + esc(b.id) + '" data-due="' + d + '">Undo skip</button>';
    else if (st.code === "paid") acts = '<button data-act="pay" data-id="' + esc(b.id) + '" data-due="' + d + '">Add payment</button>';
    else {
      acts = (st.code === "autopay" ? '<button class="primary" data-act="pay" data-id="' + esc(b.id) + '" data-due="' + d + '">Confirm</button>' : '<button class="primary" data-act="pay" data-id="' + esc(b.id) + '" data-due="' + d + '">Mark paid</button>') +
        (pi.total > 0 ? "" : '<button data-act="skip" data-id="' + esc(b.id) + '" data-due="' + d + '">Skip</button>') +
        (st.attention || st.snoozed ? '<button data-act="snooze" data-id="' + esc(b.id) + '" data-due="' + d + '">Snooze</button>' : "");
    }
    if (st.code !== "skipped") acts += amtBtn;
    return '<div class="item occ" data-due="' + d + '"><div class="main"><b>' + esc(E.niceDate(d)) + '</b>' + '<div class="small muted">' + esc(amountLine(b, d)) + (E.hasDateAmount(b, d) ? " (amount changed)" : "") + (pi.total > 0 ? " · paid " + E.money(pi.total) + (pi.remaining > 0 ? ", " + E.money(pi.remaining) + " left" : "") : "") + "</div>" + chipFor(st) +
      (st.code === "autopay" ? '<div class="small">Will be paid automatically — confirm when it posts.</div>' : "") + '<div class="actions">' + acts + "</div></div></div>";
  }
  function replaceBill(nb) { var i = S.bills.findIndex(function (b) { return b.id === nb.id; }); if (i === -1) S.bills.push(nb); else S.bills[i] = nb; }
  /* after a change: redraw the page and every open bill sheet in place — never re-stack sheets over a form (N10) */
  function refreshOpenBill() {
    render();
    stack.forEach(function (sh) { if (sh.billId) redrawBillSheet(sh); });
  }

  /* ---------------- add / edit bill ---------------- */
  var PAST_AMT = "To change a past amount, open that due date and tap Change amount.";
  /* B1.5 (#11): a date that is not past or frozen, but comes before the new schedule starts */
  var beforeStart = function (d) { return "That date comes before these changes start (" + E.niceDate(d) + "). Open that due date and tap Change amount."; };
  /* checklist of past due dates; the most recent is ticked as still owed. -> [owed dates] | null */
  function pickOwed(b, past) {
    return new Promise(function (res) {
      var shown = past.slice(-12), done = false;
      var sh = sheet("Which are still owed?", '<p>Tick the due dates you still owe. The others are marked “Before tracking”.</p>' + (past.length > shown.length ? '<p class="small muted">' + (past.length - shown.length) + " older date" + (past.length - shown.length === 1 ? " is" : "s are") + " marked “Before tracking”.</p>" : "") +
        '<div class="choice">' + shown.map(function (d, i) { return '<label><input type="checkbox" data-owed="' + d + '"' + (i === shown.length - 1 ? " checked" : "") + "> " + esc(E.niceDate(d)) + " · " + esc(amountLine(b, d)) + "</label>"; }).join("") + "</div>" +
        '<div class="actions"><button type="button" class="primary" id="po_ok">Save</button></div>');
      sh.onClose = function () { if (!done) { done = true; res(null); } };
      $("#po_ok", sh.el).addEventListener("click", function (e) {
        e.stopPropagation(); done = true;
        var out = $$("[data-owed]", sh.el).filter(function (x) { return x.checked; }).map(function (x) { return x.getAttribute("data-owed"); });
        closeSheet(sh); res(out);
      });
    });
  }
  /* opts.shown: values to show instead of b's (after "Reload this bill", N11); opts.note: message at the top */
  function billForm(b, opts) {
    opts = opts || {};
    var isNew = !b, n = now(), base = b;
    if (!isNew && opts.shown) b = opts.shown;

    b = b || { name: "", amountType: "fixed", amount: "", estimate: "", perDate: {}, firstDue: n.date, interval: "monthly", days: [1, 15], every: { n: 3, unit: "months" }, autopay: false, graceDays: 0, payLink: "", note: "", reminders: [{ n: 3, unit: "days" }], color: E.COLORS[activeBills().length % E.COLORS.length].id };
    if (!isNew && !opts.shown) { var cr = E.cur(b); b = Object.assign({}, b, { firstDue: cr.firstDue }); } /* the date field shows the current schedule's date */
    var anchor = E.anchorOf(b), sd = E.semiDays(b.days), ev = E.every(b);
    var dayOpts = function (sel) { var o = ""; for (var i = 1; i <= 31; i++) o += '<option value="' + i + '"' + (i === sel ? " selected" : "") + ">" + E.ordinal(i) + (i >= 29 ? " (or last day)" : "") + "</option>"; return o; };
    var IV = [["once", "One time"], ["weekly", "Every week"], ["biweekly", "Every 2 weeks"], ["monthly", "Every month"], ["semimonthly", "Twice a month"], ["yearly", "Every year"], ["custom", "Custom…"]];
    var h = '<form id="billForm" novalidate>' + (opts.note ? '<div class="card soft small" data-note="reload" role="status">' + opts.note + "</div>" : "") +
      '<label for="bf_name">Bill name</label><input id="bf_name" maxlength="80" autocomplete="off" placeholder="Rent, Phone, Car insurance…" value="' + esc(b.name) + '">' +
      '<label id="bf_amtLbl">Amount</label><div class="seg" role="group" aria-labelledby="bf_amtLbl">' +
      [["fixed", "Same each time"], ["varies", "It varies"], ["perdate", "Changes by date"]].map(function (x) { return '<button type="button" data-amt="' + x[0] + '" aria-pressed="' + (b.amountType === x[0]) + '">' + x[1] + "</button>"; }).join("") + "</div>" +
      '<div id="bf_fixedBox"><label for="bf_amount">Amount due ($)</label><input id="bf_amount" inputmode="decimal" autocomplete="off" placeholder="0.00" value="' + esc(b.amount === "" || b.amount === undefined ? "" : E.r2(b.amount).toFixed(2)) + '"></div>' +
      '<div id="bf_estBox"><label for="bf_est">About how much? (optional)</label><input id="bf_est" inputmode="decimal" autocomplete="off" placeholder="0.00" value="' + esc(b.estimate ? E.r2(b.estimate).toFixed(2) : "") + '"><p class="hint">You\'ll type the real amount when you pay.</p></div>' +
      '<div id="bf_perBox"><p class="hint">Use the amount above for most due dates. Add the dates that are different:</p><div id="bf_perRows"></div><button type="button" class="link" id="bf_perAdd">+ Add a date with a different amount</button></div>' +
      '<label for="bf_first" id="bf_firstLbl">' + (isNew ? "Next due date" : "Start this schedule on") + '</label><input type="date" id="bf_first" min="2000-01-01" max="2100-12-31" value="' + esc(b.firstDue) + '"><p class="hint" id="bf_firstHint" role="status"></p>' +
      '<label for="bf_iv">How often?</label><select id="bf_iv">' + IV.map(function (x) { return '<option value="' + x[0] + '"' + (b.interval === x[0] ? " selected" : "") + ">" + x[1] + "</option>"; }).join("") + "</select>" +
      '<div id="bf_anchorBox"><label for="bf_anchor">Due on day</label><select id="bf_anchor">' + dayOpts(anchor) + '</select><p class="hint">The 29th, 30th or 31st moves to the last day in shorter months, then goes back.</p></div>' +
      '<div id="bf_semiBox" class="row"><div class="grow"><label for="bf_d1">First day</label><select id="bf_d1">' + dayOpts(sd[0]) + '</select></div><div class="grow"><label for="bf_d2">Second day</label><select id="bf_d2">' + dayOpts(sd[1]) + "</select></div></div>" +
      '<div id="bf_customBox" class="row"><div class="grow"><label for="bf_en">Every</label><input id="bf_en" type="number" inputmode="numeric" min="1" max="365" value="' + ev.n + '"></div><div class="grow"><label for="bf_eu">&nbsp;</label><select id="bf_eu">' +
      ["days", "weeks", "months"].map(function (u) { return '<option value="' + u + '"' + (ev.unit === u ? " selected" : "") + ">" + u + "</option>"; }).join("") + "</select></div></div>" +
      '<label class="check"><input type="checkbox" id="bf_auto"' + (b.autopay ? " checked" : "") + "> Autopay is on (the company takes the money)</label>" +
      '<label for="bf_grace">Grace period (days)</label><input id="bf_grace" type="number" inputmode="numeric" min="0" max="60" value="' + (E.graceOf(b) || 0) + '"><p class="hint">Days after the due date before it counts as overdue. Use 0 if you\'re not sure.</p>' +
      '<label>Remind me</label><div id="bf_remRows"></div><button type="button" class="link" id="bf_remAdd">+ Add another reminder</button>' +
      '<label for="bf_link">Payment website (optional)</label><input id="bf_link" type="url" inputmode="url" autocomplete="off" placeholder="https://…" value="' + esc(b.payLink || "") + '"><p class="hint" id="bf_linkHint">Must start with https://</p>' +
      '<label for="bf_note">Note (optional)</label><textarea id="bf_note" maxlength="500">' + esc(b.note || "") + "</textarea>" +
      '<label>Color</label><div class="swatches">' + E.COLORS.map(function (c) { return '<label title="' + c.name + '"><input type="radio" name="bf_color" value="' + c.id + '"' + (b.color === c.id ? " checked" : "") + ' aria-label="' + c.name + '"><span style="background:' + c.css + '"></span></label>'; }).join("") + "</div>" +
      (isNew ? '<label for="bf_file">Copy of the bill (optional)</label><input type="file" id="bf_file" accept="image/*,application/pdf"><label class="check"><input type="checkbox" id="bf_orig"> Also keep the full-size original photo (uses more space)</label>' : "") +
      (isNew ? "" : '<p class="card soft small" id="bf_change" role="status" aria-live="polite"></p>') +
      '<p class="err" id="bf_err" role="alert" hidden></p>' +
      '<div class="actions"><button type="submit" class="primary" id="bf_save">' + (isNew ? "Save bill" : "Save changes") + '</button><button type="button" data-act="close">Cancel</button></div></form>';
    var sh = sheet(isNew ? "Add a bill" : "Edit bill", h), f = sh.el;
    if (!isNew) { sh.formBillId = base.id; sh.formRev = revOf(base); }
    var amtType = b.amountType || "fixed";
    var per = Object.keys(b.perDate || {}).sort().map(function (k) { return { d: k, a: E.r2(b.perDate[k]).toFixed(2) }; });
    var rems = E.reminders(b).map(function (r) { return { n: r.n, unit: r.unit }; });
    var setVis = function () {
      $("#bf_fixedBox", f).hidden = amtType === "varies"; $("#bf_estBox", f).hidden = amtType !== "varies"; $("#bf_perBox", f).hidden = amtType !== "perdate";
      var iv = $("#bf_iv", f).value;
      $("#bf_anchorBox", f).hidden = !(iv === "monthly" || (iv === "custom" && $("#bf_eu", f).value === "months"));
      $("#bf_semiBox", f).hidden = iv !== "semimonthly"; $("#bf_customBox", f).hidden = iv !== "custom";
      $$("[data-amt]", f).forEach(function (x) { x.setAttribute("aria-pressed", String(x.getAttribute("data-amt") === amtType)); });
    };
    var drawPer = function () {
      $("#bf_perRows", f).innerHTML = per.map(function (r, i) { return '<div class="mini-row"><input type="date" min="2000-01-01" max="2100-12-31" aria-label="Date" data-per-d="' + i + '" value="' + esc(r.d) + '"><input inputmode="decimal" aria-label="Amount" placeholder="0.00" data-per-a="' + i + '" value="' + esc(r.a) + '"><button type="button" aria-label="Remove" data-per-x="' + i + '">✕</button></div>'; }).join("");
    };
    var drawRem = function () {
      $("#bf_remRows", f).innerHTML = rems.length ? rems.map(function (r, i) { return '<div class="mini-row"><input type="number" inputmode="numeric" min="0" max="52" aria-label="How many" data-rem-n="' + i + '" value="' + r.n + '"><select aria-label="Days or weeks" data-rem-u="' + i + '"><option value="days"' + (r.unit === "days" ? " selected" : "") + '>days before</option><option value="weeks"' + (r.unit === "weeks" ? " selected" : "") + '>weeks before</option></select><button type="button" aria-label="Remove reminder" data-rem-x="' + i + '">✕</button></div>'; }).join("") : '<p class="hint">No reminders. The app will still show it 3 days before.</p>';
    };
    /* B1.1 (#4): the first due date always falls on the "Due on day" — move it forward and say so */
    var alignFirst = function () {
      if (!isNew) return; /* B1.3: an existing bill's change start is worked out by E.applyEdit (shown below the form) */
      var fd = $("#bf_first", f), iv = $("#bf_iv", f).value, hint = $("#bf_firstHint", f);
      var monthsLike = iv === "monthly" || (iv === "custom" && $("#bf_eu", f).value === "months");
      if (!monthsLike || !E.validDate(fd.value)) { hint.textContent = ""; return; }
      var al = E.alignFirst(fd.value, parseInt($("#bf_anchor", f).value, 10), 1);
      if (al !== fd.value) { fd.value = al; hint.textContent = "Moved to " + E.niceDate(al) + " so it matches the due day."; }
    };
    drawPer(); drawRem(); setVis();
    f.addEventListener("input", function () { sh.dirty = true; });
    f.addEventListener("change", function () { sh.dirty = true; });
    f.addEventListener("input", function (e) {
      var t = e.target, i;
      if ((i = t.getAttribute("data-per-d")) !== null) per[+i].d = t.value;
      if ((i = t.getAttribute("data-per-a")) !== null) per[+i].a = t.value;
      if ((i = t.getAttribute("data-rem-n")) !== null) rems[+i].n = t.value;
    });
    f.addEventListener("change", function (e) {
      var t = e.target, i;
      if ((i = t.getAttribute("data-rem-u")) !== null) rems[+i].unit = t.value;
      if (t.id === "bf_iv" || t.id === "bf_eu") { setVis(); alignFirst(); }
      if (t.id === "bf_iv") { /* B1.4 (L3): a one-time bill needs its date */
        var lbl = $("#bf_firstLbl", f), once = t.value === "once";
        lbl.textContent = once ? "When is this bill due?" : (isNew ? "Next due date" : "Start this schedule on"); /* B1.5 (#11) */
        if (once) { var fd = $("#bf_first", f); fd.focus(); try { fd.scrollIntoView({ block: "center" }); } catch (e2) { /* ok */ } }
      }
      if (t.id === "bf_first" && E.validDate(t.value)) { $("#bf_anchor", f).value = String(E.dayOf(t.value)); $("#bf_firstHint", f).textContent = ""; }
      if (t.id === "bf_anchor") alignFirst();
      if (t.id === "bf_link") linkHint();
    });
    f.addEventListener("click", function (e) {
      var t = e.target.closest("button"); if (!t) return; var i;
      if (t.hasAttribute("data-amt")) { amtType = t.getAttribute("data-amt"); setVis(); sh.dirty = true; }
      else if ((i = t.getAttribute("data-per-x")) !== null) { per.splice(+i, 1); drawPer(); }
      else if ((i = t.getAttribute("data-rem-x")) !== null) { rems.splice(+i, 1); drawRem(); }
      else if (t.id === "bf_perAdd") { per.push({ d: "", a: "" }); drawPer(); sh.dirty = true; }
      else if (t.id === "bf_remAdd") { rems.push({ n: 1, unit: "weeks" }); drawRem(); sh.dirty = true; }
    });
    var linkHint = function () { var r = E.checkLink($("#bf_link", f).value), el = $("#bf_linkHint", f); el.textContent = !$("#bf_link", f).value.trim() ? "Must start with https://" : r.ok ? "Goes to: " + r.host : r.msg; el.className = r.ok ? "hint" : "err"; };
    /* the form's values as a bill (no files) -> { nb } or { error, field } */
    var collect = function () {
      var X = function (m, id) { return { error: m, field: id }; };
      var nb = isNew ? { id: uid("b_"), createdAt: new Date().toISOString(), skipped: [], owed: [], beforeTracking: [], snoozes: {}, fileIds: [], cal: {}, deletedAt: null } : clone(base);
      nb.name = $("#bf_name", f).value.trim().slice(0, 80); if (!nb.name) return X("Give the bill a name.", "bf_name");
      nb.amountType = amtType;
      if (amtType === "varies") {
        var es = $("#bf_est", f).value.trim(); if (es) { var ea = E.parseAmount(es); if (ea.error) return X(ea.error, "bf_est"); nb.estimate = ea.value; } else nb.estimate = 0;
        nb.amount = 0;
      } else {
        var am = E.parseAmount($("#bf_amount", f).value); if (am.error) return X(am.error, "bf_amount"); nb.amount = am.value; nb.estimate = 0;
      }
      nb.firstDue = $("#bf_first", f).value; if (!E.validDate(nb.firstDue)) return X("Pick the due date.", "bf_first");
      nb.interval = $("#bf_iv", f).value;
      nb.anchorDay = (nb.interval === "monthly" || nb.interval === "custom") ? parseInt($("#bf_anchor", f).value, 10) : E.dayOf(nb.firstDue);
      if (nb.interval === "semimonthly") { var d1 = +$("#bf_d1", f).value, d2 = +$("#bf_d2", f).value; if (d1 === d2) return X("Pick two different days.", "bf_d2"); nb.days = [d1, d2].sort(function (x, y) { return x - y; }); } else delete nb.days;
      if (nb.interval === "custom") {
        var en = parseInt($("#bf_en", f).value, 10), eu = $("#bf_eu", f).value, mx = eu === "days" ? 365 : eu === "weeks" ? 52 : 24;
        if (!(en >= 1 && en <= mx)) return X("“Every” must be a number from 1 to " + mx + ".", "bf_en");
        nb.every = { n: en, unit: eu };
        if (eu !== "months") nb.anchorDay = E.dayOf(nb.firstDue);
      } else delete nb.every;
      if (E.monthsUnit(nb)) nb.firstDue = E.alignFirst(nb.firstDue, nb.anchorDay, 1); /* never a day mismatch (#4) */
      nb.perDate = {};
      if (amtType === "perdate") {
        for (var i = 0; i < per.length; i++) {
          var r = per[i]; if (!r.d && !String(r.a).trim()) continue;
          if (!E.validDate(r.d)) return X("Pick a date for each different amount.");
          var pa = E.parseAmount(r.a); if (pa.error) return X("Amount for " + r.d + ": " + pa.error);
          nb.perDate[r.d] = pa.value;
        }
      }
      nb.autopay = $("#bf_auto", f).checked;
      var g = parseInt($("#bf_grace", f).value || "0", 10); if (!(g >= 0 && g <= 60)) return X("Grace period must be 0 to 60 days.", "bf_grace"); nb.graceDays = g;
      var rr = [];
      for (var k = 0; k < rems.length; k++) {
        var rn = parseInt(rems[k].n, 10); if (!(rn >= 0 && rn <= 52)) return X("Each reminder needs a number from 0 to 52.");
        if (!rr.some(function (x) { return E.remDays(x) === E.remDays({ n: rn, unit: rems[k].unit }); })) rr.push({ n: rn, unit: rems[k].unit });
      }
      nb.reminders = rr;
      var lk = E.checkLink($("#bf_link", f).value); if (!lk.ok) return X(lk.msg, "bf_link"); nb.payLink = lk.url;
      nb.note = $("#bf_note", f).value.trim().slice(0, 500);
      var col = f.querySelector('input[name="bf_color"]:checked'); nb.color = col ? col.value : "blue";
      nb.updatedAt = new Date().toISOString();
      return { nb: nb };
    };
    /* B1.3: editing never asks about past dates. Before saving, one plain line says where the change starts. */
    var shownFirst = isNew ? $("#bf_first", f).value : E.cur(base).firstDue;
    var typedFirst = function () { return $("#bf_first", f).value !== shownFirst; };
    var plan = function () {
      var c = collect(); if (c.error) return c;
      return E.applyEdit(base, c.nb, S.pays, now().date, typedFirst());
    };
    var preview = function () {
      if (isNew) return;
      var el = $("#bf_change", f), r = plan();
      el.textContent = r.error && !r.field ? r.error : r.error ? "" : r.changed && r.note ? r.note : r.changed && r.replaced ? "Changes start " + E.niceDate(r.from) + "." : "";
    };
    if (!isNew) {
      f.addEventListener("input", function () { setTimeout(preview, 0); }); f.addEventListener("change", function () { setTimeout(preview, 0); }); f.addEventListener("click", function () { setTimeout(preview, 0); });
      sh.preview = preview; setTimeout(preview, 0); /* B1.4 (L1): also on open and after another window's change */
    }
    $("#billForm", f).addEventListener("submit", async function (e) {
      e.preventDefault();
      var err = $("#bf_err", f), fail = function (m, id) { err.textContent = m; err.hidden = false; if (id) { var el = $("#" + id, f); if (el) el.focus(); } };
      err.hidden = true;
      var col = collect(); if (col.error) return fail(col.error, col.field);
      var nb = col.nb, files = [], askPast = isNew;
      if (isNew) {
        nb.segments = [E.segOf(nb, E.ruleStart(nb))]; nb.firstDue = nb.segments[0].from;
        if (Object.keys(nb.perDate || {}).some(function (d) { return d < nb.firstDue; })) return fail("That date comes before the first due date (" + E.niceDate(nb.firstDue) + "). Pick a date on or after it."); /* B1.5 (#11) */
        var fi = $("#bf_file", f); try { files = await prepareFiles(fi && fi.files, $("#bf_orig", f).checked); } catch (ex) { return fail(ex.message, "bf_file"); } nb.fileIds = files.map(function (x) { return x.id; });
      } else {
        var r = E.applyEdit(base, nb, S.pays, now().date, typedFirst());
        if (r.error) return fail(r.error, "bf_first");
        var segStart = r.changed ? r.from : E.cur(base).firstDue;
        var early = Object.keys(col.nb.perDate || {}).filter(function (d) { return d < segStart && !(base.perDate && base.perDate[d] === col.nb.perDate[d]); }); /* B1.4 (H3) */
        if (early.length) return fail(early.some(function (d) { return d < now().date || E.hasHistory(base, d, S.pays); }) ? PAST_AMT : beforeStart(segStart)); /* B1.5 (#11) */
        E.pruneDateAmounts(r.bill, S.pays); /* B1.5 (#6) + B1.6 (#7): an amount changed for a date that is no longer a due date is dropped */
        nb = r.bill; askPast = !!(r.replaced && r.pastQuestion);
      }
      /* B1.1 (#12): a new (or never used) bill whose first due date is in the past -> were those dates handled? */
      if (askPast) {
        var past = E.pastDates(nb, now().date);
        if (past.length) {
          var pa = await ask("Some due dates are already past", "<p><b>" + esc(nb.name) + "</b> had " + past.length + " due date" + (past.length === 1 ? "" : "s") + " before today (from " + esc(E.niceDate(past[0])) + ").</p><p>Have those been paid?</p>",
            [{ label: "Yes, they're handled", value: "handled", kind: "primary" }, { label: "Some are still owed", value: "some" }]);
          if (pa === null) return fail("Nothing was saved. Say whether the past due dates were paid, or change the due date.");
          var owedPast = pa === "some" ? await pickOwed(nb, past) : [];
          if (owedPast === null) return fail("Nothing was saved.");
          var handled = past.filter(function (d) { return owedPast.indexOf(d) === -1; });
          nb.skipped = handled.slice(); nb.beforeTracking = handled.slice();
        }
      }
      $("#bf_save", f).disabled = true;
      var res = await billWrite([[nb, isNew ? null : base]], files.map(function (x) { return { store: "files", put: x }; }), null, { quiet: true });
      $("#bf_save", f).disabled = false;
      if (res !== true) {
        if (!res || !res.guard || isNew) { if (res && res.guard) await ask("Not saved", "<p>" + esc(res.message) + "</p>", [{ label: "OK", value: 1, kind: "primary" }]); return; }
        /* B1.1 #3 / B1.2 N11: changed in another window — offer to reload and keep what was typed */
        var rr = await ask("Not saved", "<p>" + esc(res.message) + "</p><p>Tap <b>Reload this bill</b> to get the latest version. Your changes stay in the form.</p>",
          [{ label: "Reload this bill", value: "reload", kind: "primary" }, { label: "Cancel", value: null }]);
        if (rr !== "reload") return;
        await reloadState();
        var fresh = billById(base.id);
        if (!fresh) { await ask("Deleted", "<p>This bill was deleted in another window.</p>", [{ label: "OK", value: 1, kind: "primary" }]); closeSheet(sh); return; }
        var FIELDS = { name: "Name", amountType: "Amount type", amount: "Amount", estimate: "Estimate", perDate: "Amounts by date", firstDue: "Due date", interval: "How often", anchorDay: "Due on day", days: "Days", every: "Every", autopay: "Autopay", graceDays: "Grace period", reminders: "Reminders", payLink: "Payment website", note: "Note", color: "Color" };
        var merged = clone(fresh), clash = [], typedNow = col.nb.firstDue;
        merged.firstDue = E.cur(fresh).firstDue;
        var formNb = col.nb; /* what was typed (before applyEdit) */
        Object.keys(FIELDS).forEach(function (k) {
          var mineV = k === "firstDue" ? typedNow : formNb[k], origV = k === "firstDue" ? E.cur(base).firstDue : base[k], theirsV = k === "firstDue" ? E.cur(fresh).firstDue : fresh[k];
          var mine = JSON.stringify(mineV), orig = JSON.stringify(origV), theirs = JSON.stringify(theirsV), nbk = mineV;
          if (mine === orig) return;                 /* not changed here */
          if (theirs === orig || theirs === mine) merged[k] = clone(nbk === undefined ? null : nbk);
          else clash.push(FIELDS[k] + " (you typed: " + (typeof nbk === "string" ? nbk : JSON.stringify(nbk)) + ")");
        });
        closeSheet(sh);
        billForm(fresh, { shown: merged, note: "Reloaded the latest version. Your changes were kept." + (clash.length ? " These were also changed in the other window, so they show the new value: " + esc(clash.join("; ")) + "." : "") });
        var top = topSheet(); if (top) top.dirty = true;
        return;
      }
      replaceBill(nb); files.forEach(function (x) { S.files[x.id] = { id: x.id, name: x.name, type: x.type, size: x.size, createdAt: x.createdAt }; });
      askPersist();
      sh.close();
      render();
      if (isNew) {
        toast("Saved “" + nb.name + "”.");
        if (calTargets().length) {
          var a = await ask("Add it to your calendar?", "<p>Your calendar can remind you before <b>" + esc(nb.name) + "</b> is due.</p>", [{ label: "Add to my calendar", value: 1, kind: "primary" }, { label: "Not now", value: 0 }]);
          if (a) calendarSheet([nb.id]);
        }
      } else {
        toast("Changes saved.");
        refreshOpenBill(nb.id);
        if (calNeeds(nb).length) calendarSheet([nb.id], { update: true });
      }
    });
  }

  /* ---------------- pay / confirm ---------------- */
  /* in-transaction re-check for a new payment: the bill still exists and this due date is not already paid (#3) */
  var DUE_CHANGED = "This due date changed in another window. Reload and try again.";
  /* B1.4 (B1): any save aimed at one due date re-reads the bill inside the save and refuses if that date is gone */
  function dueGuard(billId, due) {
    return { reads: [{ store: "bills", key: billId }, { store: "payments", all: true }], test: function (r) {
      var cb = r[0]; if (!cb) return "This bill was deleted in another window, so nothing was saved.";
      return E.isOccurrence(cb, due, (r[1] || []).filter(function (p) { return p.billId === billId; })) ? null : DUE_CHANGED;
    } };
  }
  function payGuard(b, due) {
    return { reads: [{ store: "bills", key: b.id }, { store: "payments", all: true }], test: function (r) {
      var cb = r[0]; if (!cb) return "This bill was deleted in another window, so nothing was saved.";
      var ps = (r[1] || []).filter(function (p) { return p.billId === b.id && p.due === due; });
      var allB = (r[1] || []).filter(function (p) { return p.billId === b.id; });
      if (!E.isOccurrence(cb, due, allB)) return DUE_CHANGED; /* B1.4 (B1): the date left the schedule in another window */
      if (E.isSkipped(cb, due)) return "That due date was skipped in another window, so nothing was saved.";
      if (E.paidInfo(cb, due, ps).paid) return "Already paid — " + cb.name + " for " + E.niceDate(due) + " was marked paid in another window, so nothing was added twice.";
      return null;
    } };
  }
  function payForm(billId, due, payment) {
    var b = billById(billId); if (!b) return;
    var n = now(), pi = E.paidInfo(b, due, S.pays), editing = !!payment;
    if (!editing && E.isSkipped(b, due)) { ask("Skipped", "<p>That due date was skipped. Undo the skip first.</p>", [{ label: "OK", value: 1, kind: "primary" }]); return; }
    if (!editing && pi.paid) {
      ask("Already paid", "<p><b>" + esc(b.name) + "</b> for " + esc(E.niceDate(due)) + " is already paid in full, so nothing was added twice.</p><p>To change it, tap <b>Edit</b> next to the payment.</p>", [{ label: "OK", value: 1, kind: "primary" }]);
      return;
    }
    var confirmMode = !editing && E.segAt(b, due).autopay; /* autopay of THIS date's schedule (B1.3) */
    var p = payment || { amount: pi.remaining > 0 ? pi.remaining : "", paidDate: confirmMode && due <= n.date ? due : n.date, paidTime: E.localTime(new Date()), method: confirmMode ? "Bank / ACH" : "Card", conf: "", userFull: false, partOnly: false, fileIds: [] };
    var h = '<form id="payForm" novalidate><p><b>' + esc(b.name) + "</b> · due " + esc(E.niceDate(due)) + "</p>" +
      (confirmMode ? '<p class="small">Will be paid automatically — confirm when it posts. Check your bank, then confirm the amount and date it came out.</p>' : "") +
      (!editing && pi.total > 0 ? '<p class="small">Already paid ' + E.money(pi.total) + ". " + (pi.remaining > 0 ? E.money(pi.remaining) + " left." : "") + "</p>" : "") +
      '<label for="pf_amount">Amount paid ($)</label><input id="pf_amount" inputmode="decimal" autocomplete="off" value="' + esc(p.amount === "" ? "" : E.r2(p.amount).toFixed(2)) + '"' + (pi.estimate && !editing ? ' placeholder="' + (pi.expected > 0 ? "about " + E.r2(pi.expected).toFixed(2) : "0.00") + '"' : "") + ">" +
      '<div class="row"><div class="grow"><label for="pf_date">Date paid</label><input type="date" id="pf_date" min="2000-01-01" max="' + n.date + '" value="' + esc(p.paidDate) + '"></div><div class="grow"><label for="pf_time">Time</label><input type="time" id="pf_time" value="' + esc(p.paidTime) + '"></div></div>' +
      '<label for="pf_method">How did you pay?</label><select id="pf_method">' + E.METHODS.map(function (m) { return "<option" + (m === p.method ? " selected" : "") + ">" + m + "</option>"; }).join("") + "</select>" +
      '<label for="pf_conf">Confirmation # (optional)</label><input id="pf_conf" maxlength="60" autocomplete="off" value="' + esc(p.conf || "") + '">' +
      (pi.estimate
        ? '<label class="check"><input type="checkbox" id="pf_part"' + (p.partOnly ? " checked" : "") + "> This was only part of the bill</label>" +
          '<p class="hint">This bill\'s amount changes, so what you pay is the bill for this date. Tick this only if you will pay more later for the same date.</p>'
        : '<label class="check"><input type="checkbox" id="pf_full"' + (p.userFull ? " checked" : "") + "> Paid in full for this due date</label>" +
          '<p class="hint">Leave this unticked unless you paid less and the company says it is settled. The app adds up the payments itself.</p>') +
      (editing ? '<label>Receipts</label><div id="pf_thumbs">' + thumbsHtml(p.fileIds, "pay", p.id, true) + "</div>" : "") +
      '<label for="pf_file">' + (editing ? "Add a receipt (optional)" : "Receipt (optional)") + '</label><input type="file" id="pf_file" accept="image/*,application/pdf">' +
      '<p class="err" id="pf_err" role="alert" hidden></p><div class="actions"><button type="submit" class="primary" id="pf_save">' + (editing ? "Save changes" : confirmMode ? "Confirm it posted" : "Save payment") + '</button>' +
      (editing ? '<button type="button" class="danger" id="pf_del">Delete payment</button>' : "") + '<button type="button" data-act="close">Cancel</button></div></form>';
    var sh = sheet(editing ? "Edit payment" : confirmMode ? "Confirm autopay" : "Mark paid", h), f = sh.el;
    if (editing) sh.payId = payment.id;
    sh.payBillId = b.id; sh.payDue = due; sh.paySig = JSON.stringify(E.paysFor(S.pays, b.id, due));
    f.addEventListener("input", function () { sh.dirty = true; });
    f.addEventListener("change", function () { sh.dirty = true; });
    var payExists = function (id) { return { reads: [{ store: "payments", key: id }], test: function (r) { return r[0] ? null : "This payment was deleted in another window, so nothing was saved."; } }; };
    if (editing) $("#pf_del", f).addEventListener("click", async function () {
      var a = await ask("Delete this payment?", "<p>" + E.money(payment.amount) + " paid " + esc(E.niceDate(payment.paidDate)) + " for " + esc(b.name) + ".</p>", [{ label: "Delete payment", value: 1, kind: "danger" }, { label: "Keep it", value: 0 }]);
      if (!a) return;
      var ops = [{ store: "payments", del: payment.id }].concat((payment.fileIds || []).map(function (id) { return { store: "files", del: id }; }));
      if (await safeWrite(ops, payExists(payment.id))) { S.pays = S.pays.filter(function (x) { return x.id !== payment.id; }); (payment.fileIds || []).forEach(function (id) { delete S.files[id]; }); sh.close(); toast("Payment deleted."); refreshOpenBill(b.id); }
    });
    $("#payForm", f).addEventListener("submit", async function (e) {
      e.preventDefault();
      var err = $("#pf_err", f), fail = function (m, id) { err.textContent = m; err.hidden = false; if (id) { var el = $("#" + id, f); if (el) el.focus(); } };
      err.hidden = true;
      var o = { amount: $("#pf_amount", f).value, date: $("#pf_date", f).value, time: $("#pf_time", f).value, method: $("#pf_method", f).value, conf: $("#pf_conf", f).value,
        full: !!($("#pf_full", f) && $("#pf_full", f).checked), partOnly: !!($("#pf_part", f) && $("#pf_part", f).checked) };
      var nn = now(), rec, files;
      if (editing) {
        var cur = S.pays.filter(function (x) { return x.id === payment.id; })[0] || payment;
        var others = S.pays.filter(function (x) { return x.id !== payment.id; });
        o.editing = true; /* a date that is paid in full can still have its payments edited (#6) */
        var r0 = E.makePayment(b, due, others, o, nn, payment.id);
        if (!r0.ok) return fail(r0.msg, r0.field ? "pf_" + r0.field : null);
        try { files = await prepareFiles($("#pf_file", f).files, false); } catch (ex) { return fail(ex.message, "pf_file"); }
        rec = Object.assign({}, cur, r0.payment, { fileIds: (cur.fileIds || []).concat(files.map(function (x) { return x.id; })), createdAt: cur.createdAt, updatedAt: new Date().toISOString() });
        if (!rec.timeAdjusted) delete rec.enteredTime;
        if (await safeWrite([{ store: "payments", put: rec }].concat(files.map(function (x) { return { store: "files", put: x }; })), payExists(payment.id))) {
          S.pays = others.concat([rec]); files.forEach(function (x) { S.files[x.id] = { id: x.id, name: x.name, type: x.type, size: x.size, createdAt: x.createdAt }; });
          sh.close(); toast("Payment updated."); refreshOpenBill(b.id);
        }
        return;
      }
      var fb = billById(b.id) || b;
      if (!E.isOccurrence(fb, due, S.pays)) return fail(DUE_CHANGED); /* B1.4 (B1) */
      var r = E.makePayment(b, due, S.pays, o, nn, uid("p_"));
      if (!r.ok) return fail(r.msg, r.field ? "pf_" + r.field : null);
      try { files = await prepareFiles($("#pf_file", f).files, false); } catch (ex) { return fail(ex.message, "pf_file"); }
      rec = r.payment; rec.fileIds = files.map(function (x) { return x.id; });
      if (rec.enteredTime === undefined) delete rec.enteredTime;
      $("#pf_save", f).disabled = true;
      /* the double-pay check is repeated INSIDE the save, against what is really stored (another window may have paid) */
      var ok = await safeWrite([{ store: "payments", put: rec }].concat(files.map(function (x) { return { store: "files", put: x }; })), payGuard(b, due));
      $("#pf_save", f).disabled = false;
      if (!ok) { sh.close(); return; }
      S.pays = S.pays.concat([rec]); files.forEach(function (x) { S.files[x.id] = { id: x.id, name: x.name, type: x.type, size: x.size, createdAt: x.createdAt }; });
      askPersist();
      sh.close();
      var pi2 = E.paidInfo(b, due, S.pays);
      refreshOpenBill(b.id);
      if (!pi2.paid) toast("Part payment saved. " + E.money(pi2.remaining) + " still due.", 6000);
      else if (b.interval === "once" && calSentAny(b).length) {
        ask("Paid!", "<p>This was a one-time bill. If you like, remove it from your calendar: open the event and tap <b>Delete</b>.</p>", [{ label: "OK", value: 1, kind: "primary" }]);
      } else toast(rec.timeAdjusted ? "Paid. That time doesn't exist on this day because of the clock change, so it was saved as " + E.niceTime(rec.paidTime) + "." : (calSentAny(b).length ? "Paid. Your calendar reminder stays for the next due date — nothing to do." : "Paid. Nice work!"), 6000);
    });
  }
  /* B1.4 (H3): change the amount of one due date (any date, also a past or partly paid one) */
  async function changeDateAmount(billId, due) {
    var b = billById(billId); if (!b) return;
    var cur = E.amountDue(b, due), has = E.hasDateAmount(b, due);
    var sh = sheet("Change amount", '<form id="daForm" novalidate><p><b>' + esc(b.name) + "</b> · " + esc(E.niceDate(due)) + '</p><label for="da_amount">Amount for this date ($)</label><input id="da_amount" inputmode="decimal" autocomplete="off" value="' + (cur > 0 ? E.r2(cur).toFixed(2) : "") + '">' +
      '<p class="hint">Only this due date changes. Other dates keep their amount.</p><p class="err" id="da_err" role="alert" hidden></p><div class="actions"><button type="submit" class="primary" id="da_save">Save amount</button>' +
      (has ? '<button type="button" id="da_reset">Use the normal amount</button>' : "") + '<button type="button" data-act="close">Cancel</button></div></form>');
    var save = async function (val) {
      var nb = clone(b); nb.dateAmounts = Object.assign({}, nb.dateAmounts || {});
      if (val === null) delete nb.dateAmounts[due]; else nb.dateAmounts[due] = val;
      nb.updatedAt = new Date().toISOString();
      /* B1.5 (#7): never silently turn a paid date into an owed one */
      var was = E.paidInfo(b, due, S.pays), will = E.paidInfo(nb, due, S.pays);
      if (was.paid && !will.paid) {
        var st = E.status(nb, due, S.pays, now());
        var go = await ask("Change this amount?", "<p>" + esc(E.shortDate(due)) + " is marked paid. With " + esc(E.money(E.amountDue(nb, due))) + ", " + esc(E.money(will.remaining)) + " will still be owed and it will show as " + (st.code === "overdue" ? "overdue" : "due") + ". Change it?</p>",
          [{ label: "Change amount", value: 1, kind: "primary" }, { label: "Cancel", value: 0 }]);
        if (!go) return;
      }
      if (await billWrite([[nb, b]], [], dueGuard(billId, due))) { replaceBill(nb); sh.close(); toast(val === null ? "Back to the normal amount." : "Amount changed for " + E.shortDate(due) + "."); refreshOpenBill(); }
    };
    $("#daForm", sh.el).addEventListener("submit", function (e) {
      e.preventDefault(); var r = E.parseAmount($("#da_amount", sh.el).value), er = $("#da_err", sh.el);
      if (r.error) { er.textContent = r.error; er.hidden = false; return; }
      save(r.value);
    });
    var rs = $("#da_reset", sh.el); if (rs) rs.addEventListener("click", function () { save(null); });
  }
  async function skipDue(billId, due) {
    var b = billById(billId); if (!b) return;
    var a = await ask("Skip this due date?", "<p>Skip <b>" + esc(b.name) + "</b> for " + esc(E.niceDate(due)) + "? It won't count as owed.</p>", [{ label: "Skip it", value: 1, kind: "primary" }, { label: "Cancel", value: 0 }]);
    if (!a) return;
    var nb = clone(b); if (nb.skipped.indexOf(due) === -1) nb.skipped.push(due); nb.skipped.sort(); nb.owed = (nb.owed || []).filter(function (d) { return d !== due; }); nb.updatedAt = new Date().toISOString();
    if (await billWrite([[nb, b]], [], dueGuard(billId, due))) { replaceBill(nb); toast("Skipped " + E.shortDate(due) + "."); refreshOpenBill(billId); }
  }
  async function unskip(billId, due) {
    var b = billById(billId); if (!b) return;
    var nb = clone(b); nb.skipped = nb.skipped.filter(function (d) { return d !== due; });
    if (!E.inSchedule(nb, due) && nb.owed.indexOf(due) === -1) nb.owed.push(due);
    nb.beforeTracking = (nb.beforeTracking || []).filter(function (d) { return d !== due; });
    if (await billWrite([[nb, b]])) { replaceBill(nb); toast("Skip undone."); refreshOpenBill(billId); }
  }
  async function snooze(billId, due) {
    var b = billById(billId); if (!b) return;
    var a = await ask("Snooze reminder", "<p>Hide <b>" + esc(b.name) + "</b> (" + esc(E.shortDate(due)) + ") from “Needs attention” for a while.</p>", [{ label: "1 hour", value: "1h" }, { label: "Until tomorrow morning", value: "tomorrow" }, { label: "3 days", value: "3d" }, { label: "Cancel", value: null }]);
    if (!a) return;
    var nb = clone(b); nb.snoozes = nb.snoozes || {}; nb.snoozes[due] = E.snoozeUntil(a, Date.now());
    Object.keys(nb.snoozes).forEach(function (k) { if (Date.parse(nb.snoozes[k]) < Date.now()) delete nb.snoozes[k]; });
    if (await billWrite([[nb, b]], [], dueGuard(billId, due))) { replaceBill(nb); toast("Snoozed until " + new Date(nb.snoozes[due]).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) + "."); refreshOpenBill(billId); }
  }
  async function openLink(billId) {
    var b = billById(billId); if (!b) return; var l = E.checkLink(b.payLink); if (!l.ok || !l.url) return;
    var a = await ask("Open " + l.host + "?", "<p>This opens the website <b>" + esc(l.host) + "</b> in your browser.</p><p class=\"small muted\">Check that this is the company you pay. This app never sees your passwords or payments.</p>", [{ label: "Open " + l.host, value: 1, kind: "primary" }, { label: "Cancel", value: 0 }]);
    if (a) window.open(l.url, "_blank", "noopener");
  }

  /* ---------------- delete bill ---------------- */
  async function deleteBill(id) {
    var b = billById(id); if (!b) return;
    var nPay = E.paysFor(S.pays, id).length;
    /* a bill with no payments has no history to keep, so it is simply removed (#19) */
    var a = await ask("Delete “" + b.name + "”?", "<p>Delete this bill? " + (nPay ? "Its " + nPay + " payment" + (nPay === 1 ? "" : "s") + " can stay under “Past bills”." : "") + "</p>",
      nPay ? [{ label: "Delete bill, keep payment history", value: "keep", kind: "primary" }, { label: "Delete bill and all its payments", value: "all", kind: "danger" }, { label: "Cancel", value: null }]
        : [{ label: "Delete bill", value: "all", kind: "danger" }, { label: "Cancel", value: null }]);
    if (!a) return;
    var sent = calSentAny(b), nb;
    if (a === "keep") {
      nb = clone(b); nb.deletedAt = new Date().toISOString();
      if (!(await billWrite([[nb, b]]))) return;
      replaceBill(nb);
    } else {
      var ps = E.paysFor(S.pays, id), fids = (b.fileIds || []).slice(); ps.forEach(function (p) { fids = fids.concat(p.fileIds || []); });
      var ops = [{ store: "bills", del: id }].concat(ps.map(function (p) { return { store: "payments", del: p.id }; })).concat(fids.map(function (f) { return { store: "files", del: f }; }));
      if (!(await safeWrite(ops, { reads: [{ store: "bills", key: id }], test: function (r) { return revCheck(r[0], b); } }))) return;
      S.bills = S.bills.filter(function (x) { return x.id !== id; }); S.pays = S.pays.filter(function (p) { return p.billId !== id; }); fids.forEach(function (f) { delete S.files[f]; });
    }
    closeAll(); render(); toast("Deleted “" + b.name + "”.");
    if (sent.length) removeFromCalendarSheet(b, sent);
  }
  async function purgeBill(id) {
    var b = billById(id); if (!b) return;
    var a = await ask("Delete for good?", "<p>This removes <b>" + esc(b.name) + "</b> and all its payments and attachments from this phone.</p>", [{ label: "Delete for good", value: 1, kind: "danger" }, { label: "Cancel", value: 0 }]);
    if (!a) return;
    var ps = E.paysFor(S.pays, id), fids = (b.fileIds || []).slice(); ps.forEach(function (p) { fids = fids.concat(p.fileIds || []); });
    var ops = [{ store: "bills", del: id }].concat(ps.map(function (p) { return { store: "payments", del: p.id }; })).concat(fids.map(function (f) { return { store: "files", del: f }; }));
    if (!(await safeWrite(ops, { reads: [{ store: "bills", key: id }], test: function (r) { return revCheck(r[0], b); } }))) return;
    S.bills = S.bills.filter(function (x) { return x.id !== id; }); S.pays = S.pays.filter(function (p) { return p.billId !== id; }); fids.forEach(function (f) { delete S.files[f]; });
    closeAll(); render(); toast("Deleted for good.");
  }
  async function deleteFile(id, kind, owner) {
    var a = await ask("Remove attachment?", "<p>Remove this attachment from the app?</p>", [{ label: "Remove", value: 1, kind: "danger" }, { label: "Cancel", value: 0 }]);
    if (!a) return;
    if (kind === "bill") {
      var base = billById(owner), nb = clone(base); nb.fileIds = (nb.fileIds || []).filter(function (x) { return x !== id; });
      if (await billWrite([[nb, base]], [{ store: "files", del: id }])) { replaceBill(nb); delete S.files[id]; refreshOpenBill(owner); }
    } else if (kind === "pay") { /* B1.1 (#19): remove a receipt from an existing payment */
      var p = S.pays.filter(function (x) { return x.id === owner; })[0]; if (!p) return;
      var np = Object.assign({}, p, { fileIds: (p.fileIds || []).filter(function (x) { return x !== id; }), updatedAt: new Date().toISOString() });
      if (await safeWrite([{ store: "payments", put: np }, { store: "files", del: id }], { reads: [{ store: "payments", key: p.id }], test: function (r) { return r[0] ? null : "This payment was deleted in another window."; } })) {
        S.pays = S.pays.map(function (x) { return x.id === np.id ? np : x; }); delete S.files[id];
        /* N10: update the receipts list inside the open Edit payment form; the bill sheet behind it redraws in place */
        stack.forEach(function (sh) {
          if (sh.payId !== np.id) return;
          var box = sh.el.querySelector("#pf_thumbs"); if (box) { box.innerHTML = thumbsHtml(np.fileIds, "pay", np.id, true); fillThumbs(box); }
          sh.paySig = JSON.stringify(E.paysFor(S.pays, np.billId, np.due));
        });
        refreshOpenBill();
      }
    }
  }

  /* ---------------- calendars ---------------- */
  function googleNotice() {
    return '<div class="card soft"><p><b>Google uses its own notification times, not the ones you set here.</b> After saving, open the event in Google Calendar → Notifications to set them.</p>' +
      '<details><summary>Show me how</summary><p class="small"><b>iPhone (Google Calendar app):</b></p><ol class="steps small"><li>Open Google Calendar and tap the bill event.</li><li>Tap the pencil (Edit).</li><li>Tap <b>Add notification</b> and pick a time, like “1 day before”.</li><li>Tap <b>Save</b>, then choose <b>All events</b>.</li></ol>' +
      '<p class="small"><b>Android (Google Calendar app):</b></p><ol class="steps small"><li>Open Google Calendar and tap the bill event.</li><li>Tap the pencil (Edit).</li><li>Tap <b>Add notification</b> and pick a time.</li><li>Tap <b>Save</b>, then choose <b>All events</b>.</li></ol></details></div>';
  }
  async function chooseCalendar() {
    var a = await ask("Which calendar do you use?", "<p>Bills will be added to this calendar. You can change it later in Settings.</p>", [{ label: "Apple / iPhone (iCloud)", value: "apple" }, { label: "Google", value: "google" }, { label: "Both", value: "both" }]);
    if (a && await saveSettingsSafe({ calendar: a })) return a;
    return null;
  }
  async function saveSettingsSafe(p) {
    try { await saveSettings(p); return true; }
    catch (e) {
      if (e && e.guard) { toast(e.message, 7000); return false; } /* read-only: refuse, change nothing (N9) */
      S.settings = Object.assign({}, S.settings, p); storageFailed(e); return false;
    }
  }
  /* B1.4 (L2): building calendar data never takes the app down — any failure becomes a plain message */
  async function calendarSheet(ids, opts) {
    try { return await calendarSheetInner(ids, opts); }
    catch (e) { console.warn("[FBT] calendar", e); toast("The calendar entry couldn't be made: " + (e && e.message || e), 7000); }
  }
  async function calendarSheetInner(ids, opts) {
    opts = opts || {};
    if (!calTargets().length) { if (!(await chooseCalendar())) return; }
    var bills = ids.map(billById).filter(function (b) { return b && !b.deletedAt && E.startOf(b); });
    if (!bills.length) { toast("Add a bill first."); return; }
    var t = calTargets(), h = "", many = bills.length > 1;
    if (opts.update) h += '<p><b>You changed this bill.</b> Update your calendar so the reminder matches.</p>';
    if (t.indexOf("apple") !== -1) {
      var resend = bills.some(function (b) { return b.cal && b.cal.apple && b.cal.apple.lastSentAt; });
      h += '<div class="card"><h3>Apple / iPhone calendar</h3><ol class="steps small"><li>Tap the button below.</li><li>Your iPhone shows the bill' + (many ? "s" : "") + '. Tap <b>Add' + (many ? " All" : "") + '</b> (or <b>Add to Calendar</b>).</li><li>Pick your <b>iCloud</b> calendar if it asks.</li></ol>' +
        (resend ? '<p class="small">Your iPhone may add a second copy. If you see two, delete the old one.</p>' : "") +
        (t.length === 2 ? '<p class="small muted">If your iPhone also shows Google Calendar, pick the iCloud one here — Google gets its own button below.</p>' : "") +
        '<button class="primary block" data-act="ics-send">' + (resend ? "Send the update to my iPhone calendar" : "Add to my iPhone calendar") + "</button></div>";
    }
    if (t.indexOf("google") !== -1) {
      h += '<div class="card"><h3>Google Calendar</h3>' + googleNotice();
      bills.forEach(function (b) {
        var g = b.cal && b.cal.google; if (!opts.update || !g || !g.lastSentAt) return;
        var k = gState(b).stale.length; if (!k) return; /* B1.2 (N3): say exactly how many old events to delete */
        h += '<p class="gdel"><b>Delete the ' + (k === 1 ? "old event" : k + " old events") + " named “" + esc(E.eventTitle(b)) + "” in Google Calendar, then tap Add again.</b></p>";
      });
      h += (many ? '<p class="small">Google adds one bill at a time. Tap each button.</p>' : "");
      bills.forEach(function (b) {
        var us = E.googleUrls(b, S.pays, now().date), gs = gState(b), parts = gParts(b), v = E.calVersion(b, S.pays);
        var chip = gs.complete ? '<span class="chip ok gchip">Added</span>' : gs.done ? '<span class="chip warn gchip">' + gs.done + " of " + gs.total + " added</span>" : "";
        h += '<div class="item"><div class="main"><b>' + esc(b.name) + "</b> " + chip + (us.length > 1 ? '<div class="small muted">Google needs ' + us.length + " events for this bill. Tap each button.</div>" : "") + '<div class="actions">' +
          us.map(function (u) { var on = parts[u.uid] === v; return '<a class="btn" target="_blank" rel="noopener" href="' + esc(u.url) + '" data-act="g-sent" data-id="' + esc(b.id) + '" data-uid="' + esc(u.uid) + '">' + (on ? "Added ✓ " : "") + "Add to Google" + (us.length > 1 ? " (" + u.n + " of " + u.of + ")" : "") + "</a>"; }).join("") + "</div></div></div>";
      });
      h += "</div>";
    }
    h += '<p class="small muted">Nothing is sent anywhere but your own calendar. The app never sends email.</p>';
    var sh = sheet(many ? "Add all bills to my calendar" : "Add to my calendar", h);
    var btn = sh.el.querySelector('[data-act="ics-send"]');
    if (btn) btn.addEventListener("click", async function (e) {
      e.stopPropagation();
      var fresh = bills.map(function (b) { return billById(b.id); }).filter(Boolean);
      var tNow = Date.now(), seqs = {};
      /* B1.6 (#4): SEQUENCE = max(stored + 1, minutes since 2026-01-01) — never lower than anything sent before, on any phone */
      var seqOf = function (b) { if (!(b.id in seqs)) { var a = b.cal && b.cal.apple; seqs[b.id] = E.nextSeq(a && a.lastSentAt ? (a.seq || 0) : undefined, tNow); } return seqs[b.id]; };
      /* B1.2 (N3): events sent before that this schedule no longer makes are cancelled in the same file */
      var oldUidsOf = function (b) { return E.oldUidsFor(b); }; /* B1.7 (#1): each UID once; after a restore also the predicted later UIDs */ /* B1.6 (#4): after a restore, also the later schedule UIDs another phone may have sent */
      var r; try { r = E.buildIcs(fresh, { seqOf: seqOf, oldUidsOf: oldUidsOf, pays: S.pays, today: now().date }); } catch (ex) { toast("The calendar file couldn't be made: " + ex.message, 7000); return; }
      var nbs = fresh.map(function (b) { var nb = clone(b); nb.cal = nb.cal || {}; nb.cal.apple = { lastSentAt: new Date().toISOString(), sentVersion: E.calVersion(b, S.pays), seq: seqOf(b), uids: E.cleanUids(E.uidsOf(b, S.pays, now().date), now().date), ex: E.exDates(b, S.pays, now().date) }; /* B1.7 (#3): EXDATEs sent */
        if (b.cal && b.cal.apple && b.cal.apple.restored) nb.cal.apple.restored = true; return [nb, b]; });
      if (!(await billWrite(nbs))) return;
      nbs = nbs.map(function (x) { return x[0]; });
      nbs.forEach(replaceBill);
      saveFile(many ? "family-bills.ics" : "bill-" + slug(fresh[0].name) + ".ics", "text/calendar", r.text);
      btn.textContent = "Sent ✓ — tap again to send again"; render();
      toast("Calendar file ready (" + r.events + " event" + (r.events === 1 ? "" : "s") + ").", 6000);
    });
    sh.el.addEventListener("click", async function (e) {
      var a = e.target.closest('[data-act="g-sent"]'); if (!a) return;
      e.stopPropagation(); /* let the link open; just record it */
      var b = billById(a.getAttribute("data-id")); if (!b) return;
      /* R7: record only the event whose button was tapped; "Added" once every part is in */
      var uidT = a.getAttribute("data-uid"), v = E.calVersion(b, S.pays), parts = clone(gParts(b)), cur = E.uidsOf(b, S.pays, now().date);
      parts[uidT] = v;
      var nb = clone(b); nb.cal = nb.cal || {};
      var complete = cur.every(function (u) { return parts[u] === v; });
      if (complete) Object.keys(parts).forEach(function (u) { if (cur.indexOf(u) === -1 || parts[u] !== v) delete parts[u]; });
      nb.cal.google = { lastSentAt: new Date().toISOString(), sentVersion: complete ? v : (b.cal && b.cal.google && b.cal.google.sentVersion) || "", parts: parts, uids: Object.keys(parts) };
      if (await billWrite([[nb, b]])) {
        replaceBill(nb); render();
        a.textContent = "Added ✓ " + a.textContent.replace(/^Added ✓ /, "");
        var gs = gState(nb), item = a.closest(".item"), ch = item && item.querySelector(".gchip");
        var html = gs.complete ? '<span class="chip ok gchip">Added</span>' : '<span class="chip warn gchip">' + gs.done + " of " + gs.total + " added</span>";
        if (ch) ch.outerHTML = html; else if (item) item.querySelector("b").insertAdjacentHTML("afterend", " " + html);
      }
    });
  }
  function removeFromCalendarSheet(b, sent) {
    var h = "<p><b>" + esc(b.name) + "</b> may still be in your calendar.</p>";
    if (sent.indexOf("apple") !== -1) h += '<div class="card"><h3>iPhone calendar</h3><p class="small">Tap the button to send a “cancel” to your calendar. If the event is still there afterwards, open it, tap <b>Delete Event</b>, then <b>Delete All Future Events</b>.</p><button class="primary block" data-act="ics-cancel">Remove from my iPhone calendar</button></div>';
    if (sent.indexOf("google") !== -1) h += '<div class="card"><h3>Google Calendar</h3><ol class="steps small"><li>Open Google Calendar and tap the bill event.</li><li>Tap ⋮ (or the trash can) and <b>Delete</b>.</li><li>Choose <b>All events</b>.</li></ol></div>';
    var sh = sheet("Remove from calendar", h);
    var btn = sh.el.querySelector('[data-act="ics-cancel"]');
    if (btn) btn.addEventListener("click", function (e) {
      e.stopPropagation();
      try { cancelFile(); } catch (ex) { toast("The calendar file couldn't be made: " + ex.message, 7000); }
    });
    function cancelFile() { /* every UID ever sent for this bill (and, after a restore, the later ones another phone may have sent) */
      var ap = b.cal.apple || {}, uids = E.oldUidsFor(b).concat(E.uidsOf(b, S.pays, now().date));
      var r = E.cancelIcs([{ name: b.name, uids: uids, seq: ap.lastSentAt ? (ap.seq || 0) : undefined }], Date.now());
      saveFile("remove-" + slug(b.name) + ".ics", "text/calendar", r.text);
      btn.textContent = "Sent ✓";
    }
  }

  /* ---------------- backup / import / CSV ---------------- */
  function blobToB64(blob) {
    return new Promise(function (res, rej) { var fr = new FileReader(); fr.onload = function () { var s = String(fr.result); res(s.slice(s.indexOf(",") + 1)); }; fr.onerror = function () { rej(fr.error); }; fr.readAsDataURL(blob); });
  }
  function b64ToBlob(b64, type) { var bin = atob(b64), u = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new Blob([u], { type: type || "application/octet-stream" }); }
  async function exportBackup() {
    var files = [], failed = [];
    var all = [];
    try { all = S.db ? await getAll("files") : []; } catch (e) { all = []; failed.push(null); }
    for (var i = 0; i < all.length; i++) {
      var f = all[i];
      try {
        if (!(f.blob instanceof Blob)) throw new Error("missing");
        files.push({ id: f.id, name: f.name, type: f.type, size: f.size, createdAt: f.createdAt, original: !!f.original, data: await blobToB64(f.blob) });
      } catch (e) { failed.push(f.id); }
    }
    /* B1.1 (#11): never claim a full backup when attachments are missing */
    if (failed.length) {
      var n = failed.length, a = await ask("Some attachments couldn't be saved", "<p>" + n + " attachment" + (n === 1 ? "" : "s") + " couldn't be saved. Save the backup without " + (n === 1 ? "it" : "them") + "?</p><p class=\"small muted\">Your bills and payments are all included.</p>",
        [{ label: "Save without " + (n === 1 ? "it" : "them"), value: 1, kind: "primary" }, { label: "Cancel", value: 0 }]);
      if (!a) { toast("No backup was saved."); return; }
    }
    var keep = new Map(files.map(function (x) { return [x.id, 1]; }));
    var strip = function (o) { var c = Object.assign({}, o); c.fileIds = (o.fileIds || []).filter(function (id) { return keep.has(id); }); return c; };
    var settings = { calendar: S.settings.calendar || null };
    /* read-only (data from a newer version): the file keeps the stored version number, so it is never mislabelled (N9) */
    var data = E.makeBackup({ bills: S.bills.map(strip), payments: S.pays.map(strip), files: files, settings: settings, schema: S.readOnly && S.storedSchema ? S.storedSchema : E.SCHEMA }, now());
    var text;
    try { text = JSON.stringify(data, null, 1); saveFile("family-bills-backup-" + stamp() + ".json", "application/json", text); }
    catch (e) { await ask("No backup was saved", "<p>The backup file couldn't be made: " + esc(e.message) + "</p>", [{ label: "OK", value: 1, kind: "primary" }]); return; }
    if (!S.readOnly) await saveSettingsSafe({ lastBackupAt: new Date().toISOString() });
    render(); toast("Backup saved: " + plural(S.bills.length, "bill") + ", " + plural(S.pays.length, "payment") + ", " + plural(files.length, "attachment") + ".", 6000);
  }
  async function importBackup(file) {
    var text, o;
    try { text = await file.text(); } catch (e) { text = null; }
    try { o = JSON.parse(text); } catch (e) { o = null; }
    var v = o ? E.validateBackup(o) : { ok: false, errors: ["This file can't be read. Pick a .json backup made by this app."] };
    if (!v.ok) {
      await ask("Can't use this file", "<p><b>Nothing was changed.</b></p><ul>" + v.errors.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul>", [{ label: "OK", value: 1, kind: "primary" }]);
      return;
    }
    if (o.schema < E.SCHEMA) E.migrate(o, o.schema);
    var c = E.sanitizeBackup(o, now().date); /* B1.1 (#5 #2 #14): typed, defaulted, only real photos / PDFs, unsafe links removed */
    var notesHtml = c.notes.length ? '<div class="card soft small"><b>Fixed while reading the file:</b><ul>' + c.notes.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul></div>" : "";
    var nb0 = S.bills.length, empty = nb0 === 0 && S.pays.length === 0;
    /* B1.5: restore REPLACES what is on this phone (Merge was removed — the spec only needs a backup to move to a new phone).
       B1.6 (#8): on an empty phone there is nothing to replace, so it just asks to restore. */
    var a = await ask(empty ? "Restore this backup to this phone?" : "Replace everything on this phone with this backup?", "<p>The file has <b>" + plural(c.bills.length, "bill") + "</b>, <b>" + plural(c.payments.length, "payment") + "</b> and <b>" + plural(c.files.length, "attachment") + "</b>" + (typeof o.exportedAt === "string" && E.validDate(o.exportedAt.slice(0, 10)) ? ", saved " + esc(E.niceDate(o.exportedAt.slice(0, 10))) : "") + ".</p>" + notesHtml +
      (empty ? "" : "<p>This replaces the " + plural(nb0, "bill") + " on this phone. Save a backup of this phone first if you might want " + (nb0 === 1 ? "it" : "them") + ".</p>"), /* B1.7 (#6) */
      [empty ? { label: "Restore", value: "replace", kind: "primary" } : { label: "Replace all", value: "replace", kind: "danger" }, { label: "Cancel", value: null }]);
    if (!a) return;
    var ops = [], fileRecs;
    try { fileRecs = c.files.map(function (f) { return { id: f.id, name: f.name, type: f.type, size: f.size, createdAt: f.createdAt, original: f.original, blob: b64ToBlob(f.data, f.type) }; }); }
    catch (e) { await ask("Can't use this file", "<p><b>Nothing was changed.</b> An attachment in the file is damaged.</p>", [{ label: "OK", value: 1, kind: "primary" }]); return; }
    /* B1.5 (#5): each bill's calendar record = what this phone sent for the same bill + what the backup's phone sent, marked
       "needs updating"; the next update cancels every one of those events that the schedule no longer makes, with a higher
       SEQUENCE than anything sent before. The record is read inside the save, so a send in another window is not lost. */
    var settings = Object.assign({ key: "settings" }, S.settings, c.settings.calendar ? { calendar: c.settings.calendar } : {}), orphans = [];
    var guard = { reads: [{ store: "bills", all: true }], test: function (r) {
      var local = new Map((r[0] || []).map(function (x) { return [x.id, x]; })), inBk = {};
      c.bills.forEach(function (b) {
        inBk[b.id] = 1; var lb = local.get(b.id) || null;
        b.cal = E.restoreCal(lb, b);
        b.rev = Math.max(revOf(lb), revOf(b)) + 1; /* B1.6 (#5): a form left open in another window is refused as "changed in another window" */
      });
      /* B1.6 (#3): bills on this phone that were sent to a calendar and are not in the backup */
      orphans = [];
      (r[0] || []).forEach(function (x) {
        if (inBk[x.id] || !x.cal) return;
        var ap = x.cal.apple && x.cal.apple.lastSentAt ? x.cal.apple : null, gg = x.cal.google && x.cal.google.lastSentAt ? x.cal.google : null;
        if (!ap && !gg) return;
        orphans.push({ id: x.id, name: x.name, apple: ap ? E.cleanUids(E.oldUidsFor(x).concat(E.uidsOf(x, [], now().date))) : [], seq: ap ? ap.seq || 0 : undefined, google: !!gg });
      });
      settings.orphanCal = (S.settings.orphanCal || []).filter(function (o) { return !inBk[o.id] && !orphans.some(function (n) { return n.id === o.id; }); }).concat(orphans);
      return null;
    } };
    ops.push({ store: "bills", clear: true }, { store: "payments", clear: true }, { store: "files", clear: true });
    c.bills.forEach(function (b) { ops.push({ store: "bills", put: b }); });
    c.payments.forEach(function (p) { ops.push({ store: "payments", put: p }); });
    fileRecs.forEach(function (f) { ops.push({ store: "files", put: f }); });
    ops.push({ store: "meta", put: settings }, { store: "meta", put: { key: "schema", v: E.SCHEMA } });
    if (!(await safeWrite(ops, guard))) return;
    await loadAll(); closeAll(); render();
    var needCal = S.bills.filter(function (b) { return !b.deletedAt && calSentAny(b).length; }).length;
    var oa = orphans.filter(function (x) { return x.apple.length; }), og = orphans.filter(function (x) { return x.google; });
    if (true) { /* B1.7 (#2): always — the other phone's calendar events can't be seen from here */
      var btns = [{ label: "OK", value: 1, kind: "primary" }];
      if (oa.length) btns.unshift({ label: "Remove " + plural(oa.length, "bill") + " that " + (oa.length === 1 ? "isn't" : "aren't") + " in this backup from your iPhone calendar", value: "orphan-apple", kind: "primary" });
      var ans = await ask("Backup restored", (c.notes.length ? "<ul>" + c.notes.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul>" : "") +
        (needCal ? "<p>" + plural(needCal, "bill") + " had been added to a calendar. Open " + (needCal === 1 ? "it" : "each one") + " and tap <b>Update my calendar</b> so the calendar matches.</p>" : "") +
        '<p id="otherPhone">If you used this app on another phone after this backup was made, check your calendar for old reminders before adding bills again.</p>' + /* B1.7 (#2) */
        (orphans.length ? '<p id="orphanSum">' + esc(plural(orphans.length, "bill")) + " on this phone " + (orphans.length === 1 ? "was" : "were") + " in your calendar but " + (orphans.length === 1 ? "isn't" : "aren't") + " in this backup.</p>" : "") +
        (og.length ? "<p>Delete these events in Google Calendar: " + og.map(function (x) { return "“" + esc(E.eventTitle({ name: x.name })) + "”"; }).join(", ") + ".</p>" : "") +
        (orphans.length ? '<p class="small muted">This list stays in Settings → My calendar until you tap Done.</p>' : ""),
        btns);
      if (ans === "orphan-apple") orphanAppleFile();
    }
  }
  function csvBills() { saveFile("family-bills-" + stamp() + ".csv", "text/csv", "﻿" + E.billsCsv(S.bills, S.pays, now())); }
  function csvPays() {
    var from = $("#csvFrom").value, to = $("#csvTo").value;
    if (!E.validDate(from) || !E.validDate(to) || from > to) { toast("Pick a start and end date (start first)."); return; }
    saveFile("family-bill-payments-" + from + "-to-" + to + ".csv", "text/csv", "﻿" + E.paymentsCsv(S.bills, S.pays, from, to));
  }
  async function eraseAll() {
    var a = await ask("Erase everything?", "<p>This deletes every bill, payment and attachment on this phone. It can't be undone.</p><p>Save a backup first if you might want them back.</p>", [{ label: "Erase everything", value: 1, kind: "danger" }, { label: "Cancel", value: 0 }]);
    if (!a) return;
    if (!(await safeWrite([{ store: "bills", clear: true }, { store: "payments", clear: true }, { store: "files", clear: true }]))) return;
    S.bills = []; S.pays = []; S.files = {};
    render(); toast("Everything was erased.");
  }

  /* ---------------- alerts while open ---------------- */
  async function notifyOn() {
    if (typeof Notification === "undefined") return;
    var p; try { p = await Notification.requestPermission(); } catch (e) { p = Notification.permission; }
    if (p === "granted") { await saveSettingsSafe({ notify: true }); toast("Alerts are on while the app is open. Calendar reminders are still the dependable ones."); }
    else toast("Alerts were not allowed. Calendar reminders still work.");
    render();
  }
  function checkNotify() {
    if (!S.settings.notify || typeof Notification === "undefined" || Notification.permission !== "granted" || document.hidden) return;
    var n = now(), c = snap().c;
    c.attention.forEach(function (i) {
      var key = i.bill.id + "|" + i.due + "|" + n.date; if (S.notified[key]) return; S.notified[key] = 1;
      var title = i.bill.name + ": " + i.st.label, body = E.niceDate(i.due) + " · " + amountLine(i.bill, i.due);
      try {
        if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.ready.then(function (r) { r.showNotification(title, { body: body, tag: key, icon: "icon-192.png" }); });
        else new Notification(title, { body: body, tag: key, icon: "icon-192.png" });
      } catch (e) { /* some phones only allow alerts from the installed app */ }
    });
  }

  /* ---------------- first run ---------------- */
  function onboarding() {
    var step = isStandalone() ? 2 : 1;
    var sh = sheet("Welcome", "", { full: true, noClose: true });
    var draw = function () {
      if (step === 1) {
        sh.body.innerHTML = '<p style="font-size:19px">Keep track of <b>your</b> bills: what\'s due, what\'s paid, and reminders in your calendar.</p>' +
          '<div class="card soft"><p><b>Your bills stay on this phone only.</b> No one else can see them — not even the person who sent you this link.</p></div>' +
          '<h3>First, put it on your Home Screen</h3>' + a2hsHtml() +
          '<div class="actions"><button class="primary block" id="ob_next">Next</button></div>';
        $("#ob_next", sh.el).onclick = function () { step = 2; draw(); };
      } else {
        sh.body.innerHTML = '<h3>Which calendar do you use?</h3><p class="small">Bill reminders go here. You can change this later in Settings.</p><div class="choice">' +
          [["apple", "Apple / iPhone (iCloud)"], ["google", "Google"], ["both", "Both"]].map(function (x) { return '<label><input type="radio" name="ob_cal" value="' + x[0] + '"' + (x[0] === (isAndroid() ? "google" : "apple") ? " checked" : "") + "> " + x[1] + "</label>"; }).join("") +
          '</div><div class="actions"><button class="primary block" id="ob_done">Start</button></div>';
        $("#ob_done", sh.el).onclick = async function () {
          var v = sh.el.querySelector('input[name="ob_cal"]:checked').value;
          await saveSettingsSafe({ calendar: v, onboarded: true });
          closeSheet(sh); render();
        };
      }
    };
    draw();
  }

  /* ---------------- events ---------------- */
  var ACT = {
    tab: function (t) { S.tab = t.getAttribute("data-tab"); closeAll(); render(); window.scrollTo(0, 0); },
    close: function (t) { var sh = stack.filter(function (x) { return x.el.contains(t); })[0] || topSheet(); if (sh) requestClose(sh); },
    "add-bill": function () { billForm(null); },
    "edit-bill": function (t) { billForm(billById(t.getAttribute("data-id"))); },
    "open-bill": function (t) { openBill(t.getAttribute("data-id")); },
    pay: function (t) { payForm(t.getAttribute("data-id"), t.getAttribute("data-due")); },
    "orphan-apple": function () { orphanAppleFile(); },
    "orphan-done": async function () { await saveSettingsSafe({ orphanCal: [] }); render(); },
    "amt-date": function (t) { changeDateAmount(t.getAttribute("data-id"), t.getAttribute("data-due")); },
    "edit-pay": function (t) { var p = S.pays.filter(function (x) { return x.id === t.getAttribute("data-id"); })[0]; if (p) payForm(p.billId, p.due, p); },
    skip: function (t) { skipDue(t.getAttribute("data-id"), t.getAttribute("data-due")); },
    unskip: function (t) { unskip(t.getAttribute("data-id"), t.getAttribute("data-due")); },
    snooze: function (t) { snooze(t.getAttribute("data-id"), t.getAttribute("data-due")); },
    "open-link": function (t) { openLink(t.getAttribute("data-id")); },
    "del-bill": function (t) { deleteBill(t.getAttribute("data-id")); },
    "purge-bill": function (t) { purgeBill(t.getAttribute("data-id")); },
    "view-file": function (t) { openFile(t.getAttribute("data-id")); },
    "del-file": function (t) { deleteFile(t.getAttribute("data-id"), t.getAttribute("data-kind"), t.getAttribute("data-owner")); },
    list: function (t) { showList(t.getAttribute("data-which")); },
    "cal-view": function (t) { S.calView = t.getAttribute("data-v"); render(); },
    "cal-move": function (t) {
      var d = +t.getAttribute("data-d"), c = S.calCursor;
      if (S.calView === "week") S.calCursor = E.addDays(c, 7 * d);
      else { S.calCursor = E.addMonthsAnchored(c.slice(0, 8) + "01", d, 1); S.calSel = S.calCursor; }
      render();
    },
    "cal-day": function (t) { S.calSel = t.getAttribute("data-d"); render(); },
    "cal-one": function (t) { calendarSheet([t.getAttribute("data-id")]); },
    "cal-all": function () { calendarSheet(activeBills().map(function (b) { return b.id; })); },
    "cal-choice": function (t) { saveSettingsSafe({ calendar: t.value }).then(function (ok) { if (ok) toast("Calendar saved."); render(); }); },
    "notify-on": function () { notifyOn(); },
    "notify-toggle": function (t) { saveSettingsSafe({ notify: t.checked }).then(render); },
    export: function () { exportBackup(); },
    import: function () { var i = $("#importFile"); i.value = ""; i.click(); },
    "csv-bills": function () { csvBills(); },
    "csv-pays": function () { csvPays(); },
    erase: function () { eraseAll(); }
  };
  document.addEventListener("click", function (e) {
    var t = e.target.closest("[data-act]"); if (!t) return;
    var a = t.getAttribute("data-act"); if (!ACT[a]) return;
    if (t.tagName === "A" || (t.tagName === "INPUT")) { ACT[a](t, e); return; }
    e.preventDefault(); ACT[a](t, e);
  });
  document.addEventListener("change", function (e) { if (e.target.id === "importFile" && e.target.files && e.target.files[0]) importBackup(e.target.files[0]); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") { var t = topSheet(); if (t && !t.noClose) requestClose(t); } });
  /* B1.1 (#3): another window saved -> re-read; coming back to the front -> re-read */
  if (BC) BC.onmessage = function (ev) { if (ev && ev.data && ev.data.from !== TAB_ID) reloadState(); };
  document.addEventListener("visibilitychange", function () { if (!document.hidden) reloadState(); });
  window.addEventListener("focus", function () { reloadState(); });
  /* once a minute: re-draw only if the day or something's status changed (#10) */
  var lastSig = "";
  setInterval(function () {
    if (document.hidden) return;
    var sig = statusSig();
    if (sig !== lastSig && !stack.length) render(); else checkNotify();
  }, 60000);

  /* ---------------- start ---------------- */
  /* B1.3 (R6): the page, engine.js and app.js must all be the same release; otherwise never start half-updated */
  function versionsMatch() {
    var tag = document.getElementById("app"), v = tag && (tag.getAttribute("src") || "").split("v=")[1];
    return E.VERSION === VERSION && (!v || v === VERSION);
  }
  async function start() {
    if (!versionsMatch()) {
      var view = $("#view"); view.innerHTML = '<div class="card" id="bootFail" role="alert"><h2>The app is being updated.</h2><p>Your bills are still saved on this phone. Reloading finishes the update.</p></div>';
      var btn = document.createElement("button"); btn.className = "primary block"; btn.type = "button"; btn.textContent = "Tap to reload";
      btn.addEventListener("click", function () { location.reload(); }); view.firstChild.appendChild(btn);
      return;
    }
    await loadAll();
    render();
    if (!S.settings.onboarded) onboarding();
    if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
      navigator.serviceWorker.register("./sw.js").catch(function (e) { console.warn("[FBT] offline mode not available", e && e.message); });
    }
    window.FBT.app.render = render; /* used by the performance test */
    window.FBT.app.ready = true;
  }
  start();
})();
