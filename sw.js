/* Family Bill Tracker — service worker 1.7.0 (generated from src/sw.template.js by assemble.py).
   Strategy (documented choice, B1.2 N4/N5):
   - Scripts are loaded by VERSIONED URLs (engine.js?v=1.7.0 ...). They are precached at install and served by their EXACT
     URL (no ignoreSearch), so a page can never be paired with scripts from another version.
   - The page: precached at install by THIS worker. At runtime navigations are NETWORK FIRST ({cache: "no-store"},
     4-second limit). A fresh page replaces the saved copy only when every versioned script it references is already in
     the cache; otherwise it is just shown (online) and the saved copy stays consistent for offline use.
   - Offline: the saved page + its scripts.
   - B1.3 (R6): every versioned script must contain `VERSION = "<its ?v=>"` before it is cached or served; a stale upload is
     answered with 503 so the page shows "Tap to reload" (boot.js), and a reload fetches it again with no-store.
   - B1.5 (#10): the previous cache is deleted only once THIS cache holds a page whose scripts are all in this same cache.
     If the page on the server still refers to other versions (files uploaded out of order), the page is not saved
     here, the old cache stays (with its own matching page and scripts, so offline still opens one consistent version) and
     the worker does not claim open pages. The old cache is removed the moment a complete page is saved.
   Your bills are NOT in this cache — they live in IndexedDB. */
var VERSION = "1.7.0";
var CACHE_VERSION = "fbt-v" + VERSION;
var SCRIPTS = ["./boot.js?v=" + VERSION, "./engine.js?v=" + VERSION, "./app.js?v=" + VERSION];
var PAGES = ["./", "./index.html"];
var ASSETS = ["./manifest.webmanifest", "./icon.svg", "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png"].concat(SCRIPTS);

/* B1.3 (R6): a script is only cached (or served) if its text carries the version its URL asks for, so a half-finished
   upload can never pair a new page with an old script */
function versionOf(url) { var m = /[?&]v=([0-9.]+)/.exec(url); return m ? m[1] : null; }
function verified(url, res) {
  var want = versionOf(url);
  if (!want || !/\.js(\?|$)/.test(url)) return Promise.resolve(res);
  return res.clone().text().then(function (t) { if (t.indexOf('VERSION = "' + want + '"') === -1) throw new Error("wrong version: " + url); return res; });
}
/* the script URLs a page refers to */
function scriptRefs(html) {
  var re = /<script[^>]+src="([^"]+\?v=[^"]+)"/g, m, urls = [];
  while ((m = re.exec(html))) urls.push(new URL(m[1], self.registration.scope).href);
  return urls;
}
self.addEventListener("install", function (e) {
  e.waitUntil(caches.open(CACHE_VERSION).then(function (c) {
    return Promise.all(ASSETS.map(function (a) { return fetch(a, { cache: "no-store" }).then(function (r) { if (!r.ok) throw new Error(a); return verified(a, r); }).then(function (r) { return c.put(a, r); }); }))
      .then(function () {
        return fetch("./", { cache: "no-store" }).then(function (r) { if (!r.ok) throw new Error("page"); return r.text(); }).then(function (html) {
          return pageIsComplete(html).then(function (ok) { if (ok) return savePage(html); }); /* else: the old cache keeps serving its own page */
        });
      });
  }).then(function () { return self.skipWaiting(); }));
});
function hasCompletePage() {
  return caches.open(CACHE_VERSION).then(function (c) { return c.match("./index.html"); }).then(function (r) { return r ? r.text().then(pageIsComplete) : false; });
}
function dropOldCaches() {
  return caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf("fbt-") === 0 && k !== CACHE_VERSION; }).map(function (k) { return caches.delete(k); }));
  });
}
self.addEventListener("activate", function (e) {
  e.waitUntil(hasCompletePage().then(function (ok) {
    if (!ok) return; /* keep the previous version's cache and don't take over open pages yet */
    return dropOldCaches().then(function () { return self.clients.claim(); });
  }));
});
function timeout(ms) { return new Promise(function (_, rej) { setTimeout(function () { rej(new Error("timeout")); }, ms); }); }
/* every versioned script a page refers to must already be cached before that page may be saved */
/* the newest page seen from the network that could not be saved yet (its scripts were still loading) */
var pendingPage = null;
function savePage(html) {
  return caches.open(CACHE_VERSION).then(function (c) {
    var h = { headers: { "Content-Type": "text/html; charset=utf-8" } };
    return Promise.all([c.put("./index.html", new Response(html, h)), c.put("./", new Response(html, h))]);
  });
}
/* a complete page of this version is saved: the previous version's cache is no longer needed (B1.5 #10) */
function savePageAndHandOff(html) { return savePage(html).then(hasCompletePage).then(function (ok) { if (ok) return dropOldCaches(); }); }
function trySavePending() {
  if (!pendingPage) return Promise.resolve();
  var html = pendingPage;
  return pageIsComplete(html).then(function (ok) { if (ok && pendingPage === html) { pendingPage = null; return savePageAndHandOff(html); } });
}
function pageIsComplete(html) {
  var urls = scriptRefs(html);
  if (!urls.length) return Promise.resolve(false);
  return caches.open(CACHE_VERSION).then(function (c) { return Promise.all(urls.map(function (u) { return c.match(u); })); })
    .then(function (hits) { return hits.every(Boolean); });
}
self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  var isPage = req.mode === "navigate" || /\/(index\.html)?$/.test(url.pathname);
  if (isPage) {
    e.respondWith(Promise.race([fetch(req, { cache: "no-store" }), timeout(4000)]).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        e.waitUntil(copy.text().then(function (html) { pendingPage = html; return trySavePending(); }).catch(function () {}));
      }
      return res;
    }).catch(function () {
      return caches.match("./index.html").then(function (r) { return r || caches.match("./"); });
    }));
    return;
  }
  /* scripts and other files: the exact URL from the cache, else the network (versioned scripts are kept once fetched) */
  e.respondWith(caches.match(req).then(function (hit) {
    if (hit) return hit;
    var versioned = /\.js$/.test(url.pathname) && url.searchParams.has("v");
    return fetch(req, versioned ? { cache: "no-store" } : undefined).then(function (res) {
      if (!versioned || !res || !res.ok) return res;
      return verified(req.url, res).then(function (ok) {
        var copy = ok.clone();
        e.waitUntil(caches.open(CACHE_VERSION).then(function (c) { return c.put(req, copy); }).then(trySavePending)); /* the page may now be complete */
        return ok;
      }, function () { /* wrong file uploaded so far: don't cache it; the page's boot guard offers "Tap to reload" */
        return new Response("/* not this version yet */", { status: 503, headers: { "Content-Type": "text/javascript" } });
      });
    });
  }));
});
self.addEventListener("notificationclick", function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window" }).then(function (cs) { if (cs.length) return cs[0].focus(); return self.clients.openWindow("./"); }));
});
