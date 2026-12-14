/**
 * Unit checks for the pure decisions in the provider: argv construction per
 * permission mode, config validation, and the ACP stop-reason mapping. These
 * need no CodeBuddy installation and no subprocess. Run with
 * `node test/unit.mjs`.
 *
 * @module dsh-subagent-codebuddy-minimal/test/unit
 */

import assert from 'node:assert/strict'
import { apply, childEnvironment, withGuiBinDirs } from '../lib/index.js'
import { NEVER_MODE_ALLOWED_TOOLS, codebuddyAcpArgv, textTask } from '../lib/run.js'
import { nativePermissionMode } from '../lib/wire.js'

let failures = 0
/**
 * Run one named check.
 * @param {string} title - the check name.
 * @param {() => void} body - the assertions.
 */
function check(title, body) {
  try {
    body()
    console.log(`ok   ${title}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL ${title}\n     ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Register one row against a stub context and return the captured provider.
 * @param {object} config - the row configuration.
 * @returns {object} the captured provider.
 */
function register(config) {
  const providers = []
  apply(
    {
      subagents: { registerProvider: (provider) => providers.push(provider) },
      subprocess: {},
      logger: { warn() {} },
    },
    config,
  )
  return providers[0]
}

check('never mode keeps workspace writes available', () => {
  const argv = codebuddyAcpArgv('/usr/local/bin/codebuddy', nativePermissionMode('never'))
  assert.equal(argv[3], 'dontAsk')
  assert.ok(argv.includes('--allowedTools'), 'allowlist flag present')
  for (const tool of NEVER_MODE_ALLOWED_TOOLS) assert.ok(argv.includes(tool), `${tool} allowed`)
  assert.ok(!argv.includes('Bash'), 'Bash must stay denied in never mode')
})

check('every run is ephemeral', () => {
  for (const mode of ['never', 'approve-for-me', 'dangerously-bypass-approvals-and-sandbox']) {
    const argv = codebuddyAcpArgv('codebuddy', nativePermissionMode(mode))
    assert.ok(argv.includes('--no-session-persistence'), `${mode} run keeps no session`)
    assert.equal(argv[1], '--acp')
  }
})

check('permission modes map to native CodeBuddy modes', () => {
  assert.equal(nativePermissionMode('never'), 'dontAsk')
  assert.equal(nativePermissionMode('approve-for-me'), 'auto')
  assert.equal(nativePermissionMode('dangerously-bypass-approvals-and-sandbox'), 'bypassPermissions')
})

check('defaults match the documented table', () => {
  const provider = register({})
  assert.equal(provider.name, 'codebuddy')
  assert.equal(provider.config.permissionMode, 'never')
  assert.equal(provider.config.disposeGraceMs, 3000)
  assert.ok(provider.config.executable.length > 0, 'an executable is resolved')
  assert.equal(provider.inheritsParentContext, false)
  assert.equal(provider.capabilities.agentOptions, false)
  assert.equal(provider.capabilities.depthLimit, false)
})

check('invalid configuration is rejected at activation', () => {
  const invalid = [
    { providerName: '' },
    { executable: '' },
    { executable: './relative/path' },
    { permissionMode: 'nope' },
    { disposeGraceMs: 0 },
    { disposeGraceMs: -1 },
    { model: '' },
    { env: { A: 1 } },
  ]
  for (const config of invalid) {
    assert.throws(() => register(config), Error, JSON.stringify(config))
  }
})

check('the child environment disables the updater by default', () => {
  const env = childEnvironment({}, '/usr/bin:/bin')
  assert.equal(env.DISABLE_AUTOUPDATER, '1')
  assert.ok(env.PATH?.endsWith('/opt/homebrew/bin:/usr/local/bin'), 'GUI dirs appended when missing')
})

check('an explicit env entry wins over the updater default', () => {
  const env = childEnvironment({ DISABLE_AUTOUPDATER: '0', PATH: '/custom/bin' }, '/usr/bin')
  assert.equal(env.DISABLE_AUTOUPDATER, '0')
  assert.equal(env.PATH, '/custom/bin:/opt/homebrew/bin:/usr/local/bin')
})

check('a PATH that already names the GUI dirs is left alone', () => {
  const inherited = '/opt/homebrew/bin:/usr/local/bin'
  const env = childEnvironment({}, inherited)
  // Nothing to add: leaving PATH unset lets the child inherit the host PATH.
  assert.equal(env.PATH, undefined)
  assert.deepEqual(env, { DISABLE_AUTOUPDATER: '1' })
  assert.equal(withGuiBinDirs({}, inherited).PATH, undefined)
})

check('startupTimeoutMs defaults to 60s and only rejects negative values', () => {
  assert.equal(register({}).config.startupTimeoutMs, 60_000)
  assert.equal(register({ startupTimeoutMs: 0 }).config.startupTimeoutMs, 0)
  assert.equal(register({ startupTimeoutMs: 5 }).config.startupTimeoutMs, 5)
  assert.throws(() => register({ startupTimeoutMs: -1 }), /non-negative finite/)
  assert.throws(() => register({ startupTimeoutMs: Number.NaN }), /non-negative finite/)
})

check('only non-empty text tasks are accepted', () => {
  assert.deepEqual(textTask([{ type: 'text', text: 'do it' }]), ['do it'])
  assert.throws(() => textTask([]), /only text blocks/)
  assert.throws(() => textTask([{ type: 'text', text: '   ' }]), /must not be empty/)
  assert.throws(() => textTask([{ type: 'image', data: 'x' }]), /only text blocks/)
})

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
