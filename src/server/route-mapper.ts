import { resolve } from 'node:path'
import { normalizePath } from './resolver.js'
import type {
  SmartHMRConfig,
  AffectedRoutesResult,
  GraphStats,
  ProcessChangesResult,
  ScannedFile,
} from '../shared/types.js'
import { scanFiles, rescanFile, getFilePathSet } from './scanner.js'
import { loadPathAliases, type ResolverConfig } from './resolver.js'
import { discoverRoutes, deriveRouteEntry, isLayoutFile } from './routes.js'
import { DependencyGraph } from './dependency-graph.js'

/**
 * RouteMapper is the high-level orchestrator that combines
 * scanning, resolving, route discovery, and the dependency graph
 * into a single queryable interface.
 */
export class RouteMapper {
  private graph: DependencyGraph
  private scannedFiles = new Map<string, ScannedFile>()
  private config: SmartHMRConfig
  private rootDir: string
  private appDir: string
  private resolverConfig!: ResolverConfig

  constructor(rootDir: string, appDir: string, config: SmartHMRConfig) {
    this.rootDir = normalizePath(rootDir)
    this.appDir = normalizePath(appDir)
    this.config = config
    this.graph = new DependencyGraph({
      rootDir: this.rootDir,
      pathAliases: {},
      knownFiles: new Set(),
    })
    this.graph.collapseThreshold = config.collapseThreshold
  }

  /**
   * Performs the initial full build:
   * 1. Load tsconfig path aliases
   * 2. Scan all source files
   * 3. Discover all routes
   * 4. Build the dependency graph
   */
  async build(): Promise<GraphStats> {
    // Load path aliases from tsconfig
    const pathAliases = await loadPathAliases(this.rootDir)

    // Scan all source files
    this.scannedFiles = await scanFiles(
      this.rootDir,
      this.config.include,
      this.config.exclude
    )

    // Build resolver config
    const knownFiles = getFilePathSet(this.scannedFiles)
    this.resolverConfig = {
      rootDir: this.rootDir,
      pathAliases,
      knownFiles,
    }

    // Update graph's resolver config
    this.graph = new DependencyGraph(this.resolverConfig)

    // Discover routes
    const routes = await discoverRoutes(this.appDir)

    // Build the graph
    this.graph.build(this.scannedFiles, routes)

    // Apply route overrides from config
    // (handled at query time, not build time)

    return this.graph.getStats()
  }

  /**
   * Given one or more changed file paths, returns the affected route patterns.
   */
  getAffectedRoutes(changedFiles: string[]): AffectedRoutesResult {
    const normalizedFiles = changedFiles.map(f => normalizePath(f))

    // Check config overrides first
    for (const file of normalizedFiles) {
      const relativePath = file.startsWith(this.rootDir)
        ? file.slice(this.rootDir.length + 1)
        : file

      for (const [pattern, routes] of Object.entries(
        this.config.routeOverrides
      )) {
        if (matchesGlob(relativePath, pattern)) {
          return {
            routes,
            reasons: new Map([[pattern, [`config override: ${pattern}`]]]),
            untraced: [],
          }
        }
      }
    }

    return this.graph.getAffectedRoutes(normalizedFiles)
  }

