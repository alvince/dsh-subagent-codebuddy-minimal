/**
 * Local copies of the small seam helpers an out-of-process provider composes,
 * kept in-package so a linked local bundle needs no resolvable DSH dependency.
 * Each helper keeps the documented contract of its shared counterpart; the
 * process machinery itself (spawn, env scrub, managed-range teardown) still
 * belongs to the Host's `subprocess` service, reached through the plugin
 * context rather than imported.
 *
 * @module dsh-subagent-codebuddy-minimal/seam
 */

import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/**
 * A machine-routable failure, matching the shared seam error's `code` field so
 * callers can branch on it without depending on this package's classes.
 */
export class SeamError extends Error {
  /**
   * @param {string} message - the diagnostic.
   * @param {string} code - the stable failure code.
   */
  constructor(message, code) {
    super(message)
    this.name = 'SeamError'
    this.code = code
  }
}

/** Maximum UTF-8 size of a subagent diagnostic. */
const MAX_DIAGNOSTIC_BYTES = 4_096

const DIAGNOSTIC_TRUNCATION_SUFFIX = '\n[diagnostic truncated]'
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

/**
 * The capability advertisement of an out-of-process backend: none. A child in
 * another process cannot honor parent-enforced start features, so the service
 * rejects a request needing any of them before `start` runs.
 */
export const NO_START_CAPABILITIES = Object.freeze({
  agentOptions: false,
  agentPreset: false,
  outputSchema: false,
  depthLimit: false,
})

/**
 * Apply a compile-time string brand without changing the value. A duplicate
 * install of the shared helper is interchangeable by design.
 * @param {string} value - the string to brand.
 * @returns {string} the same string.
 */
export function brandString(value) {
  return value
}

/**
 * Limit provider-authored failure detail without splitting a UTF-8 sequence.
 * @param {string} diagnostic - safe diagnostic text produced by the provider.
 * @returns {string} the original text, or a visibly truncated value within the limit.
 */
function limitDiagnostic(diagnostic) {
  const bytes = utf8Encoder.encode(diagnostic)
  if (bytes.byteLength <= MAX_DIAGNOSTIC_BYTES) return diagnostic
  const suffixBytes = utf8Encoder.encode(DIAGNOSTIC_TRUNCATION_SUFFIX).byteLength
  let prefixBytes = MAX_DIAGNOSTIC_BYTES - suffixBytes
  while ((bytes[prefixBytes] & 0b1100_0000) === 0b1000_0000) prefixBytes -= 1
  return utf8Decoder.decode(bytes.subarray(0, prefixBytes)) + DIAGNOSTIC_TRUNCATION_SUFFIX
}

/**
 * Assert a configured timing bound is a positive finite number.
 * @param {string} prefix - the plugin's diagnostic prefix.
 * @param {string} name - the config field name.
 * @param {number} value - the configured value.
 */
export function assertPositiveFinite(prefix, name, value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${prefix}: ${name} must be a positive finite number`)
  }
}

/**
 * Whether a path names an existing directory a subprocess can enter.
 * @param {string} path - the candidate directory.
 * @returns {boolean} true when it is a directory with search permission.
 */
function isEnterableDirectory(path) {
  try {
    if (!statSync(path).isDirectory()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    // Every filesystem error here means the path cannot serve as the child's cwd.
    return false
  }
}

/**
 * Assert the child working directory can host the child.
 * @param {string} prefix - the plugin's diagnostic prefix.
 * @param {string} label - which source supplied the value.
 * @param {string} cwd - the candidate working directory.
 * @returns {string} the validated directory.
 */
export function assertUsableCwd(prefix, label, cwd) {
  if (!isAbsolute(cwd)) {
    throw new SeamError(`${prefix}: ${label} must be an absolute path: ${cwd}`, 'INVALID_CWD')
  }
  if (!isEnterableDirectory(cwd)) {
    throw new SeamError(`${prefix}: ${label} is not an accessible directory: ${cwd}`, 'INVALID_CWD')
  }
  return cwd
}

/**
 * Settle an out-of-process run result: the result never rejects after
 * publication, local cancellation wins, and a rejection flattens to
 * `stopReason: 'error'` with bounded diagnostics.
 * @param {object} parts - the settlement inputs.
 * @param {() => Promise<{ output: readonly unknown[], stopReason: string, diagnostic?: string }>} parts.attempt - the turn attempt.
 * @param {() => readonly unknown[]} parts.collectOutput - output snapshot used when cancellation or failure wins.
 * @param {() => string | undefined} [parts.collectDiagnostic] - diagnostic snapshot.
 * @param {() => boolean} parts.cancelled - whether local cancellation settled first.
 * @param {(error: Error, stopReason: string) => void} [parts.onError] - contained diagnostic sink.
 * @param {AbortSignal} parts.signal - the request's cancellation signal.
 * @param {() => void} parts.onAbort - the abort listener registered at start.
 * @returns {Promise<{ output: readonly unknown[], stopReason: string, diagnostic?: string }>} the terminal result.
 */
export async function settleRunResult(parts) {
  try {
    const result = await parts.attempt()
    if (parts.cancelled()) return { output: parts.collectOutput(), stopReason: 'aborted' }
    return result.diagnostic === undefined
      ? result
      : { ...result, diagnostic: limitDiagnostic(result.diagnostic) }
  } catch (error) {
    if (parts.cancelled()) return { output: parts.collectOutput(), stopReason: 'aborted' }
    try {
      parts.onError?.(error instanceof Error ? error : new Error(String(error)), 'error')
    } catch (_diagnosticSinkFailed) {
      // The diagnostic sink cannot reject the run result.
    }
    const collected = parts.collectDiagnostic?.()
    return {
      output: parts.collectOutput(),
      ...collected === undefined ? {} : { diagnostic: limitDiagnostic(collected) },
      stopReason: 'error',
    }
  } finally {
    parts.signal.removeEventListener('abort', parts.onAbort)
  }
}

/**
 * Publish the seam run handle for an out-of-process child. `dispose()` is
 * idempotent: it removes the abort listener, settles local cancellation, then
 * awaits the backend's teardown to actual exit.
 * @param {object} parts - the run identity, result, cancellation wiring, and teardown.
 * @param {string} parts.id - the provider-minted run id.
 * @param {Promise<unknown>} parts.result - the flattened, never-rejecting result.
 * @param {AbortSignal} parts.signal - the request's cancellation signal.
 * @param {() => void} parts.onAbort - the abort listener registered at start.
 * @param {() => void} parts.requestCancel - settle local cancellation.
 * @param {() => Promise<void>} parts.teardown - tear the child down to quiescence.
 * @returns {{ id: string, result: Promise<unknown>, dispose: () => Promise<void> }} the published run handle.
 */
export function subprocessRunHandle(parts) {
  /** @type {Promise<void> | undefined} */
  let disposal
  return {
    id: parts.id,
    result: parts.result,
    dispose() {
      if (disposal !== undefined) return disposal
      parts.signal.removeEventListener('abort', parts.onAbort)
      parts.requestCancel()
      disposal = parts.teardown()
      return disposal
    },
  }
}
