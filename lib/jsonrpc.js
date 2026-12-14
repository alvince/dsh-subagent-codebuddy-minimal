/**
 * Newline-delimited JSON-RPC 2.0 peer over byte streams. A local copy of the
 * shared transport's contract, kept in-package so a linked local bundle needs
 * no resolvable DSH dependency. Frames with `id` and `method` are requests,
 * `id` alone is a response, and `method` alone is a notification. Malformed
 * lines are ignored; handler failures become error frames.
 *
 * @module dsh-subagent-codebuddy-minimal/jsonrpc
 */

import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'

/**
 * A JSON-RPC error response, preserving the wire `code` and optional `data`.
 */
export class JsonRpcResponseError extends Error {
  /**
   * @param {number | undefined} code - the wire error code, or `undefined` when the peer sent none.
   * @param {string} message - the wire error message.
   * @param {unknown} [data] - the optional structured error payload, verbatim.
   */
  constructor(code, message, data) {
    super(message)
    this.name = 'JsonRpcResponseError'
    this.code = code
    this.data = data
  }
}

/**
 * Build the abort rejection for one signal.
 * @param {unknown} reason - the signal's abort reason.
 * @returns {Error} the rejection reason.
 */
function abortError(reason) {
  return reason instanceof Error ? reason : new Error(`JSON-RPC request aborted: ${String(reason)}`)
}

/**
 * Line-delimited endpoint over caller-owned streams. {@link start} attaches
 * listeners; {@link close} detaches them and rejects pending requests without
 * destroying the streams. Closure and input failure permanently reject later
 * outbound requests with the first failure.
 */
export class JsonRpcLineTransport {
  #buffer = ''
  /** @type {Error | undefined} */
  #failure
  #decoder = new StringDecoder('utf8')
  #started = false
  /** @type {((method: string, params: Record<string, unknown>) => Promise<unknown>) | undefined} */
  #requestHandler
  /** @type {((method: string, params: Record<string, unknown>) => void) | undefined} */
  #notificationHandler
  /** @type {Map<string | number, { resolve: (value: unknown) => void, reject: (error: Error) => void }>} */
  #pending = new Map()

  /**
   * @param {import('node:stream').Readable} input - the peer's output stream.
   * @param {import('node:stream').Writable} output - the peer's input stream.
   */
  constructor(input, output) {
    this.input = input
    this.output = output
  }

