import React, { useEffect, useState } from 'react';
import { CheckCircle, AlertCircle, Loader2, ToggleLeft, ToggleRight, Github, Database, BookOpen, Brain } from 'lucide-react';

// MCP servers section for the Keys tab (SecretsModal). One row per
// server from GET /api/mcp/config: name, one-line description,
// enabled toggle, status badge, and credential fields only where the
// server needs them.
//
// SECURITY: the API never returns a credential value — only
// `credentialsSet` booleans — and this UI never renders a stored
// token back. Credential inputs are entry-only: after a successful
// save the token field is cleared. GitHub has NO token field here:
// it uses the existing GitHub OAuth connection (status from
// /api/github/connection, connect via /api/github/oauth/start).
// Signed out, the section shows the sign-in note — the API 401s
// without a Google identity.

interface McpServerStatus {
  id: string;
  name: string;
  description: string;
  ownerOnly: boolean;
  enabled: boolean;
  credentialsSet: boolean;
  needsCredentials: boolean;
  /** GitHub only: repos write tools may touch (empty = none allowed). */
  allowedRepos?: string[];
  /** Supabase only: true = writes allowed (spawned WITHOUT --read-only). */
  writeEnabled?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined;
    out.push(entry);
  }
  return out;
}

function asMcpServer(value: unknown): McpServerStatus | null {
  if (!isRecord(value)) return null;
  const id = asString(value.id);
  const name = asString(value.name);
  const description = asString(value.description);
  const ownerOnly = asBoolean(value.ownerOnly);
  const enabled = asBoolean(value.enabled);
  const credentialsSet = asBoolean(value.credentialsSet);
  const needsCredentials = asBoolean(value.needsCredentials);
  if (!id || !name || !description || ownerOnly === undefined || enabled === undefined
    || credentialsSet === undefined || needsCredentials === undefined) return null;
  return {
    id,
    name,
    description,
    ownerOnly,
    enabled,
    credentialsSet,
    needsCredentials,
    ...(id === 'github' ? { allowedRepos: asStringArray(value.allowedRepos) ?? [] } : {}),
    ...(id === 'supabase' ? { writeEnabled: asBoolean(value.writeEnabled) ?? false } : {}),
  };
}

async function parseJsonSafe(res: Response): Promise<unknown> {
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) return null;
  try {
    return (await res.json()) as unknown;
  } catch { return null; }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

function serverIcon(id: string): React.ReactNode {
  if (id === 'github') return <Github className="w-4 h-4 text-slate-300" />;
  if (id === 'supabase') return <Database className="w-4 h-4 text-emerald-400" />;
  if (id === 'context7') return <BookOpen className="w-4 h-4 text-sky-400" />;
  return <Brain className="w-4 h-4 text-violet-400" />;
}