  /**
   * Processes a debounced batch of filesystem change events end-to-end and
   * returns what to broadcast. This is the ONE entry point the watcher uses.
   *
   * Semantics (each was a live '*'-storm vector before):
   *  - content-unchanged files (mtime-only bumps, e.g. codegen utimesSync)
   *    are skipped entirely;
   *  - deleted files map to their FORMER importers' routes (captured before
   *    the graph forgets them);
   *  - new files join the graph, and new page/route entries register their
   *    route immediately (derived from the file path);
   *  - only files the graph knows NOTHING about escalate to the
   *    conservative '*' fallback.
   */
  async processChanges(changedFiles: string[]): Promise<ProcessChangesResult> {
    const skipped: string[] = []
    const untraced: string[] = []
    const affectedIds = new Set<string>()
    const reasons = new Map<string, string[]>()
    const overridePatterns = new Set<string>()
    let realChanges = 0

    for (const file of changedFiles) {
      const normalizedPath = normalizePath(file)

      // A throwing file must not discard the rest of the batch (audit D16):
      // isolate per-file, log unconditionally, and treat the file as
      // untraced so the conservative fallback covers whatever we missed.
      try {
        // Config overrides win outright for their files
        const override = this.overrideFor(normalizedPath)
        if (override) {
          realChanges++
          for (const pattern of override) overridePatterns.add(pattern)
          continue
        }

        const previous = this.scannedFiles.get(normalizedPath)
        const rescan = await rescanFile(normalizedPath)

        // mtime-only bump — content identical, nothing really changed.
        // Store the fresh scan anyway so the recorded mtime advances —
        // otherwise every reconcile sweep re-flags the file as drifted and
        // re-hashes it forever (re-audit S6).
        if (rescan && previous && previous.contentHash === rescan.contentHash) {
          this.scannedFiles.set(normalizedPath, rescan)
          skipped.push(normalizedPath)
          continue
        }

        realChanges++

        if (!rescan) {
          if (!previous) {
            // Never scanned AND unreadable now — genuinely unknown
            untraced.push(normalizedPath)
            continue
          }
          // Deletion: capture the blast radius AND the direct importers
          // BEFORE the graph forgets the file
          const pre = this.graph.getAffectedRouteIds([normalizedPath])
          for (const id of pre.ids) {
            affectedIds.add(id)
            addReasonTo(reasons, id, `imported deleted file ${normalizedPath}`)
          }
          const formerImporters = this.graph.getImporters(normalizedPath)
          this.scannedFiles.delete(normalizedPath)
          this.resolverConfig.knownFiles = getFilePathSet(this.scannedFiles)
          this.graph.updateKnownFiles(this.resolverConfig.knownFiles)
          this.graph.removeFile(normalizedPath)
          // Re-scan surviving importers so their now-dangling specifiers are
          // recorded as unresolved — a later recreate of this file then
          // reconnects their edges via retryUnresolved (audit D2)
          for (const importer of formerImporters) {
            const importerScan = this.scannedFiles.get(importer)
            if (importerScan) this.graph.updateFile(importer, importerScan)
          }
          continue
        }

        const isNewFile = !previous
        this.scannedFiles.set(normalizedPath, rescan)
        this.resolverConfig.knownFiles = getFilePathSet(this.scannedFiles)
        this.graph.updateKnownFiles(this.resolverConfig.knownFiles)

        if (isNewFile) {
          // addFile retries unresolved specifiers graph-wide, reconnecting
          // importers that referenced this file before it existed (audit D1/D2)
          this.graph.addFile(normalizedPath, rescan)
          // A new page/route entry's route is derivable from its path alone
          const derived = deriveRouteEntry(this.appDir, normalizedPath)
          if (derived) {
            this.graph.registerRoute(derived)
          } else if (
            isLayoutFile(normalizedPath) &&
            normalizedPath.startsWith(this.appDir + '/')
          ) {
            // Layouts bind by convention, not imports (audit D3)
            this.graph.registerLayoutFile(normalizedPath)
          }
        } else {
          this.graph.updateFile(normalizedPath, rescan)
        }

        const result = this.graph.getAffectedRouteIds([normalizedPath])
        for (const id of result.ids) {
          affectedIds.add(id)
          for (const reason of result.reasons.get(id) ?? []) {
            addReasonTo(reasons, id, reason)
          }
        }
        for (const unknownFile of result.untraced) {
          untraced.push(unknownFile)
        }
      } catch (err) {
        console.error(
          `[smart-hmr] Failed to process ${normalizedPath} — falling back to '*' for this batch:`,
          err
        )
        untraced.push(normalizedPath)
      }
    }

    // Assemble patterns; conservative '*' ONLY for genuinely unknown files
    let routes: string[]
    if (untraced.length > 0) {
      routes = ['*']
    } else {
      const patterns = new Set(this.graph.patternsFor(affectedIds))
      for (const pattern of overridePatterns) patterns.add(pattern)
      routes = [...patterns]
    }

    return {
      routes,
      reasons,
      untraced,
      skipped,
      broadcast: realChanges > 0,
    }
  }

  /** Returns the configured override routes for a file, if any. */
  private overrideFor(normalizedPath: string): string[] | null {
    const relativePath = normalizedPath.startsWith(this.rootDir)
      ? normalizedPath.slice(this.rootDir.length + 1)
      : normalizedPath
    for (const [pattern, routes] of Object.entries(this.config.routeOverrides)) {
      if (matchesGlob(relativePath, pattern)) return routes
    }
    return null
  }

