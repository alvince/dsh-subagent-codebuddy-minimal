/**
 * End-to-end harness for the CodeBuddy provider: drive `startCodebuddyRun` with
 * a real local subprocess owner so the ACP handshake, prompt, answer selection,
 * cancellation, and teardown are exercised outside DSH. Run with
 * `node test/harness.mjs <scenario>`.
 *
 * @module dsh-subagent-codebuddy-minimal/test/harness
 */

import { spawn } from 'node:child_process'
import { startCodebuddyRun } from '../lib/run.js'

/**
 * Minimal local subprocess owner matching the seam handle the provider uses.
 * @param {object} spec - the spawn spec.
 * @param {readonly string[]} spec.argv - argv.
 * @param {string} spec.cwd - working directory.
 * @param {number} spec.graceMs - termination grace.
 * @param {Record<string, string>} [spec.env] - extra environment.
 * @returns {object} a seam-shaped handle.
 */
function spawnHandle(spec) {
  const child = spawn(spec.argv[0], spec.argv.slice(1), {
    cwd: spec.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...spec.env },
  })
  let settled = false
  const done = new Promise((resolve) => {
    child.on('close', (exitCode, signal) => {
      settled = true
      resolve({ exitCode, signal })
    })
    child.on('error', () => {
      settled = true
      resolve({ exitCode: null, signal: null })
    })
  })
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    control: undefined,
    collected: {},
    done,
    terminate() {
      if (!settled) child.kill('SIGTERM')
      setTimeout(() => { if (!settled) child.kill('SIGKILL') }, spec.graceMs).unref()
    },
    waitForExit() {
      return done.then(() => true)
    },
  }
}

/** @type {string} */
const scenario = process.argv[2] ?? 'answer'
const cwd = process.argv[3] ?? process.cwd()

/** @type {AbortController} */
const requestController = new AbortController()
const start = Date.now()
const run = await startCodebuddyRun(
  {
    cwd,
    prompt: [{ type: 'text', text: process.argv[4] ?? 'Reply with exactly: HARNESS_OK' }],
    signal: requestController.signal,
  },
  {
    cwd,
    executable: 'codebuddy',
    ...process.env.MODEL === undefined ? {} : { model: process.env.MODEL },
    ...process.env.STARTUP_TIMEOUT === undefined ? {} : { startupTimeoutMs: Number(process.env.STARTUP_TIMEOUT) },
    permissionMode: process.env.PERMISSION_MODE ?? 'never',
    env: {},
    disposeGraceMs: 3_000,
    spawn: spawnHandle,
    onError: (error, stopReason) => { console.error('[onError]', stopReason, error.message) },
  },
)
console.log('published id:', run.id)

if (scenario === 'cancel') {
  setTimeout(() => { requestController.abort(new Error('harness cancel')) }, 1_500)
}

const result = await run.result
await run.dispose()
console.log('elapsed ms:', Date.now() - start)
console.log('stopReason:', result.stopReason)
console.log('output:', JSON.stringify(result.output))
if (result.diagnostic !== undefined) console.log('diagnostic:', result.diagnostic)
process.exit(result.stopReason === 'completed' || scenario === 'cancel' ? 0 : 1)
