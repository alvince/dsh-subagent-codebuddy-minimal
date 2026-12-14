/**
 * One-shot CodeBuddy subagent provider. Every accepted run starts a fresh
 * CodeBuddy ACP agent (`codebuddy --acp`) in the delegating Session's
 * workspace and publishes only after an ACP session exists.
 *
 * @module dsh-subagent-codebuddy-minimal
 */

import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import {
  DEFAULT_CODEBUDDY_PERMISSION_MODE,
  DEFAULT_DISPOSE_GRACE_MS,
  codebuddyStartupFailure,
  startCodebuddyRun,
} from './run.js'
import { CODEBUDDY_PERMISSION_MODES } from './wire.js'
import { NO_START_CAPABILITIES, assertPositiveFinite, assertUsableCwd } from './seam.js'

export const name = 'subagent-codebuddy'
export const inject = ['subagents', 'subprocess']

const DEFAULT_PROVIDER_NAME = 'codebuddy'
const DEFAULT_EXECUTABLE = 'codebuddy'

/** Default deadline for the ACP handshake and session creation. */
const DEFAULT_STARTUP_TIMEOUT_MS = 60_000

/**
 * Child-environment defaults. The CLI prints an update-check banner on stdout,
 * which is the ACP JSON-lines stream, so an update notice would corrupt the
 * wire; disabling the updater keeps protocol stdout clean. An explicit `env`
 * entry still overrides this.
 */
const DEFAULT_CHILD_ENV = Object.freeze({ DISABLE_AUTOUPDATER: '1' })

/**
 * Directories where a Homebrew or system install of the CLI lives, but where a
 * GUI-launched host never looks: an app started from Finder inherits launchd's
 * PATH (`/usr/bin:/bin:/usr/sbin:/sbin`), not the login shell's.
 */
const GUI_BIN_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin'])

/**
 * Append the GUI bin directories to a child PATH when they are missing.
 * @param {Record<string, string>} env - the child environment built so far.
 * @param {string} [inheritedPath] - the host PATH, used when the config sets none.
 * @returns {Record<string, string>} the environment, with PATH extended.
 */
export function withGuiBinDirs(env, inheritedPath = process.env.PATH) {
  const current = (env.PATH ?? inheritedPath ?? '').split(delimiter).filter((part) => part !== '')
  const missing = GUI_BIN_DIRS.filter((dir) => !current.includes(dir))
  if (missing.length === 0) return env
  return { ...env, PATH: [...current, ...missing].join(delimiter) }
}

/**
 * Build the complete child environment for one provider row: the wire-protection
 * default, then the configured `env`, then the GUI PATH fix.
 * @param {Record<string, string>} env - the configured environment entries.
 * @param {string} [inheritedPath] - the host PATH, used when the config sets none.
 * @returns {Record<string, string>} the child environment.
 */
export function childEnvironment(env, inheritedPath = process.env.PATH) {
  return withGuiBinDirs({ ...DEFAULT_CHILD_ENV, ...env }, inheritedPath)
}

/**
 * Resolve the configured command to an absolute path when one is findable.
 *
 * A run must not depend on the PATH the hosting process happens to carry: a
 * host launched from the desktop usually keeps a Node toolchain off its PATH
 * while the user's shell can find CodeBuddy, so the first run would fail with
 * ENOENT. This looks in the running Node's own bin directory, the ambient PATH,
 * and the GUI bin directories, and keeps the bare name when nothing resolves so
 * a genuinely PATH-provided CLI still works.
 * @param {string} command - the configured command name.
 * @returns {string} an absolute executable path when one resolves, else the command.
 */
function resolveExecutable(command) {
  if (command.includes('/') || command.includes('\\')) return command
  /** @type {string[]} */
  const candidates = [join(dirname(process.execPath), command)]
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir.length > 0) candidates.push(join(dir, command))
  }
  for (const dir of GUI_BIN_DIRS) candidates.push(join(dir, command))
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // Not present or not executable here; try the next candidate.
    }
  }
  return command
}

/**
 * Node's maximum timer delay (`setTimeout` above it fires immediately); a grace
 * above it could never elapse.
 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

/**
 * @typedef {object} Config - deployment-owned executable, permission,
 * environment, and process-release settings.
 * @property {string} [providerName] - provider name on `ctx.subagents` (default `codebuddy`).
 * @property {string} [executable] - CodeBuddy CLI command name or absolute path.
 * @property {string} [model] - optional CodeBuddy model id fixed for every run; omitted inherits the CLI's own model settings.
 * @property {Record<string, string>} [env] - explicit environment entries layered over the subprocess seam's credential-scrubbed parent environment.
 * @property {string} [permissionMode] - non-interactive permission mode fixed for this provider instance.
 * @property {number} [disposeGraceMs] - grace in milliseconds between ACP managed-range termination tiers.
 * @property {number} [startupTimeoutMs] - shared deadline for the ACP handshake, session creation, and model selection; `0` waits indefinitely.
 */

