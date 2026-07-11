import { dirname } from 'node:path'
import { normalizePath } from './resolver.js'
import type {
  ScannedFile,
  RouteEntry,
  AffectedRoutesResult,
  GraphStats,
} from '../shared/types.js'
import { resolveImport, type ResolverConfig } from './resolver.js'
import { isLayoutFile, isRouteEntry, isApiEntry } from './routes.js'

export class DependencyGraph {
  // Forward edges: file → set of files it imports
  private forward = new Map<string, Set<string>>()

  // Reverse edges: file → set of files that import it
  private reverse = new Map<string, Set<string>>()

  // Importer → local specifiers that failed to resolve. When a file APPEARS
  // (created, or recreated after deletion), these are retried so the edge
  // reconnects — without this, same-batch importer-first creation and
  // delete-then-recreate both dropped edges permanently (audit D1/D2).
  private unresolved = new Map<string, Set<string>>()

  // Route manifest
  private routes = new Map<string, RouteEntry>()

  // Reverse lookup: entry file path → route ID
  private entryFileToRouteId = new Map<string, string>()

  // Layout file path → set of descendant route IDs
  private layoutToDescendantRoutes = new Map<string, Set<string>>()

  // Resolver config
  private resolverConfig: ResolverConfig

  // Build timing
  private buildTimeMs = 0

  // Collapse threshold — fraction of routes before broadcasting '*'
  collapseThreshold = 0.75

  constructor(resolverConfig: ResolverConfig) {
    this.resolverConfig = resolverConfig
  }

  /**
   * Builds the full dependency graph from scanned files and discovered routes.
   */
  build(
    scannedFiles: Map<string, ScannedFile>,
    routes: Map<string, RouteEntry>
  ): void {
    const startTime = performance.now()

    this.forward.clear()
    this.reverse.clear()
    this.unresolved.clear()
    this.routes = routes
    this.entryFileToRouteId.clear()
    this.layoutToDescendantRoutes.clear()

    // Build route lookups
    for (const [routeId, route] of routes) {
      this.entryFileToRouteId.set(route.entryFile, routeId)

      // Map co-located files to the same route
      for (const colocatedFile of route.colocatedFiles) {
        this.entryFileToRouteId.set(colocatedFile, routeId)
      }
    }

    // Build layout → descendant routes mapping
    for (const [routeId, route] of routes) {
      for (const layoutPath of route.layouts) {
        let descendants = this.layoutToDescendantRoutes.get(layoutPath)
        if (!descendants) {
          descendants = new Set()
          this.layoutToDescendantRoutes.set(layoutPath, descendants)
        }
        descendants.add(routeId)
      }
    }

    // Build forward and reverse edges
    for (const [filePath, scannedFile] of scannedFiles) {
      const forwardSet = new Set<string>()

      for (const imp of scannedFile.imports) {
        const resolved = resolveImport(
          imp.specifier,
          filePath,
          this.resolverConfig
        )
        if (resolved) {
          forwardSet.add(resolved)

          // Add reverse edge
          let reverseSet = this.reverse.get(resolved)
          if (!reverseSet) {
            reverseSet = new Set()
            this.reverse.set(resolved, reverseSet)
          }
          reverseSet.add(filePath)
        } else {
          this.recordUnresolved(filePath, imp.specifier)
        }
      }

      this.forward.set(filePath, forwardSet)
    }

    this.buildTimeMs = performance.now() - startTime
  }

  private recordUnresolved(importerPath: string, specifier: string): void {
    let specs = this.unresolved.get(importerPath)
    if (!specs) {
      specs = new Set()
      this.unresolved.set(importerPath, specs)
    }
    specs.add(specifier)
  }

  /**
   * Retries every recorded unresolved specifier — called when a file APPEARS
   * so importers that referenced it before it existed (same-batch ordering)
   * or between a delete and a recreate get their edges reconnected.
   */
  retryUnresolved(): void {
    for (const [importerPath, specs] of this.unresolved) {
      for (const specifier of [...specs]) {
        const resolved = resolveImport(specifier, importerPath, this.resolverConfig)
        if (!resolved) continue
        specs.delete(specifier)
        let forwardSet = this.forward.get(importerPath)
        if (!forwardSet) {
          forwardSet = new Set()
          this.forward.set(importerPath, forwardSet)
        }
        forwardSet.add(resolved)
        let reverseSet = this.reverse.get(resolved)
        if (!reverseSet) {
          reverseSet = new Set()
          this.reverse.set(resolved, reverseSet)
        }
        reverseSet.add(importerPath)
      }
      if (specs.size === 0) this.unresolved.delete(importerPath)
    }
  }

