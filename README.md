# Spec Workflow MCP

A Model Context Protocol (MCP) server for structured spec-driven development with real-time dashboard.

## What It Does

Specs move through requirements, design, decomposition and tasks, with an approval gate at each step. What separates this from a folder of markdown files: it argues with your specs before you build against them, tells you which spec to build next, reviews each finished task in fresh context before it is marked done, and runs all of that against the git worktree you are actually in.

- **Adversarial Review** — automated oppositional review of spec documents (requirements / design / tasks / steering / decomposition). Spawns fresh-context CLI subagents (defaults to Claude CLI; configurable for any LLM CLI) to generate and execute adversarial prompts against spec content. Dashboard button, in-card progress stepper, versioning / retry, review memory for tracking prior critiques.
- **Spec Decomposition** — required workflow phase that forces task breakdown before implementation. New `decomposition-guide` tool with dashboard integration and adversarial-review eligibility.
- **Task Review** — new `review-task` and `get-task-review` tools that spawn a fresh-context dashboard agent to review completed task implementations before they're marked done.
- **Deferred Decisions Tracker** — new `deferrals` tool and a live-updating dashboard page covering both decisions intentionally punted during spec authoring and whole specs postponed in the build order, with scope filtering down to project level.
- **Design System Steering** — optional `design-system.md` as a first-class steering document, loaded during decomposition and design, and covered by the approvals and adversarial-review flows.
- **Worktree-Aware Execution** — the server tracks the **workspace** (the checkout whose code is diffed, typechecked and handed to spawned agents) separately from the **workflow root** (where `.spec-workflow/` lives, shared across a repository's worktrees). A review triggered from a worktree reviews that worktree. Single-checkout projects are unaffected — the two roots resolve to the same directory.
- **Spec Routing** — `INDEX.md` opens with a `## Next` section naming the spec to work on and the reason, mirrored in the `spec-index` result as `routing`. It publishes a state rather than a bare name, so "several candidates, no declared order" and "every spec on disk is complete" are distinguishable from a confident pick.
- **SDD Harness** — an always-on controller runs the whole workflow on your repositories without a human at the dashboard. You launch a spec; the controller queues it and carries it through requirements, design, tasks, implementation (with a PR, merged by rule once its checks pass, or held for you), a retrospective and a close-out. It stops only to ask you a decision, as a wait in the dashboard. Each model step is a fresh headless `claude` process with a pinned role, and no model sits in the control loop. `spec-workflow-mcp --watch <spec store>` shows a run live in a terminal. See [docs/SDD-HARNESS.md](docs/SDD-HARNESS.md).

One deliberate removal: every prompt the server generates dropped its expert-persona preamble ("You are a senior engineer…"). Current research finds persona assignment does not improve task performance and measurably reduces directness; the behavioural directives it wrapped are retained unchanged.

## Key Features

- **Structured Development Workflow** — Sequential spec creation (Requirements → Design → Tasks) with required decomposition phase.
- **Guided Build Order** — `INDEX.md` states which spec is next and why, and says so when it cannot tell.
- **Real-Time Web Dashboard** — Monitor specs, tasks, and progress with live updates.
- **Approval Workflow** — Full approval process with revisions and adversarial review.
- **Task Progress Tracking** — Visual progress bars and detailed status.
- **Implementation Logs** — Searchable logs of all task implementations with code statistics.
- **Git Worktree Support** — One shared `.spec-workflow/` per repository, with each worktree reviewed as itself.
- **Autonomous Harness** — launch a spec from the dashboard and the controller runs it end to end. It asks you only through waits: two gates, the retrospective plan, and a merge wait where a project asks for one.

## Provenance and Compatibility

This is a hard fork of [Pimzino/spec-workflow-mcp](https://github.com/Pimzino/spec-workflow-mcp), diverged from version `2.2.6` on **2026-03-13**. It is **not tracking upstream** and will not be merged back. All issues and PRs should be filed against this repository.

The `.spec-workflow/` directory layout, tool names, config keys, and the `SPEC_WORKFLOW_HOME` environment variable are unchanged from `2.2.6`, so state from upstream `2.2.x` migrates in place.

The npm package `@madmatt112org/spec-workflow-mcp` is at `5.9.0` (2026-09). It does not contain the controller. Install from a checkout, as shown below.

## 🚀 Quick Start

Install from a checkout of this repository. The steps are the same on Linux and macOS.

### Requirements

- Node.js 20 or later, and `git`.
- [Claude Code](https://claude.com/claude-code) (`claude`), logged in with a subscription. The harness removes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from each step, so a key does not authenticate a step.
- Access to the models that the role files in `harness/agents/` name. See [Roles and models](docs/SDD-HARNESS.md#roles-and-models).
- The GitHub CLI (`gh`), logged in with `gh auth login`. The harness opens and merges pull requests with it.
- `tmux`, only if you use the advisor.

### Step 1: Clone and build

```bash
git clone git@github.com:madmatt112/spec-workflow-mcp.git
cd spec-workflow-mcp
npm ci && npm run build
```

### Step 2: Start the controller

The controller is the dashboard process. Install it as a service, so that it starts at login and restarts if it stops:

```bash
scripts/sdd-service.sh install
scripts/sdd-service.sh status
```

On Linux the command writes systemd user units. On macOS it writes a launchd agent. See [macOS](#-macos) for the differences.

Open http://localhost:5000. The dashboard asks for the shared secret one time for each browser. The secret is the file `~/.local/state/sdd/secret`.

To run the dashboard without a service, use `node dist/index.js --dashboard`. Do not do this on the port of an installed service.

### Step 3: Link the agents

```bash
scripts/dev-link.sh
```

The script links `harness/agents/*.md` into `~/.claude/agents/` and `harness/skills/*` into `~/.claude/skills/`. Start Claude Code sessions again after you run it.

### Step 4: Set up a project

```bash
node <checkout>/dist/index.js init /path/to/your/project
node <checkout>/dist/index.js doctor /path/to/your/project
```

`init` writes the project's `.mcp.json` and `agent-rules.md`, and registers the project with the controller. `doctor` does seven checks and prints the fix for the first check that fails. See [Bootstrapping a project](docs/SDD-HARNESS.md#bootstrapping-a-project) for the options.

### Step 5: Update

After you pull a new version, run `scripts/sdd-self-update.sh`. The script builds the new commit in a staging worktree, starts it one time as a test, then replaces `dist/` and starts the controller again. Do not run `npm run build` in the checkout while the service is installed.

## 📝 How to Use

There are two ways to work.

**With the harness.** Write the build order in `.spec-workflow/spec-decomposition/decomposition.md`. Launch the next spec from the Launch tile on the dashboard Home page. The controller writes the documents, implements the tasks, opens the pull request, merges it by rule, and runs the retrospective. Answer the waits on the dashboard when they open. See [docs/SDD-HARNESS.md](docs/SDD-HARNESS.md).

**By hand.** In a Claude Code session in the project, use the tools in conversation:

- **"Create a spec for user authentication"** — Creates complete spec workflow
- **"List my specs"** — Shows all specs and their status
- **"Execute task 1.2 in spec user-auth"** — Runs a specific task

[See more examples →](docs/PROMPTING-GUIDE.md)

## 🍎 macOS

The server, the dashboard and the controller run on macOS. These parts are different from Linux:

- **Service.** `scripts/sdd-service.sh install` writes `~/Library/LaunchAgents/com.sdd.controller.plist` and starts it with `launchctl`. The log is `~/.local/state/sdd/controller.log`.
- **GitHub credentials.** The launchd agent uses the credentials from `gh auth login`. The `service.env` token file is for systemd only.
- **Watchdog.** There is no watchdog on macOS. launchd starts the controller again if it stops, but nothing tells you about a crash loop.
- **Deploy button.** The Deploy action on the dashboard uses `systemd-run` and does not work on macOS. Run `scripts/sdd-self-update.sh` in a terminal.

The macOS support is new and has fewer hours of use than the Linux path.

## 🔧 MCP Client Setup

`init` writes this `.mcp.json` for you. To write it by hand:

```json
{
  "mcpServers": {
    "spec-workflow": {
      "command": "node",
      "args": ["<checkout>/dist/index.js", "/path/to/your/project"]
    }
  }
}
```

For Claude Code, the equivalent command is:

```bash
claude mcp add spec-workflow node <checkout>/dist/index.js /path/to/your/project
```

## 🔒 Security

Spec-Workflow MCP includes enterprise-grade security features suitable for corporate environments:

### ✅ Implemented Security Controls

| Feature | Description |
|---------|-------------|
| **Localhost Binding** | Binds to `127.0.0.1` by default, preventing network exposure |
| **Rate Limiting** | 120 requests/minute per client with automatic cleanup |
| **Audit Logging** | Structured JSON logs with timestamp, actor, action, and result |
| **Security Headers** | X-Content-Type-Options, X-Frame-Options, X-XSS-Protection, CSP, Referrer-Policy |
| **CORS Protection** | Restricted to localhost origins by default |

### ⚠️ Not Yet Implemented

| Feature | Workaround |
|---------|------------|
| **HTTPS/TLS** | Use a reverse proxy (nginx, Apache) with TLS certificates |
| **User Authentication** | Use a reverse proxy with Basic Auth or OAuth2 Proxy for SSO |

### For External/Network Access

If you need to expose the dashboard beyond localhost, we recommend:

1. **Keep dashboard on localhost** (`127.0.0.1`)
2. **Use nginx or Apache** as a reverse proxy with:
   - TLS/HTTPS termination
   - Basic authentication or OAuth2
3. **Configure firewall rules** to restrict access

```nginx
# Example nginx reverse proxy with auth
server {
    listen 443 ssl;
    server_name dashboard.example.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    auth_basic "Dashboard Access";
    auth_basic_user_file /etc/nginx/.htpasswd;

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

## 🌳 Git Worktrees

The server tracks two roots. The **workspace** is the checkout whose code is diffed, typechecked and handed to spawned review agents. The **workflow root** is where `.spec-workflow/` lives — specs, approvals and implementation logs — shared across a repository's worktrees. In a single checkout they are the same directory.

The workspace is **inferred from the directory the server was launched in** when that directory is a different checkout of the same repository as the path argument. That is what makes a stock committed `.mcp.json` correct in every worktree: the file is tracked in git and identical across worktrees, so its path argument can never name the current one.

```bash
git worktree add -b feature-branch ../myproject-feature
cd ../myproject-feature
node <checkout>/dist/index.js /home/user/myproject
# Workspace inferred from the working directory. Pass --no-workspace-inference to disable.
# workspacePath=/home/user/myproject-feature
# workflowRootPath=/home/user/myproject
```

Pass `--no-workspace-inference` when the launch directory is not the checkout you want reviewed; the workspace then comes from the path argument. A fresh worktree needs its own `npm install` before the `review-task` typecheck can run — the compiler is resolved from the workspace, so a worktree without `node_modules` reports `tsc-not-found`. In multi-worktree use, `SPEC_WORKFLOW_HOME` must be an **absolute** path.

[See Configuration Guide →](docs/CONFIGURATION.md#git-worktree-configuration)

## 🔒 Sandboxed Environments

For sandboxed environments (e.g., Codex CLI with `sandbox_mode=workspace-write`) where `$HOME` is read-only, use the `SPEC_WORKFLOW_HOME` environment variable to redirect global state files to a writable location:

```bash
SPEC_WORKFLOW_HOME=/workspace/.spec-workflow-mcp node <checkout>/dist/index.js /workspace
```

[See Configuration Guide →](docs/CONFIGURATION.md#environment-variables)

## ⚙️ Reviewer Configuration

The dashboard's adversarial-review and task-review subagents read their per-runner configuration from `.spec-workflow/adversarial-settings.json`. This section covers the **runner/model** keys; the same file also holds dashboard-managed keys (`requiredPhases`, `customPreamble`, `reviewMethodology`, `responseMethodology`) documented in [docs/CONFIGURATION.md](docs/CONFIGURATION.md#adversarial-review-settings). The runner config uses a **grouped per-runner shape** with a legacy top-level fallback:

```json
{
  "adversarial": { "model": "claude-opus-4-8" },
  "taskReview":  { "model": "claude-haiku-4-5" },
  "features":    { "typecheck": true },
  "model":       "claude-sonnet-5",
  "cli":         "claude",
  "cliArgs":     ["--print", "--output-format", "stream-json", "--verbose"]
}
```

- `adversarial.model` / `taskReview.model` — per-runner model overrides. The grouped shape extends naturally for future per-runner settings (e.g. `cliArgs`) without a config migration.
- `model` — legacy top-level fallback used when a runner's per-runner override is absent. Stays valid indefinitely; there is no deprecation timeline.
- `features.typecheck` — boolean kill switch for the `tsc --noEmit` pre-computation that `review-task action: prepare` runs against TypeScript projects. Defaults to enabled; set to `false` to disable.
- `cli` / `cliArgs` — global CLI command and arguments used to spawn both runners. Per-runner overrides are not implemented in v1.

**Precedence ladder** (per-runner): per-runner override (`adversarial.model` / `taskReview.model`) > legacy top-level `model` > undefined (no `--model` flag passed; CLI default applies).

**Empty-string clears the override**: setting `adversarial.model: ""` or `taskReview.model: ""` is treated as "explicitly cleared" — the runner falls back to the legacy `model`, or to undefined if legacy is absent. This is the documented way to disable a per-runner override without removing the key.

### Retry behavior

When a review is retried from the dashboard, the retry runner reuses **the model the initial run was invoked with**, looked up from the prior runner job. This keeps per-review telemetry and billing consistent across the initial and retry attempts. Per-retry model overrides are intentionally not supported.

**Server-restart fallback**: if the dashboard server restarts between an initial review and its retry, the prior runner job is gone (jobs live in an in-memory map that does not persist across restarts). The retry handler falls back to re-resolving the model from current settings, logging `[spec-workflow] retry: prior job not found in runner, re-resolving model from settings` once per process. This is documented degraded behavior; persisting jobs across restarts is out of scope for v1.

Only `model` is pinned across retry; `cli` and `cliArgs` always reflect current settings, so editing `cliArgs` between an initial run and its retry causes the retry to use the edited `cliArgs` while still using the initial run's `model`.

If you upgrade the CLI binary or `claude-cli` package between an initial run and its retry AND the model name from the initial run is no longer valid (deprecated, renamed), the retry will fail inside the spawned process with the CLI's "unknown model" error — recover by clearing the prior job (trigger a fresh initial run, or restart the dashboard server to clear the in-memory job map).

### Limitations

**Concurrent prepare against the same project is unsupported in v1.** Running two `review-task action: prepare` invocations against the same project simultaneously may corrupt the typecheck buildinfo cache. Recovery: `rm <workflowRoot>/.spec-workflow/.cache/tsc-*.tsbuildinfo`. The cache directory lives on the shared workflow root, but the build-info file is keyed per workspace, so separate worktrees do not contend for it.

**Two worktree servers started at the same moment can leave one missing from the dashboard.** The dashboard watches `activeProjects.json` by path while each registration renames a new file over it, so closely spaced registrations can deliver a single change event. The registry on disk is correct — only the dashboard's live view is short one. Recovery: restart the dashboard, which re-reads the registry on startup. See [Configuration Guide →](docs/CONFIGURATION.md#known-limitation-a-worktree-missing-from-the-dashboard)

## 📚 Documentation

- [Configuration Guide](docs/CONFIGURATION.md) - Command-line options, config files
- [User Guide](docs/USER-GUIDE.md) - Comprehensive usage examples
- [Workflow Process](docs/WORKFLOW.md) - Development workflow and best practices
- [Autonomous Usage](docs/AUTONOMOUS-USAGE.md) - Non-interactive / headless operation
- [SDD Harness](docs/SDD-HARNESS.md) - The controller: phase flow, waits, the merge rule, installing, agent-rules.md, roles and models
- [Interfaces Guide](docs/INTERFACES.md) - Dashboard and VSCode extension details
- [Prompting Guide](docs/PROMPTING-GUIDE.md) - Advanced prompting examples
- [Tools Reference](docs/TOOLS-REFERENCE.md) - Complete tools documentation
- [Development](docs/DEVELOPMENT.md) - Contributing and development setup
- [Troubleshooting](docs/TROUBLESHOOTING.md) - Common issues and solutions

## 📁 Project Structure

```
your-project/
  .spec-workflow/
    approvals/
    archive/
    spec-decomposition/
    specs/
    steering/
    templates/
    user-templates/
    config.example.toml
```

## 🛠️ Development

```bash
npm ci           # install dependencies
npm run build    # build the server and the dashboard
npm run dev      # run the server from source
npm test         # run the tests (no test calls a model or GitHub)
```

A session reads the MCP server and the agents at startup. After a change under `src/`, build and start the session again. After a change under `harness/agents/`, there is nothing to build: the controller reads the role file at each step.

[See development guide →](docs/DEVELOPMENT.md)

## 📦 Publishing to npm

Since 2026-10-10 the product is built for one operator who runs it from a checkout ([ADR 0001](docs/adr/0001-one-operator-several-projects.md)). The `Publish to npm` workflow (`.github/workflows/npm-publish.yml`) is kept but not used. It publishes the version in `package.json` when a tag `v<version>` points at the commit and CI is green.

## 📄 License

GPL-3.0

## Credit

Originally forked from [Pimzino/spec-workflow-mcp](https://github.com/Pimzino/spec-workflow-mcp) at version `2.2.6`. Upstream did not respond to feature PRs, so this fork carries the work forward independently. Released under the same GPL-3.0 license as upstream.
