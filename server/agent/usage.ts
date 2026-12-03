export type AgentName = any;
export type TurnUsage = any;
export type UsageTotals = any;

export function agentUsageSummary(..._args: any[]): any { return { turns: 0, requests: 0, totalTokens: 0, toolCalls: 0, toolCacheHits: 0, directTurns: 0 }; }
export function lastTurnUsage(..._args: any[]): any { return {}; }
export function byAgentPromptCompletion(..._args: any[]): any { return {}; }
export function addToolCall(..._args: any[]): any {}
export function usageTotals(..._args: any[]): any { return { turns: 0, requests: 0, totalTokens: 0, toolCalls: 0, toolCacheHits: 0, directTurns: 0 }; }
export function recordTurnUsage(..._args: any[]): any {}
export function costTierOfModel(..._args: any[]): number { return 0.001; }
export function estimateTokens(..._args: any[]): number { return 0; }
export function toolsSchemaTokensEstimate(..._args: any[]): number { return 0; }
export function sessionUsageSummary(..._args: any[]): any { return { turns: 0, requests: 0, totalTokens: 0, toolCalls: 0, toolCacheHits: 0, directTurns: 0 }; }
export function addLlmStep(..._args: any[]): any {}
export function newTurnUsage(..._args: any[]): any { return {}; }
