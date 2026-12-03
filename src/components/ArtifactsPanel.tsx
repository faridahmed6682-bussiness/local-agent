import React, { useCallback, useEffect, useState } from 'react';
import {
  FileCode2,
  FolderOpen,
  Copy,
  Check,
  Pencil,
  Save,
  X,
  Download,
  History,
  RotateCcw,
  RefreshCw,
} from 'lucide-react';
import { apiFetch } from '../lib/serverAuth.ts';
import { isRecord, type ProjectFilesResponse, type VersionSnapshot } from '../lib/types.ts';

interface ArtifactsPanelProps {
  sessionId: string;
  refreshSignal: number;
  onPreviewRefresh: () => void;
}

export const ArtifactsPanel: React.FC<ArtifactsPanelProps> = ({
  sessionId,
  refreshSignal,
  onPreviewRefresh,
}) => {
  const [subTab, setSubTab] = useState<'files' | 'versions'>('files');
  const [project, setProject] = useState<ProjectFilesResponse | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState('');
  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [versions, setVersions] = useState<VersionSnapshot[]>([]);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadFilesAndVersions = useCallback(async () => {
    setLoading(true);
    try {
      const [filesRes, versionsRes] = await Promise.all([
        apiFetch(`/api/projects/${encodeURIComponent(sessionId)}/files`),
        apiFetch(`/api/projects/${encodeURIComponent(sessionId)}/versions`),
      ]);
      if (filesRes.ok) {
        const fd: unknown = await filesRes.json().catch(() => null);
        if (isRecord(fd)) {
          const filesObj: Record<string, string> = {};
          if (isRecord(fd.files)) {
            for (const [k, v] of Object.entries(fd.files)) {
              if (typeof v === 'string') filesObj[k] = v;
            }
          }
          const paths = Array.isArray(fd.filePaths)
            ? fd.filePaths.filter((p): p is string => typeof p === 'string')
            : [];
          const parsed: ProjectFilesResponse = {
            exists: fd.exists === true,
            isReactProject: fd.isReactProject === true,
            template: typeof fd.template === 'string' ? fd.template : 'static',
            entry: typeof fd.entry === 'string' ? fd.entry : undefined,
            dependencies: {},
            files: filesObj,
            filePaths: paths,
            truncated: fd.truncated === true,
          };
          setProject(parsed);
          if (paths.length > 0) {
            const preferred = paths.find((p) => p.endsWith('/index.html')) ?? paths[0];
            setSelectedPath((prev) => (prev && paths.includes(prev) ? prev : preferred));
          } else {
            setSelectedPath(null);
          }
        }
      }
      if (versionsRes.ok) {
        const vd: unknown = await versionsRes.json().catch(() => null);
        if (isRecord(vd) && Array.isArray(vd.versions)) {
          const vList: VersionSnapshot[] = [];
          for (const item of vd.versions) {
            if (!isRecord(item) || typeof item.id !== 'string') continue;
            vList.push({
              id: item.id,
              createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
              prompt: typeof item.prompt === 'string' ? item.prompt : undefined,
              fileCount: typeof item.fileCount === 'number' ? item.fileCount : undefined,
            });
          }
          setVersions(vList);
        }
      }
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void loadFilesAndVersions();
  }, [loadFilesAndVersions, refreshSignal]);

  useEffect(() => {
    if (!selectedPath) {
      setFileContent('');
      setEditing(false);
      return;
    }
    const prefix = `projects/${sessionId}`;
    const key = selectedPath.startsWith(prefix) ? selectedPath.slice(prefix.length) : `/${selectedPath}`;
    const inline = project?.files[key];
    if (typeof inline === 'string') {
      setFileContent(inline);
      setDraftContent(inline);
      setEditing(false);
      setSaveMsg(null);
      return;
    }
    void (async () => {
      const res = await apiFetch('/api/tools/file-read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: selectedPath }),
      });
      const d: unknown = await res.json().catch(() => null);
      if (res.ok && isRecord(d) && typeof d.content === 'string') {
        setFileContent(d.content);
        setDraftContent(d.content);
        setEditing(false);
        setSaveMsg(null);
      }
    })();
  }, [selectedPath, project, sessionId]);

  const handleSave = async () => {
    if (!selectedPath || saving) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const res = await apiFetch('/api/tools/file-write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: selectedPath,
          content: draftContent,
          sessionId,
        }),
      });
      const d: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = isRecord(d) && typeof d.error === 'string' ? d.error : 'Save failed';
        setSaveMsg(msg);
        return;
      }
      setFileContent(draftContent);
      setEditing(false);
      setSaveMsg('Saved — preview refreshed');
      onPreviewRefresh();
      await loadFilesAndVersions();
    } catch (err: unknown) {
      setSaveMsg(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = () => {
    void navigator.clipboard.writeText(fileContent).then(() => {
      setCopied(true);
      window.setTimeout(() => { setCopied(false); }, 1800);
    }).catch(() => undefined);
  };

  const handleDownloadZip = async () => {
    const res = await apiFetch(`/api/projects/${encodeURIComponent(sessionId)}/download`);
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `project-${sessionId}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleRestore = async (versionId: string) => {
    setRestoringId(versionId);
    try {
      const res = await apiFetch(
        `/api/projects/${encodeURIComponent(sessionId)}/versions/${encodeURIComponent(versionId)}/restore`,
        { method: 'POST' },
      );
      if (res.ok) {
        onPreviewRefresh();
        await loadFilesAndVersions();
        setSubTab('files');
      }
    } finally {
      setRestoringId(null);
    }
  };

  const displayPaths = project?.filePaths ?? [];
  const fileBasename = selectedPath ? selectedPath.split('/').pop() || selectedPath : '';

  return (
    <div className="flex flex-col h-full bg-[#090d16] overflow-hidden">
      <div className="h-11 px-3 border-b border-slate-800 bg-[#0d1320] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 min-w-0">
          <button
            type="button"
            onClick={() => { setSubTab('files'); }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              subTab === 'files'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>Files ({displayPaths.length})</span>
          </button>
          <button
            type="button"
            onClick={() => { setSubTab('versions'); }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              subTab === 'versions'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>Versions ({versions.length})</span>
          </button>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => { void loadFilesAndVersions(); }}
            aria-label="Refresh artifacts"
            title="Refresh files"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {displayPaths.length > 0 && (
            <button
              type="button"
              onClick={() => { void handleDownloadZip(); }}
              aria-label="Download All (ZIP)"
              title="Download All (ZIP)"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 hover:bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">ZIP</span>
            </button>
          )}
        </div>
      </div>

      {subTab === 'files' ? (
        displayPaths.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
            <FileCode2 className="w-8 h-8 text-slate-600 mb-3" />
            <p className="text-sm font-medium text-slate-300">No generated files yet</p>
            <p className="text-xs text-slate-500 mt-1 max-w-xs">
              Ask Nexus AI to build a website or app and your project files will appear here.
            </p>
          </div>
        ) : (
          <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-hidden">
            <div className="md:w-56 border-b md:border-b-0 md:border-r border-slate-800 bg-[#070b13] overflow-x-auto md:overflow-y-auto shrink-0 flex md:flex-col gap-1 p-2">
              {displayPaths.map((p) => {
                const shortLabel = p.replace(`projects/${sessionId}/`, '');
                const active = p === selectedPath;
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => { setSelectedPath(p); }}
                    title={shortLabel}
                    className={`text-left rounded-lg px-2.5 py-1.5 text-xs font-mono truncate transition-colors shrink-0 md:shrink ${
                      active
                        ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/40'
                        : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
                    }`}
                  >
                    {shortLabel}
                  </button>
                );
              })}
            </div>

            <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
              <div className="h-10 px-3 border-b border-slate-800 flex items-center justify-between gap-2 bg-[#0d1320]/60 shrink-0">
                <span className="text-xs font-mono text-slate-300 truncate min-w-0" title={selectedPath || ''}>
                  {fileBasename}
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  {saveMsg && (
                    <span className="text-[11px] text-emerald-400 truncate max-w-[140px]">
                      {saveMsg}
                    </span>
                  )}
                  {editing ? (
                    <>
                      <button
                        type="button"
                        onClick={() => { setEditing(false); setDraftContent(fileContent); }}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                      >
                        <X className="w-3 h-3" />
                        <span>Cancel</span>
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => { void handleSave(); }}
                        className="inline-flex items-center gap-1 rounded-md bg-indigo-600 hover:bg-indigo-500 px-2.5 py-1 text-[11px] font-medium text-white"
                      >
                        <Save className="w-3 h-3" />
                        <span>{saving ? 'Saving...' : 'Save'}</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => { setEditing(true); }}
                        title="Edit file"
                        aria-label="Edit file"
                        className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/70 hover:bg-slate-800 px-2 py-1 text-[11px] text-slate-200"
                      >
                        <Pencil className="w-3 h-3" />
                        <span>Edit</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleCopy}
                        aria-label="Copy file contents"
                        title="Copy file contents"
                        className="p-1.5 rounded-md border border-slate-700 bg-slate-800/70 hover:bg-slate-800 text-slate-300"
                      >
                        {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {editing ? (
                <textarea
                  value={draftContent}
                  onChange={(e) => { setDraftContent(e.target.value); }}
                  spellCheck={false}
                  className="flex-1 w-full bg-[#070b13] p-3 text-xs font-mono text-slate-200 focus:outline-none resize-none"
                />
              ) : (
                <pre className="flex-1 overflow-auto p-3 text-xs font-mono leading-relaxed text-slate-300 whitespace-pre-wrap break-words select-text">
                  <code>{fileContent}</code>
                </pre>
              )}
            </div>
          </div>
        )
      ) : (
        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {versions.length === 0 ? (
            <div className="text-center py-12">
              <History className="w-8 h-8 text-slate-600 mx-auto mb-2" />
              <p className="text-xs text-slate-400">
                Automatic version snapshots appear here after each successful build turn.
              </p>
            </div>
          ) : (
            versions.map((v) => (
              <div
                key={v.id}
                className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-[#0d1320] px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium text-slate-200 truncate">
                    {v.prompt || 'Project snapshot'}
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                    {new Date(v.createdAt).toLocaleString()}
                    {typeof v.fileCount === 'number' ? ` • ${String(v.fileCount)} files` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={restoringId === v.id}
                  onClick={() => { void handleRestore(v.id); }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/10 hover:bg-indigo-500/20 px-2.5 py-1.5 text-[11px] font-medium text-indigo-300 shrink-0"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>{restoringId === v.id ? 'Restoring...' : 'Restore'}</span>
                </button>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
