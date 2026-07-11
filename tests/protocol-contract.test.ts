import { describe, test, expect } from 'bun:test'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { getBootstrapScript } from '../src/client/bootstrap'

/**
 * PROTOCOL CONTRACT — the drift canary.
 *
 * The interceptor is coupled to an UNDOCUMENTED Next.js protocol: the
 * '/_next/webpack-hmr' WebSocket and the HMR_MESSAGE_SENT_TO_BROWSER message
 * types. Next can change either in any release, and the failure mode is
 * silent (filtering just stops, or worse: a NEW reload-triggering message
 * type passes unfiltered to every tab, or a filtered type changes meaning
 * and we wrongly suppress it → stale tabs).
 *
 * This suite enumerates the protocol FROM THE INSTALLED next PACKAGE and
 * fails on ANY member we have not explicitly triaged. Upgrading next makes
 * this suite re-audit the protocol for free: if it goes red, a human must
 * re-verify each new/changed message type against bootstrap.ts before
 * shipping — that is the intended friction.
 */

const NEXT_DIST = join(import.meta.dir, '..', 'node_modules', 'next', 'dist')

/**
 * The triage table. EVERY member of HMR_MESSAGE_SENT_TO_BROWSER must appear
 * in exactly one bucket, with the reason it belongs there.
 *
 * filter-by-route — bootstrap.ts gates it on route relevance.
 * always-pass    — verified harmless to broadcast to all tabs, or REQUIRED
 *                  to pass (reload acks, reconnect syncs, overlays).
 */
const TRIAGED: Record<string, { verdict: 'filter-by-route' | 'always-pass'; reason: string }> = {
  // ── filtered ──
  serverComponentChanges: {
    verdict: 'filter-by-route',
    reason: 'RSC refetch (hmrRefresh) — the main cross-tab refresh channel; route-scoped via the watcher union',
  },
  addedPage: {
    verdict: 'filter-by-route',
    reason: 'Next hmrRefreshes EVERY tab on page add (its own TODO admits the gap); we gate by the route in data[0]',
  },
  removedPage: {
    verdict: 'filter-by-route',
    reason: 'same as addedPage',
  },

  // ── pass-through, each with a verified reason ──
  reloadPage: {
    verdict: 'always-pass',
    reason: 'full location.reload() for changes that cannot hot-apply; also sends a client-reload-page ack the server expects',
  },
  middlewareChanges: {
    verdict: 'always-pass',
    reason: 'no reload in 16.2 client handler (indicator only); middleware fronts every route anyway so scoping is moot',
  },
  clientChanges: {
    verdict: 'always-pass',
    reason: 'webpack-mode only fast-refresh signal; Turbopack path unused; per-tab applied',
  },
  serverOnlyChanges: {
    verdict: 'always-pass',
    reason: 'no visual effect in app router client handler',
  },
  sync: {
    verdict: 'always-pass',
    reason: 'reconnect state sync — suppressing it breaks recovery after dev-server restart',
  },
  built: {
    verdict: 'always-pass',
    reason: 'build lifecycle; reload only on hash mismatch after reconnect — required for correctness',
  },
  building: {
    verdict: 'always-pass',
    reason: 'build indicator only',
  },
  devPagesManifestUpdate: {
    verdict: 'always-pass',
    reason: 'no-op in app router client handler',
  },
  'turbopack-message': {
    verdict: 'always-pass',
    reason: 'per-tab chunk updates — already scoped by per-client subscription server-side; filtering would break fast refresh',
  },
  serverError: {
    verdict: 'always-pass',
    reason: 'error overlay — must always show',
  },
  'turbopack-connected': {
    verdict: 'always-pass',
    reason: 'session handshake; reload on sessionId change after restart — required for recovery',
  },
  isrManifest: {
    verdict: 'always-pass',
    reason: 'ISR status for devtools; no refresh',
  },
  cacheIndicator: {
    verdict: 'always-pass',
    reason: 'devtools indicator only',
  },
  devIndicator: {
    verdict: 'always-pass',
    reason: 'devtools indicator only',
  },
  devtoolsConfig: {
    verdict: 'always-pass',
    reason: 'devtools config push; no refresh',
  },
  requestCurrentErrorState: {
    verdict: 'always-pass',
    reason: 'server asks client for error state; suppressing breaks overlay sync',
  },
  requestPageMetadata: {
    verdict: 'always-pass',
    reason: 'devtools metadata request; no refresh',
  },
}

function readEnumMembers(): { name: string; value: string | number }[] {
  const source = readFileSync(
    join(NEXT_DIST, 'server', 'dev', 'hot-reloader-types.js'),
    'utf8'
  )
  // Match the HMR_MESSAGE_SENT_TO_BROWSER IIFE enum body
  const enumMatch = source.match(
    /HMR_MESSAGE_SENT_TO_BROWSER = [\s\S]*?function\(HMR_MESSAGE_SENT_TO_BROWSER\) \{([\s\S]*?)return HMR_MESSAGE_SENT_TO_BROWSER;/
  )
  expect(enumMatch).not.toBeNull()
  const body = enumMatch![1]

  const members: { name: string; value: string | number }[] = []
  // String members: HMR_MESSAGE_SENT_TO_BROWSER["ADDED_PAGE"] = "addedPage";
  const stringRe = /HMR_MESSAGE_SENT_TO_BROWSER\["([A-Z_]+)"\] = "([^"]+)";/g
  let match: RegExpExecArray | null
  while ((match = stringRe.exec(body)) !== null) {
    members.push({ name: match[1], value: match[2] })
  }
  // Numeric (binary) members: HMR_MESSAGE_SENT_TO_BROWSER[...["REACT_DEBUG_CHUNK"] = 0] = ...
  const numericRe = /HMR_MESSAGE_SENT_TO_BROWSER\["([A-Z_]+)"\] = (\d+)\]/g
  while ((match = numericRe.exec(body)) !== null) {
    members.push({ name: match[1], value: Number(match[2]) })
  }
  return members
}

