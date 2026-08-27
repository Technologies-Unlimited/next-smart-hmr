import { describe, test, expect, beforeEach } from 'bun:test'
import { getBootstrapScript } from '../src/client/bootstrap'

/**
 * Tests the REAL shipped interceptor by evaluating the generated bootstrap
 * script against mocked window/document/WebSocket globals. These pin the
 * multi-agent stability fixes:
 *  - rolling-union route matching (two-socket race)
 *  - [param]-aware route matching (dynamic routes were over-suppressed)
 *  - addedPage/removedPage route gating (agent page-scaffolding refreshed all tabs)
 *  - hidden-tab relevance tracking (pendingRelevant, not raw suppressedCount)
 */

interface FakeWebSocketInstance {
  url: string
  listeners: Map<string, Array<(event: unknown) => void>>
  onopen: ((event?: unknown) => void) | null
  onclose: ((event?: unknown) => void) | null
  onerror: ((event?: unknown) => void) | null
  send: (data: string) => void
  emit: (type: string, event: unknown) => void
}

interface TestEnvironment {
  
  state: Record<string, any>
  nextSocket: FakeWebSocketInstance
  watcherSocket: FakeWebSocketInstance
  received: string[]
  broadcastRoutes: (routes: string[], seq?: number) => void
  sendHMR: (message: Record<string, unknown>) => void
  setPathname: (pathname: string) => void
  setVisibility: (visible: boolean) => void
}

function createFakeWebSocketClass(created: FakeWebSocketInstance[]): any {
  function FakeWebSocket(this: any, url: string) {
    const instance: FakeWebSocketInstance = {
      url: String(url),
      listeners: new Map(),
      onopen: null,
      onclose: null,
      onerror: null,
      send: () => {},
      emit(type: string, event: unknown) {
        for (const listener of this.listeners.get(type) ?? []) {
          listener(event)
        }
      },
    }
    Object.assign(this, instance)
    this.addEventListener = (type: string, listener: (event: unknown) => void) => {
      const existing = this.listeners.get(type) ?? []
      existing.push(listener)
      this.listeners.set(type, existing)
    }
    this.emit = (type: string, event: unknown) => {
      for (const listener of this.listeners.get(type) ?? []) {
        listener.call(this, event)
      }
    }
    created.push(this)
  }
  FakeWebSocket.CONNECTING = 0
  FakeWebSocket.OPEN = 1
  FakeWebSocket.CLOSING = 2
  FakeWebSocket.CLOSED = 3
  return FakeWebSocket
}

async function bootstrapEnvironment(options: {
  pathname?: string
  visible?: boolean
  unionWindowMs?: number
  holdMs?: number
  /** HMR socket URL Next "connects" with — defaults to the <=16.2 spelling */
  hmrUrl?: string
} = {}): Promise<TestEnvironment> {
  const created: FakeWebSocketInstance[] = []
  const fakeWindow: Record<string, any> = {
    WebSocket: createFakeWebSocketClass(created),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }
  const fakeDocument: Record<string, any> = {
    visibilityState: options.visible === false ? 'hidden' : 'visible',
    listeners: new Map<string, Array<() => void>>(),
    addEventListener(type: string, listener: () => void) {
      const existing = this.listeners.get(type) ?? []
      existing.push(listener)
      this.listeners.set(type, existing)
    },
    removeEventListener() {},
  }

  const script = getBootstrapScript({
    port: 39999,
    debug: false,
    ...(options.unionWindowMs !== undefined
      ? { unionWindowMs: options.unionWindowMs }
      : {}),
    ...(options.holdMs !== undefined ? { holdMs: options.holdMs } : {}),
  })

  // Evaluate the IIFE with window/document bound to the fakes
  new Function('window', 'document', script)(fakeWindow, fakeDocument)

  const state = fakeWindow.__SMART_HMR_STATE__
  expect(state).toBeDefined()
  state.pathname = options.pathname ?? '/current'

  // Wait for the deferred watcher connection (bootstrap connects after 100ms)
  await new Promise(resolvePromise => setTimeout(resolvePromise, 130))
  const watcherSocket = created.find(ws => ws.url.includes(':39999'))!
  expect(watcherSocket).toBeDefined()
  watcherSocket.onopen?.()

  // Create the Next HMR socket through the wrapped constructor
  const nextSocket: FakeWebSocketInstance = new fakeWindow.WebSocket(
    options.hmrUrl ?? 'ws://localhost:3000/_next/webpack-hmr?id=x'
  )
  const received: string[] = []
  ;(nextSocket as any).onmessage = (event: { data: string }) => {
    received.push(event.data)
  }

  return {
    state,
    nextSocket,
    watcherSocket,
    received,
    broadcastRoutes(routes: string[], seq?: number) {
      watcherSocket.onmessage?.({
        data: JSON.stringify({
          type: 'smart-hmr:routes',
          affectedRoutes: routes,
          changedFiles: [],
          ...(seq !== undefined ? { seq } : {}),
        }),
      } as any)
    },
    sendHMR(message: Record<string, unknown>) {
      nextSocket.emit('message', { data: JSON.stringify(message) })
    },
    setPathname(pathname: string) {
      state.pathname = pathname
    },
    setVisibility(visible: boolean) {
      fakeDocument.visibilityState = visible ? 'visible' : 'hidden'
    },
  }
}

