'use client'

import { useEffect, useRef } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { setupVisibilityRefresh } from './visibility-refresh'
import type { SmartHMRProps } from '../shared/types'

/**
 * Client component that:
 * 1. Tracks the current route via usePathname()
 * 2. Updates window.__SMART_HMR_STATE__.pathname
 * 3. Sets up visibility-based catch-up refresh
 */
export function SmartHMRClient({ port, debug }: SmartHMRProps) {
  const pathname = usePathname()
  const router = useRouter()
  const pathnameRef = useRef(pathname)
  pathnameRef.current = pathname

  // Keep the state's pathname in sync with the current route
  useEffect(() => {
    const state = (window as any).__SMART_HMR_STATE__
    if (state) {
      state.pathname = pathname
      if (state.debug) {
        console.log(`[smart-hmr] Route: ${pathname}`)
      }
    }
  }, [pathname])

  // Set up visibility-based catch-up refresh
  useEffect(() => {
    const cleanup = setupVisibilityRefresh(() => {
      // Next <=16.2: a suppressed serverComponentChanges also suppressed the
      // __next_hmr_refresh_hash__ cookie advance — the dev cache key for
      // `use cache` content. Apply the newest suppressed hash before
      // refreshing, or the refresh can serve stale cached content (audit X3).
      // Next 16.3+ SCC messages carry no hash, so this stays null there.
      const state = (window as any).__SMART_HMR_STATE__
      if (state?.lastSuppressedHash) {
        document.cookie = `__next_hmr_refresh_hash__=${state.lastSuppressedHash};path=/`
        state.lastSuppressedHash = null
      }
      // Prefer the router's dev-only hmrRefresh(): it is exactly what the
      // suppressed serverComponentChanges handler would have run, and on
      // Next 16.3+ it is ALSO the cache-bust transport (hmr-refresh-reducer)
      // that replaced the cookie — a plain refresh() there can be served
      // stale `use cache` content.
      const devRouter = router as { hmrRefresh?: () => void }
      try {
        if (typeof devRouter.hmrRefresh === 'function') devRouter.hmrRefresh()
        else router.refresh()
      } catch {
        router.refresh()
      }
    })

    return cleanup
  }, [router])

  return null
}

export default SmartHMRClient
