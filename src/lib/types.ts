export type ChatMode = 'coding' | 'repo' | 'general' | 'planning' | 'search' | 'image';

export type CoderEngine = 'antigravity' | 'chat';

export interface ActionStepItem {
  id: string;
  kind: string;
  label: string;
  detail?: string;
  toolName?: string;
  filePath?: string;
  args?: string;
  output?: string;
  status: 'running' | 'done' | 'error';
  durationSec?: number;
  timestamp?: number;
  isError?: boolean;
}

export interface AgentRoleState {
  agent: 'planner' | 'coder' | 'tester' | 'reviewer';
  status: 'idle' | 'working' | 'done' | 'failed';
}

export interface TurnUsageSummary {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  totalTokens: number;
  model?: string;
  keyName?: string;
}

export interface ModifiedFileEntry {
  filePath: string;
  action: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: number;
  imagePreviewUrl?: string;
  actions?: ActionStepItem[];
  actionLogs?: string[];
  thoughts?: string;
  modifiedFiles?: ModifiedFileEntry[];
  modelName?: string;
  runDurationSec?: number;
  generatedImages?: string[];
  previewUrl?: string;
  usage?: TurnUsageSummary;
  error?: string;
  isStreaming?: boolean;
}

export interface AskQuestionOption {
  label: string;
  description?: string;
}

export interface AskQuestionItem {
  id?: string;
  header?: string;
  question: string;
  options: Array<string | AskQuestionOption>;
  multiSelect?: boolean;
  allowMultiple?: boolean;
}

export interface PendingQuestion {
  questionId: string;
  questions: AskQuestionItem[];
}

export interface ChatSessionSummary {
  id: string;
  title?: string;
  updatedAt?: number;
  createdAt?: number;
  previewUrl?: string;
}

export interface ProjectFilesResponse {
  exists: boolean;
  isReactProject: boolean;
  template: string;
  entry?: string;
  dependencies: Record<string, string>;
  files: Record<string, string>;
  filePaths: string[];
  truncated?: boolean;
}

export interface VersionSnapshot {
  id: string;
  createdAt: number;
  prompt?: string;
  fileCount?: number;
}

export interface ModelChainEntry {
  id: string;
  label?: string;
  provider?: string;
  available?: boolean;
  reason?: string;
}

export interface RouterKeyInfo {
  id: string;
  provider: 'gemini' | 'groq' | 'openrouter';
  name: string;
  source: 'env' | 'user' | 'secrets';
  projectId?: string | null;
  cooldownUntil?: number;
  uses?: number;
  masked?: string;
}

export interface PairingEntry {
  id: string;
  isOwner: boolean;
  createdAt: number;
  lastSeenAt: number;
  revoked?: boolean;
}

export interface SystemLogItem {
  id: string;
  timestamp: number;
  level: 'info' | 'warn' | 'error';
  category: string;
  provider?: string;
  model?: string;
  message: string;
}

export interface DeployJobStatus {
  id: string;
  stage: string;
  repo?: string;
  branch?: string;
  repoUrl?: string;
  deployUrl?: string;
  error?: string;
  steps?: string[];
  updatedAt?: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