// The watcher socket's onmessage assignment is plain (not intercepted), so add the accessor type
declare global {
  interface FakeWS {
    onmessage?: (event: { data: string }) => void
  }
}

describe('client interceptor — route matching', () => {
  test('scoped broadcast suppresses non-matching visible tab (after the hold window), passes matching tab', async () => {
    const env = await bootstrapEnvironment({ pathname: '/beta', holdMs: 60 })
    env.broadcastRoutes(['/alpha'])

    env.sendHMR({ type: 'serverComponentChanges' })
    // v1.3.0: a visible-tab nomatch is HELD briefly (push/broadcast race
    // absorber) before final suppression — never delivered, and counted
    // once the hold expires
    expect(env.received.length).toBe(0)
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120))
    expect(env.received.length).toBe(0)
    expect(env.state.suppressedCount).toBe(1)

    env.setPathname('/alpha')
    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })

  test('the 16.3+ socket path (/_next/hmr?id=) is intercepted — filtering engages, not pass-through', async () => {
    // Next 16.3 renamed the HMR socket path from /_next/webpack-hmr to
    // /_next/hmr?id=<requestId>. An unrecognized path fails OPEN (every
    // message passes) — so this asserts a non-matching SCC is SUPPRESSED,
    // which only happens when the wrapper recognized the socket.
    const env = await bootstrapEnvironment({
      pathname: '/beta',
      holdMs: 60,
      hmrUrl: 'ws://localhost:3000/_next/hmr?id=abc123',
    })
    env.broadcastRoutes(['/alpha'])

    env.sendHMR({ type: 'serverComponentChanges' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120))
    expect(env.received.length).toBe(0)
    expect(env.state.suppressedCount).toBe(1)

    env.setPathname('/alpha')
    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })

  test('rolling union: an older recent broadcast still matches after a newer unrelated one (two-socket race)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.broadcastRoutes(['/alpha'])
    env.broadcastRoutes(['/beta'])

    // Next's push for the /alpha edit arrives AFTER the /beta broadcast
    // replaced it. Last-broadcast-wins would wrongly suppress this.
    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })

  test('a held message is RELEASED when a fresher matching broadcast arrives (push beat the watcher)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha', holdMs: 500 })
    // Fresh non-matching knowledge, then Next's push arrives BEFORE the
    // watcher's broadcast for the /alpha edit (fast recompile race)
    env.broadcastRoutes(['/beta'])
    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(0) // held, not yet decided

    env.broadcastRoutes(['/alpha']) // the late broadcast lands
    expect(env.received.length).toBe(1) // released immediately
    expect(env.state.suppressedCount).toBe(0)
  })

  test('union entries expire after unionWindowMs once newer broadcasts exceed the minimum retention', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha', unionWindowMs: 50, holdMs: 60 })
    env.broadcastRoutes(['/alpha'])
    await new Promise(resolvePromise => setTimeout(resolvePromise, 90))
    // v1.3.0 keeps the newest 3 broadcasts regardless of age (slow-compile
    // protection) — push the expired /alpha entry out of the retained set
    env.broadcastRoutes(['/x1'])
    env.broadcastRoutes(['/x2'])
    env.broadcastRoutes(['/x3'])

    env.sendHMR({ type: 'serverComponentChanges' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120))
    expect(env.received.length).toBe(0)
    expect(env.state.suppressedCount).toBe(1)
  })

  test('a broadcast sequence gap degrades to PASS-THROUGH for a grace period (re-audit F2)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.broadcastRoutes(['/beta'], 1)
    // seq jumps 1 → 5: broadcasts were dropped; the window is known-
    // incomplete. Clearing alone was NOT enough (the gap broadcast itself
    // repopulated the window and strict suppression resumed) — the client
    // must treat relevance as unknown for a grace period so the dropped
    // broadcasts' in-flight pushes deliver.
    env.broadcastRoutes(['/gamma'], 5)
    expect(env.state.recent.length).toBe(1)
    expect(env.state.recent[0].routes).toEqual(['/gamma'])
    expect(env.state.gapGraceUntil).toBeGreaterThan(Date.now())

    // An SCC for one of the DROPPED edits (affects /alpha, not /gamma)
    // must pass through, not suppress
    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })

  test('a HIDDEN tab also gets the hold window — a racing broadcast still records the catch-up debt (re-audit F1)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha', holdMs: 100 })
    env.broadcastRoutes(['/beta']) // fresh non-matching knowledge
    env.setVisibility(false)

    // Turbopack's push for the /alpha edit beats its broadcast while the
    // tab is hidden. The old code suppressed instantly with relevant=false
    // — debt erased, tab stale forever.
    env.sendHMR({ type: 'serverComponentChanges', hash: 'hx' })
    expect(env.received.length).toBe(0)

    env.broadcastRoutes(['/alpha']) // the late broadcast lands during the hold
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))

    // Hidden → never delivered, but the debt IS recorded for focus catch-up
    expect(env.received.length).toBe(0)
    expect(env.state.pendingRelevant).toBe(true)
  })

  test('[param] route patterns match concrete pathnames', async () => {
    const env = await bootstrapEnvironment({ pathname: '/items/abc123' })
    env.broadcastRoutes(['/items/[id]'])

    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })

  test('[...catchall] route patterns match nested concrete pathnames', async () => {
    const env = await bootstrapEnvironment({ pathname: '/docs/a/b/c' })
    env.broadcastRoutes(['/docs/[...slug]'])

    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })

  test('[[...optional]] catch-all must match its ZERO-segment base pathname (audit 2026-07-11)', async () => {
    // ThothOS serves tenant roots from (external-site)/[tenantSlug]/[[...slug]]/page.tsx.
    // Next serves '/acme' from that page, but the matcher joins the catch-all
    // segment with a mandatory '/' — '/[tenantSlug]/[[...slug]]' compiles to a
    // regex requiring a slash after the tenant. A tab on '/acme' is therefore
    // wrong-suppressed for its own route's changes → silent stale.
    const env = await bootstrapEnvironment({ pathname: '/acme' })
    env.broadcastRoutes(['/[tenantSlug]/[[...slug]]'])

    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })

  test('static patterns must tolerate a trailing slash on the pathname (audit 2026-07-11)', async () => {
    // The [param] regex branch ends with '/?$' but the static exact-match
    // branch is strict string equality — under trailingSlash:true (or a
    // manually typed trailing slash) '/alpha/' never matches '/alpha' →
    // wrong-suppress on a visible tab (stale).
    const env = await bootstrapEnvironment({ pathname: '/alpha/' })
    env.broadcastRoutes(['/alpha'])

    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })

  test('empty routes broadcast ([]) means "affects nothing" — suppresses instead of passing through', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.broadcastRoutes([])

    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(0)
  })

  test('"*" broadcast passes everything (conservative fallback preserved)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/anything' })
    env.broadcastRoutes(['*'])

    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })

  test('no watcher knowledge at all → graceful pass-through', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    // No broadcast ever received → no knowledge → stock behavior
    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(1)
  })
})

