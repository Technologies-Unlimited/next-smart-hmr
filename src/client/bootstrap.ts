/**
 * Returns an inline JavaScript string that:
 * 1. Sets up window.__SMART_HMR_STATE__
 * 2. Wraps window.WebSocket to intercept HMR connections
 * 3. Connects to the Smart HMR watcher WebSocket
 * 4. Filters route-scoped HMR messages (serverComponentChanges,
 *    addedPage/removedPage) based on route relevance
 *
 * This script MUST execute before Next.js creates its HMR WebSocket.
 * It's injected via dangerouslySetInnerHTML in a <script> tag.
 *
 * Design notes (v1.2.0 multi-agent fixes + v1.3.0 audit fixes):
 *  - Matching unions a ROLLING WINDOW of recent watcher broadcasts (the
 *    watcher socket and Next's HMR socket are unsynchronized). The window
 *    prunes by age but ALWAYS retains the newest few broadcasts, so a slow
 *    compile's broadcast cannot expire before its push arrives (audit X5).
 *  - An unmatched serverComponentChanges on a VISIBLE tab is HELD briefly
 *    instead of suppressed instantly: Turbopack's push can beat the
 *    watcher's broadcast for fast recompiles; a fresher broadcast arriving
 *    within the hold window releases the message (audit X2).
 *  - Route patterns are [param]-aware, and [[...optional]]/[...catchall]
 *    segments match their ZERO-segment base (audit D6); trailing slashes
 *    are tolerated (audit D11).
 *  - Suppressed serverComponentChanges record their `hash` so the catch-up
 *    can advance Next's __next_hmr_refresh_hash__ cookie before refreshing —
 *    without this, `use cache` dev content stays keyed to the old hash
 *    (audit X3).
 *  - Watcher broadcasts carry a sequence number; a gap means we missed
 *    knowledge, so the window is cleared and filtering degrades to
 *    pass-through until fresh knowledge arrives (audit X1).
 *  - The watcher reconnect never gives up (capped backoff) — a >2min watcher
 *    outage used to silently disable filtering forever (audit X6).
 *  - Hidden tabs suppress everything but track pendingRelevant so the
 *    visibility catch-up refreshes ONLY tabs that actually missed a
 *    relevant update.
 */
