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
 * Returns a cleanup function to remove the listener.
 */
export function setupVisibilityRefresh(
  refreshFn: () => void
): () => void {
  let catchUpTimer: ReturnType<typeof setTimeout> | null = null

  function handleVisibilityChange() {
    if (document.visibilityState !== 'visible') {
      // Tab became hidden — cancel any pending catch-up
      if (catchUpTimer) {
        clearTimeout(catchUpTimer)
        catchUpTimer = null
      }
      return
    }

    const state = (window as any).__SMART_HMR_STATE__
    if (!state || !state.pendingRelevant) return

    // Tab became visible after missing a relevant update — catch up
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
      }
    }, 300)
  }

  document.addEventListener('visibilitychange', handleVisibilityChange)

  return () => {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    if (catchUpTimer) clearTimeout(catchUpTimer)
  }
}