describe('client interceptor — addedPage/removedPage gating', () => {
  test('addedPage for an unrelated route is suppressed', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.sendHMR({ type: 'addedPage', data: ['/brand-new'] })
    expect(env.received.length).toBe(0)
  })

  test('addedPage matching the current tab passes', async () => {
    const env = await bootstrapEnvironment({ pathname: '/brand-new' })
    env.sendHMR({ type: 'addedPage', data: ['/brand-new'] })
    expect(env.received.length).toBe(1)
  })

  test('removedPage for the current dynamic route passes ([param]-aware)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/items/abc' })
    env.sendHMR({ type: 'removedPage', data: ['/items/[id]'] })
    expect(env.received.length).toBe(1)
  })

  test('removedPage for an unrelated route is suppressed', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.sendHMR({ type: 'removedPage', data: ['/other'] })
    expect(env.received.length).toBe(0)
  })

  test('addedPage with no payload passes through (conservative)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.sendHMR({ type: 'addedPage' })
    expect(env.received.length).toBe(1)
  })

  test('reloadPage always passes (needs its ack round-trip)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.sendHMR({ type: 'reloadPage' })
    expect(env.received.length).toBe(1)
  })

  test('turbopack-message always passes (already per-tab scoped by subscription)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.sendHMR({ type: 'turbopack-message', data: {} })
    expect(env.received.length).toBe(1)
  })
})

