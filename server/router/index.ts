import crypto from 'node:crypto';
import type { Express, NextFunction, Request, Response as ExpressResponse } from 'express';
import { getRouterApiKey, listRouterKeys, routerKeyCounts, routerKeyStatus, type RouterKey, type RouterProvider } from './keys.ts';
import { timingSafeTokenEqual } from '../auth.ts';
import { keyFingerprint, leaseKey, recordKeyFailure, recordKeySuccess, releaseKey, reserveDailyUse, refundDailyUse } from '../agent/keyState.ts';
import { catalogStatus, getChainForTask, recordModelFailure, recordModelSuccess } from '../agent/modelChain.ts';

export interface SseUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens?: number;
}

export interface RouterChatRequest {
  model?: string;
  messages: Array<{ role: string; content: unknown }>;
  max_tokens?: number;
  temperature?: number;
  reasoning_effort?: string;
  stream?: boolean;
  tools?: unknown[];
  pinKeyId?: string;
  pinKeyFingerprint?: string;
  leaseHolder?: string;
  ownerKey?: string | null;
}

interface ModelUsageStat {
  model: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated: boolean;
}

interface KeyUsageStat {
  keyPrefix: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

const modelUsageMap = new Map<string, ModelUsageStat>();
const keyUsageMap = new Map<string, KeyUsageStat>();
let testKnownModels: string[] | null = null;

export function setRouterKnownModelsForTests(models: string[] | null): void {
  testKnownModels = models;
}

export function recordRouterUsageForTests(
  model: string,
  promptTokens: number,
  completionTokens: number,
  keyPrefix = 'env',
  estimated = false,
): void {
  recordRouterUsage(model, promptTokens, completionTokens, keyPrefix, estimated);
}

function recordRouterUsage(
  model: string,
  promptTokens: number,
  completionTokens: number,
  keyPrefix = 'unknown',
  estimated = false,
): void {
  const m = model || 'unknown';
  const prevM = modelUsageMap.get(m) || {
    model: m,
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimated: false,
  };
  prevM.requests += 1;
  prevM.promptTokens += promptTokens;
  prevM.completionTokens += completionTokens;
  prevM.totalTokens += promptTokens + completionTokens;
  prevM.estimated = prevM.estimated || estimated;
  modelUsageMap.set(m, prevM);

  const kp = keyPrefix || 'unknown';
  const prevK = keyUsageMap.get(kp) || {
    keyPrefix: kp,
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };
  prevK.requests += 1;
  prevK.promptTokens += promptTokens;
  prevK.completionTokens += completionTokens;
  prevK.totalTokens += promptTokens + completionTokens;
  keyUsageMap.set(kp, prevK);
}

export function parseSseUsageChunk(chunk: unknown): SseUsage | null {
  if (!chunk || typeof chunk !== 'object') return null;
  const rec = chunk as Record<string, unknown>;
  const usageObj = (rec.usage && typeof rec.usage === 'object' ? rec.usage : null) as Record<string, unknown> | null;
  if (!usageObj) return null;
  const prompt = typeof usageObj.prompt_tokens === 'number' ? usageObj.prompt_tokens : 0;
  const completion = typeof usageObj.completion_tokens === 'number' ? usageObj.completion_tokens : 0;
  const total = typeof usageObj.total_tokens === 'number' ? usageObj.total_tokens : prompt + completion;
  const details = (usageObj.prompt_tokens_details && typeof usageObj.prompt_tokens_details === 'object'
    ? usageObj.prompt_tokens_details
    : null) as Record<string, unknown> | null;
  const cached = details && typeof details.cached_tokens === 'number' ? details.cached_tokens : undefined;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    ...(cached !== undefined ? { cached_tokens: cached } : {}),
  };
}

function estimateMsgTokens(messages: unknown): number {
  try {
    return Math.max(1, Math.ceil(JSON.stringify(messages).length / 4));
  } catch {
    return 100;
  }
}

export function meterStreamUsage(
  model: string,
  reqBody: { model?: string; messages?: unknown },
  upstream: globalThis.Response,
  keyPrefix = 'unknown',
): globalThis.Response {
  if (!upstream.body) {
    recordRouterUsage(model, estimateMsgTokens(reqBody.messages), 0, keyPrefix, true);
    return upstream;
  }
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let sawUsage = false;
  let lastUsage: SseUsage | null = null;
  let contentChars = 0;
  let buffer = '';

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            controller.enqueue(value);
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith('data:')) continue;
              const payload = trimmed.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              try {
                const json = JSON.parse(payload) as Record<string, unknown>;
                const u = parseSseUsageChunk(json);
                if (u) {
                  sawUsage = true;
                  lastUsage = u;
                }
                const choices = Array.isArray(json.choices) ? json.choices : [];
                const first = choices[0] as Record<string, unknown> | undefined;
                const delta = (first?.delta && typeof first.delta === 'object' ? first.delta : null) as Record<string, unknown> | null;
                if (typeof delta?.content === 'string') contentChars += delta.content.length;
              } catch { /* ignore partial json */ }
            }
          }
        }
        if (sawUsage && lastUsage) {
          recordRouterUsage(model, lastUsage.prompt_tokens, lastUsage.completion_tokens, keyPrefix, false);
        } else {
          const estPrompt = estimateMsgTokens(reqBody.messages);
          const estComp = Math.max(1, Math.ceil(contentChars / 4));
          recordRouterUsage(model, estPrompt, estComp, keyPrefix, true);
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
    },
  });

  return new globalThis.Response(stream, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
}

