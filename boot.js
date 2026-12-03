/* Family Bill Tracker — boot guard (B1.2 N4/N5). A separate file so the Content-Security-Policy needs no inline script.
   If the app hasn't finished starting 8 seconds after the page loaded, show a plain reload button instead of a blank or
   half-drawn screen. (If even this file can't load, index.html shows its own "tap to reload" link after a few seconds.) */
(function () {
  "use strict";
  var VERSION = "1.7.0"; /* checked by the service worker before this file is cached (B1.3 R6) */
  function failed() {
    if (window.FBT && window.FBT.app && window.FBT.app.ready) return;
    var v = document.getElementById("view"); if (!v) return;
    var box = document.createElement("div"); box.className = "card"; box.id = "bootFail"; box.setAttribute("role", "alert");
    var h = document.createElement("h2"); h.textContent = "The app didn't finish loading.";
    var p = document.createElement("p"); p.textContent = "Your bills are still saved on this phone. Reloading usually fixes it.";
    var b = document.createElement("button"); b.className = "primary block"; b.type = "button"; b.textContent = "Tap to reload";
    b.addEventListener("click", function () { location.reload(); });
    box.appendChild(h); box.appendChild(p); box.appendChild(b);
    v.innerHTML = ""; v.appendChild(box);
  }
  function arm() { setTimeout(failed, 8000); }
  if (document.readyState === "complete") arm(); else window.addEventListener("load", arm);
})();
