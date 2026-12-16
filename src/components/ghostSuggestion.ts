/**
 * Composer next-input suggestion store (settings
 * `dsh-tui.composer.nextInputSuggestion`): the model-generated ghost line
 * shown in an empty, idle composer — Discussion #2087.
 *
 * One side call per settled turn, over `channel.sideQuestion` (the same
 * tool-less contract `/btw` and `/recap` use): the answer never enters the
 * transcript or the session log. This module owns ONLY the lifecycle —
 * request, staleness fencing, cancellation and the 3000ms timeout; the
 * display gate and the key semantics live in PromptInput, the enable flag
 * in tuiDisplayPrefs (a live settings store, like btw's).
 *
 * Staleness rules (the cancellation trio of the proposal):
 * - any dismissal aborts an in-flight ask and drops a late answer;
 * - a new turn (working flips true) aborts;
 * - a session switch retires the suggestion outright.
 * Nothing here re-requests on its own: idle never refreshes.
 */
import { nextInputSuggestionPrompt, parseNextInputSuggestion } from '../channel/side-prompts.js'
import { logFeatureDebug } from '../utils/debug.js'

/**
 * The ask budget. `/btw`-class round trips are fast on direct APIs, but a
 * gateway model that reasons before answering routinely needs several
 * seconds for the first token — a 3s budget burned the whole call and showed
 * nothing, which reads as "the feature is broken". 12s still bounds a hung
 * provider without crowding the next turn, and a slow answer stays a silent
 * non-answer: no toast, no retry.
 */
export const GHOST_SUGGESTION_TIMEOUT_MS = 20_000

/** The channel surface this store consumes (PromptInput's own port type). */
interface GhostChannel {
  readonly agentId: string
  sideQuestion(
    question: string,
    options?: { signal?: AbortSignal; historyLimit?: number },
  ): Promise<{ readonly answer: string | null; readonly error?: string }>
}

let state: string | null = null
let inFlight: AbortController | null = null
/** Bumped on every request AND every dismissal: a late answer whose request
 *  generation no longer matches is dropped without touching the store. */
let generation = 0
const listeners = new Set<() => void>()

function publish(next: string | null): void {
  if (next === state) return
  state = next
  for (const listener of [...listeners]) listener()
}

/** Subscribe for useSyncExternalStore; returns the unsubscribe fn. */
export function subscribeGhostSuggestion(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The live suggestion text, or null when there is none. */
export function getGhostSuggestion(): string | null {
  return state
}

/** Drop the suggestion (any key the ghost does not own) and abort an
 *  in-flight ask. Idempotent. */
export function dismissGhostSuggestion(): void {
  generation += 1
  inFlight?.abort()
  inFlight = null
  publish(null)
}

/** Test-only: clear everything between cases. */
export function resetGhostSuggestionForTest(): void {
  dismissGhostSuggestion()
}

/**
 * Ask for the suggestion of the CURRENT turn: at most one ask per call, the
 * previous ask aborted first. A late answer (post-dismissal, post-switch,
 * post-timeout) never lands. Errors and `null` answers stay silent — the
 * composer simply has nothing to show.
 */
/**
 * How many transcript messages a prediction may replay. The prediction needs the
 * tail of the conversation only: sending the whole history made every ask slower
 * as the session grew (median ~10.4s, 68% of asks hit the old 3s→12s fence).
 */
export const GHOST_SUGGESTION_HISTORY_MESSAGES = 8
export function requestGhostSuggestion(channel: GhostChannel): void {
  dismissGhostSuggestion()
  const asked = generation
  const startedAt = Date.now()
  const controller = new AbortController()
  inFlight = controller
  // Always recorded (content-free): the failure paths are silent by design, so a
  // missing suggestion must be diagnosable without making the user restart under a
  // debug flag. The predicted text is logged only in verbose mode.
  const verbose = process.env.DSH_TUI_DEBUG_GHOST !== undefined
  logFeatureDebug('ghost', 'ask', { generation: asked, timeoutMs: GHOST_SUGGESTION_TIMEOUT_MS }, { always: true })
  const timer = setTimeout(() => {
    logFeatureDebug('ghost', 'timeout', { generation: asked, elapsedMs: Date.now() - startedAt }, { always: true })
    controller.abort()
  }, GHOST_SUGGESTION_TIMEOUT_MS)
  const done = (): void => {
    clearTimeout(timer)
    if (inFlight === controller) inFlight = null
  }
  try {
    void channel.sideQuestion(nextInputSuggestionPrompt(), { signal: controller.signal, historyLimit: GHOST_SUGGESTION_HISTORY_MESSAGES }).then(outcome => {
      done()
      // A stale request's answer is dropped; an aborted call answers null
      // with no error by the sideQuery contract — silent either way.
      if (asked !== generation) return
      if (outcome.answer === null) {
        logFeatureDebug('ghost', 'null-answer', { elapsedMs: Date.now() - startedAt, ...(outcome.error === undefined ? {} : { error: outcome.error }) }, { always: true })
        return
      }
      const parsed = parseNextInputSuggestion(outcome.answer)
      logFeatureDebug('ghost', parsed === null ? 'rejected' : 'answer', {
        elapsedMs: Date.now() - startedAt,
        len: outcome.answer.length,
        ...(verbose ? { raw: outcome.answer.slice(0, 120) } : {}),
        ...(parsed === null || !verbose ? {} : { text: parsed }),
      }, { always: true })
      publish(parsed)
    }, () => {
      // Rejections stay silent: a failed prediction is not a user error.
      done()
      logFeatureDebug('ghost', 'rejected-call', { elapsedMs: Date.now() - startedAt }, { always: true })
    })
  } catch {
    done()
    // A synchronous throw (owner gone) is equally silent.
    logFeatureDebug('ghost', 'throw', { elapsedMs: Date.now() - startedAt }, { always: true })
  }
}
