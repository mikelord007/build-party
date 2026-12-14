// Build Party front door: forward to the game when it is up, show the nap card when it is not.
// Its only network request is GET <game>/api/health/public (wildcard CORS, fixed body).
(function () {
  "use strict";
  var EVERY = 15; // seconds between checks while the game is down
  var TIMEOUT = 6000; // ms per health check
  var body = document.body;
  var next = document.getElementById("next");
  var retry = document.getElementById("retry");
  var timer = null;
  var busy = false;

  function gameOrigin() {
    try {
      var u = new URL(String(window.BP_GAME_URL || ""));
      return u.protocol === "https:" ? u.origin : null;
    } catch (e) {
      return null;
    }
  }

  // Where to go inside the game: ?to=/play/<id> or the path this page was opened at (/join#token,
  // /play/<id>). Only same-game relative paths: one leading "/", no "//", no backslashes or control chars.
  function targetPath() {
    var to = new URLSearchParams(location.search).get("to");
    var p = to !== null ? to : location.pathname === "/" || location.pathname === "/index.html" ? "/" : location.pathname + location.search;
    if (!/^\/(?![\/\\])/.test(p) || /[\\\u0000-\u001f\u007f]/.test(p)) p = "/";
    var hash = location.hash && !/[\u0000-\u001f\u007f]/.test(location.hash) ? location.hash : "";
    return p + hash;
  }

  function destination(origin) {
    var u = new URL(targetPath(), origin);
    return u.origin === origin ? u.href : origin + "/";
  }

  function setState(s) {
    body.classList.remove("is-up", "is-down", "is-checking", "is-rechecking");
    body.classList.add(s);
  }

  function check() {
    var origin = gameOrigin();
    if (!origin) return down("This front door has no game address configured yet.");
    if (busy) return;
    busy = true;
    clearInterval(timer);
    if (!body.classList.contains("is-down")) setState("is-checking");
    else {
      next.textContent = "Checking now…";
      body.classList.add("is-rechecking"); // styling hook: the mascot peeks with one eye
    }
    var ctl = "AbortController" in window ? new AbortController() : null;
    var t = setTimeout(function () { if (ctl) ctl.abort(); }, TIMEOUT);
    fetch(origin + "/api/health/public", {
      method: "GET",
      headers: { "ngrok-skip-browser-warning": "1" },
      credentials: "omit",
      cache: "no-store",
      mode: "cors",
      referrerPolicy: "no-referrer",
      signal: ctl ? ctl.signal : undefined,
    })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        clearTimeout(t);
        busy = false;
        if (j && j.ok === true) {
          setState("is-up");
          location.replace(destination(origin));
        } else down();
      })
      .catch(function () {
        clearTimeout(t);
        busy = false;
        down();
      });
  }

  function down(message) {
    setState("is-down");
    var left = EVERY;
    var tick = function () {
      // The visible line ticks every second; the hidden live region updates every 5 s so screen
      // readers are not flooded.
      var text = message || "Checking again in " + left + " s.";
      next.textContent = text;
      var sr = document.getElementById("next-sr");
      if (sr && (message || left % 5 === 0)) sr.textContent = text;
      if (left <= 0) return check();
      left -= 1;
    };
    clearInterval(timer);
    tick();
    if (!message) timer = setInterval(tick, 1000);
  }

  retry.addEventListener("click", check);
  check();
})();
