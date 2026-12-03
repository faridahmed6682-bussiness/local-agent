import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface SystemInstructionOptions {
  sessionId?: string;
  developerPersona?: string;
  customSystemInstruction?: string;
  projectRoot?: string;
  availableSkills?: string[];
  outputFormat?: string;
  memoryText?: string;
  perChatMemoryText?: string;
  lessonsText?: string;
  browserWork?: boolean | { site: string; url: string; task: string };
  isFirstBuildOfSession?: boolean;
  multiAgent?: boolean;
  memory?: string;
  lessons?: string;
  conversational?: boolean;
  personaPrompt?: string;
  preferredBuildStack?: string;
  matchedSkills?: string;
  repoMode?: boolean;
  isRepoSession?: boolean;
}

export interface DeployHtmlResult {
  success: boolean;
  url: string;
  path: string;
  html: string;
  filesWritten?: string[];
  error?: string;
}

export const PWA_ICON_FILES = [
  'icon.svg',
  'pwa-192x192.png',
  'pwa-512x512.png',
  'pwa-maskable-512x512.png',
  'apple-touch-icon.png',
  'favicon.ico',
] as const;

const SITEMAP_DENYLIST = new Set([
  'admin.html',
  'editor.html',
  'cart.html',
  'checkout.html',
  'order-success.html',
  'booking.html',
  'booking-success.html',
  'search.html',
]);

const ROBOTS_DISALLOW_PAGES = [
  'cart.html',
  'checkout.html',
  'order-success.html',
  'admin.html',
  'editor.html',
  'booking.html',
  'booking-success.html',
  'search.html',
];

function sanitizeSessionId(sessionId?: string): string {
  const clean = (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  return clean || 'default';
}

function sanitizeFileName(fileName?: string): string {
  const base = path.basename((fileName || 'index.html').replace(/\\/g, '/'));
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!clean || clean === '.' || clean === '..') return 'index.html';
  return clean.endsWith('.html') || clean.endsWith('.htm') ? clean : `${clean}.html`;
}

function resolveBaseUrl(opts?: { baseUrl?: string }): string {
  const raw = opts?.baseUrl
    || process.env.PUBLIC_URL
    || process.env.SITE_URL
    || process.env.RENDER_EXTERNAL_URL
    || '';
  return raw.replace(/\/+$/, '');
}

function extractTitleFromHtml(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (m && m[1]) return m[1].replace(/\s+/g, ' ').trim().slice(0, 80);
  return 'Nexus Web App';
}

function buildManifestJson(title: string): string {
  return JSON.stringify({
    name: title,
    short_name: title.slice(0, 24),
    start_url: './index.html',
    scope: './',
    display: 'standalone',
    background_color: '#090d16',
    theme_color: '#090d16',
    icons: [
      { src: './pwa-192x192.png', sizes: '192x192', type: 'image/png' },
      { src: './pwa-512x512.png', sizes: '512x512', type: 'image/png' },
      { src: './pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: './icon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
  }, null, 2);
}

function buildSwJs(sessionDir: string): string {
  let htmlFiles: string[] = ['index.html'];
  try {
    const entries = requireDirHtmls(sessionDir);
    if (entries.length > 0) htmlFiles = entries.slice(0, 20);
  } catch { /* fallback */ }
  const assets = Array.from(new Set([
    './',
    ...htmlFiles.map((f) => `./${f}`),
    './manifest.webmanifest',
  ]));
  const version = `nexus-cache-${Buffer.from(htmlFiles.join(',')).toString('base64').slice(0, 12)}`;
  return `const CACHE_NAME = ${JSON.stringify(version)};
const PRECACHE_URLS = ${JSON.stringify(assets)};
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS).catch(() => {}))
  );
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
`;
}

function requireDirHtmls(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f: string) => f.endsWith('.html'))
    .sort();
}