  /** The files currently importing the given file (empty set if none). */
  getImporters(filePath: string): Set<string> {
    return new Set(this.reverse.get(normalizePath(filePath)) ?? [])
  }

  /**
   * Given a set of changed file paths, returns the route IDs that are affected.
   *
   * Algorithm: Walk the reverse graph (importers) from each changed file up
   * until we reach route entry points (page.tsx) or layout files.
   */
  getAffectedRoutes(changedFiles: string[]): AffectedRoutesResult {
    const { ids, reasons, untraced } = this.getAffectedRouteIds(changedFiles)
    return {
      routes: this.patternsFor(ids),
      reasons,
      untraced,
    }
  }

  /**
   * Raw route-ID version of getAffectedRoutes — no pattern collapsing.
   * `untraced` lists changed files the graph knows NOTHING about (not a node,
   * not a route entry, not a layout): the caller must escalate those
   * conservatively. A known file whose walk reaches zero routes is NOT
   * untraced — it provably affects nothing that is currently routable.
   */
  getAffectedRouteIds(changedFiles: string[]): {
    ids: Set<string>
    reasons: Map<string, string[]>
    untraced: string[]
  } {
    const affectedRoutes = new Set<string>()
    const reasons = new Map<string, string[]>()
    const untraced: string[] = []

    for (const changedFile of changedFiles) {
      const normalizedChanged = normalizePath(changedFile)

      const isKnown =
        this.forward.has(normalizedChanged) ||
        this.reverse.has(normalizedChanged) ||
        this.entryFileToRouteId.has(normalizedChanged) ||
        this.layoutToDescendantRoutes.has(normalizedChanged)
      if (!isKnown) {
        untraced.push(normalizedChanged)
        continue
      }

      const visited = new Set<string>()
      const stack = [normalizedChanged]

      while (stack.length > 0) {
        const current = stack.pop()!
        if (visited.has(current)) continue
        visited.add(current)

        // Check if this file IS a route entry point (page.tsx)
        const routeId = this.entryFileToRouteId.get(current)
        if (routeId) {
          affectedRoutes.add(routeId)
          addReason(reasons, routeId, `imports ${normalizedChanged}`)
        }

        // Check if this file is a layout — affects all descendant routes
        if (isLayoutFile(current)) {
          const descendants = this.layoutToDescendantRoutes.get(current)
          if (descendants) {
            for (const descendantRouteId of descendants) {
              affectedRoutes.add(descendantRouteId)
              addReason(
                reasons,
                descendantRouteId,
                `layout ${current} changed`
              )
            }
          }
        }

        // Walk up the reverse graph — who imports this file?
        const importers = this.reverse.get(current)
        if (importers) {
          for (const importer of importers) {
            if (!visited.has(importer)) {
              stack.push(importer)
            }
          }
        }
      }
    }

    return { ids: affectedRoutes, reasons, untraced }
  }

  /** Collapses a set of route IDs into client-matchable patterns. */
  patternsFor(affectedRouteIds: Set<string>): string[] {
    return routesToPatterns(affectedRouteIds, this.routes, this.collapseThreshold)
  }

  /**
   * Registers a route discovered AFTER the initial build (an agent creating
   * a new page.tsx/route.ts) so it participates in matching immediately.
   */
  registerRoute(route: RouteEntry): void {
    this.routes.set(route.routeId, route)
    this.entryFileToRouteId.set(route.entryFile, route.routeId)
    for (const colocatedFile of route.colocatedFiles) {
      this.entryFileToRouteId.set(colocatedFile, route.routeId)
    }
    for (const layoutPath of route.layouts) {
      let descendants = this.layoutToDescendantRoutes.get(layoutPath)
      if (!descendants) {
        descendants = new Set()
        this.layoutToDescendantRoutes.set(layoutPath, descendants)
      }
      descendants.add(route.routeId)
    }
  }

