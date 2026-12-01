import { z } from 'zod';
import type { AgentEvent, RunStatus } from './agent.js';

const optionalId = z.string().trim().min(1).max(256).optional();
const idempotencyKey = z.string().trim().min(1).max(256);
const artifactId = z.string().trim().regex(/^ar_[0-9A-Za-z]+$/);
export const MAX_EXTERNAL_ARTIFACTS_PER_INPUT = 20;
export const EXTERNAL_RUNTIME_ENV_MAX_KEYS = 32;
export const EXTERNAL_RUNTIME_ENV_MAX_VALUE_LENGTH = 8192;
export const EXTERNAL_RUNTIME_ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

const RESERVED_EXTERNAL_RUNTIME_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TERM',
  'LANG',
  'LC_ALL',
  'WORKLOAD_TOKEN',
  'DATABASE_URL',
  'DATASOURCE_ID',
  'DATASOURCE_PROFILE',
  'PIP_INDEX_URL',
  'UV_DEFAULT_INDEX',
  'NPM_CONFIG_REGISTRY',
  'PNPM_CONFIG_REGISTRY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'BASH_ENV',
  'ENV',
  'IFS',
]);

const RESERVED_EXTERNAL_RUNTIME_ENV_PREFIXES = ['RUNFORGE_', 'LD_', 'DYLD_', 'LC_'];

export function isReservedExternalRuntimeEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (RESERVED_EXTERNAL_RUNTIME_ENV_KEYS.has(upper)) return true;
  return RESERVED_EXTERNAL_RUNTIME_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export const externalRuntimeEnvSchema = z.record(z.string(), z.string())
  .superRefine((env, ctx) => {
    const entries = Object.entries(env);
    if (entries.length > EXTERNAL_RUNTIME_ENV_MAX_KEYS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `runtimeEnv 最多包含 ${EXTERNAL_RUNTIME_ENV_MAX_KEYS} 个环境变量`,
      });
    }
    for (const [key, value] of entries) {
      if (!EXTERNAL_RUNTIME_ENV_KEY_PATTERN.test(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `runtimeEnv 变量名无效：${key}（需匹配 ^[A-Z][A-Z0-9_]{0,63}$）`,
        });
        continue;
      }
      if (isReservedExternalRuntimeEnvKey(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `runtimeEnv 不能覆盖系统保留环境变量：${key}`,
        });
      }
      if (value.length > EXTERNAL_RUNTIME_ENV_MAX_VALUE_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `runtimeEnv 变量值过长：${key}（上限 ${EXTERNAL_RUNTIME_ENV_MAX_VALUE_LENGTH} 字符）`,
        });
      }
      if (value.includes('\0')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `runtimeEnv 变量值不能包含 NUL 字符：${key}`,
        });
      }
    }
  });

const artifactIds = z.array(artifactId)
  .max(MAX_EXTERNAL_ARTIFACTS_PER_INPUT)
  .refine((ids) => new Set(ids).size === ids.length, 'artifactIds 不能重复')
  .optional();

export const externalSourceSchema = z.object({
  applicationRef: optionalId,
  externalThreadRef: optionalId,
  externalEventId: optionalId,
  triggerRef: optionalId,
  correlationRef: optionalId,
  metadata: z.record(z.string(), z.unknown()).default({}),
}).strict().default({ metadata: {} });

const runInputFields = {
  input: z.string().trim().min(1),
  modelRef: z.string().trim().min(1).optional(),
  trustedPrompt: z.string().trim().min(1).optional(),
  runtimeEnv: externalRuntimeEnvSchema.optional(),
  toolLoading: z.object({
    mode: z.literal('on_demand'),
    initialTools: z.array(z.string().trim().min(1)).max(100)
      .refine((tools) => new Set(tools).size === tools.length, 'initialTools 不能重复'),
  }).strict().optional(),
  source: externalSourceSchema,
};

