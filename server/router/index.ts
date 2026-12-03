import type { Express } from 'express';

export function mountRouter(app: Express) {
  return app;
}
export function routerStatus() {
  return { active: true };
}
export function routerUsageSummary() {
  return {};
}
export function parseSseUsageChunk(_chunk?: any) {
  return null;
}
export async function routeChatCompletion(_req?: any, _res?: any) {
  return {};
}