export function getBootstrapScript(options: {
  port?: number
  debug?: boolean
  unionWindowMs?: number
  holdMs?: number
}): string {
  const port = options.port ?? 3002
  const debug = options.debug ?? false
  const unionWindowMs = options.unionWindowMs ?? 45000
  const holdMs = options.holdMs ?? 300

  // The entire interceptor is a self-contained IIFE — no external dependencies.
  return `(function(){
  "use strict";

  // Bail out if not in development or already initialized
  if (window.__SMART_HMR_STATE__) return;

  var UNION_WINDOW_MS = ${unionWindowMs};
  var HOLD_MS = ${holdMs};
  var MIN_RECENT_KEPT = 3;
  // After a broadcast sequence gap, treat relevance as unknown for this long:
  // the dropped broadcasts' Turbopack pushes are still in flight, and
  // filtering against a known-incomplete window risks silent staleness
  var GAP_GRACE_MS = 15000;

  var state = {
    enabled: false,
    pathname: null,
    affectedRoutes: null,
    recent: [],
    suppressedCount: 0,
    pendingRelevant: false,
    lastSuppressedHash: null,
    lastSeq: null,
    gapGraceUntil: 0,
    debug: ${debug ? 'true' : 'false'}
  };
  window.__SMART_HMR_STATE__ = state;

  function log() {
    if (!state.debug) return;
    var args = Array.prototype.slice.call(arguments);
    args.unshift("[smart-hmr]");
    console.log.apply(console, args);
  }

  // ─── Route Matching ───

  function escapeRegex(s) {
    return s.replace(/[.*+?^\${}()|\\[\\]\\\\]/g, "\\\\$&");
  }

  function normalizePathname(p) {
    if (typeof p !== "string" || p.length <= 1) return p;
    return p.charAt(p.length - 1) === "/" ? p.slice(0, -1) : p;
  }

  // Converts a route pattern (may contain [param] / [...catchall] /
  // [[...optional]] segments) into a matcher against a concrete pathname.
  function patternMatches(pattern, rawPathname) {
    var pathname = normalizePathname(rawPathname);
    if (pattern === "*") return true;
    var normalizedPattern = normalizePathname(pattern);
    if (normalizedPattern === pathname) return true;
    if (pattern.indexOf("/**") === pattern.length - 3) {
      var prefix = pattern.slice(0, -3);
      return pathname === prefix || pathname.indexOf(prefix + "/") === 0;
    }
    if (pattern.indexOf("[") === -1) return false;

    var segments = normalizedPattern.split("/");
    var regexStr = "^";
    for (var i = 0; i < segments.length; i++) {
      var seg = segments[i];
      if (seg === "") continue;
      if (/^\\[\\[?\\.\\.\\..*\\]\\]?$/.test(seg)) {
        // [...catchall] / [[...optional]] — one-or-more segments, and the
        // optional/zero-segment base URL must also match (no forced slash)
        regexStr += "(?:/.+)?";
      } else if (seg.charAt(0) === "[" && seg.charAt(seg.length - 1) === "]") {
        regexStr += "/[^/]+";
      } else {
        regexStr += "/" + escapeRegex(seg);
      }
    }
    if (regexStr === "^") regexStr = "^/";
    var regex = new RegExp(regexStr + "/?$");
    return regex.test(pathname);
  }

  function matchesAnyRoute(pathname, routes) {
    for (var i = 0; i < routes.length; i++) {
      if (patternMatches(routes[i], pathname)) return true;
    }
    return false;
  }

  function pruneRecent() {
    var cutoff = Date.now() - UNION_WINDOW_MS;
    // Prune by age, but always keep the newest few — a broadcast for a slow
    // compile must survive until its push arrives (cold compiles can exceed
    // the wall-clock window)
    while (
      state.recent.length > MIN_RECENT_KEPT &&
      state.recent[0].ts < cutoff
    ) {
      state.recent.shift();
    }
  }

  // Returns "match" | "nomatch" | "unknown" for the current tab against the
  // union of recent broadcasts.
  function relevance() {
    if (!state.pathname) return "unknown";
    if (!state.enabled) return "unknown";
    // A recent sequence gap means broadcasts were LOST — the window is
    // known-incomplete, so filtering against it risks staleness (re-audit
    // F2: clearing alone did not degrade to pass-through, because the gap
    // broadcast itself immediately repopulated the window)
    if (Date.now() < state.gapGraceUntil) return "unknown";
    pruneRecent();
    if (state.recent.length === 0) return "unknown";
    for (var i = 0; i < state.recent.length; i++) {
      if (matchesAnyRoute(state.pathname, state.recent[i].routes)) {
        return "match";
      }
    }
    return "nomatch";
  }

  // ─── Held messages (visible-tab race absorber) ───

  var heldMessages = [];

  // Final decision for one held message with CURRENT knowledge. A tab that
  // went hidden while the message was held must NOT receive a delivery
  // (rAF-throttled hidden tabs can no-op the refresh) — route it into the
  // suppress/pendingRelevant path so the focus catch-up covers it.
  function decideHeld(held, source) {
    var rel = relevance();
    var hidden = document.visibilityState !== "visible";
    if (hidden) {
      suppress("held message decided while hidden (" + source + ")", rel !== "nomatch", held.msg);
      return;
    }
    if (rel === "match" || rel === "unknown") {
      log("Releasing held message (" + source + ", " + rel + ")");
      state.lastSuppressedHash = null;
      held.deliver();
    } else {
      suppress("held message expired without a matching broadcast", false, held.msg);
    }
  }

  function releaseHeld() {
    // A fresh broadcast arrived — re-evaluate every held message
    for (var i = heldMessages.length - 1; i >= 0; i--) {
      var held = heldMessages[i];
      var rel = relevance();
      var hidden = document.visibilityState !== "visible";
      if (hidden || rel === "match" || rel === "unknown") {
        clearTimeout(held.timer);
        heldMessages.splice(i, 1);
        decideHeld(held, "fresh broadcast");
      }
    }
  }

  // Preserve HMR message ORDER: before letting a newer serverComponentChanges
  // through, finalize every held (older) one with current knowledge —
  // otherwise a held older compile could deliver AFTER a newer one and
  // regress Next's refresh-hash cookie.
  function flushHeld(source) {
    while (heldMessages.length > 0) {
      var held = heldMessages.shift();
      clearTimeout(held.timer);
      decideHeld(held, source);
    }
  }

  function holdMessage(msg, deliver) {
    var held = {
      msg: msg,
      deliver: deliver,
      timer: null
    };
    held.timer = setTimeout(function() {
      var index = heldMessages.indexOf(held);
      if (index !== -1) heldMessages.splice(index, 1);
      decideHeld(held, "timeout");
    }, HOLD_MS);
    heldMessages.push(held);
  }

  // ─── Suppression bookkeeping ───

  function suppress(reason, relevant, msg) {
    state.suppressedCount++;
    if (relevant) state.pendingRelevant = true;
    if (msg && msg.type === "serverComponentChanges" && msg.hash) {
      // Next <=16.2 only: its SCC handler advances the
      // __next_hmr_refresh_hash__ cookie — record the newest suppressed hash
      // so the catch-up can advance it before refreshing (otherwise dev
      // 'use cache' keys stay stale). Next 16.3+ SCC messages carry NO hash
      // (the cache-bust moved into the router's hmrRefresh action), so this
      // branch never engages there and the catch-up uses hmrRefresh instead.
      state.lastSuppressedHash = String(msg.hash);
    }
    log("Suppressed (" + reason + "), total:", state.suppressedCount,
        relevant ? "(relevant — will catch up on focus)" : "");
  }

  // ─── WebSocket Wrapper ───

  var OriginalWebSocket = window.WebSocket;

  function SmartHMRWebSocket(url, protocols) {
    var ws = protocols !== undefined
      ? new OriginalWebSocket(url, protocols)
      : new OriginalWebSocket(url);

    // Detect if this is the Next.js HMR WebSocket.
    // Next <=16.2 connects to /_next/webpack-hmr (one path shared by webpack
    // AND Turbopack); Next 16.3+ connects to /_next/hmr?id=<requestId>.
    var urlStr = typeof url === "string" ? url : url.toString();
    var hmrSuffixIndex = urlStr.lastIndexOf("/_next/hmr");
    var isHMR = urlStr.indexOf("/_next/webpack-hmr") !== -1 ||
      urlStr.indexOf("/_next/hmr?") !== -1 ||
      (hmrSuffixIndex !== -1 && hmrSuffixIndex === urlStr.length - 10);

    if (!isHMR) return ws;

    log("Intercepted HMR WebSocket:", urlStr);

    var originalAddEventListener = ws.addEventListener.bind(ws);

    ws.addEventListener = function(type, listener, options) {
      if (type === "message") {
        originalAddEventListener(type, function(event) {
          routeMessage(event, function() {
            listener.call(ws, event);
          });
        }, options);
      } else {
        originalAddEventListener(type, listener, options);
      }
    };

    // Also wrap onmessage setter
    var _onmessage = null;
    Object.defineProperty(ws, "onmessage", {
      get: function() { return _onmessage; },
      set: function(handler) {
        _onmessage = handler;
        ws._smartHmrOnMessage = handler;
      },
      configurable: true
    });

    // Intercept messages via the native onmessage
    originalAddEventListener("message", function(event) {
      if (ws._smartHmrOnMessage) {
        routeMessage(event, function() {
          ws._smartHmrOnMessage.call(ws, event);
        });
      }
    });

    return ws;
  }

  // Copy static properties and prototype
  SmartHMRWebSocket.CONNECTING = OriginalWebSocket.CONNECTING;
  SmartHMRWebSocket.OPEN = OriginalWebSocket.OPEN;
  SmartHMRWebSocket.CLOSING = OriginalWebSocket.CLOSING;
  SmartHMRWebSocket.CLOSED = OriginalWebSocket.CLOSED;
  SmartHMRWebSocket.prototype = OriginalWebSocket.prototype;

  window.WebSocket = SmartHMRWebSocket;

  // ─── Message routing ───
  // deliver() invokes the wrapped Next listener. Deciding is synchronous for
  // everything except a visible-tab unmatched serverComponentChanges, which
  // is HELD briefly awaiting a fresher broadcast (watcher/push race).

  function routeMessage(event, deliver) {
    // Always pass binary messages
    if (typeof event.data !== "string") return deliver();

    var msg;
    try {
      msg = JSON.parse(event.data);
    } catch (e) {
      return deliver();
    }

    try {
      var hidden = document.visibilityState !== "visible";

      if (msg.type === "serverComponentChanges") {
        // Finalize older held messages FIRST so deliveries stay in order
        // (an old held compile delivered after a newer one would regress
        // Next's refresh-hash cookie)
        if (heldMessages.length > 0) flushHeld("newer SCC arrived");

        var rel = relevance();

        if (rel === "nomatch") {
          // The push may have beaten the watcher's broadcast — hold briefly
          // for VISIBLE and HIDDEN tabs alike. Deciding a hidden tab
          // instantly against a racing window suppressed with
          // relevant=false, erasing the catch-up debt (re-audit F1); the
          // hold's decision path evaluates visibility and relevance at
          // decision time and routes hidden tabs into pendingRelevant.
          return holdMessage(msg, deliver);
        }

        if (hidden) {
          // Hidden tabs never react immediately; the visibility catch-up
          // refreshes them on focus — this branch is match/unknown, so the
          // update is (possibly) relevant.
          return suppress("hidden tab", true, msg);
        }

        // "match" or "unknown" (graceful degradation) — pass through. Next
        // will advance its refresh-hash cookie itself, so any OLDER recorded
        // suppressed hash must not be applied by a later catch-up.
        state.lastSuppressedHash = null;
        log("Allowing refresh for", state.pathname, "(" + rel + ")");
        return deliver();
      }

      if (msg.type === "addedPage" || msg.type === "removedPage") {
        // Next refreshes EVERY tab for these; gate by the route they name.
        var page = msg.data && msg.data[0];
        if (typeof page !== "string" || !state.pathname) return deliver();
        var pageMatches = patternMatches(page, state.pathname);
        if (hidden) {
          return suppress("hidden tab (" + msg.type + ")", pageMatches, msg);
        }
        if (!pageMatches) {
          return suppress(msg.type + " " + page + " does not affect " + state.pathname, false, msg);
        }
        return deliver();
      }

      // Everything else passes untouched: reloadPage needs its ack
      // round-trip, turbopack-message is already per-tab scoped by
      // subscription, sync/built handle reconnects, overlays etc.
      return deliver();
    } catch (e) {
      // Never let interceptor errors eat a message — fail open
      return deliver();
    }
  }

  // ─── Connect to Smart HMR Watcher ───

  var watcherWs = null;
  var reconnectAttempts = 0;

  function connectToWatcher() {
    try {
      watcherWs = new OriginalWebSocket("ws://127.0.0.1:${port}");

      watcherWs.onopen = function() {
        state.enabled = true;
        reconnectAttempts = 0;
        log("Connected to watcher on port ${port}");
      };

      watcherWs.onmessage = function(event) {
        try {
          var msg = JSON.parse(event.data);
          if (msg.type === "smart-hmr:routes") {
            // Sequence-gap detection: a missed broadcast means missing
            // knowledge — degrade to pass-through instead of suppressing
            // against a window we know is incomplete
            if (
              typeof msg.seq === "number" &&
              state.lastSeq !== null &&
              msg.seq > state.lastSeq + 1
            ) {
              log("Broadcast sequence gap (" + state.lastSeq + " -> " + msg.seq + ") — pass-through grace");
              state.recent = [];
              state.gapGraceUntil = Date.now() + GAP_GRACE_MS;
            }
            if (typeof msg.seq === "number") state.lastSeq = msg.seq;

            state.affectedRoutes = msg.affectedRoutes;
            state.recent.push({ routes: msg.affectedRoutes, ts: Date.now() });
            pruneRecent();
            log("Routes update:", msg.affectedRoutes, "files:", msg.changedFiles);
            releaseHeld();
          } else if (msg.type === "smart-hmr:connected") {
            log("Watcher info:", msg.fileCount, "files,", msg.routeCount, "routes");
          }
        } catch (e) {
          // Ignore parse errors
        }
      };

      watcherWs.onclose = function() {
        state.enabled = false;
        // Keep state.recent — entries expire naturally; relevance() already
        // treats the disabled state as "unknown".
        log("Disconnected from watcher");

        // Reconnect forever with capped backoff — giving up permanently
        // (the old 20-attempt cap) silently disabled filtering for the
        // rest of the tab's life
        reconnectAttempts++;
        var delay = Math.min(1000 * Math.pow(1.5, Math.min(reconnectAttempts - 1, 6)), 10000);
        setTimeout(connectToWatcher, delay);
      };

      watcherWs.onerror = function() {
        // onclose will fire after this
      };
    } catch (e) {
      // WebSocket construction failed — watcher probably not running
      log("Could not connect to watcher:", e.message);
      state.enabled = false;
      setTimeout(connectToWatcher, 5000);
    }
  }

  // Start connection (slight delay to avoid race with page load)
  setTimeout(connectToWatcher, 100);

})();`
}
