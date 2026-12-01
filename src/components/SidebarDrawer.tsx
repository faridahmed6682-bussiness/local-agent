import React, { useState, useEffect } from 'react';
import {
  X,
  Plus,
  MessageSquare,
  Trash2,
  Copy,
  Settings,
  Key,
  Github,
  Flame,
  Wrench,
  ScrollText,
  Zap,
  Layout,
  ChevronRight,
  Database,
  Bot,
  Cloud
} from 'lucide-react';
import { getAllSessions, getSession, saveSession, deleteSession, duplicateSession, ChatSession } from '../lib/db';

interface SidebarDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  currentSessionId: string | null;
  onSelectSession: (id: string) => void;
  onNewChat: () => void;
  onOpenSettings: () => void;
  onOpenSecrets: () => void;
  onOpenGitHub: () => void;
  onOpenFirebase: () => void;
  onOpenTools: () => void;
  onOpenLogs: () => void;
  onTogglePreview: () => void;
  onOpenAgent?: () => void;
  activeKeysCount: number;
}

export const SidebarDrawer: React.FC<SidebarDrawerProps> = ({
  isOpen,
  onClose,
  currentSessionId,
  onSelectSession,
  onNewChat,
  onOpenSettings,
  onOpenSecrets,
  onOpenGitHub,
  onOpenFirebase,
  onOpenTools,
  onOpenLogs,
  onTogglePreview,
  onOpenAgent,
  activeKeysCount,
}) => {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  // Cloud conversations from the app (via Firestore) — merged with the
  // local IndexedDB list below. Empty when the handoff routes are not
  // mounted yet or cloud is not configured; the local list still works.
  const [cloudConvs, setCloudConvs] = useState<Array<{ id: string; title: string; updatedAtMs: number; source?: string }>>([]);
  const [continuingId, setContinuingId] = useState<string | null>(null);
  const [continueError, setContinueError] = useState<string | null>(null);

  const loadSessions = () => {
    getAllSessions()
      .then(res => { setSessions(res); })
      .catch(() => {});
  };

  const loadCloudConversations = () => {
    fetch('/api/handoff/conversations')
      .then(async (res) => {
        // 404 = routes not mounted yet; any other non-OK is the same
        // story for the drawer — local sessions still render.
        if (!res.ok) return;
        const d = await res.json().catch(() => ({}));
        if (Array.isArray(d.conversations)) setCloudConvs(d.conversations);
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (isOpen) {
      loadSessions();
      loadCloudConversations();
      setContinueError(null);
    }
  }, [isOpen, currentSessionId]);

  // Merged list, deduped by id: a conversation known both locally and in
  // the cloud is one row (opens locally); a cloud-only row shows a
  // Continue button. Newest first.
  const localIds = new Set(sessions.map((s) => s.id));
  const rows: Array<{
    id: string;
    title: string;
    updatedAt: number;
    source: 'local' | 'cloud' | 'both';
    localSession: ChatSession | null;
  }> = [
    ...sessions.map((s) => ({
      id: s.id,
      title: s.title || 'Untitled Project',
      updatedAt: s.updatedAt || s.createdAt || 0,
      source: (cloudConvs.some((c) => c.id === s.id) ? 'both' : 'local') as 'local' | 'both',
      localSession: s as ChatSession | null,
    })),
    ...cloudConvs
      .filter((c) => !localIds.has(c.id))
      .map((c) => ({
        id: c.id,
        title: c.title || 'Untitled Project',
        updatedAt: c.updatedAtMs || 0,
        source: 'cloud' as const,
        localSession: null,
      })),
  ].sort((a, b) => b.updatedAt - a.updatedAt);

  // Continue a cloud-only conversation on this site: the server copies it
  // into a local site session (data/chats/<session>.json), then the chat
  // is pulled down into IndexedDB so the app can open it like any local
  // session. If the pull-down fails, an empty local copy under the same
  // id is still saved — the server-side history stays, and the next turn
  // continues from it.
  const handleContinueCloud = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setContinuingId(id);
    setContinueError(null);
    try {
      const res = await fetch(`/api/handoff/${encodeURIComponent(id)}/continue`, { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.sessionId) throw new Error('continue failed');
      const sessionId: string = d.sessionId;
      let messages: any[] = [];
      let chatTitle: string | undefined;
      try {
        const chatRes = await fetch(`/api/chats/${encodeURIComponent(sessionId)}`);
        if (chatRes.ok) {
          const chat = await chatRes.json().catch(() => null);
          if (chat && Array.isArray(chat.messages)) {
            chatTitle = typeof chat.title === 'string' ? chat.title : undefined;
            messages = chat.messages.map((m: any) => ({
              role: m.role === 'user' ? 'user' : 'model',
              parts: [{ text: typeof m.text === 'string' ? m.text : '' }],
              ...(m.role === 'model' ? { isFinished: true } : {}),
            }));
          }
        }
      } catch {
        // Keep the empty local copy below.
      }
      await saveSession({
        id: sessionId,
        title: chatTitle || d.title || 'Untitled Project',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages,
        mode: 'general',
      });
      loadSessions();
      onSelectSession(sessionId);
      onClose();
    } catch {
      setContinueError('চালিয়ে যাওয়া যায়নি — আবার চেষ্টা করুন।');
    } finally {
      setContinuingId(null);
    }
  };

  const handleDeleteSession = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    // C-LOW-17: confirm before a destructive delete — one stray tap used
    // to wipe the whole session (chat + saved history) silently.
    const title = sessions.find((s) => s.id === id)?.title || 'Untitled Project';
    if (!window.confirm(`Delete "${title}"? Its chat history will be lost. This cannot be undone.`)) return;
    await deleteSession(id);
    loadSessions();
    if (currentSessionId === id) {
      onNewChat();
    }
  };

  // Clone / remix (Step 14): server copies projects/<id>/ + the stored
  // chat, then the IndexedDB session is duplicated under the new id. If
  // the server has nothing for this session yet (chat-only, no turn saved
  // server-side), fall back to a local-only duplicate.
  const handleCloneSession = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(id)}/clone`, { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (res.ok && d.sessionId) {
        const src = await getSession(id);
        if (src) await duplicateSession(src, d.sessionId, d.title);
        loadSessions();
        onSelectSession(d.sessionId);
        onClose();
        return;
      }
      const src = await getSession(id);
      if (src) {
        const copy = await duplicateSession(src, `session_${Date.now()}`);
        loadSessions();
        onSelectSession(copy.id);
        onClose();
      }
    } catch {
      const src = await getSession(id);
      if (src) {
        const copy = await duplicateSession(src, `session_${Date.now()}`);
        loadSessions();
        onSelectSession(copy.id);
        onClose();
      }
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex">
      {/* Backdrop */}
      <div 
        className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity"
        onClick={onClose}
      />

      {/* Drawer */}
      <div className="relative w-80 max-w-[85vw] bg-[#0b1329] border-r border-slate-800 flex flex-col h-full shadow-2xl z-10 animate-slide-right">
        {/* Top Header */}
        <div className="p-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-indigo-600 flex items-center justify-center shadow-lg shadow-indigo-600/30">
              <Zap className="w-4 h-4 text-white" />
            </div>
            <div>
              <h2 className="font-bold text-white text-sm leading-tight">Nexus AI</h2>
              <span className="text-[10px] text-slate-400 font-mono">Build Orchestrator</span>
            </div>
          </div>
          <button 
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* New Chat Button */}
        <div className="p-3">
          <button
            onClick={() => {
              onNewChat();
              onClose();
            }}
            className="w-full py-2.5 px-3.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-semibold text-xs flex items-center justify-center gap-2 transition-all shadow-lg shadow-indigo-600/20 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>New Chat Canvas</span>
          </button>
        </div>

        {/* Sessions List */}
        <div className="flex-1 overflow-y-auto px-3 py-2 space-y-1 text-xs">
          <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider px-2 py-1 flex items-center gap-1.5">
            <Database className="w-3 h-3" />
            <span>Recent Projects & Chats</span>
          </div>

          {continueError && (
            <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-[11px] leading-relaxed">
              {continueError}
            </div>
          )}

          {rows.length === 0 ? (
            <div className="p-4 text-center text-slate-500 text-[11px]">
              No past sessions saved. Start building!
            </div>
          ) : (
            rows.map((row) => {
              const isSelected = row.localSession !== null && row.id === currentSessionId;
              const isCloudOnly = row.source === 'cloud';
              return (
                <div
                  key={row.id}
                  onClick={() => {
                    if (isCloudOnly) return;
                    onSelectSession(row.id);
                    onClose();
                  }}
                  className={`group flex items-center justify-between p-2.5 rounded-xl transition-all ${
                    isCloudOnly
                      ? 'text-slate-300 hover:bg-slate-800/80 hover:text-white cursor-default'
                      : isSelected
                        ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/30 cursor-pointer'
                        : 'text-slate-300 hover:bg-slate-800/80 hover:text-white cursor-pointer'
                  }`}
                >
                  <div className="flex items-center gap-2.5 overflow-hidden">
                    {isCloudOnly ? (
                      <Cloud className="w-3.5 h-3.5 flex-shrink-0 text-sky-400" />
                    ) : (
                      <MessageSquare className="w-3.5 h-3.5 flex-shrink-0 text-slate-400 group-hover:text-indigo-400" />
                    )}
                    <span className="truncate text-xs font-medium">
                      {row.title}
                    </span>
                    {row.source === 'both' && (
                      <span className="flex-shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/30" title="অ্যাপেও আছে">
                        অ্যাপ
                      </span>
                    )}
                  </div>

                  {isCloudOnly ? (
                    <button
                      onClick={(e) => handleContinueCloud(e, row.id)}
                      disabled={continuingId === row.id}
                      className="flex-shrink-0 px-2 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-[11px] font-semibold transition-colors cursor-pointer"
                      title="অ্যাপের এই কথোপকথনটি এখানে চালিয়ে যান"
                    >
                      {continuingId === row.id ? 'খোলা হচ্ছে…' : 'চালিয়ে যান'}
                    </button>
                  ) : (
                    <div className={`flex items-center gap-0.5 transition-opacity ${
                      isSelected
                        ? 'opacity-100'
                        : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100'
                    }`}>
                      <button
                        onClick={(e) => handleCloneSession(e, row.id)}
                        className="p-1 text-slate-500 hover:text-indigo-400 rounded transition-opacity"
                        title="Clone / remix this project"
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => handleDeleteSession(e, row.id)}
                        className="p-1 text-slate-500 hover:text-rose-400 rounded transition-opacity"
                        title="Delete session"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Bottom Menu Items */}
        <div className="p-3 border-t border-slate-800 space-y-1 text-xs">
          {onOpenAgent && (
            <button
              onClick={() => { onClose(); onOpenAgent(); }}
              className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
            >
              <Bot className="w-4 h-4 text-indigo-400" />
              <span>অ্যাসিস্ট্যান্ট</span>
            </button>
          )}

          <button
            onClick={() => { onClose(); onOpenSecrets(); }}
            className="w-full flex items-center justify-between p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <div className="flex items-center gap-2.5">
              <Key className="w-4 h-4 text-sky-400" />
              <span>API Secrets & Keys</span>
            </div>
            {activeKeysCount > 0 && (
              <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-emerald-500/20 text-emerald-300 font-mono border border-emerald-500/30">
                {activeKeysCount}
              </span>
            )}
          </button>

          <button
            onClick={() => { onClose(); onOpenGitHub(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <Github className="w-4 h-4 text-slate-400" />
            <span>GitHub Sync</span>
          </button>

          <button
            onClick={() => { onClose(); onOpenFirebase(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <Flame className="w-4 h-4 text-amber-400" />
            <span>Firebase & Rules</span>
          </button>

          <button
            onClick={() => { onClose(); onOpenTools(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <Wrench className="w-4 h-4 text-indigo-400" />
            <span>System Tools</span>
          </button>

          <button
            onClick={() => { onClose(); onOpenLogs(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <ScrollText className="w-4 h-4 text-rose-400" />
            <span>System Logs</span>
          </button>

          <button
            onClick={() => { onClose(); onOpenSettings(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <Settings className="w-4 h-4 text-slate-400" />
            <span>Settings</span>
          </button>
        </div>
      </div>
    </div>
  );
};