export const externalCommandSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('run.create'),
    idempotencyKey,
    title: z.string().trim().min(1).max(200),
    artifactIds,
    ...runInputFields,
  }).strict(),
  z.object({
    operation: z.literal('run.append'),
    idempotencyKey,
    threadId: z.string().trim().regex(/^th_[0-9A-Za-z]+$/),
    delivery: z.literal('next_step').optional(),
    artifactIds,
    ...runInputFields,
  }).strict(),
  z.object({
    operation: z.literal('run.get'),
    runId: z.string().trim().regex(/^ru_[0-9A-Za-z]+$/),
  }).strict(),
  z.object({
    operation: z.literal('run.cancel'),
    idempotencyKey,
    runId: z.string().trim().regex(/^ru_[0-9A-Za-z]+$/),
    source: externalSourceSchema,
  }).strict(),
  z.object({
    operation: z.literal('artifact.upload'),
    idempotencyKey,
    name: z.string().trim().min(1).max(255),
    mimeType: z.string().trim().min(1).max(255).default('application/octet-stream'),
    contentBase64: z.string().min(1).max(36 * 1024 * 1024),
    metadata: z.record(z.string(), z.unknown()).default({}),
    source: externalSourceSchema,
  }).strict(),
  z.object({
    operation: z.literal('artifact.get'),
    artifactId,
  }).strict(),
]);

export type ExternalSource = z.output<typeof externalSourceSchema>;
export type ExternalCommand = z.output<typeof externalCommandSchema>;

export const externalSubscriptionSchema = z.object({
  type: z.literal('subscribe'),
  runId: z.string().trim().regex(/^ru_[0-9A-Za-z]+$/),
  cursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
}).strict();

export type ExternalSubscription = z.output<typeof externalSubscriptionSchema>;

export interface ExternalCallerSummary {
  id: string;
  tenantId: string;
  spaceId: string;
  name: string;
  status: 'active' | 'disabled';
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ExternalTokenSummary {
  id: string;
  callerId: string;
  label: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreateExternalCallerInput {
  name: string;
  metadata?: Record<string, unknown>;
  tokenLabel?: string | null;
  tokenExpiresAt?: string | null;
}

export interface CreateExternalCallerResponse {
  caller: ExternalCallerSummary;
  token: ExternalTokenSummary & { token: string };
}

export interface ExternalRunReceipt {
  operation: 'run.create' | 'run.append';
  threadId: string;
  runId: string;
  status: RunStatus;
}

export interface ExternalRunView {
  operation: 'run.get';
  threadId: string;
  runId: string;
  status: RunStatus;
  input: string;
  output: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /** 已经进入模型上下文的追加输入；断线恢复不依赖历史流式事件。 */
  appliedInputs?: Array<{ inputId: string; version: number }>;
}

export interface ExternalCancelReceipt {
  operation: 'run.cancel';
  threadId: string;
  runId: string;
  status: RunStatus;
}

export interface ExternalNextStepReceipt {
  operation: 'run.append';
  delivery: 'next_step';
  threadId: string;
  runId: string;
  inputId: string;
  version: number;
  status: 'accepted';
}

export interface ExternalArtifactSummary {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  status: 'staged' | 'materialized';
  metadata: Record<string, unknown>;
  threadId: string | null;
  runId: string | null;
  createdAt: string;
  materializedAt: string | null;
}

export interface ExternalArtifactUploadReceipt {
  operation: 'artifact.upload';
  artifact: ExternalArtifactSummary;
}

export interface ExternalArtifactGetResponse {
  operation: 'artifact.get';
  artifact: ExternalArtifactSummary;
  contentBase64: string;
}

export type ExternalWebSocketFrame =
  | { type: 'subscribed'; runId: string; cursor: number }
  | { type: 'event'; runId: string; cursor: number; event: AgentEvent }
  | { type: 'error'; code: string; message: string };
