/**
 * Sets up a visibility change listener that triggers a catch-up refresh
 * when a tab becomes visible after having missed a RELEVANT update.
 *
 * The gate is state.pendingRelevant — set only when a suppressed update
 * matched (or might have matched) THIS tab's route. It must NOT be
 * suppressedCount: that counts deliberately-ignored updates for OTHER
 * routes, which under multi-agent churn is always nonzero — the old
 * condition made every tab hard-refresh on every focus.
 *
 * Audit 2026-07-11 fixes:
 *  - D8: the state is ALSO checked at attach time. A hidden, rAF-throttled
 *    tab hydrates only after the user focuses it, i.e. AFTER visibilitychange
 *    already fired — without the attach-time check that catch-up was lost.
 *  - D9: cancelling the deferred refresh (tab re-hidden within the settle
 *    delay) RESTORES pendingRelevant, so the next focus still catches up.
 *    The old code consumed the flag at event time and lost the update.
 *
 * Returns a cleanup function to remove the listener.
 */
export function setupVisibilityRefresh(
  refreshFn: () => void
): () => void {
  let catchUpTimer: ReturnType<typeof setTimeout> | null = null

  function scheduleCatchUp(state: any) {
    // Consume the flag now, but restore it if the catch-up is cancelled
    state.pendingRelevant = false
    const count = state.suppressedCount
    state.suppressedCount = 0

    if (state.debug) {
      console.log(
        `[smart-hmr] Tab visible — catching up on a relevant update (${count} total suppressed)`
      )
    }

    // Longer delay to let the tab fully settle and avoid racing with navigation
    if (catchUpTimer) clearTimeout(catchUpTimer)
    catchUpTimer = setTimeout(() => {
      catchUpTimer = null
      // Double-check we're still visible before refreshing
      if (document.visibilityState === 'visible') {
        refreshFn()
      } else {
        // Cancelled by a re-hide — the relevant update is still pending
        state.pendingRelevant = true
      }
    }, 300)
  }

  function handleVisibilityChange() {
    const state = (window as any).__SMART_HMR_STATE__

    if (document.visibilityState !== 'visible') {
      // Tab became hidden — cancel any pending catch-up but KEEP the debt
      if (catchUpTimer) {
        clearTimeout(catchUpTimer)
        catchUpTimer = null
        if (state) state.pendingRelevant = true
      }
      return
    }

    if (!state || !state.pendingRelevant) return
    scheduleCatchUp(state)
  }

  document.addEventListener('visibilitychange', handleVisibilityChange)

  // Attach-time check: hydration can complete AFTER the focus event that
  // made the tab visible (Chrome throttles rAF in hidden tabs, deferring
  // hydration to first focus). If a relevant update was suppressed while we
  // weren't listening, catch up now.
  const initialState = (window as any).__SMART_HMR_STATE__
  if (
    initialState &&
    initialState.pendingRelevant &&
    document.visibilityState === 'visible'
  ) {
    scheduleCatchUp(initialState)
  }

  return () => {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    if (catchUpTimer) {
      clearTimeout(catchUpTimer)
      catchUpTimer = null
      // The pending catch-up consumed pendingRelevant when scheduled —
      // restore it or the debt is erased. React Strict Mode double-invokes
      // effects in dev, so WITHOUT this the attach-time catch-up was
      // consumed by the first (immediately-cleaned-up) invocation and lost.
      const state = (window as any).__SMART_HMR_STATE__
      if (state) state.pendingRelevant = true
    }
  }
}