describe('protocol contract vs installed next', () => {
  test('next is installed where the contract can read it', () => {
    expect(existsSync(join(NEXT_DIST, 'server', 'dev', 'hot-reloader-types.js'))).toBe(true)
  })

  test('every browser-bound HMR message type is explicitly triaged', () => {
    const members = readEnumMembers()
    expect(members.length).toBeGreaterThan(10)

    const untriaged = members.filter(
      m =>
        typeof m.value === 'string' && // binary channels are not JSON messages; the interceptor passes non-string data
        !(m.value in TRIAGED)
    )
    if (untriaged.length > 0) {
      throw new Error(
        `UNTRIAGED HMR message types in the installed next (protocol drift!):\n` +
          untriaged.map(m => `  ${m.name} = "${m.value}"`).join('\n') +
          `\nRe-audit each against src/client/bootstrap.ts (does it cause a reload/refetch? must it be route-gated?), then add it to TRIAGED with a verdict + reason.`
      )
    }
  })

  test('no triaged type has silently disappeared from next (semantics may have moved elsewhere)', () => {
    const values = new Set(readEnumMembers().map(m => m.value))
    const gone = Object.keys(TRIAGED).filter(t => !values.has(t))
    expect(gone).toEqual([])
  })

  test('the filter-by-route bucket matches what bootstrap.ts actually filters', () => {
    const script = getBootstrapScript({ port: 3002 })
    const filtered = Object.entries(TRIAGED)
      .filter(([, entry]) => entry.verdict === 'filter-by-route')
      .map(([type]) => type)
    for (const type of filtered) {
      expect(script).toContain(`"${type}"`)
    }
    // And nothing in always-pass is mentioned as a filter condition
    const passOnly = Object.entries(TRIAGED)
      .filter(([, entry]) => entry.verdict === 'always-pass')
      .map(([type]) => type)
    for (const type of passOnly) {
      expect(script.includes(`msg.type === "${type}"`)).toBe(false)
    }
  })

  test("Next's HMR socket path is still /_next/webpack-hmr (the interceptor's only hook)", () => {
    const webSocketClient = readFileSync(
      join(NEXT_DIST, 'client', 'dev', 'hot-reloader', 'app', 'web-socket.js'),
      'utf8'
    )
    expect(webSocketClient).toContain('/_next/webpack-hmr')
  })

  test('addedPage/removedPage still carry data:[route] (the shape our gating parses)', () => {
    const hotReloaderTurbopack = readFileSync(
      join(NEXT_DIST, 'server', 'dev', 'hot-reloader-turbopack.js'),
      'utf8'
    )
    // Server sends { type: ADDED_PAGE, data: [route] }
    const addedPageSend = hotReloaderTurbopack.match(
      /ADDED_PAGE,\s*data:\s*\[\s*route\s*\]/
    )
    expect(addedPageSend).not.toBeNull()
  })

  test('serverComponentChanges is still delivered as a broadcast the client must self-filter', () => {
    const hotReloaderApp = readFileSync(
      join(NEXT_DIST, 'client', 'dev', 'hot-reloader', 'app', 'hot-reloader-app.js'),
      'utf8'
    )
    // The client handler must still exist and still call an unconditional refresh —
    // if Next starts route-scoping this itself, our filtering must be re-audited
    // (double-filtering could over-suppress).
    expect(hotReloaderApp).toContain('SERVER_COMPONENT_CHANGES')
  })

  test('serverComponentChanges still carries the HMR refresh-hash cookie side-effect (suppression side-channel)', () => {
    // KNOWN CONSEQUENCE (audit 2026-07-11): Next's SCC handler sets
    // document.cookie = NEXT_HMR_REFRESH_HASH_COOKIE = message.hash — the
    // dev cache key for `use cache` / cacheComponents. Suppressing SCC also
    // suppresses the cookie advance, so a later router.refresh() (our
    // catch-up) can be served STALE cached content under the old hash.
    // Any fix must re-apply the newest suppressed hash before refreshing.
    // This canary fails when Next moves/renames the mechanism — re-audit then.
    const hotReloaderApp = readFileSync(
      join(NEXT_DIST, 'client', 'dev', 'hot-reloader', 'app', 'hot-reloader-app.js'),
      'utf8'
    )
    expect(hotReloaderApp).toMatch(/NEXT_HMR_REFRESH_HASH_COOKIE.*=.*message\.hash|document\.cookie.*HMR_REFRESH_HASH/)
  })
})
