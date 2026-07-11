import { watch } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve, extname, basename } from 'node:path'
import { Glob } from 'bun'
import type { SmartHMRConfig, SmartHMRMessage } from '../shared/types.js'
import { DEFAULT_CONFIG } from '../shared/types.js'
import { RouteMapper, detectAppDir, loadConfig } from './route-mapper.js'
import { normalizePath } from './resolver.js'
import type { ServerWebSocket } from 'bun'

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.css',
  '.module.css',
])

// Root-level files Next itself watches and GLOBAL-invalidates on
// (serverComponentChanges for every route). The include globs never see
// them, so without this list every tab would SUPPRESS the global
// invalidation (audit D10).
const GLOBAL_INVALIDATION_FILES = new Set([
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.production',
  '.env.production.local',
  'next.config.js',
  'next.config.ts',
  'next.config.mjs',
  'tsconfig.json',
  'jsconfig.json',
])

// Only these Origins may open a WebSocket to the watcher — a hostile web
// page can otherwise read the live file-change feed (audit X7). Requests
// without an Origin header (curl, native tools) are allowed.
const ALLOWED_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/

interface WatcherClientData {
  id: number
}

/**
 * Starts the Smart HMR watcher:
 * 1. Builds the dependency graph
 * 2. Starts a WebSocket server for browser clients
 * 3. Watches the filesystem for changes
 * 4. Broadcasts affected routes on each change
 */