/**
 * Validate and default one plugin row's configuration.
 * @param {Config} config - the row's configured value.
 * @returns {Required<Omit<Config, 'model'>> & Pick<Config, 'model'>} the resolved configuration.
 */
function resolveConfig(config) {
  const providerName = config.providerName ?? DEFAULT_PROVIDER_NAME
  if (typeof providerName !== 'string' || providerName.length === 0) {
    throw new Error('subagent-codebuddy: providerName must be a non-empty string')
  }
  const configuredExecutable = config.executable ?? DEFAULT_EXECUTABLE
  if (typeof configuredExecutable !== 'string' || configuredExecutable.length === 0) {
    throw new Error('subagent-codebuddy: executable must be a non-empty string')
  }
  if (configuredExecutable.includes('/') && !isAbsolute(configuredExecutable)) {
    throw new Error('subagent-codebuddy: executable must be a command name or an absolute path')
  }
  const executable = resolveExecutable(configuredExecutable)
  const model = config.model
  if (model !== undefined && (typeof model !== 'string' || model.length === 0)) {
    throw new Error('subagent-codebuddy: model must be a non-empty string')
  }
  const permissionMode = config.permissionMode ?? DEFAULT_CODEBUDDY_PERMISSION_MODE
  if (!CODEBUDDY_PERMISSION_MODES.includes(permissionMode)) {
    throw new Error(
      `subagent-codebuddy: permissionMode must be one of ${CODEBUDDY_PERMISSION_MODES.join(', ')}`,
    )
  }
  const env = config.env ?? {}
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new Error('subagent-codebuddy: env must be an object of string values')
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') {
      throw new Error(`subagent-codebuddy: env.${key} must be a string`)
    }
  }
  const disposeGraceMs = config.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS
  assertPositiveFinite('subagent-codebuddy', 'disposeGraceMs', disposeGraceMs)
  if (disposeGraceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `subagent-codebuddy: disposeGraceMs must be no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  const startupTimeoutMs = config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs < 0) {
    throw new Error('subagent-codebuddy: startupTimeoutMs must be a non-negative finite number (0 disables it)')
  }
  return {
    providerName,
    executable,
    ...model === undefined ? {} : { model },
    env: childEnvironment(env),
    permissionMode,
    disposeGraceMs,
    startupTimeoutMs,
  }
}

/**
 * The provider registers one external backend. It advertises no start-time
 * features because a CodeBuddy child in another process cannot honor
 * parent-enforced options; the service rejects those requests before `start`.
 */
class CodebuddyProvider {
  /**
   * @param {string} name - the registry name on `ctx.subagents`.
   * @param {import('@deepseek-ai/cordis').Context} ctx - the hosting plugin context.
   * @param {Required<Config>} config - the resolved configuration.
   */
  constructor(name, ctx, config) {
    this.name = name
    this.ctx = ctx
    this.config = config
    this.capabilities = NO_START_CAPABILITIES
    this.inheritsParentContext = false
  }

  /**
   * @param {import('@deepseek-ai/dsh-subagent').ResolvedSubagentStartRequest} request - the resolved start request.
   * @returns {Promise<import('@deepseek-ai/dsh-subagent').SubagentRun>} the published run.
   */
  start(request) {
    /** @type {string} */
    let cwd
    try {
      cwd = assertUsableCwd('subagent-codebuddy', 'child cwd', request.cwd)
    } catch (error) {
      if (request.signal.aborted) {
        throw new Error('subagent-codebuddy: request was aborted before ACP startup')
      }
      throw codebuddyStartupFailure(error)
    }
    return startCodebuddyRun(request, {
      cwd,
      executable: this.config.executable,
      ...this.config.model === undefined ? {} : { model: this.config.model },
      permissionMode: this.config.permissionMode,
      env: this.config.env,
      disposeGraceMs: this.config.disposeGraceMs,
      startupTimeoutMs: this.config.startupTimeoutMs,
      spawn: (spawnSpec) => this.ctx.subprocess.spawn(spawnSpec),
      onError: (error, stopReason) => {
        this.ctx.logger.warn(
          `subagent-codebuddy "${this.name}": child run failed (${stopReason}): ${error.message}`,
        )
      },
    })
  }
}

/**
 * Register one CodeBuddy provider row.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context carrying the shared subagent and subprocess services.
 * @param {Config} config - registry name, executable, permission mode, child environment, and disposal grace.
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config ?? {})
  ctx.subagents.registerProvider(new CodebuddyProvider(resolved.providerName, ctx, resolved))
}
