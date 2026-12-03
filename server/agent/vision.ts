import { chatOnce, cheapChain, planningChain, type ChatOnceUsage } from './llmClient.ts';
import { verifyLive } from './modelChain.ts';

export interface DescribeImageResult {
  brief: string;
  model: string;
  usage?: ChatOnceUsage;
}

export interface LiveViewResult {
  text: string;
  model: string;
  usage?: ChatOnceUsage;
}

export interface VisualQAVerdict {
  passed: boolean;
  findings: string;
}

export interface VisualQACheckResult {
  passed: boolean;
  findings: string;
  model: string;
  usage?: ChatOnceUsage;
}

/**
 * Vision chain for browser screenshots & casual image Q&A:
 * prefers gemini-3.8-flash when live, then cheap Gemini / OpenRouter free models.
 * Never includes Hydrogen (reserved for planning/coding).
 */
export function browserVisionChain(): string[] {
  const cheap = cheapChain().filter((m) => !/hydrogen/i.test(m));
  const flash38 = verifyLive(['gemini-3.8-flash']);
  const out: string[] = [];
  for (const m of [...flash38, ...cheap]) {
    if (!/hydrogen/i.test(m) && !out.includes(m)) {
      out.push(m);
    }
  }
  return out.length > 0 ? out : ['auto:fast'];
}

export function asksAboutImage(prompt: string): boolean {
  const p = (prompt || '').toLowerCase();
  if (!p.trim()) return false;
  return /(describe|what\s+is\s+in|what['’]?s\s+in|explain|read|ocr|transcribe|analyze|identify|tell\s+me\s+about|what\s+does\s+this|what\s+colou?r|ছবিতে|ছবি|স্ক্রিনশট|কী\s+আছে|কি\s+আছে|বর্ণনা)/i.test(p);
}

const DEFECT_CAVEAT_RE =
  /\b(but|however|though|except|clipped|clipping|overlap\w*|overflow\w*|broken|missing|truncat\w*|cut[- ]?off|issue\w*|defect\w*|bug\w*|error\w*|fail\w*|contrast|unreadable|hidden|blank|misaligned|squish\w*|collid\w*)\b/i;

export function parseVisualQAVerdict(raw: string): VisualQAVerdict {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return { passed: false, findings: '' };
  }

  // Handle PASS / PASSED possibly followed by a defect caveat ("PASS, but ...")
  const passPrefix = trimmed.match(/^pass(?:ed)?\b[\s,:;-]*(.*)$/is);
  if (passPrefix) {
    const rest = (passPrefix[1] || '').trim();
    if (!rest || /^(?:looks\s+good|ok|okay|all\s+good|clean|no\s+(?:defects|issues)\s*(?:found)?\.?)$/i.test(rest)) {
      return { passed: true, findings: '' };
    }
    if (DEFECT_CAVEAT_RE.test(rest)) {
      return { passed: false, findings: rest };
    }
    return { passed: true, findings: '' };
  }

  if (/^no\s+(?:defects|issues)\s*(?:found)?\.?$/i.test(trimmed)) {
    return { passed: true, findings: '' };
  }

  const stripped = trimmed
    .replace(/^(?:ISSUES|FAIL(?:ED)?|DEFECTS)\s*:\s*/i, '')
    .trim();
  return {
    passed: false,
    findings: stripped || trimmed,
  };
}

export async function describeImage(
  base64: string,
  mimeType = 'image/jpeg',
  opts?: { forBuild?: boolean },
): Promise<DescribeImageResult> {
  const forBuild = opts?.forBuild !== false;
  const chain = forBuild ? planningChain() : browserVisionChain();
  const system = forBuild
    ? 'You are a senior website builder and UI architect. Analyze the uploaded design image and describe its layout, color palette, typography, sections, components, and visible text so another engineer can build an accurate website matching it.'
    : 'You are answering a question about an image. Describe accurately and concisely ONLY what is visible in the image. Never invent details that are not present.';
  const user = forBuild
    ? 'Describe this UI/website design in structured detail so we can build a matching website.'
    : 'Describe what is visible in this image accurately.';

  const { text, model, usage } = await chatOnce({
    system,
    user,
    imageBase64: base64,
    imageMime: mimeType,
    chain,
    maxTokens: 1200,
    timeoutMs: 45_000,
  });

  return { brief: text, model, usage };
}

export async function describeLiveView(
  base64: string,
  action?: string,
): Promise<LiveViewResult> {
  const system =
    'You are inspecting a live browser screenshot. Summarize what is currently visible on the page (URL context, headings, forms, buttons, popups, login prompts, errors) concisely and accurately.';
  const user = action
    ? `We are trying to: ${action}. What is currently visible in this browser view?`
    : 'What is currently visible in this browser view?';

  const { text, model, usage } = await chatOnce({
    system,
    user,
    imageBase64: base64,
    imageMime: 'image/jpeg',
    chain: browserVisionChain(),
    maxTokens: 600,
    timeoutMs: 30_000,
  });

  return { text, model, usage };
}

export async function visualQACheck(
  base64: string,
  contextLabel: string,
): Promise<VisualQACheckResult> {
  const system = [
    'You are a strict Visual QA reviewer inspecting a rendered website screenshot.',
    'Check for: blank/empty screen, raw template placeholders, clipped or overlapping text, horizontal overflow, broken images, unreadable contrast, or broken navigation.',
    'If the page renders cleanly with no visual defects, reply with exactly: PASS',
    'Otherwise reply with: ISSUES:\\n- <concrete visual defect bullet>',
  ].join('\n');

  const { text, model, usage } = await chatOnce({
    system,
    user: `Inspect this ${contextLabel} screenshot for layout, visual, and rendering defects.`,
    imageBase64: base64,
    imageMime: 'image/jpeg',
    chain: browserVisionChain(),
    maxTokens: 500,
    timeoutMs: 30_000,
  });

  const verdict = parseVisualQAVerdict(text);
  return {
    passed: verdict.passed,
    findings: verdict.findings,
    model,
    usage,
  };
}
