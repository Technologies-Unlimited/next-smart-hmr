import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { setupVisibilityRefresh } from '../src/client/visibility-refresh'

/**
 * Pins the visibility catch-up fix: the catch-up refresh must fire ONLY when
 * a RELEVANT update was suppressed (state.pendingRelevant), never merely
 * because suppressedCount > 0. Under multi-agent churn every tab always has
 * suppressedCount > 0, so the old condition refreshed every tab on every
 * focus — the exact "tabs are not stable" complaint.
 */

interface FakeDocument {
  visibilityState: 'visible' | 'hidden'
  listeners: Array<() => void>
  addEventListener: (type: string, listener: () => void) => void
  removeEventListener: (type: string, listener: () => void) => void
  fireVisibilityChange: () => void
}

let fakeDocument: FakeDocument
let originalDocument: unknown
let originalWindow: unknown

beforeEach(() => {
  originalDocument = (globalThis as any).document
  originalWindow = (globalThis as any).window

  fakeDocument = {
    visibilityState: 'visible',
    listeners: [],
    addEventListener(type, listener) {
      if (type === 'visibilitychange') this.listeners.push(listener)
    },
    removeEventListener() {},
    fireVisibilityChange() {
      for (const listener of [...this.listeners]) listener()
    },
  }
  ;(globalThis as any).document = fakeDocument
  ;(globalThis as any).window = {}
})

afterEach(() => {
  ;(globalThis as any).document = originalDocument
  ;(globalThis as any).window = originalWindow
})

async function settleCatchUpTimer(): Promise<void> {
  // The catch-up defers 300ms before refreshing
  await new Promise(resolvePromise => setTimeout(resolvePromise, 350))
}

describe('visibility catch-up refresh', () => {
  test('does NOT refresh when only irrelevant updates were suppressed', async () => {
    ;(globalThis as any).window.__SMART_HMR_STATE__ = {
      suppressedCount: 42,
      pendingRelevant: false,
      debug: false,
    }
    let refreshCount = 0
    const cleanup = setupVisibilityRefresh(() => {
      refreshCount++
    })

    fakeDocument.visibilityState = 'visible'
    fakeDocument.fireVisibilityChange()
    await settleCatchUpTimer()

    expect(refreshCount).toBe(0)
    cleanup()
  })

  test('refreshes once when a relevant update was suppressed, then clears the flag', async () => {
    const state = {
      suppressedCount: 3,
      pendingRelevant: true,
      debug: false,
    }
    ;(globalThis as any).window.__SMART_HMR_STATE__ = state
    let refreshCount = 0
    const cleanup = setupVisibilityRefresh(() => {
      refreshCount++
    })

    fakeDocument.visibilityState = 'visible'
    fakeDocument.fireVisibilityChange()
    await settleCatchUpTimer()

    expect(refreshCount).toBe(1)
    expect(state.pendingRelevant).toBe(false)

    // A second focus with no new relevant suppression must not refresh again
    fakeDocument.fireVisibilityChange()
    await settleCatchUpTimer()
    expect(refreshCount).toBe(1)

    cleanup()
  })

  test('catches up at ATTACH time when pendingRelevant is already true and the tab is visible (hydrate-after-focus)', async () => {
    // Confirmed gap (audit 2026-07-11): a hidden, rAF-throttled tab never
    // hydrates; the interceptor (inline script) suppresses a relevant update
    // and sets pendingRelevant=true. The user focuses the tab; hydration
    // completes and SmartHMRClient attaches this listener AFTER the
    // visibilitychange event already fired. Nothing checks state at attach
    // time, so the catch-up is LOST — the tab shows pre-churn content until
    // the next hide/show cycle. Intended behavior: check on attach.
    ;(globalThis as any).window.__SMART_HMR_STATE__ = {
      suppressedCount: 5,
      pendingRelevant: true,
      debug: false,
    }
    fakeDocument.visibilityState = 'visible'
    let refreshCount = 0
    const cleanup = setupVisibilityRefresh(() => {
      refreshCount++
    })

    // No visibilitychange fires — it already happened before attach
    await settleCatchUpTimer()

    expect(refreshCount).toBe(1)
    cleanup()
  })

  test('does not refresh if the tab is hidden again before the settle delay', async () => {
    ;(globalThis as any).window.__SMART_HMR_STATE__ = {
      suppressedCount: 1,
      pendingRelevant: true,
      debug: false,
    }
    let refreshCount = 0
    const cleanup = setupVisibilityRefresh(() => {
      refreshCount++
    })

    fakeDocument.visibilityState = 'visible'
    fakeDocument.fireVisibilityChange()
    // Hide again immediately — the pending catch-up must be cancelled
    fakeDocument.visibilityState = 'hidden'
    fakeDocument.fireVisibilityChange()
    await settleCatchUpTimer()

    expect(refreshCount).toBe(0)
    cleanup()
  })

  test('a cancelled catch-up must RESTORE pendingRelevant so the next focus still catches up (audit 2026-07-11)', async () => {
    // Confirmed defect: the flag is consumed at visibilitychange time, but
    // the refresh is deferred 300ms; re-hiding within that window cancels
    // the refresh WITHOUT restoring the flag. The relevant update is now
    // lost forever — every future focus sees pendingRelevant=false and the
    // tab stays stale until an unrelated relevant event arrives.
    const state = {
      suppressedCount: 1,
      pendingRelevant: true,
      debug: false,
    }
    ;(globalThis as any).window.__SMART_HMR_STATE__ = state
    let refreshCount = 0
    const cleanup = setupVisibilityRefresh(() => {
      refreshCount++
    })

    fakeDocument.visibilityState = 'visible'
    fakeDocument.fireVisibilityChange()
    fakeDocument.visibilityState = 'hidden'
    fakeDocument.fireVisibilityChange() // cancels the deferred refresh
    await settleCatchUpTimer()
    expect(refreshCount).toBe(0)

    // The tab comes back — the missed relevant update must still catch up
    fakeDocument.visibilityState = 'visible'
    fakeDocument.fireVisibilityChange()
    await settleCatchUpTimer()
    expect(refreshCount).toBe(1)
    cleanup()
  })
})

describe('visibility catch-up — v1.3.0 re-audit fixes', () => {
  test('cleanup during a pending catch-up RESTORES pendingRelevant (React Strict Mode double-invoke)', async () => {
    // Strict Mode mounts, cleans up, and re-mounts effects in dev. The
    // attach-time catch-up consumes the flag and arms a 300ms timer; the
    // immediate cleanup cleared the timer WITHOUT restoring the flag, so
    // the second mount saw no debt — catch-up permanently erased.
    const state = {
      suppressedCount: 2,
      pendingRelevant: true,
      debug: false,
    }
    ;(globalThis as any).window.__SMART_HMR_STATE__ = state
    fakeDocument.visibilityState = 'visible'
    let refreshCount = 0

    // First Strict Mode invocation: attach (consumes flag) + immediate cleanup
    const cleanup1 = setupVisibilityRefresh(() => {
      refreshCount++
    })
    cleanup1()
    expect(state.pendingRelevant).toBe(true) // restored by cleanup

    // Second invocation: the debt is still there and catches up normally
    setupVisibilityRefresh(() => {
      refreshCount++
    })
    await settleCatchUpTimer()
    expect(refreshCount).toBe(1)
  })
})
