# @erichll/pi-sandbox

`pi-sandbox` is a Linux and macOS process sandbox for Pi backed by Anthropic's
`@anthropic-ai/sandbox-runtime`. It protects main-agent Bash commands and can
also run complete process-backed subagent trees inside independent sandboxes.

## Contents

- [Security model](#security-model)
- [Linux requirements](#linux-requirements)
- [Subagent provider](#subagent-provider)
  - [`pi-subagents` native-background tool boundary](#pi-subagents-native-background-tool-boundary)
- [Network domain policy](#network-domain-policy)
- [Optional host IPC fallback](#optional-host-ipc-fallback)
- [Additional trusted read paths](#additional-trusted-read-paths)
- [Installation](#installation)
- [Development](#development)
- [Upstream](#upstream)

## Security model

- Linux uses bubblewrap mount/network namespaces and seccomp.
- macOS uses generated Seatbelt profiles.
- Filesystem access is a static policy: reads outside the allowed regions and
  writes outside the workspace fail closed. Runtime filesystem denials are not
  converted into dynamic grants because Sandbox Runtime does not expose a
  trustworthy filesystem ask callback.
- Network policy is evaluated as static deny, then static allow, then dynamic
  review. Each unmatched public destination is sent to `pi-auto-review` as a
  canonical hostname and concrete port. An approval applies only to that
  connection.
- Every Bash command and persistent subagent session owns a separate broker
  process and Sandbox Runtime manager. Concurrent workers therefore keep
  independent policy, proxy, approval, and cleanup lifecycles.
- Each sandboxed command is given a **private, writable temp directory**: a
  fresh `pi-sandbox-tmp-*` subdirectory of the host temp tree that is added to
  the sandbox's read/write allowlists, with the command's `TMPDIR`, `TMP`, and
  `TEMP` pointed at it. Only that isolated directory is writable — the shared
  host temp root (e.g. `/tmp` itself) stays read-only to the sandbox — and it
  is removed when the command exits. If the host temp directory is unavailable
  (e.g. a read-only `/tmp`) the command degrades to the previous denied-temp
  behaviour rather than failing.
- Project and global Pi security configuration, the trusted extensions tree,
  the installed package, Git hooks, and other Sandbox Runtime mandatory paths
  remain write-protected.
- Common workspace secrets are write-denied by default: root-level `.env`
  variants, `secrets/` / `.secrets/`, plus a shallow scan for nested `.env*`,
  `*.pem`, `*.key`, `*.p12`, and `*.pfx`. Template files such as
  `.env.example` stay writable. On macOS, additional globs also block nested
  creates; Linux Sandbox Runtime only enforces literal paths, so nested creates
  of new secret files remain a residual risk outside the scanned set.
- Optional host IPC execution is disabled by default. When enabled, every
  complete host command still requires a one-shot `pi-auto-review` or human
  approval and runs outside the OS sandbox.

Windows is not supported by this Pi adapter.

## Linux requirements

Install the native helpers before loading the extension:

```bash
sudo apt-get install bubblewrap socat ripgrep
```

Unprivileged user namespaces must be available. On Ubuntu 24.04+, AppArmor
strips capabilities from those namespaces and `apply-seccomp` cannot write
`/proc/self/setgroups`. Disable that restriction:

```bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

Ubuntu 26.04 also installs the `bwrap-userns-restrict` profile, which denies
every capability to processes inside bubblewrap even after the sysctl above.
The sandbox cannot start until that profile is removed:

```bash
sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict
```

macOS uses built-in Seatbelt support but still requires `ripgrep`.

For Bun-compiled standalone Pi, install **Node.js >=22.19.0** and include its
`bin` directory as an absolute entry on `PATH`. The sandbox broker runs in that
separate Node process; built-in subagents launch the Pi executable directly.
If no usable `node` is found, the command fails before execution. Node-based Pi
and ordinary `bun cli.js` launches use their existing JavaScript runtime.

## Subagent provider

The provider is selected from the [global and project configuration](#project-level-configuration-and-read-only-protection):

```json
{
  "subagents": {
    "provider": "builtin"
  }
}
```

Supported modes:

- `builtin` (default): register the process-backed `subagent` tool and sandbox
  each complete worker process tree.
- `pi-subagents`: let `pi-subagents >=0.83.0` own orchestration under the required
  native-background tool boundary described below.
- `off`: protect Bash only.

### `pi-subagents` native-background tool boundary

This provider requires Pi 1.4.0, `typebox >=1.4.3` and
`pi-subagents >=0.83.0` (deterministically validated on 0.83.0, 0.83.1,
0.85.0, 0.86.0, 0.87.0 and 0.88.1; the model-backed gate also passed on 0.85.0,
0.86.0, 0.87.0 and 0.88.1 with Pi 1.5.0), and
fails closed
if its public ceiling API, module layout, discovery, ownership or runtime-path
seams drift. The peer dependency is a floor with no upper pin; the
loader's explicit export and layout checks are the real gate. On Node, the
loader aliases the `@earendil-works/pi-tui` host peer to the running Pi package.
On Bun, including compiled Pi, it passes Pi's `pi-tui` and `typebox` module
objects into its internal loader, so those peers can be embedded in Pi instead
of installed beside `pi-subagents`.
Configure both the protection mode and a non-empty canonical whitelist:

```json
{
  "subagents": {
    "provider": "pi-subagents",
    "protection": "native-background-tools",
    "allowedNativeAgents": ["worker", "reviewer", "scout"]
  }
}
```

The `pi-subagents` config at
`extensions/subagent/config.json` under the active Pi agent directory must also contain
`"scheduledRuns": { "enabled": false }`. Every launch must explicitly set
`async: true`. Only direct single-agent launches are supported. Public
`workflowScript` / `workflowScriptPath` children disable ambient
extensions upstream, so both are rejected along with named workflows, schedules,
configuration mutations, resume, chain appends, nested subagents, and external
runners. Unknown management actions are rejected rather than trusted by default.

Steering is restricted to a running direct native child and must explicitly set
`options: { "steeringRecovery": false }` (the legacy top-level spelling also
works). Use the complete run ID, not a prefix or `dir`. Before steering, the
adapter revalidates the agent whitelist and reads the host-owned run status:
ownership alone is not protection. The target needs a sandbox-origin ceiling
and its own child-runtime acknowledgement, including after same-process session
succession. Missing/invalid proof, linked paths, or an agent no longer allowed
blocks steering; inspect or stop the run instead. This does not retrofit a
sandbox onto an already-running unprotected child. Status/stop remain available.
This status-file check is best-effort, not attestation: a host-side writer with
access to the async runtime directory can forge the JSON proof, including a
parent tool allowed to write there. No process-local launch-receipt registry is
required, so recovery compatibility is retained; separately protect that runtime
directory if hostile writers are in scope.

Every child is constrained by the upstream capability ceiling to `bash`,
`read`, `grep`, `find`, and `ls`. The child loads ambient extensions and must
acknowledge `@erichll:pi-sandbox`; writes can therefore occur only through the
sandboxed Bash tool. `write`, `edit`, MCP, and other extension tools are not
available.

| Capability | `builtin` | `pi-subagents` protected mode |
| --- | --- | --- |
| Outer worker sandbox | Yes | No |
| Bash sandbox | Yes | Yes |
| Persistent follow-up | Yes | Yes |
| Public async `workflowScript` | No | No (ambient extensions disabled upstream) |
| Schedules / named workflow resources | No | No |
| Child tools | Configured parent tools | Fixed five-tool ceiling |

Before a release, run the deterministic and model-backed portions of
`npm run gate:pi-subagents`. See
`docs/compat-notes.md` for the recorded compatibility seams and how each is
verified on upgrade.

The configuration parser rejects malformed JSON, unknown fields, and unknown
providers instead of silently weakening isolation.

## Network domain policy

Domain authorization can be configured globally at
`extensions/pi-sandbox/config.json` under the active Pi agent directory or
project-locally at `.pi/extensions/pi-sandbox/config.json` (merged with union semantics):

```json
{
  "network": {
    "strictAllowlist": false,
    "allowedDomains": [
      "github.com",
      "*.github.com",
      "registry.npmjs.org:443"
    ],
    "deniedDomains": [
      "uploads.github.com",
      "*:22"
    ]
  }
}
```

Entries support exact domains, strict-subdomain wildcards such as
`*.example.com`, and an optional `:port` restriction. A bare `*` (optionally
with a port) is accepted only in `deniedDomains`. Values are trimmed and
deduplicated, and malformed or unknown configuration fails closed.

The precedence is deterministic:

1. A matching `deniedDomains` entry rejects the connection.
2. Otherwise, a matching `allowedDomains` entry permits it without review.
3. Otherwise, if `strictAllowlist` is `true`, the connection is denied without
   invoking the Runtime ask callback, model review, or human approval.
4. Otherwise, the canonical public hostname and port enter the existing
   one-shot auto-review or human approval flow.

Both arrays default to empty and `strictAllowlist` defaults to `false`, preserving
the existing per-connection approval behavior. The setting accepts only a boolean.
With strict mode and an empty allowlist, all proxied destinations are denied.
`deniedDomains: ["*"]` also blocks allowed entries because deny rules take priority.
The same network policy governs main-agent Bash, user Bash, built-in subagents, and the
sandboxed Bash tool loaded by protected native `pi-subagents` children.

For a worker restricted to explicitly approved inference endpoints:

```json
{
  "subagents": { "provider": "builtin" },
  "network": {
    "strictAllowlist": true,
    "allowedDomains": ["inference.example.com:443"],
    "deniedDomains": []
  },
  "hostIPC": { "mode": "off" }
}
```

Replace the example hostname with your approved endpoint. Global and project
`strictAllowlist` values merge with logical OR: a project cannot disable strict
mode required globally. Domain lists still form unions, so a project **can add
allowed destinations**. Both files are trusted policy inputs; the global allowlist
is not an administrative upper bound on project permissions.

Strict mode cannot be combined with `hostIPC.mode: "ask"`, since host execution
would escape the network sandbox. The effective configuration is rejected before
tools or workers are created; set Host-IPC mode to `off`. This is checked after
global/project merging, and again after an embedding's Host-IPC override.

Configuration is loaded when the extension is registered. Existing persistent
workers keep their policy through follow-up, and handoff workers receive the same
configured policy. Reload the extension and create new workers to apply file
changes; there is no configuration hot reload. Broker startup failure never retries
the worker outside the sandbox, and unavailable approval services cannot relax a
strict network denial.

Domain allowlists are not a complete data-loss-prevention boundary. A
multi-tenant or user-uploadable destination such as `github.com` can itself be
an exfiltration channel; grant only the narrow domains and ports you intend.
Real package-manager traffic may require additional hosts—for example, PyPI
downloads commonly use `files.pythonhosted.org`. `pi-sandbox` never infers or
silently adds those domains.

Native background runner initialization itself is outside the OS sandbox.
Only the child's Bash modification channel is sandboxed. Select `builtin` when
the entire worker process tree must be contained by Sandbox Runtime.

## Optional host IPC fallback

Some host services expose only a Unix socket that the OS sandbox cannot use.
The trusted global configuration can enable an approval-driven local Bash
backend for those commands:

```json
{
  "hostIPC": {
    "mode": "ask",
    "preflightCommandPrefixes": ["tmux", "/usr/bin/tmux"],
    "retryOnUnixSocketError": true
  }
}
```

`mode` is `off` by default and only accepts `off` or `ask`. Prefixes are
trimmed, deduplicated, and must be non-empty. A prefix matches only at the
start of the trimmed command and must end at whitespace or the end of the
command. Prefixes select commands for review; they never authorize execution.
The reviewer and one-shot grant are bound to the full command and working
directory.

With `retryOnUnixSocketError` enabled, commands not selected for preflight
still run in Sandbox Runtime first. A single host retry is considered only
after a nonzero exit whose stderr identifies both `Operation not permitted`
and a socket/connect/IPC operation. The original output is retained, and the
approval warns that the first attempt may already have had partial side
effects. Successful, timed-out, or aborted commands are never retried.

Host forwarding is intentionally unavailable inside built-in subagents in
this version. It is also incompatible with `network.strictAllowlist: true`.

## Additional trusted read paths

The trusted global configuration may append absolute paths to the sandbox's
default read allowlist. This is useful for executables installed below the
otherwise-denied home directory:

```json
{
  "subagents": {
    "provider": "builtin"
  },
  "filesystem": {
    "additionalAllowRead": [
      "/home/user/.local/bin/rtk"
    ]
  }
}
```

`filesystem.additionalAllowRead` must be an array of absolute paths. These
paths extend the defaults; they do not replace the workspace, Node.js, or
Sandbox Runtime read permissions. Keep entries as narrow as possible and
prefer an exact executable path over allowing an entire bin directory.

Persistent built-in sessions support `start`, `follow_up`, `wait`, `status`,
`stop`, and nested `handoff` operations. At most four sessions are live at
once, and nesting depth is capped at three.

## Project-level configuration and read-only protection

The user-level configuration is `extensions/pi-sandbox/config.json` under
Pi's agent directory (`~/.pi/agent` by default, respecting `PI_CODING_AGENT_DIR`).
`pi-sandbox` also supports project-level configuration at:

```
.pi/extensions/pi-sandbox/config.json
```

When present, project configuration is merged with global configuration:

- Array policies (`additionalAllowRead`, `allowedDomains`, `deniedDomains`, `preflightCommandPrefixes`) form a deduplicated union.
- Scalar settings (`provider`, `mode`, `retryOnUnixSocketError`) allow project-level overrides.
- `network.strictAllowlist` uses logical OR: `true` in either file enables it.
  Both configuration files are trusted; project allowlist additions remain effective.
- The merged configuration must not enable both strict allowlist and Host-IPC `ask`.

**Read-only Security Guarantee**:
The sandbox policy (`denyWrite`) protects the project configuration and the
extension and log directories in both the active and default Pi agent directories.

```bash
pi install npm:@erichll/pi-auto-review
pi install npm:@erichll/pi-sandbox
```

Do not install security packages project-locally. Development loading from
this repository requires `PI_AUTO_REVIEW_ALLOW_UNTRUSTED_DEV=1`.

## Development

From the monorepo root:

```bash
npm install
npm run check
npm test
npm run gate:pi-subagents
```

`gate:pi-subagents` verifies the pinned development dependency's package layout,
discovery behavior,
capability ceiling, and protected launch policy in an isolated temporary agent
directory. It never reads or updates production Pi configuration. Model-backed
acceptance requires `PI_SUBAGENTS_GATE_MODEL` and an already-exported matching
credential; missing prerequisites are reported as `SKIP`. The current peer
floor is Pi 1.4.0 with pi-subagents 0.83.0, the development baseline is
pi-subagents 0.88.1, and both use
`typebox >=1.4.3`. `pi-tui >=1.4.0` is an explicit host peer, not a bundled
runtime dependency. See `docs/compat-notes.md` for the recorded deterministic
and model-backed validation results.

The test suite covers real Linux Sandbox Runtime enforcement when its native
dependencies are installed, plus deterministic broker, network approval,
process cleanup, concurrency, and cross-platform orchestration tests.

### Diagnosing macOS system curl TLS failures

`curl: (60)` does not identify a missing sandbox permission. Check the same
URL on the host with `/usr/bin/curl -q` first, and record `/usr/bin/curl -V`.
MultiSSL builds can select different backends. For example, on macOS 15.7.7
with curl 8.7.1 the default LibreSSL backend verified `example.com` inside the
sandbox, while selecting Secure Transport failed after a successful CONNECT.
Do not disable certificate checks or retry commands on the host automatically.

The optional probe below contacts **example.com:443** and
**expired.badssl.com:443**. Run only where both are permitted, from the
repository root after installing locked dependencies. It uses the real broker,
not the Host-IPC fallback. Only the positive review control can approve
`example.com:443`; the other reviewed requests are denied.

```sh
node --experimental-strip-types scripts/pi-sandbox-macos-tls.mjs
# Optional comparison on MultiSSL builds with Secure Transport:
node --experimental-strip-types scripts/pi-sandbox-macos-tls.mjs --secure-transport
```

The probe exits nonzero on a failed expectation. CONNECT 403 is a proxy
refusal, not a certificate error. CONNECT 200 means the tunnel opened, not
that TLS succeeded. The probe skips the expired certificate test if the
valid certificate test fails. An ask with no review can mean DNS returned a non-public address
(e.g. a VPN synthetic address); this does not test reviewer denial. The
probe uses a minimal environment, not user curl configuration or custom CAs.

On macOS, all sandboxed processes can look up `com.apple.TrustEvaluationAgent`
so system curl can fall back to system trust. This also applies in strict
allowlist mode. The proxy's domain rules may not cover network requests
made by a system service on a process's behalf.

`network.allowMachLookup` and `enableWeakerNetworkIsolation` are **not**
`config.json` options. See the [IPC security note](../../docs/pi-sandbox-local-network-and-unix-sockets.md#macos-trust-services).

## Upstream

Sandbox Runtime is an Apache-2.0 licensed research preview:
<https://github.com/anthropic-experimental/sandbox-runtime>.
