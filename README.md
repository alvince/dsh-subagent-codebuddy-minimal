---
description: "The one-shot CodeBuddy subagent provider for users and maintainers installing a Profile bundle, or configuring an unattended CodeBuddy delegation."
kind: "package-bundle"
---

# dsh-subagent-codebuddy-minimal

## Summary

Install `dsh-subagent-codebuddy-minimal` into a Profile when delegated work should run in a genuine, unattended CodeBuddy session in the parent Session's workspace. Each delegation uses a fresh isolated CodeBuddy session for one self-contained text task and returns only the selected answer or a safe failure diagnostic. Native CodeBuddy configuration and authentication remain authoritative, while `permissionMode` selects the non-interactive approval behavior. The Bundle adds its delegation tool as a global tool.

## Use this package

Enable **CodeBuddy subagent** in the Web or Desktop Plugins page when a task needs a fresh native CodeBuddy session in the parent workspace.

### Installing the Bundle

Install the bundle from its repository with the ordinary bundle installer, which selects its profile layer:

```sh
dsh plugin --profile web add github:alvince/dsh-subagent-codebuddy-minimal
```

or, for a local checkout, pass the bundle directory:

```sh
dsh plugin --profile web add /path/to/dsh-subagent-codebuddy-minimal
```

The layer registers the provider and adds `subagent_codebuddy` to every Agent as a global tool; it starts no native process until delegation.

The plugin drives a locally installed **CodeBuddy CLI** (`codebuddy --acp`); it does not bundle or install the CLI. It reuses the machine's existing CodeBuddy login, or a credential supplied through the child `env`. Verify the CLI works first: `codebuddy -p "reply with exactly: pong"` should print `pong`.

Switching Off deselects the layer and leaves the package installed. Remove is a separate package operation. Enabling or switching Off registers or removes the global tool in the running Host, so live Agents see the change on their next request.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `providerName` | `codebuddy` | Non-empty registry name on `ctx.subagents`; each mounted instance needs a unique value |
| `executable` | `codebuddy`, resolved to an absolute path when findable | CodeBuddy CLI command name, or an absolute path; a relative path with a `/` is rejected |
| `model` | native CodeBuddy settings | Optional non-empty CodeBuddy model id fixed for every run from this provider instance, applied through `session/set_config_option` |
| `env` | `{}` | Explicit child environment layered over the credential-scrubbed parent environment; merged over the `DISABLE_AUTOUPDATER=1` default, and its `PATH` is extended with the GUI bin dirs when missing |
| `permissionMode` | `never` | Non-interactive permission mode fixed for every run from this provider instance |
| `disposeGraceMs` | `3000` | Grace between the shared managed-range owner's termination tiers |
| `startupTimeoutMs` | `60000` | Shared deadline for the ACP handshake, session creation, and model selection; `0` waits indefinitely |

| `permissionMode` value | CodeBuddy `--permission-mode` | Native behavior |
|---|---|---|
| `never` | `dontAsk` + `--allowedTools Read Write Edit Glob Grep NotebookEdit` | The listed tools run without asking; every other action that would prompt is denied inside the turn |
| `approve-for-me` | `auto` | An AI reviewer decides each action that would otherwise ask a human |
| `dangerously-bypass-approvals-and-sandbox` | `bypassPermissions` | Skips every permission check; this value must be selected explicitly |

`never` is the safe default: CodeBuddy's `dontAsk` mode denies anything that would otherwise prompt, so the provider pre-approves the file-editing and read tools to keep workspace edits working. Shell execution, network access, and every other privileged tool stay denied, and a denial is reported to the child as a normal `is_error` tool result that it can work around or report. Because `dontAsk` denies rather than asks, a task that genuinely needs a shell command will finish with a truthful "denied" explanation instead of hanging.

The child starts with `DISABLE_AUTOUPDATER=1` because the CLI's update-check banner is printed on stdout — the ACP JSON-lines stream — and an update notice would corrupt the protocol; an explicit `env` entry overrides it. The executable is resolved when the row mounts: the running Node's bin directory, the ambient `PATH`, and the Homebrew directories a GUI-launched host never inherits (`/opt/homebrew/bin`, `/usr/local/bin`). The same directories are appended to the child `PATH` when the host PATH lacks them, so a Finder-launched host can still spawn the CLI. `startupTimeoutMs` bounds the handshake, session creation, and model selection together; a timeout fails the delegation with a `timeout: startup deadline` fact instead of holding the tool call open on a wedged or unauthenticated child.

A configured `model` is applied to the run's session before the prompt; omission leaves native model selection in force. CodeBuddy accepts an unknown id from `session/set_config_option` and only rejects it when the prompt runs, so a model this account cannot use settles the run as `product-error` with a diagnostic naming the model. The provider does not discover models, rewrite aliases, or set a fallback. Credential-shaped ambient variables are removed before the explicit `env` overlay, so a credential intended for the child must be supplied there. CodeBuddy's own configuration directory, and therefore its native authentication, is reached through the inherited `HOME`.