function providerForModel(model: string): RouterProvider {
  const m = (model || '').toLowerCase();
  if (m.startsWith('gemini-') || m.startsWith('gemma-3') && !m.includes('/')) return 'gemini';
  if (m.includes(':free') || m.includes('/')) return 'openrouter';
  if (m.includes('gpt-oss') || m.includes('qwen3.8') || m.includes('llama') || m.includes('groq')) return 'groq';
  return 'gemini';
}

function endpointForProvider(provider: RouterProvider): string {
  if (provider === 'gemini') return 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
  if (provider === 'groq') return 'https://api.groq.com/openai/v1/chat/completions';
  return 'https://openrouter.ai/api/v1/chat/completions';
}

function modelIdForProvider(provider: RouterProvider, model: string): string {
  if (provider === 'gemini') {
    const clean = model.replace(/^models\//, '').replace(/^google\//, '').replace(/:free$/, '');
    if (clean === 'auto:gemini' || clean === 'auto') return 'gemini-4-hydrogen';
    return clean;
  }
  if (provider === 'groq') {
    return model.replace(/:free$/, '').replace(/^groq\//, '');
  }
  return model;
}

function sortKeysWithPin(keys: RouterKey[], pinKeyId?: string, pinKeyFingerprint?: string): RouterKey[] {
  if (!pinKeyId && !pinKeyFingerprint) return keys;
  const pinned: RouterKey[] = [];
  const rest: RouterKey[] = [];
  for (const k of keys) {
    if ((pinKeyId && k.id === pinKeyId) || (pinKeyFingerprint && keyFingerprint(k.key) === pinKeyFingerprint)) {
      pinned.push(k);
    } else {
      rest.push(k);
    }
  }
  return [...pinned, ...rest];
}

export async function routeChatCompletion(
  req: RouterChatRequest,
): Promise<{ response: globalThis.Response; model: string }> {
  const requestedModel = req.model && !req.model.startsWith('auto') ? req.model : '';
  const candidateModels: Array<{ model: string; provider: RouterProvider }> = [];
  if (requestedModel) {
    candidateModels.push({ model: requestedModel, provider: providerForModel(requestedModel) });
  }
  const chain = getChainForTask('coding');
  for (const c of chain) {
    const p = (c.provider === 'gemini' || c.provider === 'groq' || c.provider === 'openrouter')
      ? c.provider
      : providerForModel(c.model);
    if (!candidateModels.some((x) => x.model === c.model && x.provider === p)) {
      candidateModels.push({ model: c.model, provider: p });
    }
  }
  if (candidateModels.length === 0) {
    candidateModels.push({ model: 'gemini-4-hydrogen', provider: 'gemini' });
    candidateModels.push({ model: 'gemini-3.5-flash-lite', provider: 'gemini' });
  }

  let lastResponse: globalThis.Response | null = null;
  let lastModel = candidateModels[0].model;

  for (const cand of candidateModels) {
    const rawKeys = await listRouterKeys(cand.provider, req.leaseHolder, req.ownerKey);
    const keys = sortKeysWithPin(rawKeys, req.pinKeyId, req.pinKeyFingerprint);
    if (keys.length === 0) continue;

    const apiModel = modelIdForProvider(cand.provider, cand.model);
    const endpoint = endpointForProvider(cand.provider);

    for (const keyObj of keys) {
      const holder = req.leaseHolder || `router-${crypto.randomBytes(4).toString('hex')}`;
      const leased = await leaseKey(cand.provider, keyObj.key, holder).catch(() => true);
      if (!leased) continue;
      const reserved = await reserveDailyUse(cand.provider, keyObj.key).catch(() => true);
      if (!reserved) {
        await releaseKey(cand.provider, keyObj.key, holder).catch(() => {});
        continue;
      }

      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${keyObj.key}`,
        };
        if (cand.provider === 'openrouter') {
          headers['HTTP-Referer'] = process.env.PUBLIC_URL || process.env.SITE_URL || 'https://nexus-ai.local';
          headers['X-Title'] = 'Nexus AI';
        }
        const body: Record<string, unknown> = {
          model: apiModel,
          messages: req.messages,
          max_tokens: req.max_tokens || 4000,
          stream: Boolean(req.stream),
        };
        if (req.temperature !== undefined) body.temperature = req.temperature;
        if (req.reasoning_effort && cand.provider !== 'gemini') body.reasoning_effort = req.reasoning_effort;
        if (Array.isArray(req.tools) && req.tools.length > 0) body.tools = req.tools;

        const upstream = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });

        lastResponse = upstream;
        lastModel = cand.model;

        if (upstream.ok) {
          await recordKeySuccess(cand.provider, keyObj.key, { alreadyReserved: true }).catch(() => {});
          recordModelSuccess(cand.model);
          if (req.stream) {
            return {
              response: meterStreamUsage(cand.model, req, upstream, keyObj.fingerprintPrefix),
              model: cand.model,
            };
          }
          const clone = upstream.clone();
          clone.json().then((j: unknown) => {
            const u = parseSseUsageChunk(j);
            if (u) recordRouterUsage(cand.model, u.prompt_tokens, u.completion_tokens, keyObj.fingerprintPrefix, false);
            else recordRouterUsage(cand.model, estimateMsgTokens(req.messages), 50, keyObj.fingerprintPrefix, true);
          }).catch(() => {});
          return { response: upstream, model: cand.model };
        }

        await refundDailyUse(cand.provider, keyObj.key).catch(() => {});
        const errText = await upstream.text().catch(() => '');
        await recordKeyFailure(cand.provider, keyObj.key, {
          status: upstream.status,
          retryAfter: upstream.headers.get('retry-after'),
          message: errText.slice(0, 200),
        }).catch(() => {});
        recordModelFailure(cand.model, upstream.status, upstream.headers.get('retry-after'), errText.slice(0, 200));
        lastResponse = new globalThis.Response(errText, { status: upstream.status, headers: upstream.headers });
      } catch (err) {
        await refundDailyUse(cand.provider, keyObj.key).catch(() => {});
        recordModelFailure(cand.model, undefined, null, err instanceof Error ? err.message : String(err));
      } finally {
        await releaseKey(cand.provider, keyObj.key, holder).catch(() => {});
      }
    }
  }

  return {
    response: lastResponse || new globalThis.Response(JSON.stringify({ error: 'No available provider keys or models' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    }),
    model: lastModel,
  };
}

function requireRouterKey(req: Request, res: ExpressResponse, next: NextFunction): void {
  const auth = req.headers.authorization || '';
  const expected = `Bearer ${getRouterApiKey()}`;
  const aBuf = Buffer.from(auth, 'utf-8');
  const bBuf = Buffer.from(expected, 'utf-8');
  if (aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf)) {
    next();
    return;
  }
  res.status(401).json({ error: 'Invalid or missing router API key.' });
}

export async function routerStatus(ownerKey?: string | null) {
  const keys = await routerKeyStatus(ownerKey);
  const counts = await routerKeyCounts(ownerKey);
  const catalog = catalogStatus();
  return {
    active: true,
    counts,
    keys,
    catalog,
  };
}

export async function routerUsageSummary() {
  const byModel = Array.from(modelUsageMap.values());
  const byKey = Array.from(keyUsageMap.values());
  const totalRequests = byModel.reduce((acc, r) => acc + r.requests, 0);
  const totalTokens = byModel.reduce((acc, r) => acc + r.totalTokens, 0);
  return {
    totalRequests,
    totalTokens,
    byModel,
    byKey,
  };
}

export function mountRouter(app: Express): Express {
  app.post('/v1/chat/completions', requireRouterKey, async (req, res) => {
    try {
      const body = req.body as RouterChatRequest;
      const { response } = await routeChatCompletion(body);
      res.status(response.status);
      response.headers.forEach((v, k) => {
        if (k.toLowerCase() !== 'transfer-encoding' && k.toLowerCase() !== 'content-encoding') {
          res.setHeader(k, v);
        }
      });
      if (body.stream && response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) res.write(Buffer.from(value));
        }
        res.end();
      } else {
        const txt = await response.text();
        res.send(txt);
      }
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Router completion failed' });
    }
  });

  app.get('/v1/models', requireRouterKey, (_req, res) => {
    const models = testKnownModels || getChainForTask('coding').map((c) => c.model);
    res.json({
      object: 'list',
      data: models.map((id) => ({ id, object: 'model', owned_by: providerForModel(id) })),
    });
  });

  app.get('/v1/router/status', requireRouterKey, async (_req, res) => {
    res.json(await routerStatus());
  });

  return app;
}
