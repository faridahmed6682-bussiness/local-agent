import React, { useState } from 'react';
import { Monitor, Smartphone, RotateCw, ExternalLink, Copy, Check } from 'lucide-react';

interface PreviewPanelProps {
  sessionId: string;
  previewNonce: number;
  previewUrl?: string;
  onReload: () => void;
}

export const PreviewPanel: React.FC<PreviewPanelProps> = ({
  sessionId,
  previewNonce,
  previewUrl,
  onReload,
}) => {
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [copied, setCopied] = useState(false);

  const baseTarget = previewUrl && previewUrl.startsWith('/projects/')
    ? previewUrl
    : `/projects/${encodeURIComponent(sessionId)}/index.html`;
  const iframeSrc = `${baseTarget}${baseTarget.includes('?') ? '&' : '?'}t=${String(previewNonce)}`;

  const handleCopy = () => {
    const absoluteUrl = `${window.location.origin}${baseTarget}`;
    void navigator.clipboard.writeText(absoluteUrl).then(() => {
      setCopied(true);
      window.setTimeout(() => { setCopied(false); }, 1800);
    }).catch(() => undefined);
  };

  return (
    <div className="flex flex-col h-full bg-[#070b13]">
      <div className="h-11 px-3 border-b border-slate-800/90 bg-[#0d1320] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 bg-[#090d16] rounded-lg p-0.5 border border-slate-800">
          <button
            type="button"
            onClick={() => { setViewport('desktop'); }}
            aria-label="Desktop preview width"
            title="Desktop preview"
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              viewport === 'desktop'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Monitor className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Desktop</span>
          </button>
          <button
            type="button"
            onClick={() => { setViewport('mobile'); }}
            aria-label="Mobile preview width"
            title="Mobile 375px preview"
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              viewport === 'mobile'
                ? 'bg-indigo-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Smartphone className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Mobile</span>
          </button>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onReload}
            aria-label="Reload preview"
            title="Reload preview"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleCopy}
            aria-label="Copy preview URL"
            title="Copy preview URL"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
          <a
            href={baseTarget}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open preview in new tab"
            title="Open in new tab"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-2 sm:p-4 flex bg-[#070b13]">
        {viewport === 'desktop' ? (
          <iframe
            key={iframeSrc}
            src={iframeSrc}
            title="Live Website Preview"
            className="w-full h-full min-h-[420px] rounded-xl border border-slate-800 bg-white shadow-xl"
          />
        ) : (
          <div className="w-[375px] max-w-full m-auto h-[700px] max-h-full rounded-2xl border-2 border-slate-700 bg-white shadow-2xl overflow-hidden shrink-0">
            <iframe
              key={iframeSrc}
              src={iframeSrc}
              title="Mobile Live Website Preview"
              className="w-full h-full border-0 bg-white"
            />
          </div>
        )}
      </div>
    </div>
  );
};