### Exposing the tool

The bundle inserts `tool-subagent-codebuddy` as a Host row, so `subagent_codebuddy` is a global tool visible to every preset. Later user patches can configure or disable that row by id. A preset that registers its own tool with the same name shadows the global tool for its Agents. To mount the provider and tool without selecting the bundle layer, insert the same rows in `cordis.patch.yml`:

```yaml
- insert:
    - id: subagent-codebuddy
      name: 'dsh-subagent-codebuddy-minimal'
    - id: tool-subagent-codebuddy
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: codebuddy
        toolName: subagent_codebuddy
        maxDepth: provider-managed
```

The tool returns the child's name after accepting the task and sends its result to the parent Agent on completion. Each external activation executes once and accepts no follow-up input or resume.

### What you get

The completion notice contains the selected CodeBuddy answer, or the stop reason and optional safe diagnostic. The parent Session also retains the external task identity and complete terminal result independently of the notice; no local child Session is created. Product reasoning, tool activity, raw stderr, and workspace diffs do not enter the parent Session. CodeBuddy's stderr is forwarded to the Host's own stderr for diagnosis.

### Failure and recovery

A missing executable, an unsupported platform, or an unauthenticated CodeBuddy leaves the provider dormant and fails the first delegation during the ACP handshake with a safe `unknown` category; there is no host-CLI fallback. Raw wrapper text stays on Host stderr. A cancelled run settles as `aborted`.

## Understand the implementation

### Design concept

- **One fresh process, session, and prompt per run.** Every run spawns a fresh `codebuddy --acp` agent with `--no-session-persistence`, performs the ACP `initialize` handshake, creates one ephemeral session, and executes exactly one prompt; there is no continuation, resume, or pooling.
- **Native configuration is authoritative.** CodeBuddy configuration and authentication stay native through the parent cwd and `HOME`; the provider overrides only the optional model and the process's permission mode.
- **Unattended by design.** Every `session/request_permission` is answered without a human by selecting a rejection option when one is offered, and cancelling the prompt otherwise. Unknown agent requests fail the run.

### Source map

| File | Role |
|---|---|
| [`lib/index.js`](lib/index.js) | Plugin entry: row config validation, provider registration |
| [`lib/run.js`](lib/run.js) | The run lifecycle, startup, result selection, and diagnostics |
| [`lib/wire.js`](lib/wire.js) | The minimal ACP session, permission, and answer-selection client |
| [`lib/jsonrpc.js`](lib/jsonrpc.js) | Newline-delimited JSON-RPC transport |
| [`lib/seam.js`](lib/seam.js) | The out-of-process seam helpers the provider composes |
| [`cordis.patch.yml`](cordis.patch.yml) | The Profile layer that registers the provider and contributes the delegation tool |

### Run flow

A start accepts only a non-empty sequence of text blocks and uses the child cwd selected by the subagent service. It spawns the configured command through the subprocess seam, performs the `initialize` → `session/new` handshake, optionally applies the configured model, and publishes the run only after CodeBuddy returns a valid session. The published result submits exactly one prompt and waits for the authoritative `PromptResponse`. The final answer is the last settled `agent_message_chunk` message (concatenated per `messageId`, so streamed chunks reassemble exactly); reasoning chunks are never selected. Stop reasons map as `end_turn` → `completed`, `max_tokens` → `max-tokens`, `refusal` → `refusal`, and everything else (`cancelled`, `max_turn_requests`, an unknown value) to `error` with a fixed diagnostic. A successful turn with no nonblank answer settles as an error.

## Known Limitations

- One execution per activation: no follow-up messages, no resume, no cold continuation.
- No start-time capabilities are advertised, so `agentOptions`, `agentPreset`, `outputSchema`, and a numeric `maxDepth` are rejected before the run starts.
- Image and resource-link prompt blocks are rejected; only text tasks are accepted.
- The delegation tool exposes no `Config` schema, so its fields are validated when the row activates rather than introspected as a settings form.
- The child executable is resolved at mount time from the host's own Node bin directory and PATH. Neither the Codex payload nor an absolute default is bundled, so a host whose PATH cannot find CodeBuddy fails the first delegation.
- CodeBuddy still needs a writable configuration directory and its native authentication, reached through the inherited `HOME`. Each run passes `--no-session-persistence`, so a delegation leaves no resumable conversation behind.

## Dev Note

`node test/unit.mjs` checks the permission-mode argv, config validation, and task validation without launching anything.

`node test/harness.mjs [answer|cancel] <cwd> [prompt]` drives the provider against a real local CodeBuddy installation. The harness supplies a minimal subprocess owner, so it exercises the ACP handshake, prompt, answer selection, cancellation, and teardown without a running Harness. Set `PERMISSION_MODE` to exercise another permission mode and `MODEL` to select a model.
