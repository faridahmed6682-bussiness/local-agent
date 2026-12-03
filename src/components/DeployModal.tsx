import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Rocket,
  X,
  Download,
  GitBranch,
  Flame,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
  Loader2,
} from 'lucide-react';
import { apiFetch } from '../lib/serverAuth.ts';
import { useModalKeyboard } from '../lib/useModalKeyboard.ts';
import { isRecord, type DeployJobStatus } from '../lib/types.ts';

interface DeployModalProps {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  onPreviewRefresh?: () => void;
  fallbackFocusSelector?: string | string[];
}

export const DeployModal: React.FC<DeployModalProps> = ({
  open,
  onClose,
  sessionId,
  onPreviewRefresh,
  fallbackFocusSelector,
}) => {
  const [githubConnected, setGithubConnected] = useState(false);
  const [githubUser, setGithubUser] = useState<string | null>(null);
  const [patInput, setPatInput] = useState('');
  const [repoName, setRepoName] = useState('');
  const [branch, setBranch] = useState('main');
  const [isPrivate, setIsPrivate] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [job, setJob] = useState<DeployJobStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const [fbConnected, setFbConnected] = useState(false);
  const [fbProjectId, setFbProjectId] = useState<string | null>(null);
  const [fbWiring, setFbWiring] = useState(false);
  const [fbMsg, setFbMsg] = useState<string | null>(null);

  const pollTimerRef = useRef<number | null>(null);
  const dialogRef = useModalKeyboard(open, onClose, { fallbackFocusSelector });

  const stopPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => { stopPoll(); }, [stopPoll]);

  const refreshStatus = useCallback(async () => {
    try {
      const [ghRes, fbRes] = await Promise.all([
        apiFetch('/api/github/connection'),
        apiFetch('/api/firebase/status'),
      ]);
      if (ghRes.ok) {
        const gh: unknown = await ghRes.json().catch(() => null);
        if (isRecord(gh)) {
          setGithubConnected(gh.connected === true || gh.configured === true);
          setGithubUser(typeof gh.login === 'string' ? gh.login : typeof gh.user === 'string' ? gh.user : null);
        }
      }
      if (fbRes.ok) {
        const fb: unknown = await fbRes.json().catch(() => null);
        if (isRecord(fb)) {
          setFbConnected(fb.configured === true);
          setFbProjectId(typeof fb.projectId === 'string' ? fb.projectId : null);
        }
      }
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    if (open) {
      setError(null);
      setFbMsg(null);
      void refreshStatus();
    } else {
      stopPoll();
    }
  }, [open, refreshStatus, stopPoll]);

  const handleDownloadZip = async () => {
    setDownloading(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/projects/${encodeURIComponent(sessionId)}/download`);
      if (!res.ok) {
        const d: unknown = await res.json().catch(() => null);
        throw new Error(isRecord(d) && typeof d.error === 'string' ? d.error : 'Project ZIP not ready yet — build a site first.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `project-${sessionId}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloading(false);
    }
  };

  const handleConnectPat = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!patInput.trim()) return;
    setError(null);
    try {
      const res = await apiFetch('/api/github/connect-pat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: patInput.trim() }),
      });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(isRecord(data) && typeof data.error === 'string' ? data.error : 'Invalid token.');
      }
      setPatInput('');
      await refreshStatus();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'GitHub connect failed.');
    }
  };

  const handleDisconnectGitHub = async () => {
    setError(null);
    try {
      await apiFetch('/api/github/disconnect', { method: 'POST' });
      setGithubConnected(false);
      setGithubUser(null);
    } catch {
      /* ignore */
    }
  };

  const startPoll = useCallback((jobId: string) => {
    stopPoll();
    pollTimerRef.current = window.setInterval(() => {
      void (async () => {
        try {
          const r = await apiFetch(`/api/deploy/${encodeURIComponent(jobId)}`);
          if (!r.ok) {
            if (r.status === 404) {
              setJob(null);
              setDeploying(false);
              stopPoll();
            }
            return;
          }
          const d: unknown = await r.json().catch(() => null);
          if (!isRecord(d) || typeof d.stage !== 'string') return;
          const updated: DeployJobStatus = {
            id: typeof d.id === 'string' ? d.id : jobId,
            stage: d.stage,
            repoUrl: typeof d.repoUrl === 'string' ? d.repoUrl : undefined,
            deployUrl: typeof d.deployUrl === 'string' ? d.deployUrl : undefined,
            error: typeof d.error === 'string' ? d.error : undefined,
          };
          setJob(updated);
          if (d.stage === 'live' || d.stage === 'error' || d.stage === 'setup-needed') {
            setDeploying(false);
            stopPoll();
          }
        } catch {
          /* ignore transient poll error */
        }
      })();
    }, 2000);
  }, [stopPoll]);

  const handleDeploy = async () => {
    if (!repoName.trim() || deploying) return;
    setDeploying(true);
    setError(null);
    setJob(null);
    const deployWakingMessage = 'The server is waking up — please try again in a few seconds.';
    try {
      const res = await apiFetch('/api/deploy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          repo: repoName.trim(),
          branch: branch.trim() || 'main',
          isPrivate,
        }),
      });
      const contentType = res.headers.get('content-type') || '';
      const data: unknown = contentType.includes('application/json')
        ? await res.json().catch(() => null)
        : null;
      if (!res.ok) {
        const msg = isRecord(data) && typeof data.error === 'string' ? data.error : deployWakingMessage;
        throw new Error(msg);
      }
      if (!isRecord(data) || typeof data.jobId !== 'string') {
        throw new Error(deployWakingMessage);
      }
      setJob({ id: data.jobId, stage: typeof data.stage === 'string' ? data.stage : 'starting' });
      startPoll(data.jobId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Deploy failed.');
      setDeploying(false);
    }
  };

  const handleAddFirebase = async () => {
    setFbWiring(true);
    setFbMsg(null);
    setError(null);
    try {
      const res = await apiFetch('/api/firebase/add-to-project', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(isRecord(data) && typeof data.error === 'string' ? data.error : 'Failed to wire Firebase.');
      }
      setFbMsg(isRecord(data) && typeof data.message === 'string' ? data.message : 'Firebase wired into project.');
      onPreviewRefresh?.();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Firebase setup failed.');
    } finally {
      setFbWiring(false);
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="deploy-modal-title"
        tabIndex={-1}
        onClick={(e) => { e.stopPropagation(); }}
        className="w-full max-w-lg my-auto max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-800 bg-[#0d1320] p-5 sm:p-6 shadow-2xl space-y-5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
              <Rocket className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 id="deploy-modal-title" className="text-base font-semibold text-slate-100 truncate">
                Export &amp; Deploy Project
              </h2>
              <p className="text-xs text-slate-400 truncate font-mono">{sessionId}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close deploy dialog"
            data-modal-autofocus
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {error && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-300">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        <div className="rounded-xl border border-slate-800 bg-[#090d16] p-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs font-semibold text-slate-100">Download Built Site (ZIP)</div>
            <div className="text-[11px] text-slate-400">Export standalone HTML, assets, manifest &amp; service worker</div>
          </div>
          <button
            type="button"
            disabled={downloading}
            onClick={() => { void handleDownloadZip(); }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-2 text-xs font-medium text-slate-100 transition-colors shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{downloading ? 'Zipping...' : 'Download ZIP'}</span>
          </button>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#090d16] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <GitBranch className="w-4 h-4 text-slate-200" />
              <span className="text-xs font-semibold text-slate-100">GitHub &amp; Render Auto-Deploy</span>
            </div>
            {githubConnected && (
              <div className="flex items-center gap-2 text-[11px]">
                <span className="text-emerald-400">@{githubUser || 'connected'}</span>
                <button
                  type="button"
                  onClick={() => { void handleDisconnectGitHub(); }}
                  className="text-slate-400 hover:text-rose-300 underline"
                >
                  Disconnect
                </button>
              </div>
            )}
          </div>

          {!githubConnected ? (
            <form onSubmit={(e) => { void handleConnectPat(e); }} className="flex gap-2">
              <input
                type="password"
                value={patInput}
                onChange={(e) => { setPatInput(e.target.value); }}
                placeholder="GitHub Personal Access Token (repo scope)..."
                className="flex-1 min-w-0 rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-2 text-xs font-mono text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={!patInput.trim()}
                className="rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-3.5 py-2 text-xs font-medium text-white shrink-0"
              >
                Connect
              </button>
            </form>
          ) : (
            <div className="space-y-2.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input
                  type="text"
                  value={repoName}
                  onChange={(e) => { setRepoName(e.target.value); }}
                  placeholder="Repository name (e.g. my-site)"
                  className="rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                />
                <input
                  type="text"
                  value={branch}
                  onChange={(e) => { setBranch(e.target.value); }}
                  placeholder="Branch (main)"
                  className="rounded-lg border border-slate-700 bg-[#0d1320] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div className="flex items-center justify-between">
                <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isPrivate}
                    onChange={(e) => { setIsPrivate(e.target.checked); }}
                    className="rounded border-slate-700 bg-slate-900"
                  />
                  <span>Private repository</span>
                </label>
                <button
                  type="button"
                  disabled={!repoName.trim() || deploying}
                  onClick={() => { void handleDeploy(); }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3.5 py-2 text-xs font-medium text-white"
                >
                  {deploying ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Rocket className="w-3.5 h-3.5" />}
                  <span>{deploying ? 'Deploying...' : 'Push & Deploy'}</span>
                </button>
              </div>
            </div>
          )}

          {job && (
            <div className="rounded-lg border border-slate-800 bg-[#0d1320] p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Stage</span>
                <span className="font-mono text-slate-100">{job.stage}</span>
              </div>
              {job.repoUrl && (
                <a
                  href={job.repoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-indigo-400 hover:text-indigo-300"
                >
                  <span>Repository</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
              {job.deployUrl && (
                <a
                  href={job.deployUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ml-3 inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300"
                >
                  <span>Live URL</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
              {job.error && <p className="text-rose-300">{job.error}</p>}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#090d16] p-4 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Flame className="w-4 h-4 text-amber-400" />
              <span className="text-xs font-semibold text-slate-100">Firebase Project Integration</span>
            </div>
            <span className="text-[11px] font-mono text-slate-400">
              {fbConnected ? fbProjectId || 'Connected' : 'Not configured'}
            </span>
          </div>
          {fbConnected && (
            <button
              type="button"
              disabled={fbWiring}
              onClick={() => { void handleAddFirebase(); }}
              className="w-full rounded-lg border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 px-3 py-2 text-xs font-medium text-amber-300 transition-colors"
            >
              {fbWiring ? 'Wiring SDK...' : 'Add Firebase Auth & Firestore to Project'}
            </button>
          )}
          {fbMsg && (
            <div className="flex items-center gap-1.5 text-xs text-emerald-300">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>{fbMsg}</span>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};
