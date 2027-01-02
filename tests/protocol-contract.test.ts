import { describe, test, expect } from 'bun:test'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { getBootstrapScript } from '../src/client/bootstrap'

/**
 * PROTOCOL CONTRACT — the drift canary.
 *
 * The interceptor is coupled to an UNDOCUMENTED Next.js protocol: the HMR
 * WebSocket ('/_next/webpack-hmr' on next <=16.2, '/_next/hmr?id=…' on
 * 16.3+) and the HMR_MESSAGE_SENT_TO_BROWSER message types. Next can change either in any release, and the failure mode is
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
    reason: 'no reload in the 16.2/16.3 client handler (bare break); middleware fronts every route anyway so scoping is moot',
  },
  staticParamsChanged: {
    verdict: 'always-pass',
    reason: 'hmrRefresh when generateStaticParams output changes (new in 16.3) — rare (only dynamic-route param-set edits, not the per-RSC-edit hot channel SCC is), and suppressing it risks stale fallback params; deliberately unfiltered',
  },
  requestInsightsUpdate: {
    verdict: 'always-pass',
    reason: 'devtools request-insights push (new in 16.3); dispatcher indicator only, no refresh',
  },
  vulnerabilityInsight: {
    verdict: 'always-pass',
    reason: 'devtools security notice for the installed next (new by 16.5); dispatcher indicator only, no refresh',
  },
  versionInfo: {
    verdict: 'always-pass',
    reason: 'devtools installed-version notice (new by 16.5); dispatcher indicator only, no refresh',
  },
  runtimeErrors: {
    verdict: 'always-pass',
    reason: 'runtime error state for outside HMR observers (new by 16.5); the app router client handler returns without acting on it',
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

  test("the INSTALLED next's HMR socket path (16.3.x: /_next/hmr?id=) is hooked by the interceptor, which also keeps the <=16.2 spelling", () => {
    // AUDIT 2026-08-26 (next 16.3.3): the client now connects to
    // `${getSocketUrl(assetPrefix)}/_next/hmr?id=${self.__next_r}` — the old
    // /_next/webpack-hmr spelling is gone from web-socket.js. The interceptor
    // must recognize BOTH generations (peer range is ^16).
    const webSocketClient = readFileSync(
      join(NEXT_DIST, 'client', 'dev', 'hot-reloader', 'app', 'web-socket.js'),
      'utf8'
    )
    expect(webSocketClient).toMatch(/\/_next\/hmr\?id=/)
    const script = getBootstrapScript({ port: 3002 })
    expect(script).toContain('/_next/webpack-hmr')
    expect(script).toContain('/_next/hmr?')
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

  test('the PREMISE still holds: Next broadcasts SCC unscoped and every client refetches (re-audited 2027-01-02 vs 16.5.3)', () => {
    // This package exists because one server-component edit makes EVERY
    // connected tab refetch its page. If either assertion goes red, Next has
    // started scoping updates itself and this package's whole premise must be
    // re-evaluated (partial redundancy, double-filter risk) before shipping.
    const hotReloaderTurbopack = readFileSync(
      join(NEXT_DIST, 'server', 'dev', 'hot-reloader-turbopack.js'),
      'utf8'
    )
    // (a) Next's own admission, verbatim in the dist:
    expect(hotReloaderTurbopack).toContain(
      'Each announcement makes every client refetch its page'
    )
    // (b) the SCC send is a BARE type — no route/page payload a client could
    // scope by (the message shape our suppression relies on):
    expect(hotReloaderTurbopack).toMatch(
      /type:\s*_hotreloadertypes\.HMR_MESSAGE_SENT_TO_BROWSER\.SERVER_COMPONENT_CHANGES\s*\}\)/
    )
    // (c) and no route-scoped-HMR config knob exists to switch on instead:
    const configSchema = readFileSync(
      join(NEXT_DIST, 'server', 'config-schema.js'),
      'utf8'
    )
    expect(configSchema).not.toMatch(/scopedHmr|hmrScope|routeScopedHmr/i)
  })

  test('the SCC suppression side-channel matches the installed next (refresh-hash cookie <=16.2; hmrRefresh action 16.3+)', () => {
    // AUDIT HISTORY. 2026-07-11 (<=16.2): Next's SCC handler set
    // document.cookie = NEXT_HMR_REFRESH_HASH_COOKIE = message.hash — the dev
    // cache key for `use cache`; suppressing SCC also suppressed the cookie
    // advance, so our catch-up re-applies the newest suppressed hash.
    // 2026-08-26 (16.3.3): that mechanism is GONE — SCC is sent as a bare
    // { type } (no hash), the handler refreshes via the app-router instance's
    // hmrRefresh(), and the dev cache-bust rides the hmr-refresh-reducer
    // inside that action. Our catch-up therefore prefers router.hmrRefresh()
    // (SmartHMRClient.tsx) and the cookie re-apply only ever engages on
    // <=16.2 messages. If any assertion here goes red, Next moved the
    // mechanism AGAIN — re-audit SmartHMRClient.tsx before shipping.
    const hotReloaderApp = readFileSync(
      join(NEXT_DIST, 'client', 'dev', 'hot-reloader', 'app', 'hot-reloader-app.js'),
      'utf8'
    )
    expect(hotReloaderApp).not.toMatch(/NEXT_HMR_REFRESH_HASH_COOKIE|__next_hmr_refresh_hash__/)
    expect(hotReloaderApp).toMatch(/hmrRefresh\(\)/)
    // The public router instance still exposes hmrRefresh — the hook the
    // visibility catch-up now calls.
    const appRouterInstance = readFileSync(
      join(NEXT_DIST, 'client', 'components', 'app-router-instance.js'),
      'utf8'
    )
    expect(appRouterInstance).toMatch(/hmrRefresh:/)
    // And the cache-busting transport that replaced the cookie exists.
    expect(
      existsSync(
        join(NEXT_DIST, 'client', 'components', 'router-reducer', 'reducers', 'hmr-refresh-reducer.js')
      )
    ).toBe(true)
  })
})
