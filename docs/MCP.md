# MCP servers

MCP (Model Context Protocol) servers give the site agent extra tools:
GitHub and Supabase for live project work, Context7 for up-to-date
library docs, and Sequential Thinking for step-by-step reasoning.
Manage them in the **Keys tab → MCP Servers** section. The client core
that spawns the servers lives in `server/mcp/`; this page covers the
config surface and the safety defaults that ship with it.

## Servers

| Server | What it does | Credential (exact field names) |
|---|---|---|
| `github` | Read/write repos, issues, pull requests | None stored — uses the connected GitHub account (OAuth) |
| `supabase` | Query/manage the Supabase project (tables, SQL, auth) | `accessToken`, `projectRef` |
| `context7` | Up-to-date library documentation for the coder | None |
| `sequential-thinking` | Step-by-step reasoning for planning/debugging | None |

## How to enable

- **Dashboard (Keys tab → MCP Servers):** sign in with Google, flip a
  server's toggle on. Supabase needs its access token + project ref
  entered there (password field; the token is never shown back — only
  "set / not set"). GitHub shows the GitHub connection status with a
  **Connect GitHub** button that starts the existing OAuth flow; no
  token field is offered for GitHub.
- **Render env vars (server-side defaults, owner-only use):**
  `SUPABASE_ACCESS_TOKEN` + `SUPABASE_PROJECT_REF` count as configured
  Supabase credentials when nothing is stored, and
  `MCP_<SERVER>_ENABLED` (`MCP_GITHUB_ENABLED`, `MCP_SUPABASE_ENABLED`,
  `MCP_CONTEXT7_ENABLED`, `MCP_SEQUENTIAL_THINKING_ENABLED`, `1`/`0`)
  overrides the default on/off state. Unset, Context7 and Sequential
  Thinking default on; GitHub and Supabase default off (Supabase
  defaults on when `SUPABASE_ACCESS_TOKEN` is set).

Config is stored per user in Firestore at
`nexus_users/{uid}/mcp/{serverId}` (`{ enabled, credentials?,
allowedRepos?, writeEnabled? }`).

## Write defaults — default-deny, explicit opt-in

Both write-capable servers ship **write-disabled until the owner
explicitly allows writes**. Reads always work (when the server is
enabled); writes do not, until configured:

- **GitHub — repo allow-list.** Write tools
  (`create_issue`, `push_files`, `merge_pull_request`, …) run only
  against a repo in the allow-list, and the call is refused at call
  time otherwise. The list is the per-user config (`allowedRepos` on
  the `mcp/github` doc, edited in Keys → MCP Servers) plus the server
  env `GITHUB_MCP_ALLOWED_REPOS` (comma-separated `owner/repo`).
  **With no list at all, every GitHub write is refused.** Reads are
  unaffected. `create_repository` is always refused — it names no
  existing repo, so it can never be allow-listed; create repos
  outside the agent.
- **Supabase — read-only by default.** The server spawns with
  `--read-only` unless writes are explicitly enabled: per-user
  `writeEnabled` on the `mcp/supabase` doc (Keys → MCP Servers) or
  server env `SUPABASE_MCP_ALLOW_WRITES=1`. In read-only mode the
  upstream server hides most of its write tools from `tools/list`
  and refuses write calls itself — but `execute_sql` and
  `run_notebook` remain listed (the live read-only listing includes
  both), so the site's call-time gate is what actually blocks them:
  the site refuses Supabase write calls (`execute_sql`,
  `apply_migration`, …) at call time before they reach the server.

## Owner scoping + failure isolation

Only the owner (the two admin Google accounts) can see or change the
owner-only servers (GitHub, Supabase) or write any MCP setting: the
server resolves the acting user from the verified Google identity for
the request's pairing cookie — never from anything the client sends —
and a signed-out caller gets 401, a signed-in non-owner gets 403 on
writes and sees only the read-only servers' enabled state on reads.
A turn with no pairing cookie gets **no MCP tools at all** — the
legacy (null-pairing) identity slot is never consulted for MCP, so a
signed-out visitor cannot inherit the last signed-in identity and
its tokens.

