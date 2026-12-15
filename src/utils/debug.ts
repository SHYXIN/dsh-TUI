import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { DATA_DIR } from './paths.js'
import { join } from 'node:path'

/** Size of a log file in bytes, 0 when it does not exist yet. */
function fileSize(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/**
 * Debug logger for the renderer. Writes to stderr only when
 * `DSH_TUI_DEBUG` is set, so normal runs stay quiet.
 * @param message - The message to log.
 * @param fields - Optional JSON-serialized fields appended to the line.
 */
export function logForDebugging(message: string, fields?: Record<string, unknown>): void {
  if (!process.env.DSH_TUI_DEBUG) return
  const suffix = fields === undefined ? '' : ` ${JSON.stringify(fields)}`
  process.stderr.write(`[dsh-tui] ${message}${suffix}\n`)
}

/**
 * Mouse-chain diagnostics: appends to `~/.dsh-tui/mouse-debug.log` when
 * `DSH_TUI_DEBUG_MOUSE` is set. Unlike logForDebugging (stderr), a file
 * keeps the fullscreen alt screen unpolluted and survives the session for
 * post-mortem reading. Every append is try/catch-guarded — diagnostics
 * must never take the UI down.
 * @param message - Stage name (e.g. 'mouse arrive', 'dispatchClick').
 * @param fields - Optional JSON-serialized fields appended to the line.
 */
export function logMouseDebug(message: string, fields?: Record<string, unknown>): void {
  if (!process.env.DSH_TUI_DEBUG_MOUSE) return
  const suffix = fields === undefined ? '' : ` ${JSON.stringify(fields)}`
  try {
    const line = `${new Date().toISOString()} ${message}${suffix}\n`
    // 0600 on creation: the log mirrors UI activity, incl. message content
    appendFileSync(join(DATA_DIR, 'mouse-debug.log'), line, { mode: 0o600 })
  } catch {
    // ignore — see doc comment
  }
}

/**
 * One opt-in diagnostic file shared by side-effect-free feature probes
 * (composer next-input suggestion): with `DSH_TUI_DEBUG_<NAME>` set (here
 * `DSH_TUI_DEBUG_GHOST`), appends to `~/.dsh-tui/<name>.log`. Deliberately
 * NOT gated on `DSH_TUI_DEBUG`.
 *
 * Why a separate switch: `DSH_TUI_DEBUG` turns on `logForDebugging`, which
 * writes to `process.stderr`; inside the TUI that stream is patched, the
 * patch re-enters `logForDebugging`, and the reentrancy guard forwards the
 * bytes to the real terminal. Any per-frame debug line then paints over the
 * alt screen and the TUI becomes unusable — so a feature probe must never
 * require it.
 *
 * Guarded like {@link logMouseDebug}: diagnostics never take the UI down.
 * @param name - Probe name; also the file stem and the env suffix
 *   (`'ghost'` → `DSH_TUI_DEBUG_GHOST` + `~/.dsh-tui/ghost.log`).
 * @param message - Stage name (e.g. 'ask', 'answer', 'timeout').
 * @param fields - Optional JSON-serialized fields appended to the line.
 */
export function logFeatureDebug(
  name: string,
  message: string,
  fields?: Record<string, unknown>,
  options?: { always?: boolean },
): void {
  const flag = `DSH_TUI_DEBUG_${name.replace(/[^a-z0-9]+/giu, '_').toUpperCase()}`
  if (options?.always !== true && !process.env[flag]) return
  const stem = name.replace(/[^a-z0-9]+/giu, '-').toLowerCase()
  const suffix = fields === undefined ? '' : ` ${JSON.stringify(fields)}`
  try {
    const line = `${new Date().toISOString()} ${message}${suffix}\n`
    const file = join(DATA_DIR, `${stem}.log`)
    // Bounded: a line per turn must never grow into an unbounded file.
    if (fileSize(file) > 512 * 1024) {
      const kept = readFileSync(file, 'utf8').split('\n').slice(-200).join('\n')
      writeFileSync(file, kept, { mode: 0o600 })
    }
    appendFileSync(file, line, { mode: 0o600 })
  } catch {
    // ignore — diagnostics are best-effort
  }
}