  /** Attach the input listeners and begin reading frames. Idempotent. */
  start() {
    if (this.#started) return
    this.#started = true
    this.input.on('data', this.#onData)
    this.input.on('error', this.#onInputError)
    this.input.on('end', this.#onInputEnd)
  }

  /**
   * Detach listeners and reject pending and future outbound requests. Safe
   * before {@link start}; starting again does not reset the request failure.
   */
  close() {
    this.input.off('data', this.#onData)
    this.input.off('error', this.#onInputError)
    this.input.off('end', this.#onInputEnd)
    this.#failPending(new Error('JSON-RPC transport closed'))
  }

  /**
   * Install the agent-request handler, replacing any prior handler.
   * @param {(method: string, params: Record<string, unknown>) => Promise<unknown>} handler - resolves to the response `result`; a rejection becomes an error response.
   */
  onRequest(handler) {
    this.#requestHandler = handler
  }

  /**
   * Install the notification handler, replacing any prior handler.
   * @param {(method: string, params: Record<string, unknown>) => void} handler - invoked per notification.
   */
  onNotification(handler) {
    this.#notificationHandler = handler
  }

  /**
   * Send a request and await its response.
   * @param {string} method - the JSON-RPC method name.
   * @param {object} params - the request parameters object.
   * @param {AbortSignal} [signal] - optional abandonment signal.
   * @returns {Promise<unknown>} the response result.
   */
  request(method, params, signal) {
    if (this.#failure !== undefined) return Promise.reject(this.#failure)
    const id = `req_${randomUUID().replaceAll('-', '')}`
    return new Promise((resolve, reject) => {
      /** @type {() => void} */
      let detach = () => {}
      if (signal !== undefined) {
        if (signal.aborted) {
          reject(abortError(signal.reason))
          return
        }
        const onAbort = () => {
          this.#pending.delete(id)
          reject(abortError(signal.reason))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        detach = () => { signal.removeEventListener('abort', onAbort) }
      }
      this.#pending.set(id, {
        resolve: (value) => {
          detach()
          resolve(value)
        },
        reject: (error) => {
          detach()
          reject(error)
        },
      })
      try {
        this.#write({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.#pending.delete(id)
        detach()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /**
   * Send a notification.
   * @param {string} method - the JSON-RPC method name.
   * @param {object} [params] - the optional notification parameters.
   */
  notify(method, params) {
    this.#write(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params })
  }

  /**
   * Wait for prior frame write callbacks. The empty barrier emits no bytes.
   * @returns {Promise<void>} resolves with the output write callback.
   */
  flush() {
    return new Promise((resolve, reject) => {
      this.output.write('', (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  /**
   * @param {object} message - one framed message.
   */
  #write(message) {
    if (this.#failure !== undefined) throw this.#failure
    this.output.write(`${JSON.stringify(message)}\n`)
  }

  /** @type {(chunk: Buffer | string) => void} */
  #onData = (chunk) => {
    this.#buffer += typeof chunk === 'string' ? chunk : this.#decoder.write(chunk)
    for (;;) {
      const newline = this.#buffer.indexOf('\n')
      if (newline < 0) break
      const line = this.#buffer.slice(0, newline).trim()
      this.#buffer = this.#buffer.slice(newline + 1)
      if (!line) continue
      void this.#handleLine(line)
    }
  }

  /** @type {(error: Error) => void} */
  #onInputError = (error) => {
    this.#failPending(error)
  }

  #onInputEnd = () => {
    this.#buffer += this.#decoder.end()
    this.#onData('')
    this.#failPending(new Error('JSON-RPC input closed'))
  }

  /**
   * @param {string} line - one newline-delimited frame.
   */
  async #handleLine(line) {
    /** @type {unknown} */
    let message
    try {
      message = JSON.parse(line)
    } catch {
      // Only JSON syntax errors reach this catch; malformed peer lines are ignored.
      return
    }
    if (!message || typeof message !== 'object') return
    const frame = /** @type {Record<string, unknown>} */ (message)
    const id = frame.id
    const method = frame.method
    if ((typeof id === 'string' || typeof id === 'number') && typeof method === 'string') {
      await this.#handleIncomingRequest(id, method, objectParams(frame.params))
      return
    }
    if (typeof id === 'string' || typeof id === 'number') {
      this.#handleIncomingResponse(id, frame)
      return
    }
    if (typeof method === 'string') {
      this.#notificationHandler?.(method, objectParams(frame.params))
    }
  }

  /**
   * @param {string | number} id - the request id to answer.
   * @param {string} method - the requested method.
   * @param {Record<string, unknown>} params - the request parameters.
   */
  async #handleIncomingRequest(id, method, params) {
    const handler = this.#requestHandler
    if (!handler) {
      this.#writeError(id, -32601, `method not found: ${method}`)
      return
    }
    try {
      const result = await handler(method, params)
      this.#write({ jsonrpc: '2.0', id, result })
    } catch (error) {
      this.#writeError(id, -32603, error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * @param {string | number} id - the request id to answer.
   * @param {number} code - the JSON-RPC error code.
   * @param {string} message - the error message.
   */
  #writeError(id, code, message) {
    this.#write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  /**
   * @param {string | number} id - the responding request id.
   * @param {Record<string, unknown>} frame - the response frame.
   */
  #handleIncomingResponse(id, frame) {
    const pending = this.#pending.get(id)
    if (!pending) return
    this.#pending.delete(id)
    if (frame.error && typeof frame.error === 'object') {
      const error = /** @type {Record<string, unknown>} */ (frame.error)
      pending.reject(new JsonRpcResponseError(
        typeof error.code === 'number' ? error.code : undefined,
        typeof error.message === 'string' ? error.message : 'JSON-RPC error',
        error.data,
      ))
      return
    }
    pending.resolve(frame.result)
  }

  /**
   * @param {Error} error - the terminal failure.
   */
  #failPending(error) {
    // Keep the first failure: later ones are consequences, and the first is
    // what every subsequent request must report.
    this.#failure ??= error
    const pending = [...this.#pending.values()]
    this.#pending.clear()
    for (const entry of pending) entry.reject(error)
  }
}

/**
 * Normalize frame params to a plain object.
 * @param {unknown} value - the raw `params` member.
 * @returns {Record<string, unknown>} an object, empty when the peer sent none.
 */
function objectParams(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : {}
}
