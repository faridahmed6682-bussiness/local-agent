// MCP server registry — the allow-list. Only the four servers below
// may ever be started; there is no path from a client request, a model
// argument, or a config value to a spawned command.
//
// Def ownership: each server def module in server/mcp/servers/<id>.ts
// owns its def in the canonical McpServerDef shape (server/mcp/types.ts,
// slice A). This registry does NOT rebuild defs by hand — it takes
// each module's def as-is and only wires the per-server
// resolveCredentials hook (github OAuth token, Supabase config), which
// the def modules cannot know about without importing the client.
// context7 and sequential-thinking are the real slice-D defs (not
// stubs — the slice-A stub text this header used to carry is gone).
import type { McpServerDef, McpServerId } from './types.ts';
import {
  GITHUB_MCP_DEF,
  resolveGitHubMcpToken,
  buildGitHubMcpEnv,
} from './servers/github.ts';
import {
  SUPABASE_MCP_DEF,
  resolveSupabaseConfigForTurn,
  buildSupabaseSpawnEnv,
  buildSupabaseSpawnArgs,
} from './servers/supabase.ts';
import { context7Def } from './servers/context7.ts';
import { sequentialThinkingDef } from './servers/sequential-thinking.ts';

/** Every MCP server id the agent knows. Order is the registration
 * order for tool listing. */
export const KNOWN_SERVER_IDS: readonly McpServerId[] = [
  'github',
  'supabase',
  'context7',
  'sequential-thinking',
];

/** GitHub: the canonical def from slice B, plus the per-user token
 * hook. The token comes from the user's own stored GitHub OAuth/PAT
 * token (same encrypted token the push path uses) — never from the
 * MCP config doc, never a static env PAT. No token for this pairing
 * = server stays down. */
export const githubDef: McpServerDef = {
  ...GITHUB_MCP_DEF,
  resolveCredentials: async ({ pairingId }) => {
    const resolved = await resolveGitHubMcpToken(pairingId ?? null).catch(() => null);
    if (!resolved) return null;
    return { env: buildGitHubMcpEnv(resolved.token), args: [] };
  },
};

/** Supabase: the canonical def from slice C, plus the per-user config
 * hook. The token (+ optional project ref) comes from the user's own
 * Supabase config (per-user doc, else env default); the
 * --project-ref / --read-only flags are appended at spawn time from
 * the resolved config, and the token travels in env only, never argv. */
export const supabaseDef: McpServerDef = {
  ...SUPABASE_MCP_DEF,
  resolveCredentials: async ({ uid }) => {
    const cfg = await resolveSupabaseConfigForTurn(uid).catch(() => null);
    if (!cfg || !cfg.enabled || !cfg.accessToken) return null;
    // buildSupabaseSpawnArgs returns [entry, ...flags] — the client
    // supplies the entry itself, so only the flags are kept.
    const fullArgs = buildSupabaseSpawnArgs(cfg);
    return { env: buildSupabaseSpawnEnv(cfg), args: fullArgs.slice(1) };
  },
};

const DEFS: Record<McpServerId, McpServerDef> = {
  github: githubDef,
  supabase: supabaseDef,
  context7: context7Def,
  'sequential-thinking': sequentialThinkingDef,
};

export function isKnownServerId(value: unknown): value is McpServerId {
  return typeof value === 'string' && (KNOWN_SERVER_IDS as readonly string[]).includes(value);
}

/** The allow-listed def for one server id, or null for an unknown id
 * (never throws — unknown ids are refused, not crashed on). */
export function getServerDef(serverId: string): McpServerDef | null {
  if (!isKnownServerId(serverId)) return null;
  return DEFS[serverId];
}

/** All allow-listed defs, in registration order. */
export function listServerDefs(): McpServerDef[] {
  return KNOWN_SERVER_IDS.map((id) => DEFS[id]);
}