export const McpConfigSection: React.FC<{ signedIn: boolean }> = ({ signedIn }) => {
  const [servers, setServers] = useState<McpServerStatus[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [githubLogin, setGithubLogin] = useState<string | null>(null);
  const [githubConnected, setGithubConnected] = useState<boolean | null>(null);
  const [oauthConfigured, setOauthConfigured] = useState(false);
  // Supabase credential drafts — entry-only, never filled from the server.
  const [supabaseToken, setSupabaseToken] = useState('');
  const [supabaseProjectRef, setSupabaseProjectRef] = useState('');
  // H3 write controls — drafts, saved through the same POST route.
  const [githubReposDraft, setGithubReposDraft] = useState<string | null>(null);
  const [supabaseWriteDraft, setSupabaseWriteDraft] = useState<boolean | null>(null);

  const loadConfig = async () => {
    if (!signedIn) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/mcp/config');
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        setError(isRecord(data) && typeof data.error === 'string'
          ? data.error
          : 'MCP settings could not be loaded.');
        setServers(null);
        return;
      }
      if (isRecord(data) && Array.isArray(data.servers)) {
        setServers(data.servers.map(asMcpServer).filter((s): s is McpServerStatus => s !== null));
      } else {
        setServers([]);
      }
    } catch (err: unknown) {
      setError(errorMessage(err));
      setServers(null);
    } finally {
      setLoading(false);
    }
  };

  const loadGithub = async () => {
    try {
      const res = await fetch('/api/github/connection');
      const data: unknown = await res.json();
      if (isRecord(data) && data.connected === true) {
        setGithubConnected(true);
        setGithubLogin(asString(data.login) ?? null);
      } else {
        setGithubConnected(false);
        setGithubLogin(null);
      }
    } catch {
      setGithubConnected(null);
    }
    try {
      const res = await fetch('/api/github/oauth/config');
      const data: unknown = await res.json();
      setOauthConfigured(isRecord(data) && data.configured === true);
    } catch {
      setOauthConfigured(false);
    }
  };

  useEffect(() => {
    if (signedIn) {
      void loadConfig();
      void loadGithub();
    } else {
      setServers(null);
    }
    // Load once per modal open / sign-in change, like the rest of the tab.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn]);

  const postConfig = async (serverId: string, payload: Record<string, unknown>): Promise<McpServerStatus | null> => {
    setSavingId(serverId);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch('/api/mcp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId, ...payload }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        setError(isRecord(data) && typeof data.error === 'string'
          ? data.error
          : 'Could not save MCP settings.');
        return null;
      }
      const saved = isRecord(data) ? asMcpServer(data.server) : null;
      if (saved) {
        setServers((prev) => (prev ?? []).map((s) => (s.id === saved.id ? saved : s)));
      }
      return saved;
    } catch (err: unknown) {
      setError(errorMessage(err));
      return null;
    } finally {
      setSavingId(null);
    }
  };

  const handleToggle = async (server: McpServerStatus) => {
    const saved = await postConfig(server.id, { enabled: !server.enabled });
    if (saved) setNotice(`${saved.name} ${saved.enabled ? 'enabled' : 'disabled'}.`);
  };

  const handleSaveSupabase = async () => {
    const credentials: Record<string, string> = {};
    if (supabaseToken.trim()) credentials.accessToken = supabaseToken.trim();
    if (supabaseProjectRef.trim()) credentials.projectRef = supabaseProjectRef.trim();
    if (Object.keys(credentials).length === 0) {
      setError('Enter an access token and/or project ref first.');
      return;
    }
    const saved = await postConfig('supabase', { credentials });
    if (saved) {
      // Entry-only: the token is never shown back — clear it on save.
      setSupabaseToken('');
      setSupabaseProjectRef('');
      setNotice('Supabase credentials saved (stored encrypted).');
    }
  };

  const handleSaveGithubRepos = async (server: McpServerStatus) => {
    const raw = githubReposDraft ?? (server.allowedRepos ?? []).join(', ');
    const allowedRepos = raw.split(',').map((s) => s.trim()).filter(Boolean);
    const saved = await postConfig('github', { allowedRepos });
    if (saved) {
      setGithubReposDraft(null);
      setNotice(allowedRepos.length > 0
        ? `GitHub writes allowed for ${allowedRepos.length} repo(s).`
        : 'GitHub writes disabled — no repos allowed.');
    }
  };

  const handleToggleSupabaseWrites = async (server: McpServerStatus) => {
    const next = !(supabaseWriteDraft ?? server.writeEnabled ?? false);
    const saved = await postConfig('supabase', { writeEnabled: next });
    if (saved) {
      setSupabaseWriteDraft(null);
      setNotice(next
        ? 'Supabase writes enabled — the server will restart without --read-only.'
        : 'Supabase is read-only again.');
    }
  };

  const statusBadge = (server: McpServerStatus): { label: string; cls: string } => {
    if (!server.enabled) return { label: 'Disabled', cls: 'bg-slate-800 text-slate-400 border-slate-700/70' };
    if (server.needsCredentials) return { label: 'Needs credentials', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' };
    if (server.ownerOnly) return { label: 'Configured', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' };
    return { label: 'Enabled', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' };
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-bold text-slate-300 text-[11px] uppercase tracking-wider">
          MCP Servers — extra tools for the agent
        </h4>
        <span className="text-[10px] text-slate-500">tokens are stored encrypted, never shown back</span>
      </div>

      {!signedIn ? (
        <div className="p-4 bg-slate-900/40 border border-dashed border-slate-800 rounded-xl text-center text-slate-500 text-xs">
          Sign in with Google above to manage MCP servers. Context7 and Sequential Thinking need no sign-in and are on by default.
        </div>
      ) : loading && servers === null ? (
        <div className="p-4 bg-slate-900/40 border border-slate-800 rounded-xl text-center text-slate-500 text-xs flex items-center justify-center gap-2">
          <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading MCP servers…
        </div>
      ) : (
        <div className="space-y-2">
          {(servers ?? []).map((server) => {
            const badge = statusBadge(server);
            return (
              <div key={server.id} className="p-3 bg-slate-900 rounded-xl space-y-2 border border-slate-800">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {serverIcon(server.id)}
                    <div className="min-w-0">
                      <div className="font-bold text-slate-200 text-xs flex flex-wrap items-center gap-1.5">
                        <span>{server.name}</span>
                        {server.ownerOnly && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-indigo-500/15 text-indigo-300 border border-indigo-500/25">owner only</span>
                        )}
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-mono border ${badge.cls}`}>{badge.label}</span>
                      </div>
                      <div className="text-[11px] text-slate-500 leading-relaxed">{server.description}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleToggle(server)}
                    disabled={savingId === server.id}
                    className="p-1.5 text-slate-400 hover:text-white cursor-pointer shrink-0 disabled:opacity-50"
                    title={server.enabled ? 'Disable' : 'Enable'}
                    aria-label={server.enabled ? `Disable ${server.name}` : `Enable ${server.name}`}
                  >
                    {savingId === server.id
                      ? <Loader2 className="w-5 h-5 animate-spin" />
                      : server.enabled
                        ? <ToggleRight className="w-5 h-5 text-emerald-400" />
                        : <ToggleLeft className="w-5 h-5 text-slate-600" />}
                  </button>
                </div>

                {/* GitHub: connection status + OAuth connect — no token field. */}
                {server.id === 'github' && (
                  <div className="space-y-2 pl-7">
                    <div className="flex flex-wrap items-center gap-2">
                      {githubConnected === true ? (
                        <span className="text-[11px] text-emerald-300 flex items-center gap-1.5">
                          <CheckCircle className="w-3.5 h-3.5" />
                          Connected as {githubLogin ? `@${githubLogin}` : 'GitHub'}
                        </span>
                      ) : githubConnected === false ? (
                        <>
                          <span className="text-[11px] text-slate-400">Not connected — the agent uses your GitHub account.</span>
                          <button
                            type="button"
                            onClick={() => { window.location.href = '/api/github/oauth/start'; }}
                            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg font-semibold cursor-pointer"
                          >
                            Connect GitHub
                          </button>
                          {!oauthConfigured && (
                            <span className="text-[10px] text-amber-300/90">
                              First connect needs a free GitHub OAuth App (Settings → GitHub) — then this button works.
                            </span>
                          )}
                        </>
                      ) : null}
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 mb-1 block">
                        Repos the agent may write to (comma-separated owner/repo — empty = no writes allowed)
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={githubReposDraft ?? (server.allowedRepos ?? []).join(', ')}
                          onChange={(e) => { setGithubReposDraft(e.target.value); }}
                          placeholder="e.g. me/my-site, me/other-repo"
                          autoComplete="off"
                          className="flex-1 min-w-0 bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                        />
                        <button
                          type="button"
                          onClick={() => void handleSaveGithubRepos(server)}
                          disabled={savingId === 'github'}
                          className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg font-semibold cursor-pointer shrink-0"
                        >
                          {savingId === 'github' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Save repos'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Supabase: credential fields (entry-only). */}
                {server.id === 'supabase' && (
                  <div className="space-y-2 pl-7">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] text-slate-400 mb-1 block">
                          Access token {server.credentialsSet && <span className="text-emerald-400">(set — enter a new one to replace it)</span>}
                        </label>
                        <input
                          type="password"
                          value={supabaseToken}
                          onChange={(e) => { setSupabaseToken(e.target.value); }}
                          placeholder="sbp_…"
                          autoComplete="off"
                          className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] text-slate-400 mb-1 block">Project ref</label>
                        <input
                          type="text"
                          value={supabaseProjectRef}
                          onChange={(e) => { setSupabaseProjectRef(e.target.value); }}
                          placeholder="e.g. abcdefghijklmno"
                          autoComplete="off"
                          className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                    </div>
                    <div className="flex items-center justify-end">
                      <button
                        type="button"
                        onClick={() => void handleSaveSupabase()}
                        disabled={savingId === 'supabase' || (!supabaseToken.trim() && !supabaseProjectRef.trim())}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg font-semibold cursor-pointer"
                      >
                        {savingId === 'supabase' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Save Supabase credentials'}
                      </button>
                    </div>
                    <label className="flex items-start gap-2 text-[11px] text-slate-400 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={supabaseWriteDraft ?? server.writeEnabled ?? false}
                        onChange={() => void handleToggleSupabaseWrites(server)}
                        disabled={savingId === 'supabase'}
                        className="mt-0.5 accent-indigo-500"
                      />
                      <span>
                        Allow writes (SQL, migrations, branches). Off = read-only:
                        the server hides its write tools and refuses write calls.
                      </span>
                    </label>
                  </div>
                )}
              </div>
            );
          })}
          {(servers ?? []).length === 0 && !loading && (
            <div className="p-4 bg-slate-900/40 border border-dashed border-slate-800 rounded-xl text-center text-slate-500 text-xs">
              No MCP servers to show.
            </div>
          )}
        </div>
      )}

      {notice && (
        <div className="p-2 rounded-lg border text-[11px] flex items-center gap-1.5 bg-emerald-500/10 border-emerald-500/30 text-emerald-300">
          <CheckCircle className="w-3.5 h-3.5 flex-shrink-0" />
          <span>{notice}</span>
        </div>
      )}
      {error && (
        <div className="p-2 rounded-lg border text-[11px] flex items-center gap-1.5 bg-rose-500/10 border-rose-500/30 text-rose-300">
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}
    </div>
  );
};