describe('client interceptor — hidden-tab relevance tracking', () => {
  test('hidden tab suppresses a NON-matching change without marking pendingRelevant', async () => {
    const env = await bootstrapEnvironment({ pathname: '/beta' })
    env.broadcastRoutes(['/alpha'])
    env.setVisibility(false)

    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(0)
    expect(env.state.pendingRelevant).toBe(false)
  })

  test('hidden tab suppresses a MATCHING change and marks pendingRelevant', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.broadcastRoutes(['/alpha'])
    env.setVisibility(false)

    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(0)
    expect(env.state.pendingRelevant).toBe(true)
  })

  test('hidden tab with NO route knowledge marks pendingRelevant (conservative)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha' })
    env.setVisibility(false)

    env.sendHMR({ type: 'serverComponentChanges' })
    expect(env.received.length).toBe(0)
    expect(env.state.pendingRelevant).toBe(true)
  })
})

describe('client interceptor — v1.3.0 re-audit fixes', () => {
  test('a message held while visible is NOT delivered to a now-hidden tab; it becomes a pendingRelevant debt', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha', holdMs: 400 })
    env.broadcastRoutes(['/beta']) // nomatch knowledge → the SCC will be held
    env.sendHMR({ type: 'serverComponentChanges', hash: 'h1' })
    expect(env.received.length).toBe(0) // held

    env.setVisibility(false) // user switches away during the hold
    env.broadcastRoutes(['/alpha']) // the late matching broadcast arrives

    // Hidden tabs must not receive deliveries (rAF-throttled refresh can
    // no-op) — the debt routes into the catch-up path instead
    expect(env.received.length).toBe(0)
    expect(env.state.pendingRelevant).toBe(true)
  })

  test('held (older) messages are finalized BEFORE a newer pass-through SCC (order preserved)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha', holdMs: 5000 })
    env.broadcastRoutes(['/beta'])
    env.sendHMR({ type: 'serverComponentChanges', hash: 'old' }) // held
    expect(env.received.length).toBe(0)

    // Watcher dies → unknown relevance → the next SCC passes through.
    // The held older message must be decided FIRST, not trail afterwards.
    env.watcherSocket.onclose?.()
    env.sendHMR({ type: 'serverComponentChanges', hash: 'new' })

    expect(env.received.length).toBe(2)
    expect(JSON.parse(env.received[0]).hash).toBe('old')
    expect(JSON.parse(env.received[1]).hash).toBe('new')
  })

  test('a DELIVERED SCC clears lastSuppressedHash (an older recorded hash must never regress the cookie)', async () => {
    const env = await bootstrapEnvironment({ pathname: '/alpha', holdMs: 60 })
    env.broadcastRoutes(['/beta'])
    env.sendHMR({ type: 'serverComponentChanges', hash: 'stale-hash' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120)) // hold expires → suppressed
    expect(env.state.lastSuppressedHash).toBe('stale-hash')

    env.broadcastRoutes(['/alpha'])
    env.sendHMR({ type: 'serverComponentChanges', hash: 'newer-hash' }) // delivered
    expect(env.received.length).toBe(1)
    expect(env.state.lastSuppressedHash).toBe(null)
  })
})
