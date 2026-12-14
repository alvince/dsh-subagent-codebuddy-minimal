/**
 * Minimal ACP (Agent Client Protocol) v1 client for CodeBuddy Code. The shared
 * JSON-RPC transport owns framing and request correlation; this module owns
 * only the CodeBuddy session lifecycle, unattended permission answers,
 * answer selection, and terminal stop-reason mapping.
 *
 * @module dsh-subagent-codebuddy-minimal/wire
 */

import { JsonRpcLineTransport } from './jsonrpc.js'

/** The permission modes one provider instance fixes for every child run. */
export const CODEBUDDY_PERMISSION_MODES = Object.freeze([
  'never',
  'approve-for-me',
  'dangerously-bypass-approvals-and-sandbox',
])

/**
 * Native CodeBuddy permission mode selected for each provider mode.
 *
 * `never` uses `dontAsk`: CodeBuddy then runs pre-approved read-only work and
 * denies everything else inside the turn instead of prompting. `approve-for-me`
 * uses `auto`, where a reviewer model decides each action that would otherwise
 * ask a human. `dangerously-bypass-approvals-and-sandbox` uses
 * `bypassPermissions`, which skips every permission check and must be selected
 * explicitly.
 *
 * @type {Readonly<Record<string, string>>}
 */
const NATIVE_PERMISSION_MODE = Object.freeze({
  never: 'dontAsk',
  'approve-for-me': 'auto',
  'dangerously-bypass-approvals-and-sandbox': 'bypassPermissions',
})

/**
 * Resolve the CodeBuddy `--permission-mode` value for one provider mode.
 * @param {string} mode - provider permission mode.
 * @returns {string} the native CodeBuddy permission mode name.
 */
export function nativePermissionMode(mode) {
  return NATIVE_PERMISSION_MODE[mode]
}

/**
 * @typedef {'limit' | 'access-policy' | 'service' | 'transport' | 'product-error' | 'invalid-result' | 'unknown'} CodebuddyFailureCategory
 */

/**
 * Product facts owned by the ACP wire after publication.
 * @typedef {object} CodebuddyWireFailureFacts
 * @property {'turn-start' | 'turn'} stage - protocol stage that failed.
 * @property {CodebuddyFailureCategory} category - coarse failure category.
 * @property {boolean} [maxTokens] - the child exhausted its token budget.
 */

/**
 * Assert a protocol value is a plain object.
 * @param {unknown} value - the candidate.
 * @param {string} label - what the value should be, for the diagnostic.
 * @returns {Record<string, unknown>} the same value, narrowed.
 */
function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`subagent-codebuddy: CodeBuddy returned invalid ${label}`)
  }
  return /** @type {Record<string, unknown>} */ (value)
}

/**
 * Assert a protocol value is a non-empty string.
 * @param {unknown} value - the candidate.
 * @param {string} label - what the value should be, for the diagnostic.
 * @returns {string} the same value, narrowed.
 */
function string(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`subagent-codebuddy: CodeBuddy returned invalid ${label}`)
  }
  return value
}

/**
 * Normalize an unknown thrown value to an Error.
 * @param {unknown} value - the thrown value.
 * @returns {Error} the normalized error.
 */
