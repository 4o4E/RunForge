import { getToolSettings, shellEnvironment, shellPathForSettings } from '../settings.js';
import {
  clampShellTimeoutMs,
  DEFAULT_HARD_TIMEOUT_MS,
  formatCommandResult,
  shellManager,
  ShellWaitInterruptedError,
} from '../shell/manager.js';
import { redactShellOutput } from '../shell/redact.js';
import { sensitiveRuntimeEnvValues } from '../external/runtimeEnv.js';
import { runShellCommand } from './sandbox.js';
import type { Tool } from './types.js';
import { requiresDatabaseAccess, usesDatabaseAccessHelper, usesDatabaseCli } from './databaseAccessGuard.js';

const isWindows = process.platform === 'win32';

export const shellTool: Tool = {
  name: 'shell',
  description: isWindows
    ? '在宿主 Windows 上执行 PowerShell 命令并返回 stdout/stderr。'
    : '执行 shell 命令并返回 stdout/stderr。cwd 和 HOME 是配置的持久工作区；只继承宿主 PATH，不继承后端 DATABASE_URL 或 API key；Python 依赖必须安装到虚拟环境，优先使用 uv 创建 .venv，不要全局安装依赖。',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: '要执行的命令。需要持久保留的文件请使用工作区路径。',
      },
      timeout_ms: {
        type: 'number',
        description: '命令硬超时（毫秒），默认 120000（120 秒），上限 3600000（60 分钟）。超限时终止命令并返回末尾输出；合法长耗时任务请显式传入更大的 timeout_ms。',
      },
    },
    required: ['command'],
  },
  async run(args, ctx) {
    const command = String(args.command ?? '');
    const rawTimeout = args.timeout_ms == null || args.timeout_ms === '' ? null : Number(args.timeout_ms);
    const timeout = clampShellTimeoutMs(rawTimeout, DEFAULT_HARD_TIMEOUT_MS);
    const redactSecrets = sensitiveRuntimeEnvValues(ctx?.env);
    if (!ctx?.scope) throw new Error('shell 需要当前身份 scope，上下文缺失。');
    const settings = ctx?.settings ?? (await getToolSettings(ctx.scope));
    if (requiresDatabaseAccess(command) && !ctx?.env?.WORKLOAD_TOKEN) {
      return '当前 run 缺少统一的 WORKLOAD_TOKEN，属于运行环境初始化异常；不能通过激活 Skill 补签 token，也不要使用宿主 DATABASE_URL 或本机默认数据库账号直连。';
    }
    if (usesDatabaseCli(command) && !usesDatabaseAccessHelper(command)) {
      return '检测到直接调用数据库 CLI。WORKLOAD_TOKEN 只是本次 run 换取短期凭证的令牌，不是数据库密码；请使用 database-access 的 psql-query.mjs，通过统一 Workload SDK 换取本 run 的短期凭证，不要复用旧 run 的数据库用户名或宿主 DATABASE_URL。';
    }
    try {
      if (ctx?.threadId && ctx.settings) {
        const session = await shellManager.reuseSession({
          scope: ctx.scope,
          threadId: ctx.threadId,
          settings,
          runId: ctx.runId,
          step: ctx.step,
        });
        const result = await shellManager.exec({
          scope: ctx.scope,
          sessionId: session.id,
          command,
          settings,
          context: { threadId: ctx.threadId, runId: ctx.runId, stepId: ctx.stepId, step: ctx.step, pluginRoots: ctx.pluginRoots, managedReadRoots: ctx.managedReadRoots, spaceRoot: ctx.spaceRoot, userFiles: ctx.userFiles },
          waitMode: 'foreground',
          waitForTerminal: true,
          abortSignal: ctx.abortSignal,
          softTimeoutMs: null,
          hardTimeoutMs: timeout,
          env: ctx.env,
          pluginExecutables: ctx.pluginExecutables,
          pluginRoots: ctx.pluginRoots,
          managedReadRoots: ctx.managedReadRoots,
        });
        return formatCommandResult(result);
      }
      const { stdout, stderr } = await runShellCommand(command, timeout, {
        backend: settings.sandboxBackend,
        workspaceRoot: settings.workspaceRoot,
        useHostPath: settings.shellUseHostPath,
        envPath: shellPathForSettings(settings),
        shareNet: settings.network === 'enabled',
        env: await shellEnvironment(ctx?.env),
        pluginExecutables: ctx?.pluginExecutables,
        pluginRoots: ctx?.pluginRoots,
        managedReadRoots: ctx?.managedReadRoots,
        spaceRoot: ctx?.spaceRoot,
        userFiles: ctx?.userFiles,
      });
      const output = [stdout, stderr && `[stderr]\n${stderr}`].filter(Boolean).join('\n').trim();
      return output ? redactShellOutput(output, redactSecrets) : '（无输出）';
    } catch (err) {
      ctx?.abortSignal?.throwIfAborted();
      if (err instanceof ShellWaitInterruptedError) throw err;
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return redactShellOutput(`命令执行失败：${e.message}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim(), redactSecrets);
    }
  },
};
