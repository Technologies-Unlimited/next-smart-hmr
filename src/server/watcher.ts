import { watch } from 'node:fs'
import { resolve, extname } from 'node:path'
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

  // Start WebSocket server
  const server = Bun.serve<WatcherClientData>({
    port: config.port,
    fetch(req, server) {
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

    const relativeChanged = changedFiles.map(f =>
      f.startsWith(normalizedRoot) ? f.slice(normalizedRoot.length + 1) : f
    )

    recentBroadcasts.push({
      timestamp: Date.now(),
      changedFiles: relativeChanged,
      affectedRoutes: result.routes,
      untraced: result.untraced,
      skipped: result.skipped.map(f =>
        f.startsWith(normalizedRoot) ? f.slice(normalizedRoot.length + 1) : f
      ),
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

    const message: SmartHMRMessage = {
      type: 'smart-hmr:routes',
      affectedRoutes: result.routes,
      changedFiles: relativeChanged,
      timestamp: Date.now(),
      ...(result.untraced.length > 0 ? { fallback: true } : {}),
    }

    const payload = JSON.stringify(message)
    for (const client of clients) {
      try {
        client.send(payload)
      } catch {
        // Client disconnected; will be cleaned up on close event
      }
    }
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

  // Start file watchers
  const watchers: ReturnType<typeof watch>[] = []

  for (const dir of watchDirs) {
    try {
      const fsWatcher = watch(dir, { recursive: true }, (event, filename) => {
        if (!filename) return

        const normalizedFilename = normalizePath(filename)
        const ext = extname(normalizedFilename)

        // Only watch source files
        if (!SOURCE_EXTENSIONS.has(ext)) return

        // Check exclusions
        const excluded = config.exclude.some(ex => {
          if (ex.includes('*')) {
            const regexStr = ex
              .replace(/\./g, '\\.')
              .replace(/\*\*/g, '<<GLOB>>')
              .replace(/\*/g, '[^/]*')
              .replace(/<<GLOB>>/g, '.*')
            return new RegExp(`^${regexStr}$`).test(normalizedFilename)
          }
          return normalizedFilename.includes(ex)
        })
        if (excluded) return

        const fullPath = normalizePath(resolve(dir, normalizedFilename))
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
      })

      watchers.push(fsWatcher)
      if (config.verbose) {
        console.log(`[smart-hmr] Watching: ${dir}`)
      }
    } catch (err) {
      console.warn(`[smart-hmr] Could not watch ${dir}:`, err)
    }
  }

  return {
    port: server.port ?? config.port,
    stop() {
      for (const w of watchers) w.close()
      if (debounceTimer) clearTimeout(debounceTimer)
      server.stop()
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
