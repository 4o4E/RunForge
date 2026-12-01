/**
 * 外部调用方按 run 注入的短期运行环境变量只保存在当前进程内存中：
 * 不落库、不进 space_config_snapshot、不进提示词，也不透传给 subagent；
 * run 结束或取消时立即回收。
 */
const runRuntimeEnvStore = new Map<string, Readonly<Record<string, string>>>();

const SENSITIVE_ENV_KEY_PATTERN = /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE)/i;
const MIN_EXACT_REDACT_LENGTH = 8;

export function setRunRuntimeEnv(runId: string, env: Record<string, string>): void {
  const entries = Object.entries(env);
  if (!entries.length) {
    runRuntimeEnvStore.delete(runId);
    return;
  }
  runRuntimeEnvStore.set(runId, Object.freeze({ ...env }));
}

export function getRunRuntimeEnv(runId: string): Readonly<Record<string, string>> | undefined {
  return runRuntimeEnvStore.get(runId);
}

export function clearRunRuntimeEnv(runId: string): void {
  runRuntimeEnvStore.delete(runId);
}

/** 仅提取当前环境变量中属于凭证/密钥类的非空值，供 shell 输出层做精确脱敏。 */
export function sensitiveRuntimeEnvValues(env?: Readonly<Record<string, string>>): string[] {
  if (!env) return [];
  const values = new Set<string>();
  for (const [key, raw] of Object.entries(env)) {
    if (!SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    const value = raw.trim();
    if (value.length >= MIN_EXACT_REDACT_LENGTH) values.add(value);
  }
  return [...values];
}