  /**
   * Incrementally updates the graph when a file's content changes.
   * Re-resolves its imports and updates forward/reverse edges.
   */
  updateFile(filePath: string, newScannedFile: ScannedFile): void {
    const normalizedPath = normalizePath(filePath)

    // Get old forward edges
    const oldForward = this.forward.get(normalizedPath) ?? new Set<string>()

    // Compute new forward edges; re-record resolution failures so a later
    // appearance of the target reconnects the edge (retryUnresolved)
    this.unresolved.delete(normalizedPath)
    const newForward = new Set<string>()
    for (const imp of newScannedFile.imports) {
      const resolved = resolveImport(
        imp.specifier,
        normalizedPath,
        this.resolverConfig
      )
      if (resolved) newForward.add(resolved)
      else this.recordUnresolved(normalizedPath, imp.specifier)
    }

    // Remove old reverse edges that are no longer valid
    for (const oldTarget of oldForward) {
      if (!newForward.has(oldTarget)) {
        this.reverse.get(oldTarget)?.delete(normalizedPath)
      }
    }

    // Add new reverse edges
    for (const newTarget of newForward) {
      if (!oldForward.has(newTarget)) {
        let reverseSet = this.reverse.get(newTarget)
        if (!reverseSet) {
          reverseSet = new Set()
          this.reverse.set(newTarget, reverseSet)
        }
        reverseSet.add(normalizedPath)
      }
    }

    // Update forward edges
    this.forward.set(normalizedPath, newForward)
  }

  /**
   * Adds a new file to the graph, then retries previously-unresolved
   * specifiers across the whole graph — importers that referenced this file
   * before it existed reconnect their edges here (audit D1/D2).
   */
  addFile(filePath: string, scannedFile: ScannedFile): void {
    const normalizedPath = normalizePath(filePath)
    this.forward.set(normalizedPath, new Set())
    this.updateFile(normalizedPath, scannedFile)
    this.retryUnresolved()
  }

  /**
   * Registers a layout file discovered AFTER the initial build: attaches it
   * to every existing route whose entry lives under the layout's directory
   * (layouts bind by convention, not imports — audit D3).
   */
  registerLayoutFile(layoutPath: string): Set<string> {
    const normalizedPath = normalizePath(layoutPath)
    const layoutDir = normalizedPath.slice(0, normalizedPath.lastIndexOf('/'))
    let descendants = this.layoutToDescendantRoutes.get(normalizedPath)
    if (!descendants) {
      descendants = new Set()
      this.layoutToDescendantRoutes.set(normalizedPath, descendants)
    }
    for (const [routeId, route] of this.routes) {
      if (route.entryFile.startsWith(layoutDir + '/')) {
        descendants.add(routeId)
        if (!route.layouts.includes(normalizedPath)) {
          route.layouts.push(normalizedPath)
        }
      }
    }
    return descendants
  }

  /**
   * Removes a file from the graph.
   */
  removeFile(filePath: string): void {
    const normalizedPath = normalizePath(filePath)

    // Remove forward edges and corresponding reverse edges
    const targets = this.forward.get(normalizedPath)
    if (targets) {
      for (const target of targets) {
        this.reverse.get(target)?.delete(normalizedPath)
      }
    }
    this.forward.delete(normalizedPath)
    this.unresolved.delete(normalizedPath)

    // A removed layout must stop claiming descendant routes
    if (this.layoutToDescendantRoutes.has(normalizedPath)) {
      this.layoutToDescendantRoutes.delete(normalizedPath)
      for (const route of this.routes.values()) {
        const layoutIndex = route.layouts.indexOf(normalizedPath)
        if (layoutIndex !== -1) route.layouts.splice(layoutIndex, 1)
      }
    }

    // Remove reverse edges pointing to this file
    const importers = this.reverse.get(normalizedPath)
    if (importers) {
      for (const importer of importers) {
        this.forward.get(importer)?.delete(normalizedPath)
      }
    }
    this.reverse.delete(normalizedPath)

    // Remove from route lookups — a deleted entry file unregisters its route
    const removedRouteId = this.entryFileToRouteId.get(normalizedPath)
    if (removedRouteId) {
      const route = this.routes.get(removedRouteId)
      if (route && route.entryFile === normalizedPath) {
        this.routes.delete(removedRouteId)
        for (const descendants of this.layoutToDescendantRoutes.values()) {
          descendants.delete(removedRouteId)
        }
      }
    }
    this.entryFileToRouteId.delete(normalizedPath)

    // Surviving importers now hold a dangling specifier — record it so a
    // recreate of this file reconnects their edges (audit D2). The mapper
    // re-runs updateFile on them with their current scan, which records the
    // now-unresolvable specifier via recordUnresolved.
  }

