/**
 * One-shot CodeBuddy child lifecycle: spawn the real CodeBuddy ACP agent
 * through the subprocess seam, publish only after initialization and session
 * creation, flatten post-publication failures, and dispose to whole-range
 * quiescence.
 *
 * @module dsh-subagent-codebuddy-minimal/run
 */

import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { CodebuddyAcpWire, nativePermissionMode } from './wire.js'
import { brandString, settleRunResult, subprocessRunHandle } from './seam.js'

/** Default grace between subprocess termination tiers. */
export const DEFAULT_DISPOSE_GRACE_MS = 3_000

/** Default shared deadline for the ACP handshake and session creation. */
export const DEFAULT_STARTUP_TIMEOUT_MS = 60_000

/** Safe default for unattended CodeBuddy runs. */
export const DEFAULT_CODEBUDDY_PERMISSION_MODE = 'never'

/**
 * @typedef {'initialize' | 'session-start' | 'turn-start' | 'turn' | 'process' | 'teardown'} CodebuddyFailureStage
 */

/**
 * @typedef {import('./wire.js').CodebuddyFailureCategory | 'process'} CodebuddyFailureCategoryWithProcess
 */

/**
 * @typedef {object} CodebuddyFailureFacts
 * @property {CodebuddyFailureStage} stage - the stage that failed.
 * @property {CodebuddyFailureCategoryWithProcess} category - the coarse category.
 * @property {import('@deepseek-ai/dsh-subprocess').SubprocessOutcome} [outcome] - the child's exit facts, when observed.
 * @property {true} [timeout] - the startup deadline fired before the step settled.
 */

/**
 * Render the fixed, safe failure diagnostic shown to the parent.
 * @param {CodebuddyFailureFacts} facts - the observed failure.
 * @returns {string} a single-line diagnostic with no product payloads.
 */
function failureDiagnostic(facts) {
  const fields = [
    'product: CodeBuddy',
    `stage: ${facts.stage}`,
    `category: ${facts.category}`,
  ]
  /** @type {readonly [string, number | string | null | undefined][]} */
  const processFields = [
    ['exit code', facts.outcome?.exitCode],
    ['signal', facts.outcome?.signal],
  ]
  for (const [label, value] of processFields) {
    if (value !== null && value !== undefined) fields.push(`${label}: ${value}`)
  }
  if (facts.timeout === true) fields.push('timeout: startup deadline')
  return `Product subagent failure (${fields.join('; ')})`
}

/**
 * A provider failure carrying only fixed safe facts.
 */
export class CodebuddyRunFailure extends Error {
  /**
   * @param {CodebuddyFailureFacts} facts - the observed failure.
   * @param {unknown} [cause] - the internal cause, never shown to the model.
   */
  constructor(facts, cause) {
    super(
      `subagent-codebuddy: ${failureDiagnostic(facts)}`,
      cause === undefined ? undefined : { cause },
    )
    this.name = 'CodebuddyRunFailure'
    this.facts = facts
  }
}

/**
 * Hide an unpublished Host failure behind fixed safe startup facts.
 * @param {unknown} cause - the original failure, retained for internal diagnostics.
 * @returns {Error} a startup failure whose message contains only fixed safe facts.
 */
export function codebuddyStartupFailure(cause) {
  return new CodebuddyRunFailure({ stage: 'initialize', category: 'unknown' }, cause)
}

/**
 * A startup step did not settle before the shared deadline. Distinguished from
 * a transport fault so the diagnostic can name the timeout.
 */
export class CodebuddyStartupTimeoutError extends Error {
  /**
   * @param {string} message - the deadline diagnostic.
   */
  constructor(message) {
    super(message)
    this.name = 'CodebuddyStartupTimeoutError'
  }
}

/**
 * Tools the `never` mode pre-approves. CodeBuddy's `dontAsk` mode silently
 * denies anything that would otherwise prompt, so without an allowlist a
 * `never` run could not modify its own workspace; this list restores the
 * read/write/execute-free-in-workspace reach that Codex's sandboxed
 * `approvalPolicy: never` keeps, while still denying shell and every other
 * privileged tool.
 */
export const NEVER_MODE_ALLOWED_TOOLS = Object.freeze([
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'NotebookEdit',
])

/**
 * The fixed CodeBuddy ACP command for one run. `--no-session-persistence` keeps
 * a delegation from leaving a resumable conversation in the user's CodeBuddy
 * history, matching the ephemeral thread every Codex run creates.
 * @param {string} executable - the resolved CodeBuddy CLI path or command name.
 * @param {string} permissionMode - the native CodeBuddy permission mode.
 * @returns {string[]} argv for the ACP stdio agent.
 */
