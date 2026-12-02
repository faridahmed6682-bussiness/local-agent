# Fully-auto deploy + multi-user GitHub — design

> STATUS (2026-12-02, M97): HISTORICAL DESIGN RECORD. Features A + B are
> merged and live; this doc describes the design they were built from, not
> a living runbook. The runnable test suite is the single command
> `npm test` (scripts/run-all-tests.mts — every `test-*.ts` + `*-proof.mts`,
> per-file pass/fail, non-zero exit on failure). Do not follow the Rules
> below as a workflow — they predate the suite command.

User order 2026-12-01 21:58 ("দুটোই করো"): after one connect, one click + a repo
name does everything incl. repo creation; repo can differ per chat/project;
someone else can also connect and use the same system. Branch
`feat/auto-deploy-multiuser` off main `3240434`. Two slices, merged by the
coordinator (me). Slices work on SEPARATE branches/worktrees and must NOT
merge to main themselves.

## Verified facts (do not re-derive)

- Render REST API **does NOT expose the deploy hook URL** (Render community
  forum: GET /v1/services returns id/name/type but no deployHookUrl;
  dashboard-only). So Feature A does NOT store a hook URL — it stores the
  Render **serviceId per repo** and triggers deploys with the documented
  `POST /v1/services/{serviceId}/deploys` (`{ commitId }`, 201/202).
- `POST /v1/services` body for a static site (verified: api-docs.render.com
  + keithweaver.ca tutorial): `{ type: "static_site", name, ownerId,
  repo: "https://github.com/owner/repo", branch: "main",
  autoDeployTrigger: "off", serviceDetails: { buildCommand: "echo 'static
  site - nothing to build'", publishPath: "." } }`. Response contains
  `{ service: { id, serviceDetails: { url } }, deployId }` — creating the
  service **starts its first deploy automatically**. `autoDeployTrigger:
  "off"` so the GitHub push does not ALSO trigger a deploy (we trigger
  explicitly per Deploy click).
- `ownerId` = workspace ID: `GET /v1/owners` (pick the first user owner),
  fallback `RENDER_OWNER_ID` env var, else a clear error naming the step.
- Polling already exists (`pollRenderDeploy`, `fetchRenderServiceUrl` in
  deployService.ts) — reuse, do not rewrite.
- Server auth: ONE shared `SERVER_AUTH_TOKEN`; pairing sets the HttpOnly
  `nexus_auth` cookie whose value IS the server token — every paired
  browser is indistinguishable today. Firebase UID is a single
  `AGENT_FIRESTORE_UID`. GitHub token lives at
  `nexus_users/{uid}/server/githubToken` (Firestore) or
  `data/github-token.enc.json` (file) or `GITHUB_TOKEN` env.
- The user's stored token was already wiped by the 21:24 redeploy; he must
  reconnect once after `3240434` regardless of this work.

## Feature A — fully-auto deploy per repo (slice branch `feat/auto-deploy-render-api`)

New module `server/agent/renderApi.ts` (injectable fetch for tests):
`getOwnerId(apiKey)`, `createStaticSite(apiKey, { name, repoUrl, branch })`,
`triggerServiceDeploy(apiKey, serviceId, commitId?)`, reuse existing
`pollRenderDeploy`/`fetchRenderServiceUrl` from deployService.ts (export them
if needed). All Render calls: `Authorization: Bearer <key>`,
`Accept: application/json`, 30 s timeout, errors surfaced with the HTTP
status + first 200 chars of body — never a fake success.

Per-repo record (Firestore when configured, else `data/deploy-services.json`):
collection `deployServices` under `nexus_users/{uid}`, doc key
`sanitize(owner) + "__" + sanitize(repo) + "__" + sanitize(branch)`:
`{ serviceId, repo: "owner/repo", branch, serviceUrl?, createdAtMs,
updatedAtMs, schemaVersion: 1 }`. No hook URL is stored (see above — the
API cannot return one). The hook URL is NOT sensitive here; the serviceId
is logged, never the API key.

`startDeploy` step 3 (after the push, replacing the hook-only path):
1. If `RENDER_API_KEY` is set: look up the per-repo record. If none,
   create the static site via API, store the record, poll the deployId
   from the create response. If a record exists, trigger
   `POST /v1/services/{id}/deploys` with the pushed commit SHA as
   `commitId` (omit it when the push did not return a SHA), then poll.
   A failed create/trigger is a job `error` with the Render error text.
2. If no API key: CURRENT behaviour unchanged — env `RENDER_DEPLOY_HOOK_URL`
   if set (legacy single-repo path), else `setup-needed` with the existing
   steps.
3. `deployStatus(opts)` becomes repo-aware (see shared signature below):
   `deployHookConfigured` is true when a per-repo record exists for the
   requested repo OR the env hook is set. `GET /api/deploy/status?repo=...`
   passes it; `DeployButton.tsx` passes its current repo value (inputs
   themselves unchanged).