  /**
   * Updates the known files set in the resolver config.
   */
  updateKnownFiles(knownFiles: Set<string>): void {
    this.resolverConfig.knownFiles = knownFiles
  }

  getStats(): GraphStats {
    let totalEdges = 0
    for (const targets of this.forward.values()) {
      totalEdges += targets.size
    }

    return {
      totalFiles: this.forward.size,
      totalRoutes: this.routes.size,
      totalEdges,
      buildTimeMs: this.buildTimeMs,
    }
  }
}

/**
 * Converts a set of exact route IDs into route patterns suitable
 * for client-side matching.
 *
 * If all routes under a common prefix are affected, collapses them
 * into a prefix pattern like "/dashboard/company/**".
 */
function routesToPatterns(
  affectedRouteIds: Set<string>,
  allRoutes: Map<string, RouteEntry>,
  collapseThreshold = 0.75
): string[] {
  if (affectedRouteIds.size === 0) return []

  // If more than collapseThreshold of all PAGE routes are affected, broadcast
  // to all. Compare pages to pages — counting affected API routes against the
  // page total made API-heavy fan-outs collapse to '*' spuriously.
  const pageRoutes = [...allRoutes.values()].filter(
    r => r.routeType === 'page'
  )
  const affectedPageCount = [...affectedRouteIds].filter(
    id => allRoutes.get(id)?.routeType === 'page'
  ).length
  if (
    collapseThreshold < 1.0 &&
    pageRoutes.length > 0 &&
    affectedPageCount >= pageRoutes.length * collapseThreshold
  ) {
    return ['*']
  }

  const patterns: string[] = []
  const consumed = new Set<string>()

  // Try to collapse routes under common prefixes
  const prefixCounts = new Map<string, number>()
  const prefixTotals = new Map<string, number>()

  for (const routeId of affectedRouteIds) {
    const segments = routeId.split('/').filter(Boolean)
    // Build prefix paths of increasing depth
    for (let depth = 1; depth <= segments.length; depth++) {
      const prefix = '/' + segments.slice(0, depth).join('/')
      prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1)
    }
  }

  // Count total routes under each prefix
  for (const route of pageRoutes) {
    const segments = route.routeId.split('/').filter(Boolean)
    for (let depth = 1; depth <= segments.length; depth++) {
      const prefix = '/' + segments.slice(0, depth).join('/')
      prefixTotals.set(prefix, (prefixTotals.get(prefix) ?? 0) + 1)
    }
  }

  // Find prefixes where all descendant routes are affected
  // Sort by depth (deeper first) to prefer more specific patterns
  const sortedPrefixes = [...prefixCounts.entries()]
    .filter(
      ([prefix, count]) =>
        count >= 3 && count === (prefixTotals.get(prefix) ?? 0)
    )
    .sort((a, b) => b[0].split('/').length - a[0].split('/').length)

  for (const [prefix] of sortedPrefixes) {
    // Check if any of the routes under this prefix are already consumed
    const routesUnderPrefix = [...affectedRouteIds].filter(
      r => r === prefix || r.startsWith(prefix + '/')
    )

    const allUnconsumed = routesUnderPrefix.every(r => !consumed.has(r))
    if (allUnconsumed && routesUnderPrefix.length >= 3) {
      patterns.push(prefix + '/**')
      for (const r of routesUnderPrefix) consumed.add(r)
    }
  }

  // Add remaining routes as exact patterns
  for (const routeId of affectedRouteIds) {
    if (!consumed.has(routeId)) {
      patterns.push(routeId)
    }
  }

  // If no patterns could be collapsed, return exact route IDs
  if (patterns.length === 0 && affectedRouteIds.size > 0) {
    return [...affectedRouteIds]
  }
  // NEVER fall back to '*' here: an empty affected set from a KNOWN file means
  // "this change affects no routable surface" — broadcasting '*' for it was
  // the root of the all-tab refresh storms (25% of live broadcasts, 2026-07-11).
  // Conservative escalation for UNKNOWN files happens in RouteMapper.processChanges.
  return patterns
}

function addReason(
  reasons: Map<string, string[]>,
  routeId: string,
  reason: string
): void {
  let list = reasons.get(routeId)
  if (!list) {
    list = []
    reasons.set(routeId, list)
  }
  list.push(reason)
}
