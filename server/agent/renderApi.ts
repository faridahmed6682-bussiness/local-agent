// Render REST API client — fully-auto deploy per repo (Feature A).
//
// The Render API does NOT expose deploy hook URLs (dashboard-only), so
// Feature A never stores a hook URL: it stores the Render serviceId per
// repo (see deployService.ts) and triggers deploys with
// POST /v1/services/{serviceId}/deploys. Creating a service starts its
// first deploy automatically (the create response carries deployId).
//
// All calls: Authorization: Bearer <key>, Accept: application/json,
// 30 s timeout. Errors surface the HTTP status + first 200 chars of the
// body — never a fake success. The Render API key is never logged.
//
// `fetchFn` is injectable so tests can stub Render without touching the
// network (see server/agent/__tests__/test-render-auto-deploy.ts); it
// defaults to the global fetch, evaluated at call time.

const RENDER_API_BASE = 'https://api.render.com/v1';
const TIMEOUT_MS = 30_000;

export type RenderFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RenderService {
  id: string;
  url?: string;
}

export interface RenderCreateResult {
  service: RenderService;
  deployId?: string;
}

export interface RenderTriggerResult {
  deployId?: string;
}

/** Narrow an `unknown` JSON value to a string-keyed record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Read a string field off an `unknown` JSON value; `undefined` otherwise. */
function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const v = value[key];
  return typeof v === 'string' ? v : undefined;
}

/** Auth + accept headers, plus any plain-object headers the caller passed
 * (Content-Type for POSTs). Headers/array forms are ignored — no caller
 * uses them. */
function renderHeaders(apiKey: string, extra: HeadersInit | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
  };
  if (extra && typeof extra === 'object' && !Array.isArray(extra) && !(extra instanceof Headers)) {
    for (const [k, v] of Object.entries(extra)) headers[k] = v;
  }
  return headers;
}