function thrown(value) {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * Build the abort rejection for one signal.
 * @param {AbortSignal} signal - the aborted signal.
 * @returns {Error} the rejection reason.
 */
function abortError(signal) {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(`subagent-codebuddy: ACP request aborted: ${String(signal.reason)}`)
}

/**
 * Race one protocol promise against a cancellation signal.
 * @template T
 * @param {Promise<T>} pending - the protocol operation.
 * @param {AbortSignal} signal - cancellation.
 * @returns {Promise<T>} the operation result, or a rejection on abort.
 */
async function raceAbort(pending, signal) {
  if (signal.aborted) {
    void pending.catch(() => {})
    throw abortError(signal)
  }
  /** @type {(error: Error) => void} */
  let rejectAbort = () => {}
  const aborted = new Promise((_resolve, reject) => { rejectAbort = reject })
  const onAbort = () => { rejectAbort(abortError(signal)) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Build the unattended permission answer for one request. A rejection option is
 * preferred so the child keeps running and reports the denial itself; a request
 * offering no rejection is cancelled instead.
 * @param {unknown} options - the request's advertised permission options.
 * @returns {{ outcome: { outcome: 'selected', optionId: string } | { outcome: 'cancelled' }, declined: boolean }} the ACP response outcome.
 */
function unattendedPermission(options) {
  if (Array.isArray(options)) {
    for (const option of options) {
      if (option === null || typeof option !== 'object') continue
      const candidate = /** @type {Record<string, unknown>} */ (option)
      if (typeof candidate.kind !== 'string' || !candidate.kind.startsWith('reject')) continue
      if (typeof candidate.optionId !== 'string' || candidate.optionId.length === 0) continue
      return {
        outcome: { outcome: 'selected', optionId: candidate.optionId },
        declined: true,
      }
    }
  }
  return { outcome: { outcome: 'cancelled' }, declined: true }
}

/**
 * Whether one protocol rejection reports an unusable model selection.
 * @param {unknown} error - the thrown protocol error.
 * @returns {boolean} true when CodeBuddy rejected the configured model.
 */
function isModelUnavailable(error) {
  if (error === null || typeof error !== 'object') return false
  const data = /** @type {Record<string, unknown>} */ (error).data
  if (data === null || typeof data !== 'object') return false
  const details = /** @type {Record<string, unknown>} */ (data).details
  return typeof details === 'string'
    && (details.includes('service info not found') || details.includes('Model unavailable'))
}

/**
 * Map an ACP terminal stop reason onto the seam vocabulary.
 * @param {string} stopReason - the `PromptResponse.stopReason` value.
 * @returns {{ stopReason: 'completed' | 'max-tokens' | 'refusal' | 'error', category?: CodebuddyFailureCategory, detail?: string }} the mapped outcome.
 */
function terminalOutcome(stopReason) {
  switch (stopReason) {
    case 'end_turn':
      return { stopReason: 'completed' }
    case 'max_tokens':
      return { stopReason: 'max-tokens', category: 'limit' }
    case 'refusal':
      return { stopReason: 'refusal', category: 'access-policy' }
    case 'cancelled':
      return { stopReason: 'error', category: 'product-error', detail: 'the child cancelled the turn' }
    case 'max_turn_requests':
      return {
        stopReason: 'error',
        category: 'product-error',
        detail: 'the child reached its agentic turn limit',
      }
    default:
      return { stopReason: 'error', category: 'unknown', detail: `unknown stop reason ${stopReason}` }
  }
}

/**
 * One ACP connection and its single CodeBuddy session and prompt.
 *
 * The class deliberately exposes no generic request surface. Supporting another
 * agent method must first become part of the provider contract.
 */
export class CodebuddyAcpWire {
  /** @type {JsonRpcLineTransport} */
  #transport
  /** @type {PromiseWithResolvers<never>} */
  #fatal = Promise.withResolvers()
  /** @type {string | undefined} */
  #sessionId
  /** @type {string | undefined} */
  #model
  /** @type {Map<string, string>} */
  #messages = new Map()
  /** @type {string | undefined} */
  #diagnostic
  /** @type {CodebuddyWireFailureFacts | undefined} */
  #failure
  #inputEnded = false
  #terminalObserved = false
  #closed = false

  /**
   * @param {import('node:stream').Readable} input - the child's stdout.
   * @param {import('node:stream').Writable} output - the child's stdin.
   * @param {string} permissionMode - the fixed provider permission mode.
   */
  constructor(input, output, permissionMode) {
    this.permissionMode = permissionMode
    this.#model = undefined
    this.#transport = new JsonRpcLineTransport(input, output)
    // Fatal protocol state can arrive after a guarded operation settled; keep
    // the shared rejection observed without another promise-adoption hop.
    void this.#fatal.promise.catch(() => {})
    this.#transport.onRequest((method, params) => this.#handleServerRequest(method, params))
    this.#transport.onNotification((method, params) => {
      try {
        this.#handleNotification(method, params)
      } catch (error) {
        this.#fail(thrown(error))
      }
    })
    input.on('error', this.#onInputError)
    input.on('end', this.#onInputEnd)
    // Pipe errors can race protocol closure and process teardown; retain the
    // listener for the stream's lifetime so no late EPIPE becomes unhandled.
    output.on('error', this.#onOutputError)
  }

  /** Start reading ACP frames. */
  start() {
    this.#transport.start()
  }

  /**
   * Whether protocol output ended before a terminal prompt response.
   * @returns {boolean} true only for an early close without a terminal result.
   */
  endedBeforeTerminal() {
    return this.#inputEnded && !this.#terminalObserved
  }

  /**
   * Perform the ACP `initialize` handshake.
   * @param {AbortSignal} signal - unpublished-start cancellation.
   * @returns {Promise<void>} resolves once the agent accepted the handshake.
   */
  async initialize(signal) {
    object(await this.#guarded(this.#transport.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    }, signal), signal), 'initialize response')
  }

  /**
   * Create the run's private session and retain its identity.
   * @param {string} cwd - the selected child working directory.
   * @param {AbortSignal} signal - unpublished-start cancellation.
   * @returns {Promise<void>} resolves once the session id is known.
   */
  async newSession(cwd, signal) {
    const response = object(await this.#guarded(this.#transport.request('session/new', {
      cwd,
      mcpServers: [],
    }, signal), signal), 'session/new response')
    this.#sessionId = string(response.sessionId, 'session/new session id')
  }

  /**
   * Select the configured model for this run's session. The id is passed through
   * unchanged: CodeBuddy echoes whatever it is given and only rejects an
   * unusable model when the prompt runs, so {@link runPrompt} classifies that
   * failure instead of this call gating on a catalog that is partial and lags
   * the account's real entitlement.
   * @param {string} model - the CodeBuddy model id (for example `custom:glm-5.4`).
   * @param {AbortSignal} signal - unpublished-start cancellation.
   * @returns {Promise<void>} resolves once the agent accepted the selection.
   */
  async selectModel(model, signal) {
    this.#model = model
    object(await this.#guarded(this.#transport.request('session/set_config_option', {
      sessionId: /** @type {string} */ (this.#sessionId),
      configId: 'model',
      value: model,
    }, signal), signal), 'session/set_config_option response')
  }

  /**
   * Submit the one text-only task and wait for the terminal prompt response.
   * @param {readonly string[]} texts - already validated task text blocks.
   * @param {AbortSignal} signal - local cancellation for the published run.
   * @returns {Promise<{ output: readonly import('@deepseek-ai/dsh-llm').ContentBlock[], stopReason: 'completed' | 'max-tokens' | 'refusal' }>} the terminal result for a completed, token-limited, or refused turn.
   */
  async runPrompt(texts, signal) {
    const sessionId = /** @type {string} */ (this.#sessionId)
    /** @type {Record<string, unknown>} */
    let response
    try {
      response = object(await this.#guarded(this.#transport.request('session/prompt', {
        sessionId,
        prompt: texts.map((text) => ({ type: 'text', text })),
      }, signal), signal), 'session/prompt response')
    } catch (error) {
      // CodeBuddy resolves an unusable model during the prompt, so report it as
      // a configuration fact rather than an opaque transport fault.
      if (this.#model !== undefined && isModelUnavailable(error)) {
        this.#recordFailure({ stage: 'turn-start', category: 'product-error' })
        throw new Error(
          `subagent-codebuddy: CodeBuddy cannot use the configured model: ${this.#model}`,
          { cause: error },
        )
      }
      this.#recordFailure({ stage: 'turn-start', category: 'unknown' })
      throw error
    }

    this.#terminalObserved = true
    const stopReason = string(response.stopReason, 'session/prompt stop reason')
    const outcome = terminalOutcome(stopReason)
    if (outcome.stopReason === 'max-tokens') {
      this.#recordFailure({ stage: 'turn', category: 'limit', maxTokens: true })
      return { output: this.collectOutput(), stopReason: 'max-tokens' }
    }
    if (outcome.stopReason === 'refusal') {
      this.#recordFailure({ stage: 'turn', category: outcome.category ?? 'access-policy' })
      return { output: this.collectOutput(), stopReason: 'refusal' }
    }
    if (outcome.stopReason !== 'completed') {
      this.#recordFailure({ stage: 'turn', category: outcome.category ?? 'unknown' })
      const detail = outcome.detail ?? stopReason
      throw new Error(`subagent-codebuddy: CodeBuddy ended the turn: ${detail}`)
    }
    const output = this.collectOutput()
    if (output.length === 0) {
      this.#recordFailure({ stage: 'turn', category: 'invalid-result' })
      throw new Error('subagent-codebuddy: CodeBuddy completed without an answer')
    }
    return { output, stopReason: 'completed' }
  }

  /**
   * Best-effort remote cancellation. Local settlement and process teardown
   * remain authoritative when the child no longer accepts protocol messages.
   */
  cancel() {
    if (this.#sessionId === undefined || this.#closed) return
    try {
      this.#transport.notify('session/cancel', { sessionId: this.#sessionId })
    } catch (_cancelWriteFailed) {
      // Teardown terminates the managed range; a lost cancel frame changes nothing.
    }
  }

  /**
   * The last settled assistant message text, preserving exact bytes.
   * @returns {readonly import('@deepseek-ai/dsh-llm').ContentBlock[]} one text block, when any non-blank message exists.
   */
  collectOutput() {
    /** @type {string | undefined} */
    let selected
    for (const text of this.#messages.values()) selected = text
    return selected !== undefined && selected.trim().length > 0
      ? [{ type: 'text', text: selected }]
      : []
  }

  /**
   * The latest safe unattended permission fact observed for this run.
   * @returns {string | undefined} provider-authored diagnostic text, when one was observed.
   */
  collectDiagnostic() {
    return this.#diagnostic
  }

  /**
   * The structured failure fact observed for this published turn.
   * @returns {CodebuddyWireFailureFacts} the fixed stage/category pair.
   */
  collectFailure() {
    return /** @type {CodebuddyWireFailureFacts} */ (this.#failure)
  }

  /** Detach JSON-RPC listeners and reject outstanding requests. Idempotent. */
  close() {
    if (this.#closed) return
    this.#closed = true
    this.#transport.close()
  }

  /**
   * Run one protocol operation under the fatal-race and cancellation rules.
   * @template T
   * @param {Promise<T>} pending - the guarded operation.
   * @param {AbortSignal} signal - cancellation.
   * @returns {Promise<T>} the operation result.
   */
  async #guarded(pending, signal) {
    return raceAbort(Promise.race([this.#fatal.promise, pending]), signal)
  }

  /**
   * Permanently reject later guarded operations.
   * @param {Error} error - the fatal protocol failure.
   */
  #fail(error) {
    this.#fatal.reject(error)
  }

  /** @type {(error: Error) => void} */
  #onInputError = (error) => { this.#fail(error) }

  #onInputEnd = () => {
    this.#inputEnded = true
    this.#fail(new Error('subagent-codebuddy: ACP protocol stream closed'))
  }

  /** @type {(error: Error) => void} */
  #onOutputError = (error) => { this.#fail(error) }

  /**
   * @param {CodebuddyWireFailureFacts} facts - the observed failure.
   */
  #recordFailure(facts) {
    this.#failure = facts
  }

  /**
   * @param {string} detail - provider-authored safe detail.
   */
  #recordDiagnostic(detail) {
    this.#diagnostic = detail
  }

  /**
   * Answer one agent-to-client request without a human.
   * @param {string} method - the agent's request method.
   * @param {Record<string, unknown>} params - the request parameters.
   * @returns {Promise<unknown>} the response result.
   */
  #handleServerRequest(method, params) {
    try {
      if (method !== 'session/request_permission') {
        throw new Error(`subagent-codebuddy: unsupported agent request ${JSON.stringify(method)}`)
      }
      if (params.sessionId !== this.#sessionId) {
        throw new Error('subagent-codebuddy: CodeBuddy requested permission for another session')
      }
      const answer = unattendedPermission(params.options)
      const toolName = typeof params.toolCall === 'object' && params.toolCall !== null
        ? typeof (/** @type {Record<string, unknown>} */ (params.toolCall)).title === 'string'
          ? /** @type {string} */ ((/** @type {Record<string, unknown>} */ (params.toolCall)).title)
          : 'tool'
        : 'tool'
      this.#recordDiagnostic(
        `CodeBuddy unattended decision (mode: ${this.permissionMode}; request: ${toolName} approval; decision: ${answer.declined ? 'declined' : 'cancelled'}): the provider does not grant interactive approval`,
      )
      return Promise.resolve({ outcome: answer.outcome })
    } catch (error) {
      const normalized = thrown(error)
      this.#fail(normalized)
      return Promise.reject(normalized)
    }
  }

  /**
   * Accumulate assistant answer text for this session.
   * @param {string} method - the agent's notification method.
   * @param {Record<string, unknown>} params - the notification parameters.
   */
  #handleNotification(method, params) {
    if (method !== 'session/update') return
    if (params.sessionId !== this.#sessionId) return
    const update = object(params.update, 'session update')
    if (update.sessionUpdate !== 'agent_message_chunk') return
    const content = object(update.content, 'message chunk content')
    if (content.type !== 'text' || typeof content.text !== 'string') return
    const messageId = typeof update.messageId === 'string' && update.messageId.length > 0
      ? update.messageId
      : ''
    this.#messages.set(messageId, (this.#messages.get(messageId) ?? '') + content.text)
  }
}