export function codebuddyAcpArgv(executable, permissionMode) {
  const argv = [executable, '--acp', '--permission-mode', permissionMode, '--no-session-persistence']
  if (permissionMode === 'dontAsk') {
    argv.push('--allowedTools', ...NEVER_MODE_ALLOWED_TOOLS)
  }
  return argv
}

/**
 * Validate and preserve the one-shot task before crossing the process boundary.
 * @param {readonly import('@deepseek-ai/dsh-llm').ContentBlock[]} prompt - the task accepted from the shared subagent service.
 * @returns {string[]} the exact non-empty text block sequence.
 */
export function textTask(prompt) {
  if (prompt.length === 0) {
    throw new Error('subagent-codebuddy: the one-shot task must contain only text blocks')
  }
  /** @type {string[]} */
  const texts = []
  for (const block of prompt) {
    if (block.type !== 'text') {
      throw new Error('subagent-codebuddy: the one-shot task must contain only text blocks')
    }
    texts.push(block.text)
  }
  if (texts.every((text) => text.trim().length === 0)) {
    throw new Error('subagent-codebuddy: the one-shot task must not be empty')
  }
  return texts
}

/**
 * Close the private wire, terminate the managed range, and wait for the
 * subprocess owner to prove it is quiescent.
 * @param {CodebuddyAcpWire} wire - the private ACP connection.
 * @param {import('@deepseek-ai/dsh-subprocess').SubprocessHandle} child - the shared-service handle owning the managed range.
 * @returns {Promise<void>} resolves once the child is gone.
 */
export async function disposeCodebuddyChild(wire, child) {
  wire.close()

  /** @type {import('@deepseek-ai/dsh-subprocess').SubprocessOutcome | undefined} */
  let outcome
  void child.done.then(
    (value) => { outcome = value },
    () => {},
  )
  try {
    child.stdin?.end()
  } catch (_stdinAlreadyClosed) {
    // A concurrently closed stdin does not change range ownership below.
  }
  child.terminate()
  try {
    await child.waitForExit()
  } catch (error) {
    throw new CodebuddyRunFailure({
      stage: 'teardown',
      category: 'unknown',
      outcome,
    }, error instanceof Error ? error : new Error(String(error)))
  }
  await child.done.catch(() => {})
}

/**
 * @typedef {object} CodebuddyRunSpec
 * @property {string} cwd - the selected child working directory.
 * @property {string} executable - the resolved CodeBuddy CLI path or command name.
 * @property {string} [model] - the optional native model fixed for every run.
 * @property {string} permissionMode - the fixed provider permission mode.
 * @property {Record<string, string>} env - explicit deployment environment layered after the shared scrub.
 * @property {number} disposeGraceMs - subprocess termination grace passed to the shared managed-range owner.
 * @property {number} [startupTimeoutMs] - shared deadline for the ACP handshake, session creation, and model selection; `0` waits indefinitely.
 * @property {(spec: import('@deepseek-ai/dsh-subprocess').SubprocessSpawnSpec) => import('@deepseek-ai/dsh-subprocess').SubprocessHandle} spawn - the shared subprocess service spawn operation.
 * @property {(error: Error, stopReason: import('@deepseek-ai/dsh-subagent').SubagentStopReason) => void} [onError] - diagnostic sink for a post-publication error flattened into a result.
 */

/**
 * Bound one awaited startup step by a deadline. A non-positive or non-finite
 * bound disables the deadline, because the caller owns that policy.
 * @template T
 * @param {Promise<T>} pending - the startup step.
 * @param {number} ms - deadline in milliseconds, or `0` to wait indefinitely.
 * @param {string} message - the diagnostic thrown when the deadline fires.
 * @returns {Promise<T>} the step's value, or the deadline rejection.
 */