Tests (`server/agent/__tests__/test-render-auto-deploy.ts`, Render fetch
stubbed): create path (service created, record stored, first deployId
polled to live); second deploy for the same repo reuses the stored
serviceId and calls trigger-deploy with the pushed commit SHA (no second
create); a different repo creates a second service; missing API key +
no env hook falls back to `setup-needed`; API create failure surfaces as
job `error` (no fake live).

## Feature B — multi-user GitHub connections (slice branch `feat/multiuser-github`)

Identity scheme (minimal, chosen by coordinator): a **per-pairing id**.
- `POST /api/auth/pair` mints `crypto.randomBytes(16).toString('hex')`
  and sets it as the `nexus_pair_id` cookie (HttpOnly, SameSite=Strict,
  1 year, path `/`) alongside the auth cookie. It is minted ONLY at pair
  time — never lazily. Existing paired browsers have no pairing cookie
  and keep the legacy path (see below).
- `resolvePairingId(req)` in `server/auth.ts`: the cookie value when
  present and matching `/^[0-9a-f]{32}$/`, else `null`.
- Token functions take an optional `pairingId: string | null`
  (`null` = the default/legacy user, exact current behaviour):
  `getGitHubToken(pairingId?)`, `getGitHubConnection(pairingId?)`,
  `storeGitHubToken(token, source, pairingId?)`,
  `deleteStoredGitHubToken(pairingId?)`,
  `readStoredGitHubToken(pairingId?)`, `resolveGitHubToken(provided?,
  pairingId?)`.
- Storage: pairing `P` → Firestore
  `nexus_users/{uid}/githubTokens/{P}` (new collection, same doc shape as
  the legacy `server/githubToken` doc) or local file
  `data/github-token-{P}.enc.json`. Pairing `null` → the legacy doc/file
  (unchanged). Same encryption-key order (derived from SERVER_AUTH_TOKEN
  first) — a token encrypted under the legacy path decrypts under a
  pairing path because the key does not depend on the pairing.
- Every GitHub route threads the pairing id from the request:
  `/api/github/connection`, `/api/github/disconnect`,
  `/api/github/connect-pat`, `/api/github/oauth/callback` (reads the
  pairing cookie from the callback request — same browser that started
  the flow), `/api/deploy/status`, `POST /api/deploy` →
  `startDeploy({ ..., pairingId })` → push uses that pairing's token.
  The OAuth flow itself (authorize URL, state, exchange) is unchanged.
- Client: NO changes. `GitHubConnectButton` already reads
  `/api/github/connection`, which is now pairing-aware, so each browser
  sees its own connection.
- Consequence to document in README §9: the owner's current phone
  browser (paired before this change, no pairing cookie) keeps using the
  legacy/default token. Any browser paired AFTER this change gets its own
  slot and must Connect GitHub once in that browser. Bearer-only API
  clients (the app) use the legacy/default token.
- HARD privacy rule (tested like the per-chat-memory isolation rule):
  user A's token is NEVER used for user B's deploy.

Tests (`server/agent/__tests__/test-github-multiuser.ts`, Firestore via
the existing `setCloudHandleForTests` fake, Octokit via stubbed fetch):
store token for pairing A and a different token for pairing B; assert
`getGitHubToken(A)` returns A's login only, `getGitHubToken(B)` returns
B's only, `getGitHubToken(null)` returns the legacy token only, and
`resolveGitHubToken(undefined, B)` never returns A's token; disconnect
for A deletes only A's doc; an isolation test asserting B's deploy path
never sees A's token text.

## Shared signatures (both slices code against these; the merge reconciles)

```ts
deployStatus(opts?: { repo?: string; pairingId?: string | null }): Promise<{
  githubConnected: boolean; deployHookConfigured: boolean;
  renderApiConfigured: boolean; serviceUrlConfigured: boolean;
}>;
startDeploy(opts: { sessionId?: string; repo: string; branch?: string;
  isPrivate?: boolean; commitMessage?: string; pairingId?: string | null;
}): Promise<DeployJob>;
```

## Rules for both slices

> HISTORICAL (M97, 2026-12-02): the suite run below used to have no
> runnable definition — each worker ran an ad-hoc subset, which is how a
> stale proof (C6) and untested modules (H43/H44) survived a "run the
> full suite" workflow. The suite is now the single command `npm test`
> (scripts/run-all-tests.mts); run that and report its count.

- `npm install` first in the slice worktree (stale node_modules fabricates
  tsc errors). `npx tsc --noEmit` exit 0; `npm run build` clean; staged
  files grep for literal `<redacted>` = 0. Run the full suite with
  `npm test`, report the count. Commit early and often (daemon restarts kill uncommitted work).
- Never log or return a token value, the Render API key, or a hook URL.
  Never put a secret in a test fixture that could be real.
- Push the slice branch to origin when done; do NOT merge to main (the
  coordinator merges). Push auth: GitHub App installation token via the
  Railway worker (`~/workspace/nexus-browser-server-key.txt`, never print
  it) — same route as the 2026-12-01 merges.
- Do NOT change: the OAuth authorize/exchange flow, the Deploy dialog's
  repo/branch inputs, the deploy hook logic beyond Feature A, or the
  per-chat-memory system.