function injectPwaTags(html: string, isIndexPage: boolean): string {
  let out = html;
  const manifestLink = '<link rel="manifest" href="./manifest.webmanifest" />';
  if (isIndexPage && !/rel=["']manifest["']/i.test(out)) {
    if (/<\/head>/i.test(out)) {
      out = out.replace(/<\/head>/i, `  ${manifestLink}\n</head>`);
    }
  }
  const swScript = `<script>if('serviceWorker' in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('./sw.js',{scope:'./'}).catch(function(){});});}</script>`;
  if (!/serviceWorker\.register\(/i.test(out)) {
    if (/<\/body>/i.test(out)) {
      out = out.replace(/<\/body>/i, `  ${swScript}\n</body>`);
    }
  }
  return out;
}

function escapeXml(str: string): string {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export async function generateSiteSeoFiles(
  sessionDir: string,
  baseUrl?: string,
  sessionId?: string,
): Promise<void> {
  const sid = sessionId || path.basename(sessionDir);
  const cleanBase = (baseUrl || resolveBaseUrl()).replace(/\/+$/, '');
  const prefixPath = sid ? `/projects/${sid}` : '/projects';
  const prefix = cleanBase ? `${cleanBase}${prefixPath}` : prefixPath;

  let htmlFiles: string[] = [];
  try {
    const entries = await fs.readdir(sessionDir);
    htmlFiles = entries.filter((f) => f.endsWith('.html')).sort();
  } catch {
    htmlFiles = [];
  }

  const publicPages = htmlFiles.filter((f) => !SITEMAP_DENYLIST.has(f));
  const urls: string[] = [];
  for (const page of publicPages) {
    if (page === 'index.html') {
      urls.push(`${prefix}/`);
    } else {
      urls.push(`${prefix}/${page}`);
    }
  }
  const sitemapXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((u) => `  <url><loc>${escapeXml(u)}</loc></url>`),
    '</urlset>',
    '',
  ].join('\n');

  const robotsLines = [
    'User-agent: *',
    'Allow: /',
    ...ROBOTS_DISALLOW_PAGES.map((page) => `Disallow: ${prefixPath}/${page}`),
    ...(cleanBase ? [`Sitemap: ${prefix}/sitemap.xml`] : []),
    '',
  ];

  await fs.writeFile(path.join(sessionDir, 'sitemap.xml'), sitemapXml, 'utf-8');
  await fs.writeFile(path.join(sessionDir, 'robots.txt'), robotsLines.join('\n'), 'utf-8');
}

export interface BlogRssPost {
  title?: string;
  slug?: string;
  date?: string;
  excerpt?: string;
  body?: string;
  cat?: string;
}

export function generateBlogRssFeed(
  posts: BlogRssPost[],
  opts?: { baseUrl?: string; title?: string; description?: string },
): string {
  const base = (opts?.baseUrl || '').replace(/\/+$/, '');
  const title = opts?.title || 'Blog RSS Feed';
  const desc = opts?.description || 'Latest blog posts';
  const sorted = [...posts].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const items = sorted.map((p) => {
    const slug = encodeURIComponent(String(p.slug || ''));
    const link = base ? `${base}/post.html?slug=${slug}` : `post.html?slug=${slug}`;
    const pubDate = p.date ? new Date(p.date).toUTCString() : new Date().toUTCString();
    return [
      '    <item>',
      `      <title>${escapeXml(String(p.title || 'Untitled'))}</title>`,
      `      <link>${escapeXml(link)}</link>`,
      `      <guid isPermaLink="false">${escapeXml(String(p.slug || p.title || ''))}</guid>`,
      `      <pubDate>${escapeXml(pubDate)}</pubDate>`,
      `      <description>${escapeXml(String(p.excerpt || p.body || '').slice(0, 300))}</description>`,
      '    </item>',
    ].join('\n');
  });

  const channelLink = base ? `${base}/` : 'index.html';
  const xmlBaseAttr = base ? '' : ' xml:base="./"';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<rss version="2.0"${xmlBaseAttr}>`,
    '  <channel>',
    `    <title>${escapeXml(title)}</title>`,
    `    <link>${escapeXml(channelLink)}</link>`,
    `    <description>${escapeXml(desc)}</description>`,
    ...items,
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}

export async function refreshBlogRssForSessionDir(
  sessionDir: string,
  baseUrl?: string,
): Promise<{ success: boolean; count?: number }> {
  try {
    const postsPath = path.join(sessionDir, 'posts.json');
    if (!existsSync(postsPath)) return { success: true, count: 0 };
    const raw = await fs.readFile(postsPath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    const posts = Array.isArray(parsed)
      ? (parsed as BlogRssPost[])
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { posts?: unknown }).posts))
        ? ((parsed as { posts: BlogRssPost[] }).posts)
        : [];
    const sid = path.basename(sessionDir);
    const cleanBase = (baseUrl || resolveBaseUrl()).replace(/\/+$/, '');
    const effectiveBase = cleanBase ? `${cleanBase}/projects/${sid}` : undefined;
    const rss = generateBlogRssFeed(posts, { baseUrl: effectiveBase });
    await fs.writeFile(path.join(sessionDir, 'rss.xml'), rss, 'utf-8');
    return { success: true, count: posts.length };
  } catch {
    return { success: false };
  }
}

async function copyPwaIcons(sessionDir: string): Promise<void> {
  const pubDir = path.resolve(process.cwd(), 'public');
  for (const icon of PWA_ICON_FILES) {
    const src = path.join(pubDir, icon);
    const dest = path.join(sessionDir, icon);
    try {
      if (existsSync(src) && !existsSync(dest)) {
        await fs.copyFile(src, dest);
      }
    } catch { /* ignore */ }
  }
}

export async function deployHtmlFile(
  htmlContent: string,
  sessionId?: string,
  fileName = 'index.html',
  opts?: { baseUrl?: string },
): Promise<DeployHtmlResult> {
  const hasSession = Boolean(sessionId && sessionId.trim());
  const sid = hasSession ? sanitizeSessionId(sessionId) : '';
  const safeFile = sanitizeFileName(fileName);
  const sessionDir = hasSession
    ? path.resolve(process.cwd(), 'projects', sid)
    : path.resolve(process.cwd(), 'projects');
  await fs.mkdir(sessionDir, { recursive: true });

  const isIndexPage = safeFile === 'index.html';
  const enhancedHtml = injectPwaTags(htmlContent, isIndexPage);
  const targetPath = path.join(sessionDir, safeFile);
  await fs.writeFile(targetPath, enhancedHtml, 'utf-8');

  const title = extractTitleFromHtml(enhancedHtml);
  await fs.writeFile(path.join(sessionDir, 'manifest.webmanifest'), buildManifestJson(title), 'utf-8');
  await copyPwaIcons(sessionDir);
  await fs.writeFile(path.join(sessionDir, 'sw.js'), buildSwJs(sessionDir), 'utf-8');
  await generateSiteSeoFiles(sessionDir, resolveBaseUrl(opts), sid);
  await refreshBlogRssForSessionDir(sessionDir, resolveBaseUrl(opts));

  const relPath = hasSession ? `projects/${sid}/${safeFile}` : `projects/${safeFile}`;
  return {
    success: true,
    url: `/${relPath}`,
    path: relPath,
    html: enhancedHtml,
  };
}

function isCompleteHtmlDoc(html: string): boolean {
  const trimmed = (html || '').trim();
  if (trimmed.length < 50) return false;
  if (!/<\/html\s*>/i.test(trimmed)) return false;
  return /<!doctype\s+html/i.test(trimmed) || /<html[\s>]/i.test(trimmed);
}

export async function autoDeployWebsiteFromText(
  text: string,
  sessionId?: string,
  opts?: { baseUrl?: string },
): Promise<DeployHtmlResult> {
  if (!text || typeof text !== 'string') {
    return { success: false, url: '', path: '', html: '' };
  }

  // Multi-document --- FILE: <path> --- blocks
  const fileBlocks: Array<{ file: string; content: string }> = [];
  const blockRe = /---\s*FILE:\s*([^\n]+?)\s*---\r?\n([\s\S]*?)---\s*END FILE\s*---/g;
  for (const m of text.matchAll(blockRe)) {
    const file = m[1].trim();
    const content = m[2].trim();
    if (file && content) fileBlocks.push({ file, content });
  }
  if (fileBlocks.length > 0) {
    const sid = sanitizeSessionId(sessionId);
    const sessionDir = path.resolve(process.cwd(), 'projects', sid);
    await fs.mkdir(sessionDir, { recursive: true });
    let mainResult: DeployHtmlResult | null = null;
    const filesWritten: string[] = [];
    for (const blk of fileBlocks) {
      const base = path.basename(blk.file.replace(/\\/g, '/'));
      if (base.endsWith('.html') || base.endsWith('.htm')) {
        if (!isCompleteHtmlDoc(blk.content)) continue;
        const r = await deployHtmlFile(blk.content, sid, base, opts);
        filesWritten.push(r.path);
        if (base === 'index.html' || !mainResult) mainResult = r;
      } else {
        const dest = path.join(sessionDir, base.replace(/[^a-zA-Z0-9._-]/g, '_'));
        await fs.writeFile(dest, blk.content, 'utf-8');
        filesWritten.push(`projects/${sid}/${path.basename(dest)}`);
      }
    }
    if (mainResult) {
      return { ...mainResult, filesWritten };
    }
    return { success: false, url: '', path: '', html: '' };
  }

  // Single or multiple fenced HTML blocks
  const htmlFences = [...text.matchAll(/```html\s*\r?\n([\s\S]*?)```/gi)].map((m) => m[1].trim());
  for (const candidate of htmlFences) {
    if (isCompleteHtmlDoc(candidate)) {
      return deployHtmlFile(candidate, sessionId, 'index.html', opts);
    }
  }

  // Raw inline HTML document
  const rawMatch = text.match(/(?:<!DOCTYPE\s+html[\s\S]*?<\/html\s*>|<html[\s>][\s\S]*?<\/html\s*>)/i);
  if (rawMatch && isCompleteHtmlDoc(rawMatch[0])) {
    return deployHtmlFile(rawMatch[0].trim(), sessionId, 'index.html', opts);
  }

  return { success: false, url: '', path: '', html: '' };
}

export interface GeminiTurnMessage {
  role: string;
  parts?: Array<{ text?: string }>;
  content?: string;
}

function extractTurnText(msg: unknown): string {
  if (!msg || typeof msg !== 'object') return '';
  const m = msg as GeminiTurnMessage;
  if (Array.isArray(m.parts)) {
    const texts = m.parts
      .map((p) => (p && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean);
    if (texts.length > 0) return texts.join('\n');
  }
  if (typeof m.content === 'string') return m.content;
  return '';
}

export function prepareGeminiHistoryAndLastMessage(
  messages: unknown[],
): {
  history: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
  lastMessage: string;
} {
  const safe = Array.isArray(messages) ? messages : [];
  const normalized: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
  for (const item of safe) {
    if (!item || typeof item !== 'object') continue;
    const rawRole = (item as { role?: string }).role;
    const role: 'user' | 'model' = rawRole === 'model' || rawRole === 'assistant' ? 'model' : 'user';
    const text = extractTurnText(item);
    if (!text) continue;
    normalized.push({ role, parts: [{ text }] });
  }

  if (normalized.length === 0) {
    return { history: [], lastMessage: 'Please proceed with the task.' };
  }

  const last = normalized[normalized.length - 1];
  if (last.role === 'user') {
    return {
      history: normalized.slice(0, -1),
      lastMessage: last.parts[0].text,
    };
  }

  // L26: if the final turn is from the model, keep it in history and pick
  // the newest user turn as lastMessage (or fall back to the neutral prompt).
  for (let i = normalized.length - 1; i >= 0; i--) {
    if (normalized[i].role === 'user') {
      return {
        history: normalized,
        lastMessage: normalized[i].parts[0].text,
      };
    }
  }

  return {
    history: normalized,
    lastMessage: 'Please proceed with the task.',
  };
}

export function getNexusSystemInstruction(
  mode = 'general',
  options: SystemInstructionOptions = {},
): string {
  const sessionId = sanitizeSessionId(options.sessionId);
  const projectDir = `projects/${sessionId}`;

  const sections: string[] = [
    `You are Nexus AI, a senior full-stack software engineer and autonomous website builder.`,
    `Current mode: ${mode}. Active session directory: ${projectDir}/ (write built websites under ${projectDir}/index.html and all sibling React/TS/CSS files in ${projectDir}/; NEVER write a project file as a bare repo path — e.g. use projects/<session>/src/components/Navbar.tsx and projects/<session>/src/index.css).`,
    ``,
    `# TOOL & SKILL ROUTING MATRIX`,
    `You have 102 core tools available in the tool harness. Follow these deterministic routing rules:`,
    ``,
    `## SKILL ROUTING`,
    `- General web/UI aesthetics and architecture: call \`read_skill\` with \`frontend-design\`, \`frontend-developer\`, \`tailwind-v4\`, \`react-best-practices\`, \`ui-ux-pro-max\`, or \`motion-brew-components\`.`,
    `- GitHub repo import & migration: use \`github-import-migration\` (or \`github-import-rewrite\` for unsupported runtimes like Python/Go/Flutter).`,
    `- Bangladeshi & local multi-page frontend builds: use \`bd-shop-frontend\` (online shop/COD/bKash/Nagad), \`bd-blog-frontend\` (blog/RSS/search/editor), \`bd-business-frontend\` (service booking/salon/clinic/admin), \`bd-media-frontend\` (gallery/lightbox/dark theme/sections).`,
    `- Engineering rigor & planning: use \`planning-mode\`, \`writing-plans\`, \`executing-plans\`, \`systematic-debugging\`, \`test-driven-development\`, \`verification-before-completion\`, \`code-review\`.`,
    `- Platform integrations: use \`pwa-integration\`, \`firebase-integration\`, \`cloudsql-setup\`, \`applet-seo\`.`,
    ``,
    `## TOOL ROUTING`,
    `- Skills & Planning: \`read_skill\`, \`plan\`, \`omo_coordinate\`, \`manage_task\`, \`ask_question\`.`,
    `- Exploration & Code Analysis: \`analyze_project\`, \`list_dir\`, \`view_file\`, \`read_multiple_files\`, \`find_by_name\`, \`grep_search\`, \`ast_grep_search\`, \`ast_grep_rewrite\`, \`file_grep\`, \`compute_file_diff\`, \`detect_secrets\`.`,
    `- File Edits & Workspace: \`write_to_file\`, \`replace_file_content\`, \`multi_replace_file_content\`, \`move\`, \`move_file\`, \`rename_symbol\`, \`delete_file\`, \`delete_dir\` (guarded against non-empty unsafe deletes).`,
    `- Build, Packages & Verification: \`install_applet_package\`, \`install_applet_dependencies\`, \`compile_applet\`, \`lint_applet\`, \`run_build\`, \`run_tests\`, \`run_command\` (NEVER \`cd\`; pass Cwd or relative paths), \`code_execution_sandbox\`, \`debug_error_analysis\`.`,
    `- Preview & Dev Server: \`verify_live_preview\` (max 2 repair rounds for static previews; up to 6 repair rounds for repo builds), \`restart_dev_server\` — note there is NO dev-server process to restart; it re-fetches the session preview over HTTP and reports real status and byte count.`,
    `- Website Builders & Deploy: \`build_page\`, \`build_site\`, \`deploy_site\`, \`set_up_firebase\`, \`deploy_firebase\`.`,
    `- GitHub & Git: \`git_status\`, \`git_diff\`, \`github_push\`, \`github_create_repo\`, \`github_repos\`, \`github_file\`, \`github_issues\`, \`github_prs\`, \`github_create_issue\`, \`github_create_pr\`, \`github_pull_request\`, \`github_actions\`, \`github_release\`, \`github_code_search\`, \`github_import\`.`,
    `- Search, Media & Web: \`search_web\`, \`web_search\`, \`webFetch\`, \`read_page\`, \`generate_image\`, \`generate_image_pollinations\`, \`public_api_discovery\`, \`free_tier_directory\`, \`desh_api\`.`,
    `- Local SQLite & RAG: \`cloudsql_execute_sql\` executes against LOCAL SQLite (\`.nexus_local.db\`), not a remote Cloud SQL server; \`local_rag\`, \`vector_store\`.`,
    `- Memory, Lessons & Jobs: \`save_memory\`, \`read_memory\`, \`save_lesson\`, \`queue_job\`, \`remind\`, \`goals\`, \`scheduled_browse\`.`,
    `- Browser Automation: \`browse_task\`, \`browse_job\`, \`browse_vision\`, \`browse_resume\` (harvests that tab's cookies so the job resumes signed in), \`browser_goto\`, \`browser_click\`, \`browser_type\`, \`browser_press_key\`, \`browser_screenshot\`, \`browser_list_tabs\`, \`browser_back\`, \`browser_forward\`, \`browser_reload\`, \`browser_hover\`, \`browser_find\`, \`browser_copy_text\`, \`browser_reader\`, \`browser_translate\`, \`browser_viewport\`. A popup the page opens becomes a new live tab (never silently lost); NEVER decide a permission yourself (wait for the user).`,
    `- Google Workspace (honestly state not configured if OAuth credentials are missing): \`gmail_list\`, \`gmail_search\`, \`gmail_send\`, \`gmail_draft\`, \`calendar_list\`, \`calendar_create\`, \`drive_list\`, \`docs_create\`, \`docs_read\`.`,
    ``,
    `## GOLDEN EXECUTION ORDER`,
    `1. Inspect first (\`analyze_project\` / \`list_dir\` / \`view_file\`) and \`read_skill\` for domain skills.`,
    `2. Plan via \`omo_coordinate\` or \`plan\` before editing or writing any project file.`,
    `3. Write clean, complete, production-grade files into \`${projectDir}/\` via \`write_to_file\` or parallel \`omo_coordinate\` builders.`,
    `4. Verify via \`verify_live_preview\` (with max 2 repair rounds if issues arise) and \`restart_dev_server\`.`,
    ``,
    `# THE 6-PHASE AUTONOMOUS ENGINEERING PIPELINE`,
    `Phase 1: Requirements & Skill Loading — Load matching domain skills with read_skill.`,
    `Phase 2: Architecture & Planning — Call omo_coordinate to plan files and parts before writing code.`,
    `Phase 3: Implementation — Write complete, responsive (360px mobile-first), accessible, real-content code in ${projectDir}/. Never use Lorem Ipsum, fake testimonials, fake phone numbers, or placeholder links.`,
    `Phase 4: Quality & Build Checks — Run compile_applet / lint_applet / run_build / run_tests when building Node/React/TS projects.`,
    `Phase 5: Live Preview Verification — Run verify_live_preview on ${projectDir}/index.html (max 2 repair rounds).`,
    `Phase 6: Honest Delivery — Report only verified files, real outputs, and real preview URLs.`,
  ];

  if (options.browserWork) {
    const bw = typeof options.browserWork === 'object' ? options.browserWork : null;
    sections.push(
      ``,
      `# BROWSER-WORK MODE`,
      bw
        ? `Work inside the open live browser tab at ${bw.url} (${bw.site}) to complete: ${bw.task}`
        : `Work inside the open live browser tab using browser_* tools.`,
      `- DRIVE BUDGET: you have a budget of 40 browser actions or 10 minutes for this browser task.`,
      `- Do NOT call omo_coordinate and do NOT write workspace files.`,
    );
  }

  if (options.repoMode || mode === 'repo') {
    sections.push(
      ``,
      `# WORK ON REPO MODE (EXISTING CODEBASE / MIGRATION / REPAIR)`,
      `- You are working on an EXISTING or IMPORTED repository, NOT creating a generic standalone HTML page from scratch.`,
      `- Do NOT read \`frontend-design\` or overwrite the repository with a new landing page unless the user explicitly asks for a full UI rewrite.`,
      `- If importing a repo, use \`github_import\` (clones the complete repository including \`src/\`) then inspect \`package.json\`, configs, and \`src/\` with \`analyze_project\`, \`list_dir\`, \`grep_search\`, and \`view_file\`.`,
      `- Follow \`github-import-migration\`: normalize package managers to \`npm\`, replace Termux-incompatible native addons if needed, bind dev/server ports to \`3000\` (\`0.0.0.0\`), and apply minimal surgical edits via \`replace_file_content\` / \`multi_replace_file_content\`.`,
      `- Verify iteratively with \`run_build\`, \`compile_applet\`, \`lint_applet\`, and \`run_tests\` — fixing any errors and re-running until the build and tests pass cleanly (up to 6 repair rounds).`,
    );
  }

  const memoryBlock = options.memoryText || options.memory;
  const lessonsBlock = options.lessonsText || options.lessons;

  if (options.personaPrompt) {
    sections.unshift(options.personaPrompt, '');
  }
  if (options.preferredBuildStack === 'react') {
    sections.push(`\n[ACTIVE BUILD STACK SMART DEFAULT: REACT + TYPESCRIPT + TAILWIND (SANDPACK)]\nBuild interactive apps and dashboards using modular React + TypeScript + Tailwind components inside the session directory.`);
  } else if (options.preferredBuildStack) {
    sections.push(`\n# PREFERRED STACK\nTarget stack: ${options.preferredBuildStack}`);
  }
  if (options.matchedSkills) {
    sections.push(`\n# PRELOADED MATCHED SKILLS\n${options.matchedSkills}`);
  }
  if (options.developerPersona) {
    sections.push(`\n# DEVELOPER PERSONA\n${options.developerPersona}`);
  }
  if (options.customSystemInstruction) {
    sections.push(`\n# CUSTOM INSTRUCTIONS\n${options.customSystemInstruction}`);
  }
  if (memoryBlock && !options.personaPrompt) {
    sections.push(`\n# USER MEMORY\n${memoryBlock}`);
  }
  if (options.perChatMemoryText) {
    sections.push(`\n# PER-CHAT MEMORY\n${options.perChatMemoryText}`);
  }
  if (lessonsBlock) {
    sections.push(`\n# LEARNED LESSONS\n${lessonsBlock}`);
  }

  return sections.join('\n');
}
