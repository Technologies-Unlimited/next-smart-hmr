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
 * Design notes (multi-agent stability fixes, 2026-07-11):
 *  - Matching unions a ROLLING WINDOW of recent watcher broadcasts instead of
 *    only the latest one. The watcher socket and Next's HMR socket are
 *    unsynchronized: Next's push for edit A can arrive after the watcher's
 *    broadcast for edit B replaced the route set (compiles take 0.1-30s,
 *    broadcasts ~200ms), so last-broadcast-wins mis-filtered under
 *    concurrent agent edits.
 *  - Route patterns are [param]-aware: '/items/[id]' matches '/items/abc'.
 *    Exact-string matching over-suppressed every dynamic route.
 *  - addedPage/removedPage are gated by the route they name (Next refreshes
 *    every tab for them otherwise — its own source carries a TODO for this).
 *  - Hidden tabs suppress everything but track pendingRelevant: the
 *    visibility catch-up refreshes ONLY tabs that actually missed a relevant
 *    update, not every tab with a nonzero suppressed count.
 */
export function getBootstrapScript(options: {
  port?: number
  debug?: boolean
  unionWindowMs?: number
}): string {
  const port = options.port ?? 3002
  const debug = options.debug ?? false
  const unionWindowMs = options.unionWindowMs ?? 45000

  // The entire interceptor is a self-contained IIFE — no external dependencies.
  // We use string concatenation to avoid template literal issues in the inline script.
  return `(function(){
  "use strict";

  // Bail out if not in development or already initialized
  if (window.__SMART_HMR_STATE__) return;

  var UNION_WINDOW_MS = ${unionWindowMs};

  var state = {
    enabled: false,
    pathname: null,
    affectedRoutes: null,
    recent: [],
    suppressedCount: 0,
    pendingRelevant: false,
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

  // Converts a route pattern (may contain [param] / [...catchall] segments)
  // into a matcher against a concrete pathname.
  function patternMatches(pattern, pathname) {
    if (pattern === "*") return true;
    if (pattern === pathname) return true;
    if (pattern.indexOf("/**") === pattern.length - 3) {
      var prefix = pattern.slice(0, -3);
      return pathname === prefix || pathname.indexOf(prefix + "/") === 0;
    }
    if (pattern.indexOf("[") === -1) return false;
    var segments = pattern.split("/");
    var regexParts = [];
    for (var i = 0; i < segments.length; i++) {
      var seg = segments[i];
      if (/^\\[\\[?\\.\\.\\..*\\]\\]?$/.test(seg)) {
        // [...catchall] / [[...optional]] — matches one or more segments
        regexParts.push(".*");
      } else if (seg.charAt(0) === "[" && seg.charAt(seg.length - 1) === "]") {
        regexParts.push("[^/]+");
      } else {
        regexParts.push(escapeRegex(seg));
      }
    }
    var regex = new RegExp("^" + regexParts.join("/") + "/?$");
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
    while (state.recent.length > 0 && state.recent[0].ts < cutoff) {
      state.recent.shift();
    }
  }

  // Returns "match" | "nomatch" | "unknown" for the current tab against the
  // union of recent broadcasts. "unknown" (no fresh knowledge) must be
  // treated conservatively by callers.
  function relevance() {
    if (!state.pathname) return "unknown";
    if (!state.enabled) return "unknown";
    pruneRecent();
    if (state.recent.length === 0) return "unknown";
    for (var i = 0; i < state.recent.length; i++) {
      if (matchesAnyRoute(state.pathname, state.recent[i].routes)) {
        return "match";
      }
    }
    return "nomatch";
  }

  // ─── WebSocket Wrapper ───

  var OriginalWebSocket = window.WebSocket;

  function SmartHMRWebSocket(url, protocols) {
    var ws = protocols !== undefined
      ? new OriginalWebSocket(url, protocols)
      : new OriginalWebSocket(url);

    // Detect if this is the Next.js HMR WebSocket
    var urlStr = typeof url === "string" ? url : url.toString();
    var isHMR = urlStr.indexOf("/_next/webpack-hmr") !== -1;

    if (!isHMR) return ws;

    log("Intercepted HMR WebSocket:", urlStr);

    // Wrap the message handler to filter route-scoped messages
    var originalAddEventListener = ws.addEventListener.bind(ws);
    var messageListeners = [];

    ws.addEventListener = function(type, listener, options) {
      if (type === "message") {
        messageListeners.push(listener);
        originalAddEventListener(type, function(event) {
          if (shouldPassMessage(event)) {
            listener.call(ws, event);
          }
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
        if (shouldPassMessage(event)) {
          ws._smartHmrOnMessage.call(ws, event);
        }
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

  // ─── Message Filter ───

  function suppress(reason, relevant) {
    state.suppressedCount++;
    if (relevant) state.pendingRelevant = true;
    log("Suppressed (" + reason + "), total:", state.suppressedCount,
        relevant ? "(relevant — will catch up on focus)" : "");
    return false;
  }

  function shouldPassMessage(event) {
    // Always pass binary messages
    if (typeof event.data !== "string") return true;

    try {
      var msg = JSON.parse(event.data);
      var hidden = document.visibilityState !== "visible";

      if (msg.type === "serverComponentChanges") {
        var rel = relevance();

        if (hidden) {
          // Hidden tabs never react immediately; the visibility catch-up
          // refreshes them on focus IF a relevant update was missed.
          return suppress("hidden tab", rel !== "nomatch");
        }

        if (rel === "nomatch") {
          return suppress("no affected route matches " + state.pathname, false);
        }

        // "match" or "unknown" (graceful degradation) — pass through
        log("Allowing refresh for", state.pathname, "(" + rel + ")");
        return true;
      }

      if (msg.type === "addedPage" || msg.type === "removedPage") {
        // Next refreshes EVERY tab for these; gate by the route they name.
        // (Next's own source: "TODO-APP: potentially only refresh if the
        // currently viewed page was added/removed.")
        var page = msg.data && msg.data[0];
        if (typeof page !== "string" || !state.pathname) return true;
        var pageMatches = patternMatches(page, state.pathname);
        if (hidden) {
          return suppress("hidden tab (" + msg.type + ")", pageMatches);
        }
        if (!pageMatches) {
          return suppress(msg.type + " " + page + " does not affect " + state.pathname, false);
        }
        return true;
      }

      // Everything else passes untouched: reloadPage needs its ack
      // round-trip, turbopack-message is already per-tab scoped by
      // subscription, sync/built handle reconnects, overlays etc.
      return true;
    } catch (e) {
      // Parse error — pass through
      return true;
    }
  }

  // ─── Connect to Smart HMR Watcher ───

  var watcherWs = null;
  var reconnectAttempts = 0;
  var maxReconnectAttempts = 20;

  function connectToWatcher() {
    try {
      watcherWs = new OriginalWebSocket("ws://localhost:${port}");

      watcherWs.onopen = function() {
        state.enabled = true;
        reconnectAttempts = 0;
        log("Connected to watcher on port ${port}");
      };

      watcherWs.onmessage = function(event) {
        try {
          var msg = JSON.parse(event.data);
          if (msg.type === "smart-hmr:routes") {
            state.affectedRoutes = msg.affectedRoutes;
            state.recent.push({ routes: msg.affectedRoutes, ts: Date.now() });
            pruneRecent();
            log("Routes update:", msg.affectedRoutes, "files:", msg.changedFiles);
          } else if (msg.type === "smart-hmr:connected") {
            log("Watcher info:", msg.fileCount, "files,", msg.routeCount, "routes");
          }
        } catch (e) {
          // Ignore parse errors
        }
      };

      watcherWs.onclose = function() {
        state.enabled = false;
        // Keep state.recent — entries expire naturally via the union window;
        // relevance() already treats the disabled state as "unknown".
        log("Disconnected from watcher");

        // Reconnect with backoff
        if (reconnectAttempts < maxReconnectAttempts) {
          reconnectAttempts++;
          var delay = Math.min(1000 * Math.pow(1.5, reconnectAttempts - 1), 10000);
          setTimeout(connectToWatcher, delay);
        }
      };

      watcherWs.onerror = function() {
        // onclose will fire after this
      };
    } catch (e) {
      // WebSocket construction failed — watcher probably not running
      log("Could not connect to watcher:", e.message);
      state.enabled = false;
    }
  }

  // Start connection (slight delay to avoid race with page load)
  setTimeout(connectToWatcher, 100);

})();`
}