  /**
   * Handles a file change event. Re-scans the file and updates the graph.
   */
  async handleFileChange(filePath: string): Promise<void> {
    const normalizedPath = normalizePath(filePath)
    const rescan = await rescanFile(normalizedPath)

    if (rescan) {
      // File still exists — update
      this.scannedFiles.set(normalizedPath, rescan)
      this.resolverConfig.knownFiles = getFilePathSet(this.scannedFiles)
      this.graph.updateKnownFiles(this.resolverConfig.knownFiles)
      this.graph.updateFile(normalizedPath, rescan)
    } else {
      // File was deleted
      this.scannedFiles.delete(normalizedPath)
      this.resolverConfig.knownFiles = getFilePathSet(this.scannedFiles)
      this.graph.updateKnownFiles(this.resolverConfig.knownFiles)
      this.graph.removeFile(normalizedPath)
    }
  }

  /**
   * Handles a new file being created.
   */
  async handleFileAdd(filePath: string): Promise<void> {
    const normalizedPath = normalizePath(filePath)
    const rescan = await rescanFile(normalizedPath)

    if (rescan) {
      this.scannedFiles.set(normalizedPath, rescan)
      this.resolverConfig.knownFiles = getFilePathSet(this.scannedFiles)
      this.graph.updateKnownFiles(this.resolverConfig.knownFiles)
      this.graph.addFile(normalizedPath, rescan)
    }
  }

  getStats(): GraphStats {
    return this.graph.getStats()
  }

  /** Known file paths → last-seen mtimeMs, for the reconciliation sweep. */
  listKnownFiles(): Map<string, number> {
    const known = new Map<string, number>()
    for (const [path, scanned] of this.scannedFiles) {
      known.set(path, scanned.mtimeMs)
    }
    return known
  }
}

function addReasonTo(
  reasons: Map<string, string[]>,
  routeId: string,
  reason: string
): void {
  let list = reasons.get(routeId)
  if (!list) {
    list = []
    reasons.set(routeId, list)
  }
  if (!list.includes(reason)) list.push(reason)
}

/**
 * Simple glob matching for config overrides.
 */
function matchesGlob(path: string, pattern: string): boolean {
  if (path === pattern) return true

  const regexStr = pattern
    .replace(/\./g, '\\.')
    .replace(/\*\*/g, '<<GLOB>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<GLOB>>/g, '.*')

  return new RegExp(`^${regexStr}$`).test(path)
}

/**
 * Auto-detects the app directory (src/app or app).
 */
export async function detectAppDir(rootDir: string): Promise<string> {
  const normalizedRoot = normalizePath(rootDir)

  // Try src/app first (most common with modern Next.js)
  const srcAppDir = normalizePath(resolve(normalizedRoot, 'src/app'))
  try {
    const srcAppFile = Bun.file(srcAppDir + '/layout.tsx')
    if (await srcAppFile.exists()) return srcAppDir
  } catch {}
  try {
    const srcAppFile = Bun.file(srcAppDir + '/layout.ts')
    if (await srcAppFile.exists()) return srcAppDir
  } catch {}
  try {
    const srcAppFile = Bun.file(srcAppDir + '/layout.js')
    if (await srcAppFile.exists()) return srcAppDir
  } catch {}

  // Try app/ at root
  const appDir = normalizePath(resolve(normalizedRoot, 'app'))
  try {
    const appFile = Bun.file(appDir + '/layout.tsx')
    if (await appFile.exists()) return appDir
  } catch {}
  try {
    const appFile = Bun.file(appDir + '/layout.ts')
    if (await appFile.exists()) return appDir
  } catch {}

  // Default to src/app
  return srcAppDir
}

/**
 * Loads the optional smart-hmr.config.ts/.js/.json file.
 */
export async function loadConfig(
  rootDir: string
): Promise<Partial<SmartHMRConfig>> {
  const normalizedRoot = normalizePath(rootDir)
  const configNames = [
    'smart-hmr.config.ts',
    'smart-hmr.config.js',
    'smart-hmr.config.mjs',
    'smart-hmr.config.json',
  ]

  for (const name of configNames) {
    const configPath = normalizePath(resolve(normalizedRoot, name))
    try {
      const file = Bun.file(configPath)
      if (await file.exists()) {
        if (name.endsWith('.json')) {
          return JSON.parse(await file.text())
        }
        // For TS/JS configs, use dynamic import
        const mod = await import(configPath)
        return mod.default ?? mod
      }
    } catch {
      continue
    }
  }

  return {}
}
