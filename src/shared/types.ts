// ─── Watcher → Browser WebSocket Messages ───

export interface SmartHMRRoutesMessage {
  type: 'smart-hmr:routes'
  affectedRoutes: string[]
  changedFiles: string[]
  timestamp: number
  /** Monotonic broadcast counter — a gap tells the client it missed knowledge. */
  seq?: number
  /** True when affectedRoutes is the conservative '*' because a changed file was untraceable. */
  fallback?: boolean
}

export interface SmartHMRConnectedMessage {
  type: 'smart-hmr:connected'
  fileCount: number
  routeCount: number
  buildTimeMs: number
}

export type SmartHMRMessage = SmartHMRRoutesMessage | SmartHMRConnectedMessage

// ─── Dependency Graph ───

export interface RouteEntry {
  routeId: string
  entryFile: string
  colocatedFiles: string[]
  layouts: string[]
  routeType: 'page' | 'api'
}

export interface ParsedImport {
  specifier: string
  isDynamic: boolean
  isTypeOnly: boolean
}

export interface ScannedFile {
  filePath: string
  imports: ParsedImport[]
  boundary: 'server' | 'client' | null
  mtimeMs: number
  /** Hash of the file content — used to skip mtime-only bumps (e.g. codegen utimesSync). */
  contentHash: string
}

export interface AffectedRoutesResult {
  routes: string[]
  reasons: Map<string, string[]>
  /** Changed files the graph knows nothing about — the caller must escalate conservatively. */
  untraced: string[]
}

/** Result of processing a debounced batch of filesystem changes. */
export interface ProcessChangesResult {
  routes: string[]
  reasons: Map<string, string[]>
  untraced: string[]
  /** Files dropped because their content is unchanged (mtime-only bump). */
  skipped: string[]
  /** False when the whole batch was content-unchanged — nothing to broadcast. */
  broadcast: boolean
}

export interface GraphStats {
  totalFiles: number
  totalRoutes: number
  totalEdges: number
  buildTimeMs: number
}

// ─── Configuration ───

export interface SmartHMRConfig {
  port: number
  debounce: number
  verbose: boolean
  include: string[]
  exclude: string[]
  routeOverrides: Record<string, string[]>
  /** Fraction of total routes that must be affected before broadcasting '*' (all routes). Default: 0.75. Set to 1.0 to disable. */
  collapseThreshold: number
  /** Periodic filesystem reconciliation interval (ms) — heals missed fs
   *  events (storms, directory renames, watcher blind spots). 0 disables.
   *  Default: 60000. */
  reconcileIntervalMs: number
}

export const DEFAULT_CONFIG: SmartHMRConfig = {
  port: 3002,
  debounce: 50,
  verbose: false,
  include: ['src/**', 'app/**'],
  exclude: ['**/*.test.*', '**/__tests__/**', '**/node_modules/**'],
  routeOverrides: {},
  collapseThreshold: 0.75,
  reconcileIntervalMs: 60000,
}

// ─── Client-Side State ───

export interface SmartHMRState {
  enabled: boolean
  pathname: string | null
  /** Latest broadcast — kept for debugging; matching uses the rolling `recent` union. */
  affectedRoutes: string[] | null
  /** Rolling window of recent broadcasts — matching unions these to absorb the
   *  race between the watcher socket and Next's HMR socket. */
  recent: Array<{ routes: string[]; ts: number }>
  suppressedCount: number
  /** True when a suppressed update may have affected THIS tab's route —
   *  the only condition under which the visibility catch-up refreshes. */
  pendingRelevant: boolean
  debug: boolean
}

// ─── React Component Props ───

export interface SmartHMRProps {
  port?: number
  debug?: boolean
  /** How long a watcher broadcast stays part of the matching union (ms). Default 45000. */
  unionWindowMs?: number
  /** How long an unmatched serverComponentChanges is held awaiting a fresher
   *  broadcast before final suppression (ms). Default 300. */
  holdMs?: number
}