No credential value is ever returned by `GET /api/mcp/config` (only
`credentialsSet: true/false`) or rendered in the UI, credentials are
stored AES-256-GCM encrypted with the key-pool encryption key, and a
server that fails to start or has no credentials is skipped so the
rest of the agent keeps working. That isolation is the design goal
and is covered by tests (a dead server lists zero tools, stays down
with a reason, and the turn continues with the servers that work) —
it is not a guarantee that no MCP failure can ever affect a turn:
a server that hangs until its 30 s timeout still costs the turn
that time, and a config-read failure fails closed for owner-only
servers (disabled) while read-only servers fall back to their env
default (see `isMcpServerEnabledForUser` in `server/mcp/config.ts`
for the deliberate split and the tradeoff).

Other limits, all in `server/mcp/`:

- **Per-caller budget:** at most 100 MCP tool calls per
  (pairing, server) per 10 minutes; over budget is an honest error.
  Tool-call arguments over 64 KB of JSON are refused.
- **Audit log:** every MCP tool call logs one line
  (`[mcp-audit] pairing=<first 8 chars> server=<id> tool=<name>
  ok=<bool>`) — never args or values, and only the first 8 chars
  of the pairing id, because a full pairing id is
  bearer-equivalent.
- **Idle eviction:** a (user, server) child process with no use for
  10 minutes is closed on the next MCP entry point (lazy sweep, no
  keep-alive timer).
- **Shared crypto root (M4):** MCP credentials use the same
  key-pool encryption key as the agent key pools — one leaked env
  value decrypts pool keys + MCP creds + GitHub tokens. That is
  the current design (documented, not fixed): the key lives only
  in server env, never in code, logs, or the repo.

## GitHub server: archived dependency (H4)

`@modelcontextprotocol/server-github@2025.4.8` is **archived and
unmaintained** — the lockfile records it verbatim
(`"deprecated": "Archived and unmaintained; no security guarantees.
See https://github.com/modelcontextprotocol/servers-archived"`) and
it bundles a nested `@modelcontextprotocol/sdk@1.0.1` alongside the
top-level `1.32.2`. The GitHub-maintained replacement is
`github/github-mcp-server`, available as the hosted remote
(`https://api.githubcopilot.com/mcp/`, Streamable HTTP, PAT auth)
or the Docker image `ghcr.io/github/github-mcp-server`.

**Decision: keep the archived package for now, deliberately.**
Neither replacement fits this site today: the Docker image cannot
run on Render (no Docker runtime in the web service), and the
hosted remote needs Streamable-HTTP + PAT/OAuth plumbing the
site does not have (the client is stdio-only by design, and the
remote's OAuth flow works only for hosts with a registered GitHub
App). Replacing it is a separate, larger change (new transport,
new auth flow, new token storage) — not a drop-in version bump.
The risk is contained by the controls already in place: the
version is pinned, the server is owner-only behind the pairing
gate, every write is allow-listed (default-deny), the token is the
owner's own OAuth token with `repo` scope, the spawn is fixed
`node <entry>` from node_modules (never npx), child stderr is
discarded, and a dead server is isolated from the turn. Revisit
when a stdio binary of the official server is shippable or the
hosted remote is wired — until then, do not "upgrade" to the
official server without that work.

Tech debt: the "no shippable stdio binary" premise above is weaker
than it reads — a Go stdio binary of the official server exists
today (`go build` in upstream `cmd/github-mcp-server`; release
binaries exist), so the revisit trigger is satisfiable in principle.
The remaining work is vendoring/shipping that binary, not a
transport change — but it is still a separate change, not a bump.

## Known limitation: Sequential Thinking on Node 22

`@modelcontextprotocol/server-sequential-thinking` declares
`engines: node >= 24`, but `render.yaml` pins `NODE_VERSION`
`"22"` (the build's TypeScript 6 alias setup is version-sensitive,
and the pin was not bumped for this). Node does not enforce
`engines` at runtime, and the server lists tools fine on Node 24
locally — but on Render's Node 22 it runs on an unsupported
version, so a spawn/list failure there is possible. That is
exactly what the failure-isolation path is for (the server stays
down, the turn proceeds); if Sequential Thinking is wanted in
production, bump `NODE_VERSION` to 24 and verify the build first.
