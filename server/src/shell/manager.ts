import { spawn, type ChildProcess } from 'node:child_process';
import { readFile, rm, unlink } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { runBus } from '../agent/bus.js';
import { runTraceWriter } from '../observability/runTrace.js';
import type { AgentEvent } from '../agent/types.js';
import { shellEnvironment, shellPathForSettings, type ToolSettings } from '../settings.js';
import { store } from '../store/index.js';
import type { Scope, ShellActor, ShellCommandRow, ShellCommandLogRow, ShellLogStream, ShellSessionRow } from '../store/types.js';
import { buildShellSpawnSpec } from '../tools/sandbox.js';
import { shellBus } from './bus.js';
import { redactShellOutput } from './redact.js';
import { deletionGate } from '../deletion/gate.js';
import { sensitiveRuntimeEnvValues } from '../external/runtimeEnv.js';

const DEFAULT_WAIT_MS = 60_000;
export const DEFAULT_SOFT_TIMEOUT_MS = 60_000;
export const DEFAULT_HARD_TIMEOUT_MS = 120_000;
export const MAX_SHELL_TIMEOUT_MS = 60 * 60_000;
const MAX_AUTO_SOFT_TIMEOUT_MS = 10 * 60_000;
const KILL_GRACE_MS = 5_000;
const LOG_TAIL_LIMIT = 120;

export function clampShellTimeoutMs(value: number | null | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(MAX_SHELL_TIMEOUT_MS, Math.max(1, Math.floor(value)));
}

export interface ShellPollResult {
  session?: ShellSessionRow;
  command?: ShellCommandRow;
  logs: ShellCommandLogRow[];
}

export class ShellWaitInterruptedError extends Error {}

export interface ShellToolContext {
  threadId: string;
  runId?: string;
  stepId?: string;
  step?: number;
  pluginExecutables?: Array<{ name: string; path: string }>;
  pluginRoots?: string[];
  managedReadRoots?: string[];
  spaceRoot?: string;
  userFiles?: { source: string; mountPath: string };
}

interface ActiveCommand {
  process: ChildProcess;
  // undefined 为非 bwrap；null 表示等待原生状态管道报告隔离进程组 PID。
  sandboxPid?: number | null;
  pendingSignal?: NodeJS.Signals;
  scope: Scope;
  threadId: string;
  sessionId: string;
  commandId: string;
  workspaceRoot: string;
  cwdFile: string;
  runId?: string;
  stepId?: string;
  step: number;
  startedAt: number;
  outputBytes: number;
  redactSecrets: string[];
  cleanupPaths: string[];
  softTimer?: NodeJS.Timeout;
  hardTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  killRequested?: boolean;
  finishStarted?: boolean;
  processError?: string;
  outputWriteFailure?: unknown;
  writeChain: Promise<void>;
  done: Promise<ShellCommandRow>;
  resolveDone: (row: ShellCommandRow) => void;
  rejectDone: (error: unknown) => void;
}

function deferredCommand(): Pick<ActiveCommand, 'done' | 'resolveDone' | 'rejectDone'> {
  let resolveDone!: (row: ShellCommandRow) => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<ShellCommandRow>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  void done.catch(() => undefined);
  return { done, resolveDone, rejectDone };
}

function nowIso(): string {
  return new Date().toISOString();
}