async function withStartupDeadline(pending, ms, message) {
  if (!Number.isFinite(ms) || ms <= 0) return pending
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => { reject(new CodebuddyStartupTimeoutError(message)) }, ms)
  })
  // Both arms are observed by the race, so a late settlement cannot surface as
  // an unhandled rejection after the deadline already won.
  try {
    return await Promise.race([pending, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Start the real CodeBuddy ACP child and publish its one-shot run.
 * @param {import('@deepseek-ai/dsh-subagent').SubagentStartRequest} request - the resolved shared subagent request.
 * @param {CodebuddyRunSpec} spec - workspace, environment, process service, and diagnostic policy.
 * @returns {Promise<import('@deepseek-ai/dsh-subagent').SubagentRun>} the published run after initialization and session creation.
 */
export async function startCodebuddyRun(request, spec) {
  const texts = textTask(request.prompt)
  if (request.signal.aborted) {
    throw new Error('subagent-codebuddy: request was aborted before ACP startup')
  }

  /** @type {import('@deepseek-ai/dsh-subprocess').SubprocessHandle} */
  let child
  try {
    child = spec.spawn({
      argv: codebuddyAcpArgv(spec.executable, nativePermissionMode(spec.permissionMode)),
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: spec.disposeGraceMs,
      env: spec.env,
    })
  } catch (error) {
    throw new CodebuddyRunFailure({ stage: 'initialize', category: 'unknown' }, error)
  }

  const wire = new CodebuddyAcpWire(
    /** @type {NonNullable<import('@deepseek-ai/dsh-subprocess').SubprocessHandle['stdout']>} */ (child.stdout),
    /** @type {NonNullable<import('@deepseek-ai/dsh-subprocess').SubprocessHandle['stdin']>} */ (child.stdin),
    spec.permissionMode,
  )
  /**
   * Forward the child's stderr to the Host, preserving byte order.
   * @param {Buffer | string} chunk - the observed bytes.
   */
  const onStderr = (chunk) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    try {
      writeFileSync(process.stderr.fd, bytes)
    } catch (_hostStderrWriteFailed) {
      // Host stderr is an observation sink, not a child-run failure authority.
    }
  }
  const onStderrError = () => {
    // JSON-RPC and child.done remain the only terminal authorities.
  }
  child.stderr?.on('data', onStderr)
  child.stderr?.on('error', onStderrError)
  const disposeProcess = async () => {
    try {
      await disposeCodebuddyChild(wire, child)
      await new Promise((resolve) => { setImmediate(resolve) })
    } finally {
      child.stderr?.off('data', onStderr)
      child.stderr?.off('error', onStderrError)
    }
  }

  /** @type {CodebuddyFailureFacts | undefined} */
  let processFailureFacts
  /** @type {Promise<never>} */
  const processFailure = child.done.then(
    (outcome) => {
      /** @type {CodebuddyFailureFacts} */
      const facts = { stage: 'process', category: 'process', outcome }
      processFailureFacts = facts
      throw new CodebuddyRunFailure(facts)
    },
    (error) => {
      /** @type {CodebuddyFailureFacts} */
      const facts = { stage: 'process', category: 'unknown' }
      processFailureFacts = facts
      throw new CodebuddyRunFailure(facts, error)
    },
  )
  // A normal post-result dispose also closes the process. Keep its expected
  // late rejection observed when the terminal result settles first.
  processFailure.catch(() => {})

  const runAbort = new AbortController()
  const requestCancel = () => {
    if (runAbort.signal.aborted) return
    runAbort.abort(new Error('subagent-codebuddy: run cancelled locally'))
    wire.cancel()
  }
  const onAbort = () => { requestCancel() }
  request.signal.addEventListener('abort', onAbort, { once: true })

  /** @type {'initialize' | 'session-start' | 'model-selection'} */
  let startupStage = 'initialize'
  const startupTimeoutMs = spec.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  const startupStartedAt = Date.now()
  /**
   * Remaining time in the one startup budget shared by the handshake, session
   * creation, and model selection.
   * @returns {number} milliseconds left, or 0 when the deadline fired.
   */
  const startupRemaining = () => startupTimeoutMs <= 0
    ? 0
    : Math.max(0, startupTimeoutMs - (Date.now() - startupStartedAt))
  /**
   * Bound one startup step by the remaining shared budget.
   * @template T
   * @param {Promise<T>} pending - the startup step.
   * @param {string} stage - the step name for the diagnostic.
   * @returns {Promise<T>} the step's value.
   */
  const bounded = (pending, stage) => {
    // A configured `0` disables the deadline entirely; an exhausted remaining
    // budget is a fired deadline, which the helper would otherwise read as
    // "disabled" because both arrive as a non-positive number.
    if (startupTimeoutMs > 0 && startupRemaining() <= 0) {
      void pending.catch(() => {})
      return Promise.reject(new CodebuddyStartupTimeoutError(
        `subagent-codebuddy: the ACP child did not finish ${stage} within ${startupTimeoutMs}ms`,
      ))
    }
    return withStartupDeadline(
      pending,
      startupTimeoutMs <= 0 ? 0 : startupRemaining(),
      `subagent-codebuddy: the ACP child did not finish ${stage} within ${startupTimeoutMs}ms`,
    )
  }
  try {
    wire.start()
    await Promise.race([bounded(wire.initialize(request.signal), 'initialize'), processFailure])
    startupStage = 'session-start'
    await Promise.race([bounded(wire.newSession(spec.cwd, request.signal), 'session creation'), processFailure])
    if (spec.model !== undefined) {
      startupStage = 'model-selection'
      await Promise.race([bounded(wire.selectModel(spec.model, request.signal), 'model selection'), processFailure])
    }
  } catch (error) {
    request.signal.removeEventListener('abort', onAbort)
    const cancelledBeforeCleanup = runAbort.signal.aborted
    if (!(error instanceof CodebuddyRunFailure) && !cancelledBeforeCleanup) {
      // Node reports stdout EOF before the child close that owns its outcome.
      // Let an already-exiting process publish those facts before rollback.
      await new Promise((resolve) => { setImmediate(resolve) })
    }
    const observedOutcome = error instanceof CodebuddyRunFailure
      ? error.facts.outcome
      : processFailureFacts?.outcome
    const timedOut = error instanceof CodebuddyStartupTimeoutError
    /** @type {CodebuddyFailureFacts} */
    const facts = {
      stage: error instanceof CodebuddyRunFailure ? error.facts.stage : startupStage,
      category: error instanceof CodebuddyRunFailure ? error.facts.category : 'unknown',
      ...observedOutcome === undefined ? {} : { outcome: observedOutcome },
      ...timedOut ? { timeout: true } : {},
    }
    const failure = new CodebuddyRunFailure(facts, error)
    try {
      await disposeProcess()
    } catch (disposeError) {
      const cleanupFailure = disposeError instanceof Error ? disposeError : new Error(String(disposeError))
      throw new AggregateError(
        [failure, cleanupFailure],
        `${failure.message}; ${cleanupFailure.message}`,
      )
    }
    if (cancelledBeforeCleanup) {
      throw new Error('subagent-codebuddy: request was aborted before run publication')
    }
    try {
      request.signal.throwIfAborted()
    } catch {
      throw new Error('subagent-codebuddy: request was aborted before run publication')
    }
    throw failure
  }

  const collectOutput = () => wire.collectOutput()
  /** @type {string | undefined} */
  let diagnostic
  /**
   * Record the diagnostic for one failure fact set.
   * @param {CodebuddyFailureFacts} facts - the observed failure.
   * @returns {string} the recorded diagnostic.
   */
  const recordFailureDiagnostic = (facts) => {
    const failure = failureDiagnostic(facts)
    const permission = wire.collectDiagnostic()
    diagnostic = permission === undefined ? failure : `${failure}\n${permission}`
    return diagnostic
  }
  /**
   * Add an observed process outcome to the wire's failure facts.
   * @param {CodebuddyFailureFacts} facts - the wire's facts.
   * @returns {CodebuddyFailureFacts} the facts, with the process outcome when known.
   */
  const withProcessOutcome = (facts) => {
    const outcome = processFailureFacts?.outcome
    return outcome === undefined ? facts : { ...facts, outcome }
  }
  const publishedProcessFailure = processFailure.catch(async (error) => {
    // Frames already queued by the exiting agent remain authoritative. One I/O
    // turn lets them settle before process exit ends the run.
    await new Promise((resolve) => { setImmediate(resolve) })
    throw error
  })
  /** @type {Promise<import('@deepseek-ai/dsh-subagent').SubagentResult>} */
  const result = settleRunResult({
    attempt: async () => {
      try {
        const terminal = await Promise.race([
          wire.runPrompt(texts, runAbort.signal),
          publishedProcessFailure,
        ])
        if (terminal.stopReason === 'completed') return terminal
        await new Promise((resolve) => { setImmediate(resolve) })
        const facts = withProcessOutcome(wire.collectFailure())
        return { ...terminal, diagnostic: recordFailureDiagnostic(facts) }
      } catch (error) {
        await new Promise((resolve) => { setImmediate(resolve) })
        const endedBeforeTerminal = wire.endedBeforeTerminal()
        if (
          endedBeforeTerminal
          && processFailureFacts === undefined
          && !runAbort.signal.aborted
        ) {
          try {
            if (await child.waitForExit(AbortSignal.timeout(Math.ceil(spec.disposeGraceMs)))) {
              await child.done
            }
          } catch (_exitObservationFailed) {
            // The wire failure remains authoritative when exit observation fails.
          }
        }
        /** @type {CodebuddyFailureFacts} */
        const facts = error instanceof CodebuddyRunFailure
          ? error.facts
          : endedBeforeTerminal && processFailureFacts !== undefined
            ? processFailureFacts
            : withProcessOutcome(wire.collectFailure())
        recordFailureDiagnostic(facts)
        throw error instanceof CodebuddyRunFailure
          ? error
          : new CodebuddyRunFailure(facts, error)
      }
    },
    collectOutput,
    collectDiagnostic: () => diagnostic,
    cancelled: () => runAbort.signal.aborted,
    ...spec.onError === undefined ? {} : { onError: spec.onError },
    signal: request.signal,
    onAbort,
  })

  return subprocessRunHandle({
    id: brandString(randomUUID()),
    result,
    signal: request.signal,
    onAbort,
    requestCancel,
    teardown: disposeProcess,
  })
}