async function renderRequest(
  apiKey: string,
  path: string,
  init: RequestInit,
  fetchFn: RenderFetch,
): Promise<unknown> {
  const res = await fetchFn(`${RENDER_API_BASE}${path}`, {
    ...init,
    headers: renderHeaders(apiKey, init.headers),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Render API ${path} failed (HTTP ${String(res.status)}): ${text.slice(0, 200)}`);
  }
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

/**
 * Workspace (owner) id for the API key: GET /v1/owners, first user owner.
 * Falls back to RENDER_OWNER_ID env var — callers that already know the
 * owner id can set it and skip this call.
 */
export async function getOwnerId(apiKey: string, fetchFn: RenderFetch = globalThis.fetch): Promise<string> {
  const envOwner = (process.env.RENDER_OWNER_ID || '').trim();
  if (envOwner) return envOwner;
  const body = await renderRequest(apiKey, '/owners', { method: 'GET' }, fetchFn);
  // Real shape (Render OpenAPI / Pulumi SDK): GET /v1/owners returns a
  // TOP-LEVEL ARRAY of { owner: { id, type, ... }, cursor } — there is no
  // `owners` property and no flat item. The old code parsed body.owners,
  // so it always threw and no first deploy could ever be created without
  // RENDER_OWNER_ID set. (A record with an `items` array is accepted too,
  // defensively — some SDKs surface the list that way.)
  const items: unknown[] = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.items)
      ? (body.items as unknown[])
      : [];
  const owners = items
    .map((item) => (isRecord(item) ? item.owner : undefined))
    .filter((o): o is Record<string, unknown> => isRecord(o));
  const userOwner = owners.find((o) => stringField(o, 'type') === 'user');
  const id = userOwner ? stringField(userOwner, 'id') : undefined;
  if (id) return id;
  // No user workspace found: fail loudly instead of silently deploying
  // into whichever team workspace happens to be listed first.
  throw new Error('Render API /owners returned no user workspace — set RENDER_OWNER_ID to the workspace id.');
}

/**
 * Create a static site for a repo. Response contains the service (id +
 * serviceDetails.url) and deployId — creating the service starts its
 * first deploy automatically. `autoDeployTrigger: "off"` so the GitHub
 * push does not ALSO trigger a deploy; deploys are triggered explicitly
 * per Deploy click via triggerServiceDeploy.
 */
export async function createStaticSite(
  apiKey: string,
  opts: { name: string; repoUrl: string; branch: string },
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<RenderCreateResult> {
  const ownerId = await getOwnerId(apiKey, fetchFn);
  const body = await renderRequest(
    apiKey,
    '/services',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'static_site',
        name: opts.name,
        ownerId,
        repo: opts.repoUrl,
        branch: opts.branch,
        autoDeployTrigger: 'off',
        serviceDetails: {
          buildCommand: "echo 'static site - nothing to build'",
          publishPath: '.',
        },
      }),
    },
    fetchFn,
  );
  const service = isRecord(body) ? body.service : undefined;
  const serviceId = stringField(service, 'id');
  if (!serviceId) {
    throw new Error('Render API create service returned no service id.');
  }
  const details = isRecord(service) ? service.serviceDetails : undefined;
  const deploy = isRecord(body) ? body.deploy : undefined;
  return {
    service: { id: serviceId, url: stringField(details, 'url') },
    deployId: stringField(deploy, 'id') || stringField(body, 'deployId') || undefined,
  };
}

/**
 * Trigger a deploy for an existing service. commitId is the pushed commit
 * SHA — omit it when the push did not return one. Returns the new
 * deploy id when the API provides one.
 */
export async function triggerServiceDeploy(
  apiKey: string,
  serviceId: string,
  commitId?: string,
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<RenderTriggerResult> {
  const body = await renderRequest(
    apiKey,
    `/services/${encodeURIComponent(serviceId)}/deploys`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(commitId ? { commitId } : {}),
    },
    fetchFn,
  );
  const deploy = isRecord(body) ? body.deploy : undefined;
  return { deployId: stringField(deploy, 'id') || stringField(body, 'id') || undefined };
}

/**
 * R2-H10: verify a stored Render service still exists before reusing it.
 * A service deleted on the Render dashboard (or on another account) used
 * to be re-triggered forever — every deploy failed at the trigger call
 * with no recovery. Three states, because a transient API failure must
 * NOT be treated as "service gone" (that would delete a good record and
 * create a duplicate service):
 *   'exists'  — GET 200 (service + url when the API returns one),
 *   'missing' — GET 404 (service is gone; drop the record, re-create),
 *   'unknown' — any other failure (caller reuses the stored service and
 *               lets the trigger call fail loudly if it is really gone).
 */
export async function checkRenderService(
  apiKey: string,
  serviceId: string,
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<{ state: 'exists' | 'missing' | 'unknown'; service?: RenderService; name?: string }> {
  let res: Response;
  try {
    res = await fetchFn(`${RENDER_API_BASE}/services/${encodeURIComponent(serviceId)}`, {
      headers: renderHeaders(apiKey, undefined),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { state: 'unknown' };
  }
  if (res.status === 404) return { state: 'missing' };
  if (!res.ok) return { state: 'unknown' };
  let body: unknown = {};
  try { body = await res.json(); } catch { /* ignore */ }
  const service = isRecord(body) ? body.service : undefined;
  const details = isRecord(service) ? service.serviceDetails : undefined;
  return {
    state: 'exists',
    service: { id: stringField(service, 'id') || serviceId, url: stringField(details, 'url') },
    name: stringField(service, 'name'),
  };
}

/**
 * R2-H11: list Render services (GET /v1/services) so a deploy can
 * re-attach to a service created by an earlier deploy whose record was
 * lost (create-before-store orphan, data/ wiped on a redeploy). The list
 * response is an array of { service: {...} } records (some SDKs surface
 * the service object directly — both shapes are accepted). Only the
 * fields the caller needs are kept.
 */
export async function listRenderServices(
  apiKey: string,
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<Array<{ id: string; name?: string; type?: string; url?: string }>> {
  const body = await renderRequest(apiKey, '/services?limit=100', { method: 'GET' }, fetchFn);
  const items: unknown[] = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.items)
      ? (body.items as unknown[])
      : [];
  const out: Array<{ id: string; name?: string; type?: string; url?: string }> = [];
  for (const item of items) {
    const service = isRecord(item) && isRecord(item.service) ? item.service : isRecord(item) ? item : undefined;
    if (!service) continue;
    const id = stringField(service, 'id');
    if (!id) continue;
    const details = isRecord(service.serviceDetails) ? service.serviceDetails : undefined;
    out.push({
      id,
      name: stringField(service, 'name'),
      type: stringField(service, 'type'),
      url: stringField(details, 'url'),
    });
  }
  return out;
}

/** R2-H11: the stored-service record is gone — find the service the
 * earlier deploy created by its name instead of creating a duplicate.
 * Matches a static_site with the exact name; anything else (list failure,
 * no match) returns null and the caller creates a fresh service. */
export async function findRenderServiceByName(
  apiKey: string,
  name: string,
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<{ id: string; url?: string } | null> {
  let services: Array<{ id: string; name?: string; type?: string; url?: string }>;
  try {
    services = await listRenderServices(apiKey, fetchFn);
  } catch {
    return null;
  }
  const match = services.find((s) => s.name === name && (s.type === undefined || s.type === 'static_site'));
  return match ? { id: match.id, url: match.url } : null;
}