export async function startWatcher(
  rootDir: string,
  configOverrides: Partial<SmartHMRConfig> = {}
): Promise<{ stop: () => void; port: number }> {
  const normalizedRoot = normalizePath(rootDir)

  // Load config
  const fileConfig = await loadConfig(normalizedRoot)
  const config: SmartHMRConfig = {
    ...DEFAULT_CONFIG,
    ...fileConfig,
    ...configOverrides,
  }

  // Detect app directory
  const appDir = await detectAppDir(normalizedRoot)

  // Build the dependency graph
  const mapper = new RouteMapper(normalizedRoot, appDir, config)

  if (config.verbose) {
    console.log(`[smart-hmr] Building dependency graph...`)
  }

  const stats = await mapper.build()

  console.log(
    `[smart-hmr] Ready — ${stats.totalFiles} files, ${stats.totalRoutes} routes, ${stats.totalEdges} edges (${Math.round(stats.buildTimeMs)}ms)`
  )

  // Track connected WebSocket clients
  const clients = new Set<ServerWebSocket<WatcherClientData>>()
  let clientIdCounter = 0

  // Start WebSocket server — loopback only, with an Origin allowlist:
  // binding 0.0.0.0 exposed the live file-change feed to the LAN, and a
  // missing Origin check let any web page read it (audit X7)
  const server = Bun.serve<WatcherClientData>({
    port: config.port,
    hostname: '127.0.0.1',
    fetch(req, server) {
      const origin = req.headers.get('origin')
      if (origin && !ALLOWED_ORIGIN_RE.test(origin)) {
        return new Response('forbidden origin', { status: 403 })
      }

      // Upgrade WebSocket connections
      if (
        server.upgrade(req, {
          data: { id: ++clientIdCounter },
        })
      ) {
        return undefined
      }

      // Health check endpoint
      const url = new URL(req.url)
      if (url.pathname === '/health') {
        return new Response(
          JSON.stringify({
            status: 'ok',
            ...mapper.getStats(),
          }),
          { headers: { 'Content-Type': 'application/json' } }
        )
      }

      // Recent-broadcast ring buffer — the "why did my tab refresh?" endpoint.
      // Before this existed, over-broadcasts were invisible (verbose logs go
      // only to the dev-server terminal).
      if (url.pathname === '/recent') {
        return new Response(JSON.stringify(recentBroadcasts, null, 2), {
          headers: { 'Content-Type': 'application/json' },
        })
      }

      return new Response('smart-hmr watcher', { status: 200 })
    },
    websocket: {
      open(ws) {
        clients.add(ws)
        if (config.verbose) {
          console.log(
            `[smart-hmr] Client connected (#${ws.data.id}), total: ${clients.size}`
          )
        }

        // Send connection info
        const stats = mapper.getStats()
        const connectedMsg: SmartHMRMessage = {
          type: 'smart-hmr:connected',
          fileCount: stats.totalFiles,
          routeCount: stats.totalRoutes,
          buildTimeMs: stats.buildTimeMs,
        }
        ws.send(JSON.stringify(connectedMsg))
      },
      message(_ws, _message) {
        // Clients don't send messages to the watcher (yet)
      },
      close(ws) {
        clients.delete(ws)
        if (config.verbose) {
          console.log(
            `[smart-hmr] Client disconnected (#${ws.data.id}), total: ${clients.size}`
          )
        }
      },
    },
  })

  console.log(`[smart-hmr] WebSocket server on ws://localhost:${server.port}`)

  // File change debouncing. Trailing debounce with a max-wait cap so a
  // sustained multi-agent edit stream cannot defer the flush indefinitely.
  const DEBOUNCE_MAX_WAIT_MS = 1000
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let firstPendingAt: number | null = null
  const pendingChanges = new Set<string>()

  // Ring buffer of recent broadcasts, served at /recent for diagnosability
  const RECENT_LIMIT = 100
  const recentBroadcasts: Array<{
    timestamp: number
    changedFiles: string[]
    affectedRoutes: string[]
    untraced: string[]
    skipped: string[]
    broadcast: boolean
  }> = []

  // Monotonic broadcast counter — clients detect gaps and degrade to
  // pass-through instead of filtering against known-incomplete knowledge
  let broadcastSeq = 0

  function stripRoot(path: string): string {
    return path.startsWith(normalizedRoot)
      ? path.slice(normalizedRoot.length + 1)
      : path
  }

  function sendToClients(message: SmartHMRMessage): void {
    const payload = JSON.stringify(message)
    for (const client of clients) {
      try {
        client.send(payload)
      } catch {
        // Client disconnected; will be cleaned up on close event
      }
    }
  }

  // Immediate '*' for root config files Next global-invalidates on (audit D10)
  function broadcastGlobalInvalidation(changedFile: string): void {
    broadcastSeq++
    recentBroadcasts.push({
      timestamp: Date.now(),
      changedFiles: [changedFile],
      affectedRoutes: ['*'],
      untraced: [],
      skipped: [],
      broadcast: true,
    })
    if (recentBroadcasts.length > RECENT_LIMIT) recentBroadcasts.shift()
    if (config.verbose) {
      console.log(
        `[smart-hmr] Root config changed: ${changedFile} → '*' (Next global-invalidates)`
      )
    }
    sendToClients({
      type: 'smart-hmr:routes',
      affectedRoutes: ['*'],
      changedFiles: [changedFile],
      timestamp: Date.now(),
      seq: broadcastSeq,
      fallback: true,
    })
  }

  // Serialize flushes — concurrent graph mutation from overlapping async
  // flushes would corrupt edge bookkeeping under sustained agent churn
  let flushChain: Promise<void> = Promise.resolve()

  function flushChanges(): Promise<void> {
    flushChain = flushChain.then(() => flushBatch())
    return flushChain
  }

  async function flushBatch(): Promise<void> {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    firstPendingAt = null
    if (pendingChanges.size === 0) return

    const changedFiles = [...pendingChanges]
    pendingChanges.clear()

    let result
    try {
      result = await mapper.processChanges(changedFiles)
    } catch (err) {
      if (config.verbose) {
        console.error(`[smart-hmr] Error processing changes:`, err)
      }
      return
    }

    const relativeChanged = changedFiles.map(stripRoot)

    recentBroadcasts.push({
      timestamp: Date.now(),
      changedFiles: relativeChanged,
      // untraced was pushed ABSOLUTE (drive letter + username) on an
      // unauthenticated endpoint — strip like everything else (audit D13)
      affectedRoutes: result.routes,
      untraced: result.untraced.map(stripRoot),
      skipped: result.skipped.map(stripRoot),
      broadcast: result.broadcast,
    })
    if (recentBroadcasts.length > RECENT_LIMIT) recentBroadcasts.shift()

    if (config.verbose) {
      const skippedNote = result.skipped.length
        ? ` (skipped ${result.skipped.length} content-unchanged)`
        : ''
      const fallbackNote = result.untraced.length
        ? ` [fallback '*' — untraced: ${result.untraced.join(', ')}]`
        : ''
      console.log(
        `[smart-hmr] Changed: ${changedFiles.map(f => f.split('/').pop()).join(', ')} → routes: ${result.routes.join(', ') || '(none)'}${skippedNote}${fallbackNote}`
      )
    }

    // A batch of pure mtime bumps (codegen utimesSync) broadcasts nothing
    if (!result.broadcast) return

    broadcastSeq++
    sendToClients({
      type: 'smart-hmr:routes',
      affectedRoutes: result.routes,
      changedFiles: relativeChanged,
      timestamp: Date.now(),
      seq: broadcastSeq,
      ...(result.untraced.length > 0 ? { fallback: true } : {}),
    })
  }

  // ─── Reconciliation sweep (audit X1/D5) ───
  // fs.watch is not a reliable oracle: Windows drops events under storms
  // (~4KB ReadDirectoryChangesW buffer), directory renames fire one ext-less
  // event for the OLD name only, and upstream bun has known blind spots.
  // Every missed event used to become a PERMANENTLY stale tab. The sweep
  // compares the filesystem against the graph's knowledge and feeds any
  // drift through the normal pipeline (content hashing dedups no-ops).
  let reconcileInFlight = false
  let reconcileQueued = false
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null

  async function reconcile(): Promise<void> {
    if (reconcileInFlight) {
      // An event-driven trigger (directory rename) landing mid-sweep must
      // not be dropped — the in-flight sweep may already be past the
      // renamed subtree. Queue exactly one follow-up.
      reconcileQueued = true
      return
    }
    reconcileInFlight = true
    try {
      const known = mapper.listKnownFiles()
      const seen = new Set<string>()

      // Drain each glob iterator FIRST, without interleaved awaits, then
      // stat separately — keeps the scan itself synchronous-per-iterator
      // and immune to iterator/await interleaving quirks.
      const found: string[] = []
      for (const pattern of config.include) {
        const fullPattern = pattern.endsWith('/**')
          ? `${pattern}/*.{ts,tsx,js,jsx,css}`
          : `${pattern}.{ts,tsx,js,jsx,css}`
        const glob = new Glob(fullPattern)
        for await (const path of glob.scan({ cwd: normalizedRoot, absolute: true })) {
          const normalizedPath = normalizePath(path)
          // Apply the SAME exclusions as the scanner — without this the
          // sweep imported every excluded test file into the graph
          if (isExcluded(normalizedPath.slice(normalizedRoot.length + 1))) continue
          found.push(normalizedPath)
        }
      }

      for (const normalizedPath of found) {
        seen.add(normalizedPath)
        const knownMtime = known.get(normalizedPath)
        if (knownMtime === undefined) {
          // File the watcher never told us about
          pendingChanges.add(normalizedPath)
          continue
        }
        try {
          const fileStat = await stat(normalizedPath)
          if (fileStat.mtimeMs !== knownMtime) {
            pendingChanges.add(normalizedPath)
          }
        } catch {
          pendingChanges.add(normalizedPath)
        }
      }

      // Files the graph knows but the filesystem no longer has (deletes/renames)
      for (const knownPath of known.keys()) {
        if (!seen.has(knownPath)) pendingChanges.add(knownPath)
      }

      if (pendingChanges.size > 0) {
        if (config.verbose) {
          console.log(
            `[smart-hmr] Reconcile found ${pendingChanges.size} drifted file(s)`
          )
        }
        await flushChanges()
      }
    } catch (err) {
      console.error('[smart-hmr] Reconcile sweep failed:', err)
    } finally {
      reconcileInFlight = false
      if (reconcileQueued) {
        reconcileQueued = false
        scheduleReconcile(50)
      }
    }
  }

  /** Debounced trigger for event-driven reconciles (e.g. directory renames). */
  function scheduleReconcile(delayMs = 250): void {
    if (reconcileTimer) clearTimeout(reconcileTimer)
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null
      void reconcile()
    }, delayMs)
  }

  // Determine watch directories (only include dirs that actually exist)
  const watchDirCandidates = config.include
    .map(pattern => {
      // Extract the base directory from patterns like "src/**"
      const base = pattern.split('*')[0].replace(/\/$/, '')
      return normalizePath(resolve(normalizedRoot, base))
    })
    .filter((dir, index, self) => self.indexOf(dir) === index) // dedupe

  const watchDirs: string[] = []
  for (const dir of watchDirCandidates) {
    try {
      const dirFile = Bun.file(dir + '/.')
      // Just check if the directory seems reachable by listing it
      const { existsSync } = await import('node:fs')
      if (existsSync(dir)) {
        watchDirs.push(dir)
      } else if (config.verbose) {
        console.log(`[smart-hmr] Skipping non-existent watch dir: ${dir}`)
      }
    } catch {
      if (config.verbose) {
        console.log(`[smart-hmr] Skipping non-existent watch dir: ${dir}`)
      }
    }
  }

  // Exclusion test against the ROOT-relative path — the same shape the
  // scanner uses. Testing the watch-dir-relative name let root-of-watchdir
  // files (src/foo.test.ts) bypass exclusion (audit D12). Slash-less paths
  // also get a '**/'-style match so root-level files behave like nested ones.
  function isExcluded(rootRelativePath: string): boolean {
    return config.exclude.some(ex => {
      if (ex.includes('*')) {
        const regexStr = ex
          .replace(/\./g, '\\.')
          .replace(/\*\*\//g, '<<GLOBSLASH>>')
          .replace(/\*\*/g, '<<GLOB>>')
          .replace(/\*/g, '[^/]*')
          .replace(/<<GLOBSLASH>>/g, '(?:.*/)?')
          .replace(/<<GLOB>>/g, '.*')
        return new RegExp(`^${regexStr}$`).test(rootRelativePath)
      }
      return rootRelativePath.includes(ex)
    })
  }

  function enqueueChange(fullPath: string): void {
    pendingChanges.add(fullPath)

    // Trailing debounce with max-wait: flush immediately if a sustained
    // edit stream has kept deferring the timer past the cap
    const now = Date.now()
    if (firstPendingAt === null) firstPendingAt = now
    if (now - firstPendingAt >= DEBOUNCE_MAX_WAIT_MS) {
      void flushChanges()
      return
    }
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      void flushChanges()
    }, config.debounce)
  }

  // Start file watchers
  const watchers: ReturnType<typeof watch>[] = []

  function armWatcher(dir: string): void {
    const fsWatcher = watch(dir, { recursive: true }, (event, filename) => {
      if (!filename) {
        // Windows can omit the path for removed/renamed entries — we no
        // longer know WHAT changed, so reconcile instead of dropping it
        scheduleReconcile()
        return
      }

      const normalizedFilename = normalizePath(filename)
      const ext = extname(normalizedFilename)

      // An extension-less rename is (almost always) a DIRECTORY rename:
      // Windows fires ONE event for the OLD name and children never re-fire
      // — reconcile the tree so moved routes re-register (audit D5)
      if (!SOURCE_EXTENSIONS.has(ext)) {
        if (event === 'rename' && ext === '') {
          scheduleReconcile()
        }
        return
      }

      const fullPath = normalizePath(resolve(dir, normalizedFilename))
      if (isExcluded(fullPath.slice(normalizedRoot.length + 1))) return

      enqueueChange(fullPath)
    })

    // A watcher runtime error must neither crash the process nor leave a
    // silently-dead watcher behind (audit D17): log, close, re-arm.
    fsWatcher.on('error', err => {
      console.error(`[smart-hmr] fs.watch error on ${dir} — re-arming:`, err)
      try {
        fsWatcher.close()
      } catch {}
      const index = watchers.indexOf(fsWatcher)
      if (index !== -1) watchers.splice(index, 1)
      setTimeout(() => {
        try {
          armWatcher(dir)
          scheduleReconcile(0) // catch anything missed while dark
        } catch (rearmErr) {
          console.error(`[smart-hmr] Could not re-arm watch on ${dir}:`, rearmErr)
        }
      }, 1000)
    })

    watchers.push(fsWatcher)
    if (config.verbose) {
      console.log(`[smart-hmr] Watching: ${dir}`)
    }
  }

  for (const dir of watchDirs) {
    try {
      armWatcher(dir)
    } catch (err) {
      console.warn(`[smart-hmr] Could not watch ${dir}:`, err)
    }
  }

  // Root config files Next global-invalidates on (non-recursive; audit D10).
  // Re-arms on error like the source watchers: a single transient root
  // fs.watch error must not silently disable .env/next.config invalidation
  // for the rest of the session (re-audit S2).
  let rootWatcher: ReturnType<typeof watch> | null = null
  function armRootWatcher(): void {
    try {
      rootWatcher = watch(normalizedRoot, { recursive: false }, (_event, filename) => {
        if (!filename) return
        const name = basename(normalizePath(filename))
        if (GLOBAL_INVALIDATION_FILES.has(name)) {
          broadcastGlobalInvalidation(name)
        }
      })
      rootWatcher.on('error', err => {
        console.error('[smart-hmr] Root config watch error — re-arming:', err)
        try {
          rootWatcher?.close()
        } catch {}
        rootWatcher = null
        setTimeout(armRootWatcher, 1000)
      })
    } catch (err) {
      console.error('[smart-hmr] Could not watch root config files:', err)
    }
  }
  armRootWatcher()

  // Periodic reconciliation heartbeat — the umbrella net for every missed
  // fs event class (audit X1)
  let reconcileInterval: ReturnType<typeof setInterval> | null = null
  if (config.reconcileIntervalMs > 0) {
    reconcileInterval = setInterval(() => {
      void reconcile()
    }, config.reconcileIntervalMs)
  }

  return {
    port: server.port ?? config.port,
    stop() {
      for (const w of watchers) w.close()
      rootWatcher?.close()
      if (debounceTimer) clearTimeout(debounceTimer)
      if (reconcileTimer) clearTimeout(reconcileTimer)
      if (reconcileInterval) clearInterval(reconcileInterval)
      // Force-close connected clients: a graceful stop leaves open sockets
      // alive, so after a crash-recovery restart every already-open tab
      // stayed bound to the DEAD instance and never reconnected (re-audit
      // F3). Closing fires the clients' onclose → reconnect loop → they
      // find the rebuilt watcher on the same port.
      for (const client of clients) {
        try {
          client.close()
        } catch {}
      }
      server.stop(true)
      console.log('[smart-hmr] Stopped')
    },
  }
}

/**
 * Standalone entry point — run directly with `bun src/server/watcher.ts`
 */
if (import.meta.main) {
  const rootDir = process.cwd()

  // Parse CLI args for port override
  const portArg = process.argv.find(a => a.startsWith('--port='))
  const portOverride = portArg ? parseInt(portArg.split('=')[1], 10) : undefined
  const verbose = process.argv.includes('--verbose')

  startWatcher(rootDir, {
    ...(portOverride ? { port: portOverride } : {}),
    verbose,
  }).catch(err => {
    console.error('[smart-hmr] Failed to start:', err)
    process.exit(1)
  })
}