function futureIso(ms: number | null): string | null {
  return ms == null ? null : new Date(Date.now() + ms).toISOString();
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<{ type: 'completed'; value: T } | { type: 'timeout' }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<{ type: 'timeout' }>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout({ type: 'timeout' }), timeoutMs);
  });
  return Promise.race([
    promise.then((value) => ({ type: 'completed' as const, value })),
    timeout,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function numericBytes(value: string | number): number {
  return typeof value === 'number' ? value : Number(value || 0);
}

function commandDone(status: ShellCommandRow['status']): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'killed' || status === 'timed_out' || status === 'orphaned';
}

function normalizeWaitMode(value: unknown): 'foreground' | 'background' {
  return value === 'background' ? 'background' : 'foreground';
}

function normalizeActor(value: unknown): ShellActor {
  return value === 'user' || value === 'system' ? value : 'agent';
}

function scopedSession(sessions: ShellSessionRow[]): ShellSessionRow | null {
  return sessions.find((s) => s.name === 'Default' && s.status !== 'closed' && s.status !== 'orphaned')
    ?? sessions.find((s) => s.status !== 'closed' && s.status !== 'orphaned') ?? null;
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function commandWithCwd(command: string, workspaceRoot: string, cwd: string): string {
  const root = resolve(workspaceRoot);
  const target = resolve(cwd);
  if (target === root) return command;
  return `cd ${shQuote(target)} && ${command}`;
}

function commandWithCwdCapture(command: string, cwdFile: string): string {
  return [
    command,
    '__codex_shell_status=$?',
    'set +e',
    `pwd > ${shQuote(cwdFile)}`,
    'exit "$__codex_shell_status"',
  ].join('\n');
}

async function readCapturedCwd(workspaceRoot: string, cwdFile: string): Promise<string | null> {
  try {
    const cwd = (await readFile(cwdFile, 'utf8')).trim();
    if (!cwd) return null;
    const resolved = resolve(cwd);
    return isWithin(workspaceRoot, resolved) ? resolved : null;
  } catch {
    return null;
  } finally {
    await unlink(cwdFile).catch(() => {});
  }
}

function tailText(logs: Awaited<ReturnType<typeof store.getShellCommandLogs>>, limit = LOG_TAIL_LIMIT): string {
  const text = logs.map((row) => row.chunk).join('');
  return text.length <= limit ? text : text.slice(text.length - limit);
}

function settingsSnapshot(settings: ToolSettings): Record<string, unknown> {
  return {
    sandbox: settings.sandbox,
    sandboxBackend: settings.sandboxBackend,
    shellUseHostPath: settings.shellUseHostPath,
    shellPathMode: settings.shellPathMode,
    shellPath: settings.shellPath,
    network: settings.network,
  };
}

function restoredSettings(session: ShellSessionRow, current: ToolSettings): ToolSettings {
  const snap = session.config_snapshot ?? {};
  return {
    ...current,
    workspaceRoot: session.workspace_root,
    sandbox: snap.sandbox === 'off' || snap.sandbox === 'enforce' ? snap.sandbox : current.sandbox,
    sandboxBackend:
      snap.sandboxBackend === 'auto' || snap.sandboxBackend === 'none' || snap.sandboxBackend === 'bwrap'
        ? snap.sandboxBackend
        : current.sandboxBackend,
    shellUseHostPath: typeof snap.shellUseHostPath === 'boolean' ? snap.shellUseHostPath : current.shellUseHostPath,
    shellPathMode: snap.shellPathMode === 'system' || snap.shellPathMode === 'custom' ? snap.shellPathMode : current.shellPathMode,
    shellPath: typeof snap.shellPath === 'string' ? snap.shellPath : current.shellPath,
    network: snap.network === 'enabled' || snap.network === 'disabled' ? snap.network : current.network,
  };
}

function fallbackName(owner: ShellSessionRow['owner'], index: number): string {
  if (owner === 'system') return 'Default';
  return `${owner === 'user' ? 'User' : 'Agent'} ${index}`;
}

export class ShellManager {
  private active = new Map<string, ActiveCommand>();
  private readonly outputWriteFailures: unknown[] = [];
  private readonly commandFinishFailures: unknown[] = [];
  private acceptingCommands = true;
  private startingCommands = 0;
  private readonly commandStartsDrained = new Set<() => void>();
  private shutdownPromise: Promise<void> | null = null;
  private readonly shutdownController = new AbortController();

  stopAcceptingCommands(): void {
    this.acceptingCommands = false;
    this.shutdownController.abort(new ShellWaitInterruptedError('服务正在关闭，shell 等待已中断。'));
  }

  shutdown(): Promise<void> {
    this.stopAcceptingCommands();
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this.stopAndWaitForCommands();
    return this.shutdownPromise;
  }

  private async stopAndWaitForCommands(): Promise<void> {
    await this.waitForCommandStarts();
    const activeCommands = [...this.active.values()];
    const results = await Promise.allSettled(activeCommands.map(async (active) => {
      const processEnded = active.process.exitCode !== null || active.process.signalCode !== null || !!active.processError;
      if (!active.finishStarted && !processEnded) {
        await this.kill(active.scope, active.commandId, 'server_shutdown');
      }
      await active.done;
    }));
    const failures = [
      ...results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []),
      ...this.outputWriteFailures,
      ...this.commandFinishFailures,
    ];
    if (failures.length) throw new AggregateError(failures, '关闭期间 shell 命令或输出写入未能完整结束');
  }

  private beginCommandStart(): void {
    if (!this.acceptingCommands) throw new Error('服务正在关闭，暂时不能启动新的 shell 命令');
    this.startingCommands += 1;
  }

  private finishCommandStart(): void {
    this.startingCommands -= 1;
    if (this.startingCommands !== 0) return;
    for (const resolve of this.commandStartsDrained) resolve();
    this.commandStartsDrained.clear();
  }

  private waitForCommandStarts(): Promise<void> {
    if (this.startingCommands === 0) return Promise.resolve();
    return new Promise((resolve) => this.commandStartsDrained.add(resolve));
  }

  async openSession(input: {
    scope: Scope;
    threadId: string;
    settings: ToolSettings;
    runId?: string;
    name?: string;
    owner?: ShellSessionRow['owner'];
    step?: number;
  }): Promise<ShellSessionRow> {
    const admission = deletionGate.enter({ tenantId: input.scope.tenantId, threadId: input.threadId });
    try {
      const owner = input.owner ?? 'agent';
      const name = await this.nextSessionName(input.scope, input.threadId, input.settings.workspaceRoot, owner, input.name);
      const session = await store.createShellSession(input.scope, {
        threadId: input.threadId,
        name,
        owner,
        workspaceRoot: input.settings.workspaceRoot,
        backend: input.settings.sandboxBackend,
        configSnapshot: settingsSnapshot(input.settings),
      });
      await store.addShellSessionEvent(input.scope, session.id, 'system', 'opened', { runId: input.runId ?? null });
      if (input.runId) {
        await this.emit(input.scope, input.threadId, input.runId, null, {
          type: 'shell_session_opened',
          step: input.step ?? 0,
          sessionId: session.id,
          backend: session.backend,
          workspaceRoot: session.workspace_root,
        });
      } else {
        shellBus.publish(input.threadId, {
          type: 'shell_session_opened',
          step: input.step ?? 0,
          sessionId: session.id,
          backend: session.backend,
          workspaceRoot: session.workspace_root,
        });
      }
      return session;
    } finally {
      admission.finish();
    }
  }

  async ensureDefaultSession(scope: Scope, threadId: string, settings: ToolSettings): Promise<ShellSessionRow> {
    const existing = (await store.listShellSessions(scope, threadId, settings.workspaceRoot)).find((session) => session.name === 'Default');
    return existing ?? this.openSession({ scope, threadId, settings, owner: 'system', name: 'Default' });
  }

  async reuseSession(input: { scope: Scope; threadId: string; settings: ToolSettings; sessionId?: string; runId?: string; step?: number }): Promise<ShellSessionRow> {
    const admission = deletionGate.enter({ tenantId: input.scope.tenantId, threadId: input.threadId });
    try {
      if (input.sessionId) {
        const session = await store.getShellSession(input.scope, input.sessionId);
        if (!session) throw new Error(`shell session 不存在：${input.sessionId}`);
        if (session.thread_id !== input.threadId) throw new Error('shell session 不属于当前 thread');
        if (resolve(session.workspace_root) !== resolve(input.settings.workspaceRoot)) {
          throw new Error('shell session 不属于当前 thread workspace');
        }
        if (session.deleted_at) throw new Error('shell session 已删除');
        if (session.status === 'closed' || session.status === 'orphaned') throw new Error(`shell session 当前状态为 ${session.status}`);
        return session;
      }
      const sessions = await store.listShellSessions(input.scope, input.threadId, input.settings.workspaceRoot);
      const existing = scopedSession(sessions);
      return existing ?? this.ensureDefaultSession(input.scope, input.threadId, input.settings);
    } finally {
      admission.finish();
    }
  }

  async listSessions(scope: Scope, threadId: string, settings: ToolSettings): Promise<ShellSessionRow[]> {
    await this.ensureDefaultSession(scope, threadId, settings);
    return store.listShellSessions(scope, threadId, settings.workspaceRoot);
  }

  async exec(input: {
    scope: Scope;
    sessionId: string;
    command: string;
    settings: ToolSettings;
    context: ShellToolContext;
    waitMode?: 'foreground' | 'background';
    waitTimeoutMs?: number;
    waitForTerminal?: boolean;
    abortSignal?: AbortSignal;
    softTimeoutMs?: number | null;
    hardTimeoutMs?: number | null;
    cwd?: string;
    actor?: ShellActor;
    env?: Record<string, string>;
    pluginExecutables?: Array<{ name: string; path: string }>;
    pluginRoots?: string[];
    managedReadRoots?: string[];
  }): Promise<{ command: ShellCommandRow; timedOutWaiting: boolean; tail: string }> {
    input.abortSignal?.throwIfAborted();
    this.beginCommandStart();
    let admission: ReturnType<typeof deletionGate.enter>;
    try {
      admission = deletionGate.enter({ tenantId: input.scope.tenantId, threadId: input.context.threadId });
    } catch (error) {
      this.finishCommandStart();
      throw error;
    }
    let command!: ShellCommandRow;
    let active!: ActiveCommand;
    const waitMode = input.waitMode ?? 'foreground';
    try {
      const commandText = input.command.trim();
      if (!commandText) throw new Error('command 不能为空');
      const session = await store.getShellSession(input.scope, input.sessionId);
      if (!session) throw new Error(`shell session 不存在：${input.sessionId}`);
      if (session.thread_id !== input.context.threadId) throw new Error('shell session 不属于当前 thread');
      if (resolve(session.workspace_root) !== resolve(input.settings.workspaceRoot)) {
        throw new Error('shell session 不属于当前 thread workspace');
      }
      if (session.deleted_at) throw new Error('shell session 已删除');
      const recent = await store.listShellCommandsBySession(input.scope, session.id, 10);
      const running = recent.find((cmd) => cmd.status === 'queued' || cmd.status === 'running');
      if (running) throw new Error(`shell session 正在执行命令 ${running.id}，请先 poll 或 kill；需要并发时请打开新的 session。`);

      const hardTimeoutMs = clampShellTimeoutMs(input.hardTimeoutMs, DEFAULT_HARD_TIMEOUT_MS);
      const autoSoftTimeoutMs = Math.max(1, Math.min(Math.floor(hardTimeoutMs / 2), MAX_AUTO_SOFT_TIMEOUT_MS));
      const softTimeoutMs = input.softTimeoutMs != null
        ? Math.min(clampShellTimeoutMs(input.softTimeoutMs, DEFAULT_SOFT_TIMEOUT_MS), hardTimeoutMs)
        : autoSoftTimeoutMs;
      const cwd = resolve(input.cwd || session.cwd || session.workspace_root);
      if (!isWithin(session.workspace_root, cwd)) throw new Error(`cwd 超出 workspace：${cwd}`);
      if (session.cwd !== cwd) await store.updateShellSession(input.scope, session.id, { cwd });
      command = await store.createShellCommand(input.scope, {
        sessionId: session.id,
        runId: input.context.runId ?? null,
        stepId: input.context.stepId ?? null,
        actor: input.actor ?? 'agent',
        command: commandText,
        cwd,
        waitMode,
        softTimeoutMs,
        hardTimeoutMs,
        softTimeoutAt: futureIso(softTimeoutMs),
        hardTimeoutAt: futureIso(hardTimeoutMs),
      });
      const cwdFile = resolve(session.workspace_root, `.codex-shell-cwd-${command.id}`);
      await store.updateShellSession(input.scope, session.id, { status: 'busy', lease_actor: input.actor ?? 'agent', lease_run_id: input.context.runId ?? null });
      await store.addShellSessionEvent(input.scope, session.id, input.actor ?? 'agent', 'command_started', { commandId: command.id, command: commandText });

      active = await this.spawnCommand({
        scope: input.scope,
        command,
        session,
        cwdFile,
        commandText: commandWithCwd(commandWithCwdCapture(commandText, cwdFile), session.workspace_root, cwd),
        displayCommand: commandText,
        settings: restoredSettings(session, input.settings),
        env: input.env,
        pluginExecutables: input.pluginExecutables,
        pluginRoots: input.pluginRoots,
        managedReadRoots: input.managedReadRoots,
        context: input.context,
      });
    } catch (error) {
      // 启动前尚无进程负责收尾；持久化失败并释放会话后继续抛出，不改变明确失败的语义。
      if (command && !this.active.has(command.id)) {
        await store.updateShellCommand(input.scope, command.id, {
          status: 'failed', error: (error as Error).message, ended_at: nowIso(),
        });
        const currentSession = await store.getShellSession(input.scope, input.sessionId);
        if (currentSession?.status === 'busy') {
          await store.updateShellSession(input.scope, input.sessionId, { status: 'idle', lease_actor: null, lease_run_id: null });
        }
        await this.emit(input.scope, input.context.threadId, input.context.runId, input.context.stepId ?? null, {
          type: 'shell_command_finished', step: input.context.step ?? 0, sessionId: input.sessionId,
          commandId: command.id, status: 'failed', exitCode: null, signal: null,
          durationMs: Date.now() - Date.parse(command.started_at),
        });
      }
      throw error;
    } finally {
      admission.finish();
      this.finishCommandStart();
    }
    if (waitMode === 'background') {
      return { command: await store.getShellCommand(input.scope, command.id) ?? command, timedOutWaiting: false, tail: '' };
    }

    const waitResult = input.waitForTerminal
      ? {
        type: 'completed' as const,
        value: await this.waitForCommand(input.scope, command.id, input.abortSignal).catch(async (error) => {
          if (input.abortSignal?.aborted && !this.shutdownController.signal.aborted) {
            // 只清理本次前台调用刚启动的命令；poll 别的 run/session 不获得终止权限。
            try {
              await this.kill(input.scope, command.id, 'run_cancel');
              await active.done;
            } catch (cleanupError) {
              console.warn(`前台 shell ${command.id} 取消清理失败：${(cleanupError as Error).message}`);
            }
          }
          throw error;
        }),
      }
      : await raceWithTimeout(active.done, input.waitTimeoutMs ?? DEFAULT_WAIT_MS);
    const redactSecrets = sensitiveRuntimeEnvValues(input.env);
    if (waitResult.type === 'timeout') {
      const logs = await store.getShellCommandLogs(input.scope, command.id, 0, 50);
      return {
        command: await store.getShellCommand(input.scope, command.id) ?? command,
        timedOutWaiting: true,
        tail: redactShellOutput(tailText(logs), redactSecrets),
      };
    }
    const logs = await store.getShellCommandLogTail(input.scope, command.id);
    return { command: waitResult.value, timedOutWaiting: false, tail: redactShellOutput(tailText(logs, 4000), redactSecrets) };
  }

  async poll(scope: Scope, id: string, sinceSeq = 0): Promise<ShellPollResult> {
    const command = await store.getShellCommand(scope, id);
    if (command) {
      return { command, logs: await store.getShellCommandLogs(scope, id, sinceSeq, 200) };
    }
    const session = await store.getShellSession(scope, id);
    if (!session) throw new Error(`shell session/command 不存在：${id}`);
    const commands = await store.listShellCommandsBySession(scope, session.id, 1);
    const latest = commands[0];
    return { session, command: latest, logs: latest ? await store.getShellCommandLogs(scope, latest.id, sinceSeq, 200) : [] };
  }

  /** 模型等待固定 command 的终态；UI 的 poll 仍只读取即时快照。 */
  async waitForCommand(scope: Scope, commandId: string, signal?: AbortSignal): Promise<ShellCommandRow> {
    signal?.throwIfAborted();
    this.shutdownController.signal.throwIfAborted();
    let command = await store.getShellCommand(scope, commandId);
    if (!command) throw new Error(`shell command 不存在：${commandId}`);
    // queued 可能还处于 spawn 创建阶段，先等待创建落定，不能误判成孤儿。
    if (!this.active.has(commandId) && !commandDone(command.status) && this.startingCommands) {
      let drained!: () => void;
      const starts = new Promise<void>((resolveStarts) => { drained = resolveStarts; });
      this.commandStartsDrained.add(drained);
      try {
        await this.awaitCommandValue(starts, signal);
      } finally {
        this.commandStartsDrained.delete(drained);
      }
    }
    const active = this.active.get(commandId);
    if (active) return this.awaitCommandValue(active.done, signal);
    command = await store.getShellCommand(scope, commandId);
    if (!command) throw new Error(`shell command 已删除：${commandId}`);
    signal?.throwIfAborted();
    this.shutdownController.signal.throwIfAborted();
    if (!commandDone(command.status)) {
      await store.updateShellCommand(scope, commandId, {
        status: 'orphaned',
        attention: 'process_unavailable',
        error: '无法连接此 shell 命令的执行进程，不能等待或确认执行成功。',
        ended_at: nowIso(),
      });
      const session = await store.getShellSession(scope, command.session_id);
      const [latest] = await store.listShellCommandsBySession(scope, command.session_id, 1);
      if (latest?.id === commandId && session?.status === 'busy') {
        await store.updateShellSession(scope, command.session_id, { status: 'idle', lease_actor: null, lease_run_id: null });
      }
      const orphan = await store.getShellCommand(scope, commandId);
      if (!orphan) throw new Error(`shell command 已删除：${commandId}`);
      command = orphan;
    }
    signal?.throwIfAborted();
    this.shutdownController.signal.throwIfAborted();
    return command;
  }

  private awaitCommandValue<T>(value: Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolveValue, rejectValue) => {
      const shutdownSignal = this.shutdownController.signal;
      const cleanup = () => {
        signal?.removeEventListener('abort', abort);
        shutdownSignal.removeEventListener('abort', abort);
      };
      const abort = () => {
        cleanup();
        rejectValue(signal?.aborted ? signal.reason : shutdownSignal.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      shutdownSignal.addEventListener('abort', abort, { once: true });
      value.then(
        (row) => { cleanup(); resolveValue(row); },
        (error) => { cleanup(); rejectValue(error); },
      );
      if (signal?.aborted || shutdownSignal.aborted) abort();
    });
  }

  async wait(scope: Scope, id: string, sinceSeq = 0, signal?: AbortSignal, threadId?: string): Promise<ShellPollResult> {
    const selected = await this.poll(scope, id, sinceSeq);
    const session = selected.session ?? (selected.command ? await store.getShellSession(scope, selected.command.session_id) : null);
    if (threadId && session?.thread_id !== threadId) throw new Error('shell session/command 不属于当前 thread');
    if (!selected.command) return selected;
    const command = await this.waitForCommand(scope, selected.command.id, signal);
    return { ...selected, command, logs: await store.getShellCommandLogTail(scope, command.id, sinceSeq) };
  }

  async kill(scope: Scope, commandId: string, reason = 'user_requested_kill', signal: NodeJS.Signals = 'SIGTERM'): Promise<ShellCommandRow> {
    const command = await store.getShellCommand(scope, commandId);
    if (!command) throw new Error(`shell command 不存在：${commandId}`);
    const active = this.active.get(commandId);
    if (!active) {
      if (!commandDone(command.status)) {
        await store.updateShellCommand(scope, commandId, { status: 'killed', signal, attention: reason, ended_at: nowIso() });
        await store.updateShellSession(scope, command.session_id, { status: 'idle', lease_actor: null, lease_run_id: null });
      }
      return (await store.getShellCommand(scope, commandId)) ?? command;
    }
    // 自然退出已开始收尾时，不再接纳终止请求或改写真实执行结果。
    if (!active.finishStarted) {
      active.killRequested = true;
      await store.updateShellCommand(scope, commandId, { attention: reason, signal });
      await this.emitCommandEvent(active, { type: 'shell_command_killed', step: active.step, sessionId: active.sessionId, commandId, signal, reason });
      if (!active.finishStarted && this.active.has(commandId)) {
        this.killProcess(active, signal);
        clearTimeout(active.killTimer);
        active.killTimer = setTimeout(() => {
          if (this.active.has(commandId)) this.killProcess(active, 'SIGKILL');
        }, KILL_GRACE_MS).unref();
      }
    }
    const waitResult = await raceWithTimeout(active.done, 1_000);
    if (waitResult.type === 'completed') return waitResult.value;
    return (await store.getShellCommand(scope, commandId)) ?? command;
  }

  async killRunCommands(scope: Scope, runId: string, reason = 'run_cancel'): Promise<void> {
    for (const command of await store.listRunningShellCommandsByRun(scope, runId)) {
      const completion = this.active.get(command.id)?.done;
      await this.kill(scope, command.id, reason);
      await completion;
    }
  }

  async killThreadCommands(threadIds: ReadonlySet<string>, reason = 'resource_deleted'): Promise<void> {
    const targets = [...this.active.values()].filter((command) => threadIds.has(command.threadId));
    await Promise.all(targets.map((command) => this.kill(command.scope, command.commandId, reason)));
    await Promise.all(targets.map((command) => command.done.then(() => undefined)));
  }

  async markInterruptedCommandsOrphaned(): Promise<number> {
    const running = await store.listRunningShellCommandsUnscoped();
    for (const command of running) {
      await store.updateShellCommandUnscoped(command.id, {
        status: 'orphaned',
        attention: 'server_restarted',
        error: '服务重启后无法重新连接本地 shell 进程。',
        ended_at: nowIso(),
      });
      await store.updateShellSessionUnscoped(command.session_id, { status: 'idle', lease_actor: null, lease_run_id: null });
    }
    return running.length;
  }

  private async nextSessionName(scope: Scope, threadId: string, workspaceRoot: string, owner: ShellSessionRow['owner'], requested?: string): Promise<string> {
    const sessions = await store.listShellSessions(scope, threadId, workspaceRoot);
    const used = new Set(sessions.map((session) => session.name));
    const trimmed = requested?.trim();
    if (owner === 'system') return 'Default';
    if (trimmed && trimmed !== 'Default' && !used.has(trimmed)) return trimmed;
    for (let index = 1; ; index += 1) {
      const name = fallbackName(owner, index);
      if (!used.has(name)) return name;
    }
  }

  private async spawnCommand(input: {
    scope: Scope;
    command: ShellCommandRow;
    session: ShellSessionRow;
    cwdFile: string;
    commandText: string;
    displayCommand: string;
    settings: ToolSettings;
    env?: Record<string, string>;
    pluginExecutables?: Array<{ name: string; path: string }>;
    pluginRoots?: string[];
    managedReadRoots?: string[];
    context: ShellToolContext;
  }): Promise<ActiveCommand> {
    const shellCfg = {
      backend: input.settings.sandboxBackend,
      workspaceRoot: input.session.workspace_root,
      useHostPath: input.settings.shellUseHostPath,
      envPath: shellPathForSettings(input.settings),
      shareNet: input.settings.network === 'enabled',
      env: await shellEnvironment(input.env),
      pluginExecutables: input.pluginExecutables,
      pluginRoots: input.pluginRoots,
      managedReadRoots: input.managedReadRoots,
      spaceRoot: input.context.spaceRoot,
      userFiles: input.context.userFiles,
    };
    const spec = buildShellSpawnSpec(input.commandText, shellCfg);
    await store.updateShellCommand(input.scope, input.command.id, { status: 'running' });
    if (spec.backend === 'bwrap') spec.args.unshift('--json-status-fd', '3');
    const child = spawn(spec.file, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      detached: process.platform !== 'win32',
      stdio: spec.backend === 'bwrap' ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    });

    const active: ActiveCommand = {
      ...deferredCommand(),
      process: child,
      scope: input.scope,
      threadId: input.session.thread_id,
      sessionId: input.session.id,
      commandId: input.command.id,
      workspaceRoot: input.session.workspace_root,
      cwdFile: input.cwdFile,
      runId: input.context.runId,
      stepId: input.context.stepId,
      step: input.context.step ?? 0,
      startedAt: Date.now(),
      outputBytes: 0,
      redactSecrets: sensitiveRuntimeEnvValues(input.env),
      cleanupPaths: spec.cleanupPaths ?? [],
      writeChain: Promise.resolve(),
    };
    if (spec.backend === 'bwrap') active.sandboxPid = null;
    this.active.set(input.command.id, active);

    void store.updateShellCommand(input.scope, input.command.id, { host_pid: child.pid ?? null }).catch((err) => {
      console.warn(`shell host pid update failed for ${input.command.id}: ${(err as Error).message}`);
    });
    if (spec.backend === 'bwrap') {
      const status = createInterface({ input: child.stdio[3] as Readable });
      status.on('line', (line) => {
        const info = JSON.parse(line) as { 'child-pid'?: number };
        if (info['child-pid'] === undefined) return;
        active.sandboxPid = info['child-pid'];
        if (active.pendingSignal) {
          this.killProcess(active, active.pendingSignal);
          delete active.pendingSignal;
        }
      });
    }
    child.stdout?.on('data', (chunk) => this.enqueueOutput(active, 'stdout', chunk));
    child.stderr?.on('data', (chunk) => this.enqueueOutput(active, 'stderr', chunk));
    child.once('error', (err) => {
      active.processError = err.message;
    });
    child.once('close', (code, signal) => {
      const status = active.processError ? 'failed' : code === 0 ? 'succeeded' : 'failed';
      void this.finishCommand(active, status, code, signal ?? null, active.processError).catch((error) => {
        this.commandFinishFailures.push(error);
        this.active.delete(active.commandId);
        active.rejectDone(error);
      });
    });

    await this.emitCommandEvent(active, {
      type: 'shell_command_started',
      step: active.step,
      sessionId: input.session.id,
      commandId: input.command.id,
      command: input.displayCommand,
      waitMode: input.command.wait_mode,
      startedAt: input.command.started_at,
    });

    if (!active.finishStarted && this.active.has(active.commandId) && input.command.soft_timeout_ms != null) {
      active.softTimer = setTimeout(() => void this.softTimeout(active), input.command.soft_timeout_ms);
      active.softTimer.unref();
    }
    if (!active.finishStarted && this.active.has(active.commandId) && input.command.hard_timeout_ms != null) {
      active.hardTimer = setTimeout(() => void this.hardTimeout(active), input.command.hard_timeout_ms);
      active.hardTimer.unref();
    }

    return active;
  }

  private enqueueOutput(active: ActiveCommand, stream: ShellLogStream, raw: Buffer | string): void {
    // stdout/stderr 事件可能交错到达；串行写库可以稳定 seq，并避免 max(seq)+1 并发冲突。
    active.writeChain = active.writeChain
      .then(() => this.recordOutput(active, stream, raw))
      .catch((err) => {
        if (!active.outputWriteFailure) {
          active.outputWriteFailure = err;
          this.outputWriteFailures.push(err);
        }
        console.warn(`shell output write failed for ${active.commandId}: ${(err as Error).message}`);
      });
  }

  private async recordOutput(active: ActiveCommand, stream: ShellLogStream, raw: Buffer | string): Promise<void> {
    const text = redactShellOutput(String(raw), active.redactSecrets).replace(/\u0000/g, '');
    if (!text) return;
    active.outputBytes += Buffer.byteLength(text);
    const log = await store.appendShellCommandLog(active.scope, active.commandId, stream, text);
    await store.updateShellCommand(active.scope, active.commandId, { output_bytes: active.outputBytes, last_output_at: nowIso() });
    await this.emitCommandEvent(active, {
      type: 'shell_command_output',
      step: active.step,
      sessionId: active.sessionId,
      commandId: active.commandId,
      stream,
      seq: log.seq,
      text,
    });
  }

  private async softTimeout(active: ActiveCommand): Promise<void> {
    if (!this.active.has(active.commandId)) return;
    const runtimeMs = Date.now() - active.startedAt;
    await store.updateShellCommand(active.scope, active.commandId, { attention: 'soft_timeout' });
    await this.emitCommandEvent(active, {
      type: 'shell_command_timeout',
      step: active.step,
      sessionId: active.sessionId,
      commandId: active.commandId,
      soft: true,
      runtimeMs,
      message: 'shell command 已超过软超时，仍在后台运行。',
    });
  }

  private async hardTimeout(active: ActiveCommand): Promise<void> {
    if (!this.active.has(active.commandId)) return;
    await store.updateShellCommand(active.scope, active.commandId, { attention: 'hard_timeout' });
    await this.emitCommandEvent(active, {
      type: 'shell_command_timeout',
      step: active.step,
      sessionId: active.sessionId,
      commandId: active.commandId,
      soft: false,
      runtimeMs: Date.now() - active.startedAt,
      message: 'shell command 已超过硬超时，正在终止。',
    });
    if (active.finishStarted || !this.active.has(active.commandId)) return;
    this.killProcess(active, 'SIGTERM');
    clearTimeout(active.killTimer);
    active.killTimer = setTimeout(() => {
      if (this.active.has(active.commandId)) this.killProcess(active, 'SIGKILL');
    }, KILL_GRACE_MS).unref();
  }

  private async finishCommand(
    active: ActiveCommand,
    status: 'succeeded' | 'failed' | 'killed' | 'timed_out',
    code: number | null,
    signal: string | null,
    error?: string,
  ): Promise<void> {
    if (!this.active.has(active.commandId)) return;
    if (active.finishStarted) return;
    active.finishStarted = true;
    if (active.softTimer) clearTimeout(active.softTimer);
    if (active.hardTimer) clearTimeout(active.hardTimer);
    clearTimeout(active.killTimer);
    // close 在进程退出且 stdout/stderr 流关闭后触发；等待完整写链，避免截断末尾输出。
    await active.writeChain;
    await Promise.all(active.cleanupPaths.map((path) => rm(path, { recursive: true, force: true }).catch(() => undefined)));

    const rowBefore = await store.getShellCommand(active.scope, active.commandId);
    const finalStatus = rowBefore?.attention === 'hard_timeout' ? 'timed_out' : active.killRequested ? 'killed' : status;
    const timeoutError = finalStatus === 'timed_out'
      ? `命令已超过硬超时（${Math.max(1, Math.round((rowBefore?.hard_timeout_ms ?? DEFAULT_HARD_TIMEOUT_MS) / 1000))} 秒）并被终止；如确为合法长耗时任务，请显式传入更大的 timeout_ms 或 hard_timeout_ms。`
      : null;
    await store.updateShellCommand(active.scope, active.commandId, {
      status: finalStatus,
      exit_code: code,
      signal,
      error: error ?? timeoutError,
      ended_at: nowIso(),
    });
    const finalCwd = await readCapturedCwd(active.workspaceRoot, active.cwdFile);
    const session = await store.getShellSession(active.scope, active.sessionId);
    const terminalSession = !!session?.deleted_at || session?.status === 'closed' || session?.status === 'closing' || session?.status === 'orphaned';
    await store.updateShellSession(active.scope, active.sessionId, {
      // 关闭/孤儿化是 session 的终态；迟到的进程退出事件不能把它改回 idle。
      ...(terminalSession ? {} : { status: 'idle' }),
      lease_actor: null,
      lease_run_id: null,
      ...(finalCwd ? { cwd: finalCwd } : {}),
    });
    const row = (await store.getShellCommand(active.scope, active.commandId)) ?? rowBefore;
    await this.emitCommandEvent(active, {
      type: 'shell_command_finished',
      step: active.step,
      sessionId: active.sessionId,
      commandId: active.commandId,
      status: finalStatus,
      exitCode: code,
      signal,
      durationMs: Date.now() - active.startedAt,
    });
    if (row) active.resolveDone(row);
    this.active.delete(active.commandId);
  }

  private killProcess(active: ActiveCommand, signal: NodeJS.Signals): void {
    // 先通知隔离进程组，让任务执行退出处理并写完输出；不能提前杀死 bwrap 监控进程。
    if (active.sandboxPid === null && signal !== 'SIGKILL') {
      active.pendingSignal = signal;
      return;
    }
    const pid = active.sandboxPid ?? active.process.pid;
    if (!pid) return;
    try {
      if (process.platform === 'win32') active.process.kill(signal);
      else process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      try {
        process.kill(pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  }

  private async emitCommandEvent(active: ActiveCommand, event: AgentEvent): Promise<void> {
    await this.emit(active.scope, active.threadId, active.runId, active.stepId ?? null, event);
  }

  private async emit(scope: Scope, threadId: string, runId: string | undefined, stepId: string | null, event: AgentEvent): Promise<void> {
    shellBus.publish(threadId, event);
    if (runId) {
      void runTraceWriter.writeAgentEvent(runId, stepId, event).catch((error) => {
        console.warn(`写入 run ${runId} shell trace 失败：${(error as Error).message}`);
      });
      runBus.publish(runId, event);
    }
  }
}

export const shellManager = new ShellManager();

export function parseWaitMode(value: unknown): 'foreground' | 'background' {
  return normalizeWaitMode(value);
}

export function parseShellActor(value: unknown): ShellActor {
  return normalizeActor(value);
}

export function formatCommandResult(input: { command: ShellCommandRow; timedOutWaiting?: boolean; tail?: string; logs?: ShellCommandLogRow[] }): string {
  const command = input.command;
  const logsTail = input.tail ?? (input.logs ? tailText(input.logs, 4000) : '');
  const tail = redactShellOutput(logsTail.trim());
  if (input.timedOutWaiting) {
    return [
      `shell command 仍在运行：${command.id}`,
      `session: ${command.session_id}`,
      `status: ${command.status}`,
      `后续使用 shell_poll(id="${command.id}") 等待终态，或 shell_kill(commandId="${command.id}") 终止。`,
      tail ? `最近输出：\n${tail}` : '',
    ].filter(Boolean).join('\n');
  }
  return [
    `shell command: ${command.id}`,
    `session: ${command.session_id}`,
    `status: ${command.status}`,
    command.exit_code != null ? `exit_code: ${command.exit_code}` : '',
    command.signal ? `signal: ${command.signal}` : '',
    command.error ? `error: ${command.error}` : '',
    tail ? `输出：\n${tail}` : '（无输出）',
  ].filter(Boolean).join('\n');
}
