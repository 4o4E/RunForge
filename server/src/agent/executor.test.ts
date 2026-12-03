import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { mkdtemp, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeRun } from './executor.js';
import { MemoryStore } from '../store/memoryStore.js';
import { store as defaultStore } from '../store/index.js';
import type { Provider } from '../llm/types.js';
import type { AgentEvent } from './types.js';
import { config } from '../config.js';
import { maskPlaceholder } from './compaction.js';
import type { ToolSettings } from '../settings.js';
import { maybeGenerateThreadTitleAfterFirstRun } from './threadTitle.js';
import type { AppliedRunInput, Scope, StepAggregate } from '../store/types.js';
import { ProviderRunner } from '../llm/providerRunner.js';
import { MemoryProviderObservationRepository } from '../llm/observability/repository.js';
import { BusinessPluginRegistry } from '../businessPlugins/registry.js';
import { BusinessPluginRuntimeService } from '../businessPlugins/runtime.js';
import { createBusinessPluginSelection } from '../businessPlugins/cordis.js';
import { createSpaceRuntimeLock } from '../plugins/lock.js';
import { abortRunExecution, notifyRunActivity, waitForRunActivity, waitForRunExecution } from './executionControl.js';
import { getRunRuntimeEnv, setRunRuntimeEnv } from '../external/runtimeEnv.js';

const scope: Scope = { tenantId: 'default', userId: 'us_test' };

let testWorkspace = '';

before(async () => {
  testWorkspace = await mkdtemp(join(tmpdir(), 'runforge-executor-'));
});

after(async () => {
  await rm(testWorkspace, { recursive: true, force: true });
});

function testToolSettings(overrides: Partial<ToolSettings> = {}): ToolSettings {
  return {
    sandbox: 'enforce',
    sandboxBackend: 'bwrap',
    workspaceRoot: testWorkspace,
    shellEnabled: true,
    shellUseHostPath: true,
    shellPathMode: 'system',
    shellPath: process.env.PATH ?? '',
    pipIndexUrl: 'https://pypi.tuna.tsinghua.edu.cn/simple',
    npmRegistry: 'https://registry.npmmirror.com/',
    network: 'enabled',
    shellDeny: [],
    maxOutput: 40000,
    ...overrides,
  };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('等待条件超时');
}

type TestAssistantResult = Pick<StepAggregate, 'toolCalls'> & Partial<Omit<StepAggregate, 'toolCalls' | 'startedAt' | 'endedAt' | 'durationMs'>>;

async function saveAssistantResult(
  store: MemoryStore,
  threadId: string,
  runId: string,
  idx: number,
  result: TestAssistantResult,
): Promise<{ stepId: string; assistantId: number }> {
  const step = await store.createStep(scope, runId, idx);
  const startedAt = new Date().toISOString();
  const endedAt = new Date().toISOString();
  const assistantId = await store.saveStepResult(scope, step.id, {
    ...result,
    reasoning: result.reasoning ?? null,
    output: result.output ?? null,
    usage: result.usage ?? null,
    streamStats: result.streamStats ?? null,
    finishReason: result.finishReason ?? null,
    rawFinishReason: result.rawFinishReason ?? null,
    startedAt,
    reasoningStartedAt: result.reasoningStartedAt ?? null,
    endedAt,
    durationMs: Date.parse(endedAt) - Date.parse(startedAt),
  });
  return { stepId: step.id, assistantId };
}

async function captureWarnings(fn: () => Promise<void>): Promise<string[]> {
  const original = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return warnings;
}

class NextStepMemoryStore extends MemoryStore {
  private readonly pending = new Map<string, Array<{ inputId: string; version: number; content: string }>>();
  private version = 0;

  async enqueue(scopeValue: Scope, runId: string, content: string): Promise<void> {
    const run = await this.getRun(scopeValue, runId);
    assert.equal(run?.external_input_open, true, 'run 应处于 next_step 接纳窗口');
    this.version += 1;
    const list = this.pending.get(runId) ?? [];
    list.push({ inputId: `ri_test_${this.version}`, version: this.version, content });
    this.pending.set(runId, list);
    if (run) run.input_version = this.version;
    notifyRunActivity(runId);
  }

  override async applyPendingRunInputs(scopeValue: Scope, runId: string): Promise<AppliedRunInput[]> {
    const run = await this.getRun(scopeValue, runId);
    if (!run) return [];
    const inputs = this.pending.get(runId) ?? [];
    this.pending.delete(runId);
    const applied: AppliedRunInput[] = [];
    for (const input of inputs) {
      const messageId = await this.addMessage(scopeValue, run.thread_id, runId, null, {
        role: 'user',
        content: input.content,
      });
      applied.push({ ...input, messageId });
    }
    return applied;
  }

  override async closeExternalInputAndApplyPending(scopeValue: Scope, runId: string) {
    const closed = await super.closeExternalInputAndApplyPending(scopeValue, runId);
    if (!closed.closed) return closed;
    const inputs = await this.applyPendingRunInputs(scopeValue, runId);
    if (inputs.length) {
      const run = await this.getRun(scopeValue, runId);
      if (run) run.external_input_open = true;
    }
    return { closed: true, inputs };
  }
}

// 一个先调用工具、再直接输出最终汇报的 provider。
function scriptedProvider(): Provider {
  let turn = 0;
  return {
    name: 'scripted',
    async completeStream() {
      turn += 1;
      if (turn === 1) {
        return { content: null, toolCalls: [{ id: 'call_1', name: 'glob', arguments: '{"pattern":"**/*.json"}' }] };
      }
      return { content: 'all done', toolCalls: [] };
    },
  };
}

function truncatedStreamProvider(state: { retryMessages: string[] }): Provider {
  let turn = 0;
  return {
    name: 'fake-truncated-stream',
    async completeStream(messages, _tools, onDelta) {
      turn += 1;
      if (turn === 1) {
        onDelta({ content: '第一段半截' });
        onDelta({ content: '，停在这里' });
        return {
          content: '第一段半截，停在这里',
          toolCalls: [],
          finishReason: 'length',
          rawFinishReason: 'max_output_tokens',
        };
      }
      state.retryMessages = messages.map((message) => `${message.role}:${message.content ?? ''}`);
      return { content: '继续后的完整收尾', toolCalls: [], finishReason: 'stop' };
    },
  };
}

test('executeRun: runs the loop across steps and finalizes', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'find json files');

  const published: AgentEvent[] = [];
  await executeRun(run.id, {
    store,
    provider: scriptedProvider(),
    publish: (_id, e) => published.push(e),
    hardStepCap: 5,
    toolSettings: testToolSettings(),
    contextSettings: { modelContextWindow: 50_000, contextBudget: 25_000, contextBudgetSource: 'test-model-settings' },
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, 'all done');

  // 两步：第一步调用工具，第二步直接输出最终汇报。
  const types = published
    .filter((e) => e.type !== 'stream_stats' && e.type !== 'usage_update')
    .map((e) => `${e.step}:${e.type}`);
  assert.deepEqual(types, [
    '1:step_start',
    '1:tool_call',
    '1:tool_result',
    '2:step_start',
    '2:final',
  ]);
  const usage = published.filter((e): e is Extract<AgentEvent, { type: 'usage_update' }> => e.type === 'usage_update');
  assert.deepEqual(usage.map((e) => e.step), [1, 2]);
  assert.ok(usage.every((e) => e.estContextTokens !== undefined && e.contextBudget === 25_000));
  const stats = published.filter((e): e is Extract<AgentEvent, { type: 'stream_stats' }> => e.type === 'stream_stats');
  assert.ok(stats.some((e) => e.totals.outputChars >= 'all done'.length));
  assert.ok(stats.some((e) => e.totals.toolInputChars > 0));
  assert.ok(stats.some((e) => e.totals.toolOutputChars > 0));

  // 对话会持久化为：用户消息、glob 的 assistant/tool 消息、最终 assistant 消息。
  const msgs = await store.loadThreadMessages(scope, thread.id);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
});

test('executeRun: 使用 run 的空间配置副本限定工具和上下文预算', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const observed: { tools: string[] } = { tools: [] };
  const provider: Provider = {
    name: 'space-snapshot',
    async completeStream(_messages, tools) {
      observed.tools = tools.map((tool) => tool.name);
      return { content: 'snapshot applied', toolCalls: [], finishReason: 'stop' };
    },
  };
  const run = await store.createRun(scope, thread.id, 'use snapshot', {
    modelRef: 'main:model-a',
    spaceConfigSnapshot: {
      schemaVersion: 3,
      spaceId: thread.space_id,
      mode: 'web',
      promptTemplate: 'SPACE-SNAPSHOT-SECOND\n\nSPACE-SNAPSHOT-FIRST',
      model: {
        modelRef: 'main:model-a',
        allowedModelRefs: ['main:model-a'],
        contextWindow: 40_000,
        contextBudget: 12_345,
        contextBudgetSource: 'space-config',
      },
      capabilities: { tools: ['file_read'], mcpServers: [], runtime: [] },
      external: { allowTrustedPrompt: false, allowNextStep: false },
    },
    runtimeCapabilitiesSnapshot: {
      allowedCapabilities: [],
      llm: { enabled: false, defaultModelId: '', models: [] },
      image: { enabled: false, defaultModelId: '', models: [] },
      video: { enabled: false, defaultModelId: '', models: [] },
    },
  });
  const published: AgentEvent[] = [];
  await executeRun(run.id, {
    store,
    provider,
    publish: (_id, event) => published.push(event),
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  assert.deepEqual(observed.tools, ['file_read']);
  const usage = published.find((event): event is Extract<AgentEvent, { type: 'usage_update' }> => event.type === 'usage_update');
  assert.equal(usage?.contextBudget, 12_345);
});

test('executeRun: 按 plugin_lock 装配并激活 tenant 业务 Skill', async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), 'runforge-executor-business-source-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'runforge-executor-business-workspace-'));
  const pluginRoot = join(sourceRoot, scope.tenantId, 'crm');
  const skillRoot = join(pluginRoot, 'skills', 'customer-query');
  await mkdir(skillRoot, { recursive: true });
  await writeFile(join(skillRoot, 'SKILL.md'), [
    '---',
    'name: customer-query',
    'description: Query the reviewed tenant CRM.',
    '---',
    '# Customer query instructions',
  ].join('\n'));
  await writeFile(join(pluginRoot, 'runforge.plugin.yaml'), [
    'schemaVersion: 1',
    'id: crm',
    'description: CRM business plugin.',
    'skills:',
    '  - id: customer-query',
    '    path: skills/customer-query',
  ].join('\n'));

  const registry = new BusinessPluginRegistry([sourceRoot]);
  const [definition] = await registry.list(scope.tenantId);
  assert.ok(definition);
  const runtime = new BusinessPluginRuntimeService();
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const lock = createSpaceRuntimeLock({
    tenantId: scope.tenantId,
    spaceId: thread.space_id,
    configVersion: 1,
    plugins: [createBusinessPluginSelection(definition)],
  });
  const run = await store.createRun(scope, thread.id, 'query customer', {
    modelRef: 'main:model-a',
    pluginLock: lock,
    spaceConfigSnapshot: {
      schemaVersion: 1,
      spaceId: thread.space_id,
      mode: 'web',
      systemPrompt: '',
      model: {
        modelRef: 'main:model-a',
        allowedModelRefs: ['main:model-a'],
        contextWindow: 40_000,
        contextBudget: 20_000,
        contextBudgetSource: 'space-config',
      },
      capabilities: { tools: ['skill_activate'], mcpServers: [], businessPlugins: ['crm'], runtime: [] },
      external: { allowTrustedPrompt: false, allowNextStep: false },
    },
  });
  let turn = 0;
  let sawCatalog = false;
  let sawInstructions = false;
  try {
    await executeRun(run.id, {
      store,
      provider: {
        name: 'business-skill',
        async completeStream(messages) {
          turn += 1;
          if (turn === 1) {
            sawCatalog = messages.some((message) => message.content?.includes('business:crm/customer-query'));
            return {
              content: null,
              toolCalls: [{ id: 'business_skill', name: 'skill_activate', arguments: '{"id":"business:crm/customer-query"}' }],
            };
          }
          sawInstructions = messages.some((message) => message.role === 'tool' && message.content?.includes('# Customer query instructions'));
          return { content: 'business skill done', toolCalls: [] };
        },
      },
      publish: () => {},
      hardStepCap: 3,
      toolSettings: testToolSettings({ workspaceRoot }),
      businessPluginRegistry: registry,
      businessPluginRuntime: runtime,
      businessPluginSecretResolver: async () => ({}),
    });
    assert.equal((await store.getRun(scope, run.id))?.status, 'done');
    assert.equal(sawCatalog, true);
    assert.equal(sawInstructions, true);
    assert.match(
      await readFile(join(workspaceRoot, '.agents/runforge-workload-sdk/index.mjs'), 'utf8'),
      /RunForgeWorkloadClient/,
    );
    assert.deepEqual((await store.getRun(scope, run.id))?.runtime_state.skillIds, ['business:crm/customer-query']);
  } finally {
    await runtime.dispose();
    await rm(sourceRoot, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test('executeRun: 空业务插件选择会清理工作目录中的旧插件链接', async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'runforge-executor-empty-business-'));
  const stalePluginRoot = join(workspaceRoot, 'plugins', 'stale-plugin');
  await mkdir(stalePluginRoot, { recursive: true });
  await writeFile(join(stalePluginRoot, 'stale.txt'), 'stale');

  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const lock = createSpaceRuntimeLock({
    tenantId: scope.tenantId,
    spaceId: thread.space_id,
    configVersion: 1,
    plugins: [],
  });
  const run = await store.createRun(scope, thread.id, 'run without business plugins', {
    pluginLock: lock,
    spaceConfigSnapshot: {
      schemaVersion: 1,
      spaceId: thread.space_id,
      mode: 'web',
      systemPrompt: '',
      model: {
        modelRef: 'main:model-a',
        allowedModelRefs: ['main:model-a'],
        contextWindow: 40_000,
        contextBudget: 20_000,
        contextBudgetSource: 'space-config',
      },
      capabilities: { tools: [], mcpServers: [], businessPlugins: [], runtime: [] },
      external: { allowTrustedPrompt: false, allowNextStep: false },
    },
  });
  const runtime = new BusinessPluginRuntimeService();
  try {
    await executeRun(run.id, {
      store,
      provider: {
        name: 'empty-business-plugin-selection',
        async completeStream() {
          return { content: 'done', toolCalls: [] };
        },
      },
      publish: () => {},
      hardStepCap: 3,
      toolSettings: testToolSettings({ workspaceRoot }),
      businessPluginRuntime: runtime,
    });

    assert.equal((await store.getRun(scope, run.id))?.status, 'done');
    assert.equal(existsSync(stalePluginRoot), false);
  } finally {
    await runtime.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test('内置选择控制真实请求、激活与会话文件，按需目录随下一轮工具变化', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  for (const mode of ['web', 'external'] as const) {
    const web = mode === 'web';
    const run = await store.createRun(scope, thread.id, '用图表说明结果', {
      spaceConfigSnapshot: {
        schemaVersion: 3, spaceId: thread.space_id, mode, promptTemplate: '{{skills.catalog}}',
        model: { modelRef: 'main:model-a', allowedModelRefs: ['main:model-a'], contextWindow: 40000, contextBudget: 20000, contextBudgetSource: 'space-config' },
        capabilities: { builtinSkills: web ? ['builtin:chart-selection'] : [], tools: ['skill_activate', 'file_read'], mcpServers: [], businessPlugins: [], runtime: [] },
        external: { allowTrustedPrompt: false, allowNextStep: false, ...(!web && { toolLoading: { mode: 'on_demand', initialTools: ['skill_activate'] } }) },
      },
    });
    let turns = 0;
    await executeRun(run.id, { store, hardStepCap: 3, toolSettings: testToolSettings(), publish: () => {},
      provider: { name: 'observe-selection', async completeStream(messages, tools) {
        const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
        assert.equal(existsSync(join(testWorkspace, '.agents/skills/chart-selection/SKILL.md')), web);
        assert.equal(system.includes('右侧工作文件预览面板'), web);
        assert.equal(system.includes('builtin:chart-selection'), web);
        assert.equal(system.includes('- skill_activate:'), false);
        if (++turns === 1) {
          assert.equal(system.includes('- file_read:'), !web);
          return { content: null, toolCalls: [
            { id: 'chart', name: 'skill_activate', arguments: '{"id":"builtin:chart-selection"}' },
            ...(!web ? [{ id: 'read', name: 'tools_activate', arguments: '{"names":["file_read"]}' }] : []),
          ] };
        }
        assert.equal(system.includes('# Chart Selection'), web);
        assert.equal(messages.some((m) => m.role === 'tool' && m.content?.includes('未找到 skill')), !web);
        assert.ok(tools.some((t) => t.name === 'file_read'));
        assert.doesNotMatch(system, /- file_read:/);
        return { content: '完成', toolCalls: [] };
      } },
    });
    assert.equal((await store.getRun(scope, run.id))?.output, '完成');
    assert.equal(turns, 2);
  }
});

test('executeRun: external 空间即使模型伪造 ask_user 调用也不会进入等待状态', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  let turn = 0;
  let observedSystemPrompt = '';
  const provider: Provider = {
    name: 'external-ask-user-guard',
    async completeStream(messages) {
      observedSystemPrompt = messages.find((message) => message.role === 'system')?.content ?? '';
      turn += 1;
      if (turn === 1) {
        return {
          content: null,
          toolCalls: [{ id: 'call_external_ask', name: 'ask_user', arguments: '{"question":"继续吗？"}' }],
          finishReason: 'tool-calls',
        };
      }
      return { content: '按合理假设完成', toolCalls: [], finishReason: 'stop' };
    },
  };
  const run = await store.createRun(scope, thread.id, 'external input', {
    modelRef: 'main:model-a',
    spaceConfigSnapshot: {
      schemaVersion: 1,
      spaceId: thread.space_id,
      mode: 'external',
      systemPrompt: '',
      model: {
        modelRef: 'main:model-a',
        allowedModelRefs: ['main:model-a'],
        contextWindow: 40_000,
        contextBudget: 20_000,
        contextBudgetSource: 'space-config',
      },
      capabilities: { tools: ['file_read'], mcpServers: [], runtime: [] },
      external: {
        allowTrustedPrompt: true,
        allowNextStep: false,
        trustedPrompt: 'TRUSTED-CALLER-MARKER',
      },
    },
    runtimeCapabilitiesSnapshot: {
      allowedCapabilities: [],
      llm: { enabled: false, defaultModelId: '', models: [] },
      image: { enabled: false, defaultModelId: '', models: [] },
      video: { enabled: false, defaultModelId: '', models: [] },
    },
  });
  const published: AgentEvent[] = [];
  await executeRun(run.id, {
    store,
    provider,
    publish: (_id, event) => published.push(event),
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  assert.equal((await store.getRun(scope, run.id))?.status, 'done');
  assert.match(observedSystemPrompt, /TRUSTED-CALLER-MARKER/);
  assert.equal(published.some((event) => event.type === 'user_question'), false);
  assert.ok(published.some((event) => event.type === 'tool_result' && /未被当前 run 的空间配置授权/.test(event.result)));
});

test('executeRun: 正常结束前原子吸收 next_step 输入并继续下一轮', async () => {
  const store = new NextStepMemoryStore();
  const thread = await store.createThread(scope);
  let runId = '';
  let turn = 0;
  let secondTurnSawInput = false;
  let firstTurnSawArtifact = false;
  let materializations = 0;
  const provider: Provider = {
    name: 'external-next-step',
    async completeStream(messages) {
      turn += 1;
      const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
      assert.doesNotMatch(system, /右侧工作文件预览面板|builtin:chart-selection/);
      assert.match(system, /图片理解规则/);
      assert.equal(materializations, turn, 'provider 调用前应完成当前输入的 artifact materialize');
      if (turn === 1) {
        firstTurnSawArtifact = messages.some((message) => message.role === 'user' && message.content?.includes('ar_executor_input'));
        await store.enqueue(scope, runId, '请同时补充回滚方案');
        return { content: '第一版结果', toolCalls: [], finishReason: 'stop' };
      }
      secondTurnSawInput = messages.some((message) => message.role === 'user' && message.content === '请同时补充回滚方案');
      return { content: '已补充回滚方案的最终结果', toolCalls: [], finishReason: 'stop' };
    },
  };
  const run = await store.createRun(scope, thread.id, '制定发布方案', {
    modelRef: 'main:model-a',
    spaceConfigSnapshot: {
      schemaVersion: 1,
      spaceId: thread.space_id,
      mode: 'external',
      systemPrompt: '',
      model: {
        modelRef: 'main:model-a',
        allowedModelRefs: ['main:model-a'],
        contextWindow: 40_000,
        contextBudget: 20_000,
        contextBudgetSource: 'space-config',
      },
      capabilities: { tools: [], mcpServers: [], builtinSkills: [], runtime: [] },
      external: { allowTrustedPrompt: false, allowNextStep: true },
    },
  });
  runId = run.id;

  const published: AgentEvent[] = [];
  await executeRun(run.id, {
    store,
    provider,
    publish: (_id, event) => published.push(event),
    hardStepCap: 3,
    toolSettings: testToolSettings(),
    materializeRunArtifacts: async () => {
      materializations += 1;
      return [{ id: 'ar_executor_input', name: 'input.txt', mimeType: 'text/plain', size: 5 }];
    },
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(turn, 2);
  assert.equal(materializations, 2);
  assert.equal(firstTurnSawArtifact, true);
  assert.equal(secondTurnSawInput, true);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, '已补充回滚方案的最终结果');
  assert.equal(finished?.external_input_open, false);
  assert.equal(published.filter((event) => event.type === 'external_input_applied').length, 1);
  const persistedMessages = (await store.loadRawThreadMessages(scope, thread.id, { runId: run.id }))
    .map((message) => [message.role, message.content]);
  assert.match(persistedMessages[0]?.[1] ?? '', /ar_executor_input/);
  assert.deepEqual(
    persistedMessages.slice(1),
    [
      ['assistant', '第一版结果'],
      ['user', '请同时补充回滚方案'],
      ['assistant', '已补充回滚方案的最终结果'],
    ],
  );
});

test('thread title: uses first input as fallback and generates for an empty-title branch', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '修复登录页提交后没有响应的问题');
  assert.equal((await store.listThreads(scope))[0]?.fallback_title, '修复登录页提交后没有响应的问题');
  await store.setRunStatus(scope, run.id, 'done', { output: '已经从表单提交链路修复根因。' });

  const updated = await maybeGenerateThreadTitleAfterFirstRun(scope, run.id, {
    store,
    provider: {
      name: 'title-provider',
      async completeStream() {
        return { content: '登录提交无响应修复', toolCalls: [] };
      },
    },
  });

  assert.equal(updated?.title, '登录提交无响应修复');

  const titledRun = await store.createRun(scope, thread.id, '继续优化样式');
  await store.setRunStatus(scope, titledRun.id, 'done', { output: 'done' });
  const skipped = await maybeGenerateThreadTitleAfterFirstRun(scope, titledRun.id, {
    store,
    provider: {
      name: 'unused-title-provider',
      async completeStream() {
        throw new Error('第二轮不应该生成标题');
      },
    },
  });
  assert.equal(skipped, null);
  assert.equal((await store.getThread(scope, thread.id))?.title, '登录提交无响应修复');

  const untitledThread = await store.createThread(scope);
  const firstRun = await store.createRun(scope, untitledThread.id, '杭州到余姚这一块，夏天玩水或者漂流都有哪些地方可以玩');
  await store.setRunStatus(scope, firstRun.id, 'done', { output: '沿线有多个玩水点。' });
  const secondRun = await store.createRun(scope, untitledThread.id, '我的意思是这一块找一个地方玩，而不是一路玩过去');
  assert.equal((await store.getThread(scope, untitledThread.id))?.fallback_title, '杭州到余姚这一块，夏天玩水或者漂流都有哪些地方可以玩');
  await store.setRunStatus(scope, secondRun.id, 'done', { output: '更适合选余姚四明山一带。' });
  const backfilled = await maybeGenerateThreadTitleAfterFirstRun(scope, secondRun.id, {
    store,
    provider: {
      name: 'branch-title-provider',
      async completeStream(messages) {
        assert.match(messages[1]?.content ?? '', /我的意思是这一块找一个地方玩/);
        return { content: '余姚玩水地点选择', toolCalls: [] };
      },
    },
  });
  assert.equal(backfilled?.title, '余姚玩水地点选择');
});

test('thread title: keeps generated title and fallback concise for the sidebar', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '请帮我分析跨平台对话模型优化方案，以及后续落地建议');
  await store.setRunStatus(scope, run.id, 'done', { output: '建议从上下文、路由和评估三个方向优化。' });

  const updated = await maybeGenerateThreadTitleAfterFirstRun(scope, run.id, {
    store,
    provider: {
      name: 'verbose-title-provider',
      async completeStream() {
        return { content: '请帮我分析跨平台对话模型优化方案，以及后续落地建议', toolCalls: [] };
      },
    },
  });

  assert.equal(updated?.title, '跨平台对话模型优化方案');

  const fallbackThread = await store.createThread(scope);
  const fallbackRun = await store.createRun(scope, fallbackThread.id, '楼下50米洗车，建议直接开车还是走路');
  await store.setRunStatus(scope, fallbackRun.id, 'done', { output: '建议直接走路。' });

  const fallback = await maybeGenerateThreadTitleAfterFirstRun(scope, fallbackRun.id, {
    store,
    provider: {
      name: 'empty-title-provider',
      async completeStream() {
        return { content: '', toolCalls: [] };
      },
    },
  });

  assert.equal(fallback?.title, '楼下50米洗车');
});

test('thread title: extracts concise title from json-like provider output', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '整理Ubuntu 24安装NVIDIA驱动的步骤');
  await store.setRunStatus(scope, run.id, 'done', { output: '按驱动版本和安全启动状态拆分步骤。' });

  const updated = await maybeGenerateThreadTitleAfterFirstRun(scope, run.id, {
    store,
    provider: {
      name: 'json-title-provider',
      async completeStream() {
        return { content: '```json\n{"title":"Ubuntu 24 安装驱动"}\n```', toolCalls: [] };
      },
    },
  });

  assert.equal(updated?.title, 'Ubuntu 24 安装驱动');
});

test('executeRun: 使用独立标题 Provider 生成对话标题并记录观测', async () => {
  const store = new MemoryStore();
  const observations = new MemoryProviderObservationRepository();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '规划一次杭州周边漂流');
  let agentCalls = 0;
  let titleCalls = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'agent-provider',
      async completeStream() {
        agentCalls += 1;
        return { content: '推荐去安吉漂流。', toolCalls: [] };
      },
    },
    providerDescriptor: { provider: 'agent-provider', model: 'agent-model', retries: 0 },
    titleProvider: {
      name: 'title-provider',
      async completeStream() {
        titleCalls += 1;
        return { content: '杭州周边漂流规划', toolCalls: [] };
      },
    },
    titleProviderDescriptor: { provider: 'title-provider', model: 'title-model', retries: 0 },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
    generateThreadTitle: true,
    providerRunner: new ProviderRunner(observations, null),
  });

  await waitUntil(async () => (await store.getThread(scope, thread.id))?.title === '杭州周边漂流规划');
  assert.equal((await store.getThread(scope, thread.id))?.title, '杭州周边漂流规划');
  assert.equal(agentCalls, 1);
  assert.equal(titleCalls, 1);
  assert.deepEqual(
    [...observations.invocations.values()].map((item) => [item.purpose, item.provider, item.model]),
    [
      ['agent', 'agent-provider', 'agent-model'],
      ['title', 'title-provider', 'title-model'],
    ],
  );
});

test('executeRun: 删除可中止并等待后台标题模型请求', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '生成一个后台标题');
  let titleStartedResolve!: () => void;
  const titleStarted = new Promise<void>((resolve) => { titleStartedResolve = resolve; });
  let titleAborted = false;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'agent-provider',
      async completeStream() {
        return { content: '任务完成。', toolCalls: [] };
      },
    },
    titleProvider: {
      name: 'blocking-title-provider',
      async completeStream(_messages, _tools, _onDelta, options) {
        const signal = options?.abortSignal;
        assert.ok(signal);
        titleStartedResolve();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            titleAborted = true;
            reject(signal.reason);
          }, { once: true });
        });
        throw new Error('标题请求没有被取消');
      },
    },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
    generateThreadTitle: true,
    providerRunner: new ProviderRunner(new MemoryProviderObservationRepository(), null),
  });

  await titleStarted;
  let released = false;
  const waiting = waitForRunExecution(run.id).then(() => { released = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(released, false);
  assert.equal(abortRunExecution(run.id, '对话已删除'), true);
  await waiting;
  assert.equal(titleAborted, true);
});

test('executeRun: persists streamed text and terminal stream status for replay', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'stream a final answer');
  const published: AgentEvent[] = [];

  await executeRun(run.id, {
    store,
    provider: {
      name: 'streaming-final',
      async completeStream(_messages, _tools, onDelta) {
        onDelta({ reasoning: '想' });
        onDelta({ content: 'he' });
        onDelta({ content: 'llo' });
        return { content: 'hello', reasoning: '想', toolCalls: [] };
      },
    },
    publish: (_id, e) => published.push(e),
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  const events = await store.getEvents(scope, run.id);
  const textEvents = events.filter((e): e is Extract<AgentEvent, { type: 'llm_delta' }> => e.type === 'llm_delta');
  assert.deepEqual(textEvents.map((e) => e.text), ['hello']);
  assert.equal(textEvents.map((e) => e.text).join(''), 'hello');
  assert.equal(events.filter((e) => e.type === 'reasoning').length, 1);
  assert.ok(events.some((e) => e.type === 'stream_stats' && e.stage === 'done' && e.totals.outputChars === 5));
  assert.equal(events.at(-1)?.type, 'final');
  assert.ok(published.some((e) => e.type === 'llm_delta' && e.text === 'he'));
});

test('executeRun: retries a pre-delta stream failure without switching to non-streaming', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '重试流式传输');
  const published: AgentEvent[] = [];
  let streamCalls = 0;

  const warnings = await captureWarnings(async () => {
    await executeRun(run.id, {
      store,
      provider: {
        name: 'stream-only',
        async completeStream(_messages, _tools, onDelta) {
          streamCalls += 1;
          if (streamCalls === 1) throw new Error('first stream request failed');
          onDelta({ content: 'recovered' });
          return { content: 'recovered', toolCalls: [] };
        },
      },
      publish: (_id, event) => published.push(event),
      hardStepCap: 3,
      toolSettings: testToolSettings(),
    });
  });

  const events = await store.getEvents(scope, run.id);
  assert.equal(streamCalls, 2);
  assert.equal((await store.getRun(scope, run.id))?.status, 'done');
  assert.equal(events.some((event) => event.type === 'stream_retry'), false);
  assert.equal(published.some((event) => event.type === 'stream_retry'), false);
  assert.ok(published.some((event) => event.type === 'llm_delta' && event.text === 'recovered'));
  assert.ok(warnings.some((line) => line.includes('首个增量前失败') && line.includes('first stream request failed')));
});

test('executeRun: injects the current workspace root into the LLM context', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'clone a repo');
  let systemText = '';

  await executeRun(run.id, {
    store,
    provider: {
      name: 'capture-context',
      async completeStream(messages) {
        systemText = messages.filter((m) => m.role === 'system').map((m) => m.content ?? '').join('\n');
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  assert.match(systemText, /持久工作区根目录/);
  assert.match(systemText, new RegExp(testWorkspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(systemText, /\/home\/user/);
  assert.match(systemText, /\/tmp/);
  assert.match(systemText, /临时产物和当前会话文件写入工作区/);
  assert.match(systemText, /右侧工作文件预览面板/);
  assert.match(systemText, /用户跨会话文件目录: 已禁用/);
});

test('executeRun: injects the unified workload token at run startup', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'check datasource env', {
    runtimeCapabilitiesSnapshot: {
      allowedCapabilities: ['datasource.credentials'],
      llm: { enabled: false, defaultModelId: '', models: [] },
      image: { enabled: false, defaultModelId: '', models: [] },
      video: { enabled: false, defaultModelId: '', models: [] },
    },
  });
  let sawRuntimeContext = false;
  let sawSkillReusedRunEnv = false;
  let turn = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'database-runtime-env',
      async completeStream(messages) {
        turn += 1;
        if (turn === 1) {
          sawRuntimeContext = messages.some((message) => (
            message.role === 'system'
            && (message.content ?? '').includes('统一运行资源环境（run 级）')
            && (message.content ?? '').includes('WORKLOAD_TOKEN=已注入')
          ));
          return {
            content: null,
            toolCalls: [{
              id: 'skill_1',
              name: 'skill_activate',
              arguments: '{"id":"builtin:database-access"}',
            }],
          };
        }
        sawSkillReusedRunEnv = messages.some((message) => (
          message.role === 'tool'
          && (message.content ?? '').includes('数据库访问运行环境已在 run 初始化时注入')
        ));
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
    workloadRuntimeEnv: async () => ({
      env: {
        WORKLOAD_TOKEN: 'wlt_test_runtime',
        RUNFORGE_RUNTIME_API_BASE: 'http://localhost:8080/api/runtime',
        DATASOURCE_ID: 'ds_test',
        DATASOURCE_PROFILE: 'readonly',
      },
      summary: [
        '统一运行资源环境（run 级）:',
        '- WORKLOAD_TOKEN=已注入',
        '- DATASOURCE_ID=ds_test',
      ].join('\n'),
    }),
  });

  assert.equal(sawRuntimeContext, true);
  assert.equal(sawSkillReusedRunEnv, true);
});

test('executeRun: activates a skill while native tools remain loaded', async () => {
  const skillRoot = join(testWorkspace, '.agents', 'skills', 'data-analysis');

  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'use a skill');
  const published: AgentEvent[] = [];
  const toolNamesByTurn: string[][] = [];
  let firstSystemText = '';
  let firstUserText = '';
  let secondSystemText = '';
  let secondToolText = '';
  let turn = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'skill-aware',
      async completeStream(messages, tools) {
        turn += 1;
        toolNamesByTurn.push(tools.map((tool) => tool.name).sort());
        const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content ?? '').join('\n');
        if (turn === 1) {
          firstSystemText = systemText;
          firstUserText = messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
          return {
            content: null,
            toolCalls: [
              { id: 'skill_1', name: 'skill_activate', arguments: '{"id":"builtin:data-analysis"}' },
              { id: 'read_1', name: 'file_read', arguments: JSON.stringify({ path: join(skillRoot, 'SKILL.md') }) },
            ],
          };
        }
        secondSystemText = systemText;
        secondToolText = messages.filter((m) => m.role === 'tool').map((m) => m.content ?? '').join('\n');
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: (_id, e) => published.push(e),
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  assert.match(firstSystemText, /builtin:data-analysis:/);
  assert.equal(firstUserText, 'use a skill');
  assert.match(secondSystemText, /builtin:data-analysis/);
  assert.match(secondSystemText, /当前 run 的 Skill 激活结果/);
  assert.match(secondSystemText, /# Data Analysis/);
  assert.ok(toolNamesByTurn[0].includes('shell'));
  assert.ok(toolNamesByTurn[0].includes('skill_activate'));
  assert.ok(toolNamesByTurn[1].includes('file_read'));
  assert.ok(toolNamesByTurn[1].includes('skill_activate'));
  assert.ok(toolNamesByTurn[1].includes('shell'));
  const activated = published.find((e) => e.type === 'skill_activated');
  assert.equal(activated?.type, 'skill_activated');
  assert.equal(activated?.type === 'skill_activated' ? activated.name : '', 'data-analysis');
  const msgs = await store.loadThreadMessages(scope, thread.id);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant']);
  assert.equal(msgs[0].content, 'use a skill');
  assert.equal(msgs[2].toolCallId, 'skill_1');
  assert.equal(msgs[2].collapsed, 'masked');
  assert.doesNotMatch(msgs[2].content ?? '', /# Data Analysis/);
  assert.equal(msgs[3].toolCallId, 'read_1');
  assert.equal(msgs.some((m) => m.role === 'system' && (m.content ?? '').includes('已激活 Skill')), false);
  assert.equal(published.some((event) => event.type === 'compaction'), false);
  assert.equal((await store.getRun(scope, run.id))?.status, 'done');
});

test('executeRun: managed skill catalog does not alter user input', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '测试：做一个example ppt');
  let userText = '';
  let systemText = '';

  await executeRun(run.id, {
    store,
    provider: {
      name: 'capture-skill-catalog',
      async completeStream(messages) {
        userText = messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
        systemText = messages.filter((m) => m.role === 'system').map((m) => m.content ?? '').join('\n');
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  assert.match(systemText, /builtin:data-analysis:/);
  assert.doesNotMatch(systemText, /user:ppt-master/);
  assert.equal(userText, '测试：做一个example ppt');
  const msgs = await store.loadThreadMessages(scope, thread.id);
  assert.equal(msgs[0].content, '测试：做一个example ppt');
});

test('executeRun: resumed runs expose the skill catalog in system prompt and preserve persisted user input', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'resume needs skill list');
  await store.addMessage(scope, thread.id, run.id, null, { role: 'user', content: 'resume needs skill list' });
  let userText = '';
  let systemText = '';

  await executeRun(run.id, {
    store,
    provider: {
      name: 'capture-resumed-skill-catalog',
      async completeStream(messages) {
        userText = messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
        systemText = messages.filter((m) => m.role === 'system').map((m) => m.content ?? '').join('\n');
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  assert.match(systemText, /builtin:data-analysis:/);
  assert.equal(userText, 'resume needs skill list');
  const msgs = await store.loadThreadMessages(scope, thread.id);
  assert.equal(msgs[0].content, 'resume needs skill list');
});

test('executeRun: skill activation instructions do not leak into the next run history', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run1 = await store.createRun(scope, thread.id, 'activate skill');
  let turn = 0;
  await executeRun(run1.id, {
    store,
    provider: {
      name: 'activate-then-finish',
      async completeStream() {
        turn += 1;
        if (turn === 1) return { content: null, toolCalls: [{ id: 'skill_1', name: 'skill_activate', arguments: '{"id":"builtin:data-analysis"}' }] };
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  const run2 = await store.createRun(scope, thread.id, 'new run');
  let secondRunSystemText = '';
  let secondRunContext = '';
  await executeRun(run2.id, {
    store,
    provider: {
      name: 'capture-next-run',
      async completeStream(messages) {
        secondRunSystemText = messages.filter((m) => m.role === 'system').map((m) => m.content ?? '').join('\n');
        secondRunContext = messages.map((m) => m.content ?? '').join('\n');
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  assert.match(secondRunSystemText, /builtin:data-analysis:/);
  assert.equal(secondRunSystemText.includes('# Data Analysis'), false);
  assert.equal(secondRunContext.includes('# Data Analysis'), false);
});

test('executeRun: MCP tools load only after current-run activation and unload in the next run', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const mcpSettings = {
    servers: [{
      id: 'browser',
      label: 'Browser MCP',
      description: '控制真实浏览器完成页面操作。',
      enabled: true,
      url: 'https://example.com/mcp',
      bearerToken: '',
      headers: [],
      timeoutMs: 60_000,
      maxOutput: 40_000,
    }],
  };
  const extraTools = Array.from({ length: 80 }, (_, index) => ({
    serverId: 'browser',
    serverLabel: 'Browser MCP',
    originalName: `browser_tool_${index}_${'x'.repeat(20)}`,
    mappedName: `mcp__browser__browser_tool_${index}_${'x'.repeat(20)}`,
    description: `浏览器工具 ${index}`,
    parameters: { type: 'object' },
  }));
  const mcpToolLoader = async () => ({
    server: mcpSettings.servers[0],
    tools: [{
      serverId: 'browser',
      serverLabel: 'Browser MCP',
      originalName: 'open_page',
      mappedName: 'mcp__browser__open_page',
      description: '打开页面',
      parameters: { type: 'object', properties: { url: { type: 'string' } } },
    }, ...extraTools],
  });

  const run1 = await store.createRun(scope, thread.id, '使用浏览器');
  const run1Tools: string[][] = [];
  let run1UserText = '';
  let run1SystemText = '';
  let activationResult = '';
  let turn = 0;
  await executeRun(run1.id, {
    store,
    provider: {
      name: 'mcp-activation',
      async completeStream(messages, tools) {
        turn += 1;
        run1Tools.push(tools.map((tool) => tool.name));
        if (turn === 1) {
          run1UserText = messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
          return { content: null, toolCalls: [{ id: 'mcp_1', name: 'mcp_activate', arguments: '{"id":"browser"}' }] };
        }
        run1SystemText = messages.filter((message) => message.role === 'system').map((message) => message.content ?? '').join('\n');
        activationResult = messages.find((message) => message.role === 'tool' && message.toolCallId === 'mcp_1')?.content ?? '';
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings({ maxOutput: 1_000 }),
    mcpSettings,
    mcpToolLoader,
  });

  assert.equal(run1UserText, '使用浏览器');
  assert.equal(run1Tools[0].includes('mcp__browser__open_page'), false);
  assert.equal(run1Tools[0].includes('mcp_activate'), true);
  assert.equal(run1Tools[1].includes('mcp__browser__open_page'), true);
  assert.match(run1SystemText, /browser: 控制真实浏览器完成页面操作/);
  assert.doesNotMatch(run1SystemText, /当前 run 已激活能力/);
  assert.equal(activationResult.length, 1_000);
  assert.match(activationResult, /工具策略已截断/);
  assert.deepEqual((await store.getRun(scope, run1.id))?.runtime_state.mcpServerIds, ['browser']);

  const run2 = await store.createRun(scope, thread.id, '下一轮不使用浏览器');
  let run2Tools: string[] = [];
  let run2SystemText = '';
  await executeRun(run2.id, {
    store,
    provider: {
      name: 'mcp-unloaded',
      async completeStream(messages, tools) {
        run2Tools = tools.map((tool) => tool.name);
        run2SystemText = messages.filter((message) => message.role === 'system').map((message) => message.content ?? '').join('\n');
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 2,
    toolSettings: testToolSettings(),
    mcpSettings,
    mcpToolLoader,
  });

  assert.equal(run2Tools.includes('mcp__browser__open_page'), false);
  assert.match(run2SystemText, /browser: 控制真实浏览器完成页面操作/);
});

test('executeRun: starts async subagents and allows cross-run polling', async () => {
  const store = new MemoryStore();
  const observations = new MemoryProviderObservationRepository();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'delegate review');
  const published: AgentEvent[] = [];
  const subagentPrompts: string[] = [];
  let parentTurn = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'subagent-aware',
      async completeStream(messages) {
        const prompt = messages.map((m) => m.content ?? '').join('\n');
        if (prompt.includes('异步只读推理型 subagent')) {
          subagentPrompts.push(prompt);
          await new Promise((resolve) => setTimeout(resolve, 30));
          return { content: '没有发现阻塞风险。', toolCalls: [] };
        }
        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            content: null,
            toolCalls: [
              {
                id: 'sub_1',
                name: 'subagent_run',
                arguments: JSON.stringify({
                  runtimeProfileId: 'readonly',
                  skillNames: ['data-analysis'],
                  task: '审查 executor 的 subagent 分支。',
                  expectedOutput: '只输出风险和证据。',
                }),
              },
              {
                id: 'sub_2',
                name: 'subagent_run',
                arguments: JSON.stringify({
                  runtimeProfileId: 'readonly',
                  task: '检查是否需要补充 subagent 异步测试。',
                  expectedOutput: '列出测试建议。',
                }),
              },
            ],
          };
        }
        return { content: '已启动两个 subagent。', toolCalls: [] };
      },
    },
    publish: (_id, e) => published.push(e),
    hardStepCap: 4,
    toolSettings: testToolSettings(),
    providerRunner: new ProviderRunner(observations, null),
  });

  const started = published.find((e) => e.type === 'subagent_started');
  assert.equal(started?.type, 'subagent_started');
  assert.deepEqual(started?.type === 'subagent_started' ? started.skillNames : [], ['data-analysis']);
  assert.equal((await store.getRun(scope, run.id))?.status, 'done');

  let msgs = await store.loadThreadMessages(scope, thread.id);
  const subagentStartResult = msgs.find((m) => m.role === 'tool' && m.toolCallId === 'sub_1')?.content ?? '';
  assert.match(subagentStartResult, /subagentRunId: sr_/);
  assert.match(subagentStartResult, /status: running/);
  assert.doesNotMatch(subagentStartResult, /没有发现阻塞风险/);

  await waitUntil(() => published.filter((e) => e.type === 'subagent_finished').length === 2);
  assert.match(subagentPrompts.join('\n'), /# Data Analysis/);
  const rows = await store.listSubagentRunsByThread(scope, thread.id);
  assert.equal(rows.length, 2);
  assert.equal(rows.every((row) => row.status === 'done'), true);
  assert.match(rows[0].output ?? '', /没有发现阻塞风险/);
  const purposes = [...observations.invocations.values()].map((item) => item.purpose);
  assert.equal(purposes.filter((purpose) => purpose === 'agent').length, 2);
  assert.equal(purposes.filter((purpose) => purpose === 'subagent').length, 2);

  const run2 = await store.createRun(scope, thread.id, 'poll previous subagent');
  let pollTurn = 0;
  await executeRun(run2.id, {
    store,
    provider: {
      name: 'subagent-poller',
      async completeStream(messages) {
        pollTurn += 1;
        if (pollTurn === 1) {
          const history = messages.map((m) => m.content ?? '').join('\n');
          const subagentRunId = history.match(/subagentRunId: (sr_[A-Za-z0-9]+)/)?.[1] ?? rows[0].id;
          return {
            content: null,
            toolCalls: [{ id: 'poll_1', name: 'subagent_poll', arguments: JSON.stringify({ subagentRunId }) }],
          };
        }
        return { content: '已读取上一个 run 的 subagent 结果。', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 4,
    toolSettings: testToolSettings(),
  });

  assert.equal((await store.getRun(scope, run2.id))?.status, 'done');
  msgs = await store.loadThreadMessages(scope, thread.id);
  const pollResult = msgs.find((m) => m.role === 'tool' && m.toolCallId === 'poll_1')?.content ?? '';
  assert.match(pollResult, /status: done/);
  assert.match(pollResult, /没有发现阻塞风险/);
});

test('executeRun: writer subagent can use scheduled write tools and poll waits for completion', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'delegate writer');
  const outputPath = join(testWorkspace, 'writer-subagent.txt');
  let parentTurn = 0;
  let writerTurn = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'writer-subagent',
      async completeStream(messages) {
        const prompt = messages.map((m) => m.content ?? '').join('\n');
        if (prompt.includes('异步 writer subagent')) {
          writerTurn += 1;
          if (writerTurn === 1) {
            return {
              content: null,
              toolCalls: [{
                id: 'write_1',
                name: 'file_write',
                arguments: JSON.stringify({ path: outputPath, content: 'writer subagent output\n' }),
              }],
            };
          }
          return { content: `writer file done: ${outputPath}`, toolCalls: [] };
        }

        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            content: null,
            toolCalls: [{
              id: 'sub_1',
              name: 'subagent_run',
              arguments: JSON.stringify({
                runtimeProfileId: 'writer',
                task: '创建 writer-subagent.txt。',
                expectedOutput: '返回产物路径。',
              }),
            }],
          };
        }

        const history = messages.map((m) => m.content ?? '').join('\n');
        const subagentRunId = history.match(/subagentRunId: (sr_[A-Za-z0-9]+)/)?.[1];
        if (parentTurn === 2 && subagentRunId) {
          return {
            content: null,
            toolCalls: [{ id: 'poll_1', name: 'subagent_poll', arguments: JSON.stringify({ subagentRunId }) }],
          };
        }

        return { content: '已确认 writer subagent 产物。', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 6,
    toolSettings: testToolSettings(),
  });

  assert.equal((await store.getRun(scope, run.id))?.status, 'done');
  assert.equal(await readFile(outputPath, 'utf8'), 'writer subagent output\n');
  const rows = await store.listSubagentRunsByThread(scope, thread.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].runtime_profile_id, 'writer');
  assert.equal(rows[0].status, 'done');
  assert.match(rows[0].output ?? '', /工具执行摘要 \/ Tool execution summary:/);
  assert.match(rows[0].output ?? '', /file_write/);

  const msgs = await store.loadThreadMessages(scope, thread.id);
  const pollResult = msgs.find((m) => m.role === 'tool' && m.toolCallId === 'poll_1')?.content ?? '';
  assert.match(pollResult, /status: done/);
  assert.match(pollResult, /writer file done:/);
});

test('executeRun: one default subagent poll waits without another parent provider turn', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'wait for slow subagent');
  const published: AgentEvent[] = [];
  let parentTurn = 0;
  let release!: () => void;
  const childGate = new Promise<void>((resolve) => { release = resolve; });
  const executing = executeRun(run.id, {
    store,
    provider: {
      name: 'slow-subagent',
      async completeStream(messages) {
        const prompt = messages.map((m) => m.content ?? '').join('\n');
        if (prompt.includes('异步只读推理型 subagent')) {
          await childGate;
          return { content: '慢速 subagent 已完成。', toolCalls: [] };
        }
        parentTurn += 1;
        if (parentTurn === 1) return { content: null, toolCalls: [{ id: 'sub_1', name: 'subagent_run', arguments: JSON.stringify({ task: '慢速检查。' }) }] };
        if (parentTurn === 2) {
          const subagentRunId = prompt.match(/subagentRunId: (sr_[A-Za-z0-9]+)/)?.[1];
          assert.ok(subagentRunId);
          return { content: null, toolCalls: [{ id: 'poll_1', name: 'subagent_poll', arguments: JSON.stringify({ subagentRunId }) }] };
        }
        const poll = messages.find((m) => m.role === 'tool' && m.toolCallId === 'poll_1');
        assert.match(poll?.content ?? '', /status: done/);
        assert.match(poll?.content ?? '', /慢速 subagent 已完成/);
        return { content: '已汇总慢速 subagent 结果。', toolCalls: [] };
      },
    },
    publish: (_id, event) => published.push(event),
    hardStepCap: 4,
    toolSettings: testToolSettings(),
  });
  try {
    await waitUntil(() => published.some((event) => event.type === 'tool_call' && event.id === 'poll_1'));
    assert.equal(parentTurn, 2);
    assert.equal(published.some((event) => event.type === 'tool_result' && event.id === 'poll_1'), false);
  } finally {
    release();
    await executing;
  }
  assert.equal(parentTurn, 3);
  assert.equal((await store.getRun(scope, run.id))?.status, 'done');
  assert.equal(published.some((event) => event.type === 'progress_stalled'), false);
  assert.equal(published.filter((event) => event.type === 'tool_result' && event.id === 'poll_1').length, 1);
});

test('executeRun: repeated subagent directory calls cannot bypass the loop guard', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'list pending subagents');
  const published: AgentEvent[] = [];
  let turn = 0;
  let release!: () => void;
  const childGate = new Promise<void>((resolve) => { release = resolve; });
  try {
    await executeRun(run.id, {
      store,
      provider: {
        name: 'directory-loop',
        async completeStream(messages) {
          if (messages.some((message) => message.content?.includes('异步只读推理型 subagent'))) {
            await childGate;
            return { content: '检查完成。', toolCalls: [] };
          }
          turn += 1;
          return turn === 1
            ? { content: null, toolCalls: [{ id: 'start', name: 'subagent_run', arguments: '{"task":"保持 pending"}' }] }
            : { content: null, toolCalls: [{ id: `list_${turn}`, name: 'subagent_list', arguments: '{}' }] };
        },
      },
      publish: (_id, event) => published.push(event),
      hardStepCap: 10,
      toolSettings: testToolSettings(),
    });
    assert.equal(turn, 4);
    assert.equal((await store.getRun(scope, run.id))?.status, 'waiting_for_user');
    assert.equal(published.filter((event) => event.type === 'tool_result' && event.name === 'subagent_list').length, 3);
    assert.equal(published.some((event) => event.type === 'progress_stalled'), true);
  } finally {
    release();
    await waitForRunExecution(run.id);
  }
});

test('executeRun: pending subagent wait wakes for each real next_step without false loop guard', async () => {
  const store = new NextStepMemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '等子任务，同时接收输入', {
    modelRef: 'main:model-a',
    spaceConfigSnapshot: {
      schemaVersion: 1, spaceId: thread.space_id, mode: 'external', systemPrompt: '',
      model: { modelRef: 'main:model-a', allowedModelRefs: ['main:model-a'], contextWindow: 40_000, contextBudget: 20_000, contextBudgetSource: 'space-config' },
      capabilities: { tools: ['subagent_run', 'subagent_poll'], mcpServers: [], runtime: [] },
      external: { allowTrustedPrompt: false, allowNextStep: true },
    },
  });
  const published: AgentEvent[] = [];
  let turn = 0;
  let release!: () => void;
  const childGate = new Promise<void>((resolve) => { release = resolve; });
  const executing = executeRun(run.id, {
    store,
    provider: {
      name: 'next-step-wait',
      async completeStream(messages) {
        const prompt = messages.map((message) => message.content ?? '').join('\n');
        if (prompt.includes('异步只读推理型 subagent')) {
          await childGate;
          return { content: '子任务终态结论。', toolCalls: [] };
        }
        turn += 1;
        if (turn === 1) return { content: null, toolCalls: [{ id: 'start', name: 'subagent_run', arguments: '{"task":"检查"}' }] };
        if (turn <= 5) {
          for (let input = 1; input < turn - 1; input++) assert.ok(messages.some((message) => message.role === 'user' && message.content === `新证据 ${input}`));
          const subagentRunId = prompt.match(/subagentRunId: (sr_[A-Za-z0-9]+)/)?.[1];
          return { content: null, toolCalls: [{ id: `poll_${turn}`, name: 'subagent_poll', arguments: JSON.stringify({ subagentRunId }) }] };
        }
        assert.match(messages.find((message) => message.toolCallId === 'poll_5')?.content ?? '', /status: done/);
        return { content: '已处理全部输入与结论。', toolCalls: [] };
      },
    },
    publish: (_id, event) => published.push(event),
    hardStepCap: 7,
    toolSettings: testToolSettings(),
  });
  try {
    for (let input = 1; input <= 3; input++) {
      await waitUntil(() => published.some((event) => event.type === 'tool_call' && event.id === `poll_${input + 1}`));
      await store.enqueue(scope, run.id, `新证据 ${input}`);
      await waitUntil(() => published.some((event) => event.type === 'external_input_applied' && event.version === input));
    }
    await waitUntil(() => published.some((event) => event.type === 'tool_call' && event.id === 'poll_5'));
    assert.equal(turn, 5);
  } finally {
    release();
    await executing;
  }
  assert.equal((await store.getRun(scope, run.id))?.status, 'done');
  assert.equal(turn, 6);
  assert.equal(published.some((event) => event.type === 'progress_stalled'), false);
});

test('run activity subscription rejects cancellation and removes listeners on wake and dispose', async () => {
  const controller = new AbortController();
  const activity = waitForRunActivity(['run-a', 'run-b'], controller.signal);
  notifyRunActivity('run-b');
  await activity.promise;
  const canceled = waitForRunActivity(['run-a'], controller.signal);
  const reason = new Error('取消等待');
  controller.abort(reason);
  await assert.rejects(canceled.promise, (error) => error === reason);
  activity.dispose();
  canceled.dispose();
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('executeRun: another run waits for a live same-thread subagent from its original parent', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const first = await store.createRun(scope, thread.id, 'start child');
  let release!: () => void;
  const childGate = new Promise<void>((resolve) => { release = resolve; });
  let firstTurn = 0;
  await executeRun(first.id, {
    store,
    provider: {
      name: 'start-live-child',
      async completeStream(messages) {
        if (messages.some((message) => message.content?.includes('异步只读推理型 subagent'))) {
          await childGate;
          return { content: '原 parent 的真实终态结果。', toolCalls: [] };
        }
        firstTurn += 1;
        return firstTurn === 1
          ? { content: null, toolCalls: [{ id: 'start', name: 'subagent_run', arguments: '{"task":"跨 run 检查"}' }] }
          : { content: '已启动，不代表完成。', toolCalls: [] };
      },
    },
    publish: () => {}, hardStepCap: 3, toolSettings: testToolSettings(),
  });
  const [child] = await store.listSubagentRunsByThread(scope, thread.id);
  assert.equal(child.status, 'running');
  const second = await store.createRun(scope, thread.id, 'wait previous child');
  const events: AgentEvent[] = [];
  let turns = 0;
  const executing = executeRun(second.id, {
    store,
    provider: {
      name: 'cross-run-wait',
      async completeStream(messages) {
        turns += 1;
        if (turns === 1) return { content: null, toolCalls: [{ id: 'poll_previous', name: 'subagent_poll', arguments: JSON.stringify({ subagentRunId: child.id }) }] };
        assert.match(messages.find((message) => message.toolCallId === 'poll_previous')?.content ?? '', /status: done[\s\S]*原 parent 的真实终态结果/);
        return { content: '已读取终态。', toolCalls: [] };
      },
    },
    publish: (_id, event) => events.push(event), hardStepCap: 3, toolSettings: testToolSettings(),
  });
  try {
    await waitUntil(() => events.some((event) => event.type === 'tool_call' && event.id === 'poll_previous'));
    assert.equal(turns, 1);
  } finally {
    release();
    await executing;
    await waitForRunExecution(first.id);
  }
  assert.equal(turns, 2);
  assert.equal((await store.getRun(scope, second.id))?.status, 'done');
});

test('executeRun: orphan subagent is terminal error only after thread visibility check', async () => {
  const store = new MemoryStore();
  const ownerThread = await store.createThread(scope);
  const ownerRun = await store.createRun(scope, ownerThread.id, 'old parent');
  const ownerStep = await store.createStep(scope, ownerRun.id, 1);
  const orphan = await store.createSubagentRun(scope, { parentRunId: ownerRun.id, parentStepId: ownerStep.id, taskAssignment: { task: 'interrupted' } });
  await store.setRunStatus(scope, ownerRun.id, 'done');
  for (const [thread, visible] of [[await store.createThread(scope), false], [ownerThread, true]] as const) {
    const run = await store.createRun(scope, thread.id, 'read child');
    let turns = 0;
    await executeRun(run.id, {
      store,
      provider: {
        name: 'orphan-poll',
        async completeStream(messages) {
          turns += 1;
          if (turns === 1) return { content: null, toolCalls: [{ id: 'poll_orphan', name: 'subagent_poll', arguments: JSON.stringify({ subagentRunId: orphan.id }) }] };
          const text = messages.find((message) => message.toolCallId === 'poll_orphan')?.content ?? '';
          assert.match(text, visible ? /status: error[\s\S]*没有可连接的活动执行/ : /当前 thread 无权读取/);
          return { content: '已报告实际状态。', toolCalls: [] };
        },
      },
      publish: () => {}, hardStepCap: 3, toolSettings: testToolSettings(),
    });
    assert.equal((await store.getSubagentRun(scope, orphan.id))?.status, visible ? 'error' : 'running');
  }
});

test('executeRun: stale orphan observation cannot overwrite a completed subagent result', async () => {
  let childId = '';
  let reads = 0;
  class CompletionRaceStore extends MemoryStore {
    override async getSubagentRun(s: Scope, id: string) {
      const row = await super.getSubagentRun(s, id);
      if (id === childId && row?.status === 'running' && ++reads === 2) {
        const snapshot = { ...row };
        await super.finishSubagentRun(s, id, {
          status: 'done', output: 'completed before orphan transition', usage: { totalTokens: 7 },
        });
        return snapshot;
      }
      return row;
    }
  }
  const store = new CompletionRaceStore();
  const thread = await store.createThread(scope);
  const owner = await store.createRun(scope, thread.id, 'old parent');
  const child = await store.createSubagentRun(scope, { parentRunId: owner.id, taskAssignment: { task: 'previous child' } });
  childId = child.id;
  await store.setRunStatus(scope, owner.id, 'done');
  const run = await store.createRun(scope, thread.id, 'read previous result');
  const events: AgentEvent[] = [];
  let turns = 0;
  await executeRun(run.id, {
    store,
    provider: {
      name: 'completion-race',
      async completeStream() {
        return ++turns === 1
          ? { content: null, toolCalls: [{ id: 'poll_race', name: 'subagent_poll', arguments: JSON.stringify({ subagentRunId: child.id }) }] }
          : { content: 'result received', toolCalls: [] };
      },
    },
    publish: (_id, event) => events.push(event), hardStepCap: 3, toolSettings: testToolSettings(),
  });
  const finished = await store.getSubagentRun(scope, child.id);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, 'completed before orphan transition');
  assert.deepEqual(finished?.usage, { totalTokens: 7 });
  const result = events.find((event) => event.type === 'tool_result' && event.id === 'poll_race');
  assert.ok(result?.type === 'tool_result');
  assert.match(result.result, /status: done[\s\S]*completed before orphan transition/);
});

test('executeRun: completion history failure still releases an owned OS resource', async () => {
  const thread = await defaultStore.createThread(scope);
  const run = await defaultStore.createRun(scope, thread.id, 'cleanup on publication failure');
  const handle = await open(join(testWorkspace, `${run.id}-owned-resource`), 'w');
  const getHistorySteps = defaultStore.getHistorySteps;
  defaultStore.getHistorySteps = async (...args) => {
    if (args[1] === run.id && (await defaultStore.getRun(args[0], args[1]))?.status === 'error') {
      throw new Error('completion-history-unavailable');
    }
    return getHistorySteps.apply(defaultStore, args);
  };
  try {
    await assert.rejects(executeRun(run.id, {
      scope,
      provider: { name: 'transport-failure', async completeStream() { throw new Error('transport unavailable'); } },
      providerDescriptor: { provider: 'transport-failure', model: 'offline', retries: 0 },
      publish: () => {}, hardStepCap: 1, generateThreadTitle: false, traceWriter: null,
      toolSettings: testToolSettings(),
      workloadRuntimeEnv: async () => ({ env: { WORKLOAD_TOKEN: 'wlt_test_cleanup' }, summary: '' }),
      releaseRuntimeResources: async () => { await handle.close(); return 1; },
    }), /completion-history-unavailable/);
    await assert.rejects(handle.stat(), { code: 'EBADF' });
  } finally {
    defaultStore.getHistorySteps = getHistorySteps;
    await handle.close();
  }
});

test('executeRun: canceled terminal wait pairs every tool and preserves interruption trace tail', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'cancel child wait');
  const events: AgentEvent[] = [];
  let turns = 0;
  let release!: () => void;
  const childGate = new Promise<void>((resolve) => { release = resolve; });
  const executing = executeRun(run.id, {
    store,
    provider: {
      name: 'cancel-wait',
      async completeStream(messages) {
        const prompt = messages.map((message) => message.content ?? '').join('\n');
        if (prompt.includes('异步只读推理型 subagent')) {
          await childGate;
          return { content: '不应伪造为正常完成。', toolCalls: [] };
        }
        turns += 1;
        if (turns === 1) return { content: null, toolCalls: [{ id: 'start', name: 'subagent_run', arguments: '{"task":"等待取消"}' }] };
        const subagentRunId = prompt.match(/subagentRunId: (sr_[A-Za-z0-9]+)/)?.[1];
        return { content: null, toolCalls: [
          { id: 'poll_cancel', name: 'subagent_poll', arguments: JSON.stringify({ subagentRunId }) },
          { id: 'not_executed', name: 'subagent_list', arguments: '{}' },
        ] };
      },
    },
    publish: (_id, event) => events.push(event), hardStepCap: 4, toolSettings: testToolSettings(),
  });
  try {
    await waitUntil(() => events.some((event) => event.type === 'tool_call' && event.id === 'poll_cancel'));
    assert.equal(abortRunExecution(run.id), true);
    await executing;
    assert.equal((await store.getRun(scope, run.id))?.status, 'canceled');
    assert.equal(turns, 2);
    const messages = await store.loadThreadMessages(scope, thread.id);
    for (const id of ['poll_cancel', 'not_executed']) {
      const results = messages.filter((message) => message.role === 'tool' && message.toolCallId === id);
      assert.equal(results.length, 1);
      assert.match(results[0].content ?? '', /中断/);
      assert.equal(events.filter((event) => event.type === 'tool_result' && event.id === id).length, 1);
    }
    assert.equal(await store.getLastCompletedStepIndex(scope, run.id), 2);
  } finally {
    release();
    await executing;
    await waitForRunExecution(run.id);
  }
});

test('executeRun: streams tool input stats without double counting final tool args', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'update plan via streamed tool args');
  const args = JSON.stringify({ phase: 'reporting', next: '汇报结果' });
  const published: AgentEvent[] = [];
  let turn = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'stream-tool-input',
      async completeStream(_messages, _tools, onDelta) {
        turn += 1;
        if (turn > 1) return { content: 'done', toolCalls: [] };
        onDelta({ toolInputStart: { id: 'plan_1', name: 'update_plan' } });
        onDelta({ toolInputDelta: { id: 'plan_1', name: 'update_plan', delta: args.slice(0, 12) } });
        onDelta({ toolInputDelta: { id: 'plan_1', name: 'update_plan', delta: args.slice(12) } });
        return { content: null, toolCalls: [{ id: 'plan_1', name: 'update_plan', arguments: args }] };
      },
    },
    publish: (_id, e) => published.push(e),
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  const stats = published.filter((e): e is Extract<AgentEvent, { type: 'stream_stats' }> => e.type === 'stream_stats');
  const maxToolInputChars = Math.max(...stats.map((e) => e.totals.toolInputChars));
  assert.equal(maxToolInputChars, Array.from(args).length);
});

test('executeRun: update_plan turn does not finalize until a no-tool final answer', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'write a final report and close the plan');
  const sameTurnText = '计划已收口，下一轮输出最终报告。';
  const finalText = '完整分析报告\n\n结论：所有步骤已经完成。';
  const published: AgentEvent[] = [];
  let turns = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'answer-then-plan',
      async completeStream() {
        turns += 1;
        if (turns > 1) return { content: finalText, toolCalls: [] };
        return {
          content: sameTurnText,
          toolCalls: [
            {
              id: 'plan_done',
              name: 'update_plan',
              arguments: JSON.stringify({
                phase: 'completed',
                plan: [{ text: '完成分析报告', status: 'done' }],
                next: '已完成',
              }),
            },
          ],
        };
      },
    },
    publish: (_id, e) => published.push(e),
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(turns, 2);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, finalText);
  assert.equal(finished?.goal_state?.phase, 'completed');
  assert.equal(published.some((event) => event.type === 'final' && event.output === finalText), true);
  assert.equal(published.some((event) => event.type === 'final' && event.output === sameTurnText), false);

  const msgs = await store.loadThreadMessages(scope, thread.id);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(msgs[1]?.content, sameTurnText);
  assert.equal(msgs[2]?.toolCallId, 'plan_done');
  assert.equal(msgs[3]?.content, finalText);
});

test('executeRun: auto-completes the final report plan item without a second summary turn', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'produce a report');
  const finalText = '## 完整报告\n\n这里是完整可见的最终内容。';
  const published: AgentEvent[] = [];
  let turns = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'auto-report-step',
      async completeStream() {
        turns += 1;
        if (turns === 1) {
          return {
            content: null,
            toolCalls: [
              {
                id: 'plan_1',
                name: 'update_plan',
                arguments: JSON.stringify({
                  phase: 'reporting',
                  plan: [
                    { text: '完成分析', status: 'done' },
                    { text: '汇总结果并汇报', status: 'doing', autoComplete: true },
                  ],
                  next: '输出最终报告',
                }),
              },
            ],
          };
        }
        return { content: finalText, toolCalls: [] };
      },
    },
    publish: (_id, e) => published.push(e),
    hardStepCap: 4,
    toolSettings: testToolSettings(),
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(turns, 2);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, finalText);
  assert.deepEqual(finished?.goal_state?.plan.map((item) => item.status), ['done', 'done']);
  assert.equal(published.some((event) => event.type === 'final' && event.output === finalText), true);
});

test('executeRun: final text closes the run even when plan is still open', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'produce then close plan');
  const finalText = '## 完整报告\n\n这是先输出、后被计划状态挡住的完整报告。';
  const published: AgentEvent[] = [];
  let turns = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'deferred-final',
      async completeStream() {
        turns += 1;
        if (turns === 1) {
          return {
            content: null,
            toolCalls: [
              {
                id: 'plan_1',
                name: 'update_plan',
                arguments: JSON.stringify({
                  phase: 'reporting',
                  plan: [
                    { text: '完成分析', status: 'done' },
                    { text: '收尾', status: 'doing' },
                  ],
                }),
              },
            ],
          };
        }
        if (turns === 2) return { content: finalText, toolCalls: [] };
        assert.fail('最终正文输出后不应该为了关闭计划继续调用模型');
      },
    },
    publish: (_id, e) => published.push(e),
    hardStepCap: 5,
    toolSettings: testToolSettings(),
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(turns, 2);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, finalText);
  assert.equal(finished?.goal_state?.phase, 'completed');
  assert.deepEqual(finished?.goal_state?.plan.map((item) => item.status), ['done', 'doing']);
  assert.equal(finished?.goal_state?.next, '已结束（存在未完成项）');
  assert.equal(published.some((event) => event.type === 'final' && event.output === finalText), true);
  assert.equal(published.filter((event) => event.type === 'final').length, 1);
});

test('executeRun: keeps multi-turn memory within a thread', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);

  const run1 = await store.createRun(scope, thread.id, 'first');
  await executeRun(run1.id, {
    store,
    provider: { name: 's', async completeStream() { return { content: 'ok1', toolCalls: [] }; } },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  // Second run should see the first run's messages as prior context.
  let seenPriorCount = 0;
  const run2 = await store.createRun(scope, thread.id, 'second');
  await executeRun(run2.id, {
    store,
    provider: {
      name: 's',
      async completeStream(messages) {
        seenPriorCount = messages.filter((m) => m.role !== 'system').length;
        return { content: 'ok2', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  // prior: user(first) + assistant(final) + new user(second) = 3
  assert.equal(seenPriorCount, 3);
});

test('executeRun: 新 run 切换模型后在首次请求前按新模型阈值压缩历史', async () => {
  const previousKeepRecent = config.agent.keepRecentMessages;
  config.agent.keepRecentMessages = 1;
  try {
    const store = new MemoryStore();
    const thread = await store.createThread(scope);
    const oldRun = await store.createRun(scope, thread.id, 'old model request', { modelRef: 'main:model-a' });
    const { stepId } = await saveAssistantResult(store, thread.id, oldRun.id, 1, {
      toolCalls: [{ id: 'old-tool-call', name: 'file_read', arguments: '{"path":"old.txt"}' }],
    });
    await store.addMessage(scope, thread.id, oldRun.id, stepId, {
      role: 'tool',
      content: 'x'.repeat(20_000),
      toolCallId: 'old-tool-call',
    });
    await store.setRunStatus(scope, oldRun.id, 'done');

    let firstRequestToolContent = '';
    const run = await store.createRun(scope, thread.id, 'new model request', { modelRef: 'main:model-b' });
    const published: AgentEvent[] = [];
    await executeRun(run.id, {
      store,
      provider: {
        name: 'capture-new-model-context',
        async completeStream(messages) {
          firstRequestToolContent = messages.find((message) => message.toolCallId === 'old-tool-call')?.content ?? '';
          return { content: 'done with new model', toolCalls: [] };
        },
      },
      publish: (_id, event) => published.push(event),
      hardStepCap: 3,
      toolSettings: testToolSettings(),
      contextSettings: {
        modelContextWindow: 1_000_000,
        contextBudget: 12_000,
        contextBudgetSource: 'model-compaction-threshold',
      },
    });

    assert.equal(firstRequestToolContent, maskPlaceholder('x'.repeat(20_000)));
    assert.equal(published.some((event) => event.type === 'compaction'), false);
  } finally {
    config.agent.keepRecentMessages = previousKeepRecent;
  }
});

test('executeRun: compacts bulky old history when finishing a run', async () => {
  const { keepRecentMessages } = config.agent;
  config.agent.keepRecentMessages = 2;
  try {
    const store = new MemoryStore();
    const thread = await store.createThread(scope);
    const oldRun = await store.createRun(scope, thread.id, 'old');
    const bigArgs = JSON.stringify({ path: 'generated/old.txt', content: 'r'.repeat(3000) });
    const { stepId } = await saveAssistantResult(store, thread.id, oldRun.id, 1, {
      toolCalls: [{ id: 'file-old', name: 'file_write', arguments: bigArgs }],
    });
    await store.addMessage(scope, thread.id, oldRun.id, stepId, { role: 'tool', content: 'x'.repeat(4000), toolCallId: 'file-old' });
    await store.setRunStatus(scope, oldRun.id, 'done');

    const run = await store.createRun(scope, thread.id, 'new');
    const published: AgentEvent[] = [];
    await executeRun(run.id, {
      store,
      provider: { name: 's', async completeStream() { return { content: 'ok', toolCalls: [] }; } },
      publish: (_id, e) => published.push(e),
      hardStepCap: 3,
      toolSettings: testToolSettings(),
    });

    const msgs = await store.loadThreadMessages(scope, thread.id);
    const oldAssistant = msgs.find((m) => m.toolCalls?.[0]?.id === 'file-old');
    const oldTool = msgs.find((m) => m.toolCallId === 'file-old');
    assert.equal(oldAssistant?.collapsed, 'masked');
    const placeholder = JSON.parse(oldAssistant?.toolCalls?.[0]?.arguments ?? '{}');
    assert.equal(placeholder.context_elided, true);
    assert.equal(placeholder.not_executable, true);
    assert.equal(placeholder.tool_name, 'file_write');
    assert.equal(oldTool?.content, maskPlaceholder('x'.repeat(4000)));
    assert.equal(published.some((e) => e.type === 'compaction' && e.reason === 'post-run-history'), false);
  } finally {
    config.agent.keepRecentMessages = keepRecentMessages;
  }
});

test('executeRun: records L3 summary and main model calls as separate provider purposes', async () => {
  const { keepRecentMessages } = config.agent;
  config.agent.keepRecentMessages = 2;
  try {
    const store = new MemoryStore();
    const observations = new MemoryProviderObservationRepository();
    const thread = await store.createThread(scope);
    const oldRun = await store.createRun(scope, thread.id, 'old anchor');
    for (let index = 0; index < 8; index += 1) {
      const content = `history-${index}-${'x'.repeat(1200)}`;
      if (index % 2 === 0) {
        await saveAssistantResult(store, thread.id, oldRun.id, index / 2 + 1, { toolCalls: [], output: content });
      } else {
        await store.addMessage(scope, thread.id, oldRun.id, null, { role: 'user', content });
      }
    }
    await store.setRunStatus(scope, oldRun.id, 'done');

    const run = await store.createRun(scope, thread.id, 'new request');
    await executeRun(run.id, {
      store,
      provider: {
        name: 'summary-aware',
        async completeStream(messages) {
          const summaryPrompt = messages.some((message) => message.content?.includes('需要摘要的旧上下文'));
          return summaryPrompt
            ? { content: '压缩后的历史摘要', toolCalls: [] }
            : { content: 'done', toolCalls: [] };
        },
      },
      providerRunner: new ProviderRunner(observations, null),
      publish: () => {},
      hardStepCap: 3,
      contextSettings: {
        modelContextWindow: 10_000,
        contextBudget: 12_000,
        contextBudgetSource: 'test',
      },
      toolSettings: testToolSettings(),
    });

    assert.deepEqual(
      [...observations.invocations.values()].map((item) => item.purpose),
      ['compaction', 'agent'],
    );
  } finally {
    config.agent.keepRecentMessages = keepRecentMessages;
  }
});

test('executeRun: text without tools completes when no plan is open', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'answer directly');

  await executeRun(run.id, {
    store,
    provider: {
      name: 'direct-final',
      async completeStream() {
        return { content: 'premature final answer', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 2,
    toolSettings: testToolSettings(),
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, 'premature final answer');
});

test('executeRun: non-stop finish reason is surfaced as run error instead of final', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'write a long report');
  const published: AgentEvent[] = [];

  const warnings = await captureWarnings(async () => {
    await executeRun(run.id, {
      store,
      provider: {
        name: 'length-finish',
        async completeStream() {
          return {
            content: '这是一段被截断的输出',
            toolCalls: [],
            finishReason: 'length',
            rawFinishReason: 'max_output_tokens',
          };
        },
      },
      publish: (_id, e) => published.push(e),
      hardStepCap: 2,
      toolSettings: testToolSettings(),
    });
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(finished?.status, 'error');
  assert.match(finished?.error ?? '', /模型输出达到上限/);
  assert.equal(published.some((event) => event.type === 'final'), false);
  const error = published.find((event): event is Extract<AgentEvent, { type: 'error' }> => event.type === 'error');
  assert.equal(error?.finishReason, 'length');
  assert.equal(error?.rawFinishReason, 'max_output_tokens');
  assert.equal(warnings.some((line) => line.includes('finishReason=length') && line.includes('rawFinishReason=max_output_tokens')), true);
  const msgs = await store.loadThreadMessages(scope, thread.id);
  assert.equal(msgs.at(-1)?.content, '这是一段被截断的输出');
});

test('executeRun: truncated tool-call turn does not execute tools', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'write file');
  const published: AgentEvent[] = [];

  const warnings = await captureWarnings(async () => {
    await executeRun(run.id, {
      store,
      provider: {
        name: 'truncated-tool-call',
        async completeStream() {
          return {
            content: null,
            toolCalls: [{ id: 'write_1', name: 'file_write', arguments: '{"path":"x.txt","content":"半截' }],
            finishReason: 'length',
            rawFinishReason: 'max_output_tokens',
          };
        },
      },
      publish: (_id, e) => published.push(e),
      hardStepCap: 2,
      toolSettings: testToolSettings(),
    });
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(finished?.status, 'error');
  assert.equal(published.some((event) => event.type === 'tool_call'), false);
  assert.equal(published.some((event) => event.type === 'tool_result'), false);
  assert.equal(published.some((event) => event.type === 'error' && event.finishReason === 'length'), true);
  assert.equal(warnings.some((line) => line.includes('truncated-tool-call') && line.includes('with 1 tool calls')), true);
});

test('executeRun: streaming length finish is persisted as resumable error', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '请生成一段长总结');
  const published: AgentEvent[] = [];
  const providerState = { retryMessages: [] as string[] };
  const provider = truncatedStreamProvider(providerState);

  const warnings = await captureWarnings(async () => {
    await executeRun(run.id, {
      store,
      provider,
      publish: (_id, event) => published.push(event),
      hardStepCap: 3,
      toolSettings: testToolSettings(),
    });
  });

  const failed = await store.getRun(scope, run.id);
  assert.equal(failed?.status, 'error');
  assert.match(failed?.error ?? '', /模型输出达到上限/);
  assert.equal(published.some((event) => event.type === 'final'), false);
  assert.equal(published.some((event) => event.type === 'llm_delta' && event.text === '第一段半截'), true);
  assert.equal(published.some((event) => event.type === 'error' && event.finishReason === 'length'), true);
  assert.equal(await store.getLastCompletedStepIndex(scope, run.id), 1);
  assert.equal(warnings.some((line) => line.includes('fake-truncated-stream') && line.includes('finishReason=length')), true);

  await store.setRunStatus(scope, run.id, 'pending', { error: null });
  await executeRun(run.id, {
    store,
    provider,
    publish: (_id, event) => published.push(event),
    hardStepCap: 3,
    resume: true,
    toolSettings: testToolSettings(),
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, '继续后的完整收尾');
  assert.ok(providerState.retryMessages.some((message) => message.includes('第一段半截，停在这里')));
  assert.equal(published.some((event) => event.type === 'final' && event.output === '继续后的完整收尾'), true);
});

test('executeRun: stops and errors at the hard step cap', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'loop forever');

  await executeRun(run.id, {
    store,
    // Always asks for a tool, never finalizes.
    provider: {
      name: 'looper',
      async completeStream() {
        return { content: null, toolCalls: [{ id: 'c', name: 'glob', arguments: '{"pattern":"*"}' }] };
      },
    },
    publish: () => {},
    hardStepCap: 2,
    toolSettings: testToolSettings(),
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(finished?.status, 'error');
  assert.match(finished?.error ?? '', /hard step cap/);
});

test('executeRun: cancels cooperatively at a step boundary', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'long task');

  // Flip the run to 'canceling' the moment the loop starts its first step, so the
  // top-of-step check observes it and stops before finalizing.
  let turn = 0;
  let released = 0;
  await executeRun(run.id, {
    store,
    provider: {
      name: 'looper',
      async completeStream() {
        turn += 1;
        if (turn === 1) await store.setRunStatus(scope, run.id, 'canceling');
        return { content: null, toolCalls: [{ id: 'c', name: 'glob', arguments: '{"pattern":"*"}' }] };
      },
    },
    publish: () => {},
    hardStepCap: 50,
    toolSettings: testToolSettings(),
    releaseRuntimeResources: async () => { released += 1; return 0; },
  });

  const finished = await store.getRun(scope, run.id);
  assert.equal(finished?.status, 'canceled');
  assert.equal(released, 1);
});

test('executeRun: ask_user pauses the run and keeps tool pairing intact', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'needs clarification');
  const published: AgentEvent[] = [];
  let released = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'asker',
      async completeStream() {
        return {
          content: null,
          toolCalls: [
            {
              id: 'ask_1',
              name: 'ask_user',
              arguments:
                '{"question":"继续吗？","mode":"single","allowCustom":true,"required":true,"options":[{"id":"yes","label":"继续","recommended":true,"required":true},{"id":"no","label":"暂停"}]}',
            },
          ],
        };
      },
    },
    publish: (_id, e) => published.push(e),
    hardStepCap: 3,
    toolSettings: testToolSettings(),
    releaseRuntimeResources: async () => { released += 1; return 0; },
  });

  const paused = await store.getRun(scope, run.id);
  assert.equal(paused?.status, 'waiting_for_user');
  assert.equal(released, 1);
  assert.ok(published.some((e) => e.type === 'user_question' && e.question === '继续吗？'));
  const question = published.find((e) => e.type === 'user_question');
  assert.equal(question?.type === 'user_question' ? question.spec?.mode : undefined, 'single');
  assert.equal(question?.type === 'user_question' ? question.spec?.allowCustom : undefined, true);
  assert.equal(question?.type === 'user_question' ? question.spec?.required : undefined, true);
  assert.equal(question?.type === 'user_question' ? question.spec?.options[0]?.recommended : undefined, true);
  assert.equal(question?.type === 'user_question' ? question.spec?.options[0]?.required : undefined, true);

  const msgs = await store.loadThreadMessages(scope, thread.id);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool']);
  assert.equal(msgs[2].toolCallId, 'ask_1');
});

test('executeRun: rejects malformed string-wrapped tool args without running the tool', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'write a file');
  const published: AgentEvent[] = [];
  let turn = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'bad-tool-args',
      async completeStream() {
        turn += 1;
        if (turn === 1) {
          return {
            content: null,
            toolCalls: [
              {
                id: 'write_1',
                name: 'file_write',
                arguments: JSON.stringify('{"path":"/tmp/should-not-exist","content":"broken"'),
              },
            ],
          };
        }
        return { content: 'done', toolCalls: [] };
      },
    },
    publish: (_id, e) => published.push(e),
    hardStepCap: 3,
    toolSettings: testToolSettings(),
  });

  const failedTool = published.find((e) => e.type === 'tool_result' && e.id === 'write_1');
  assert.equal(failedTool?.type, 'tool_result');
  assert.match(failedTool?.type === 'tool_result' ? failedTool.result : '', /工具参数无效，未执行 file_write/);
  assert.equal((await store.getRun(scope, run.id))?.output, 'done');
});

test('executeRun: resumes the same run after a user answer without duplicating input', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'needs answer');
  let turn = 0;
  const provider: Provider = {
    name: 'resume',
    async completeStream() {
      turn += 1;
      if (turn === 1) {
        return {
          content: null,
          toolCalls: [{ id: 'ask_1', name: 'ask_user', arguments: '{"question":"选 A 还是 B？"}' }],
        };
      }
      return { content: 'ok', toolCalls: [] };
    },
  };

  await executeRun(run.id, { store, provider, publish: () => {}, hardStepCap: 3, toolSettings: testToolSettings() });
  await store.addMessage(scope, thread.id, run.id, null, { role: 'user', content: '用户回答：\nA' });
  await store.setRunStatus(scope, run.id, 'pending');
  await executeRun(run.id, { store, provider, publish: () => {}, hardStepCap: 3, resume: true, toolSettings: testToolSettings() });

  const finished = await store.getRun(scope, run.id);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, 'ok');
  const msgs = await store.loadThreadMessages(scope, thread.id);
  assert.equal(msgs.filter((m) => m.role === 'user' && m.content === 'needs answer').length, 1);
  assert.ok(msgs.some((m) => m.role === 'user' && m.content?.includes('用户回答')));
});

test('executeRun: retries after interrupted streaming output from durable messages only', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, '请生成一段总结');
  let calls = 0;
  let retryMessages: string[] = [];

  const provider: Provider = {
    name: 'interrupted-stream',
    async completeStream(messages, _tools, onDelta) {
      calls += 1;
      if (calls === 1) {
        onDelta({ content: '半截输出' });
        throw new Error('network disconnected');
      }
      retryMessages = messages.map((message) => `${message.role}:${message.content ?? ''}`);
      return { content: '继续后的完整结果', toolCalls: [] };
    },
  };

  const warnings = await captureWarnings(async () => {
    await executeRun(run.id, { store, provider, publish: () => {}, hardStepCap: 3, toolSettings: testToolSettings() });
  });

  const failed = await store.getRun(scope, run.id);
  assert.equal(failed?.status, 'error');
  assert.equal(await store.getLastStepIndex(scope, run.id), 1);
  assert.equal(await store.getLastCompletedStepIndex(scope, run.id), 0);
  assert.equal(warnings.some((line) => line.includes('interrupted-stream') && line.includes('network disconnected')), true);

  await store.setRunStatus(scope, run.id, 'pending', { error: null });
  await executeRun(run.id, { store, provider, publish: () => {}, hardStepCap: 3, resume: true, toolSettings: testToolSettings() });

  const finished = await store.getRun(scope, run.id);
  assert.equal(finished?.status, 'done');
  assert.equal(finished?.output, '继续后的完整结果');
  assert.deepEqual(retryMessages.filter((message) => message.includes('半截输出')), []);
  const msgs = await store.loadThreadMessages(scope, thread.id);
  assert.equal(msgs.filter((message) => message.role === 'user' && message.content === '请生成一段总结').length, 1);
  assert.equal(msgs.at(-1)?.content, '继续后的完整结果');
});

test('memory store: deleteThread removes dependent run data', async () => {
  const store = new MemoryStore();
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'delete me');
  await store.addMessage(scope, thread.id, run.id, null, { role: 'user', content: 'delete me' });
  const session = await store.createShellSession(scope, { threadId: thread.id, name: 'Default', owner: 'system', workspaceRoot: '/tmp/ws', backend: 'none' });
  const command = await store.createShellCommand(scope, {
    sessionId: session.id,
    runId: run.id,
    actor: 'agent',
    command: 'printf ok',
    cwd: '/tmp/ws',
    waitMode: 'foreground',
  });
  await store.appendShellCommandLog(scope, command.id, 'stdout', 'ok');
  await store.updateShellCommand(scope, command.id, { status: 'succeeded', ended_at: new Date().toISOString() });
  await store.setRunStatus(scope, run.id, 'done');
  await store.updateThread(scope, thread.id, { archived: true });

  assert.deepEqual(await store.deleteThread(scope, thread.id), { artifactStorageKeys: [] });
  assert.equal(await store.getThread(scope, thread.id), null);
  assert.deepEqual(await store.listRuns(scope, thread.id), []);
  assert.deepEqual(await store.loadThreadMessages(scope, thread.id), []);
  assert.deepEqual(await store.getEvents(scope, run.id), []);
  assert.deepEqual(await store.listShellSessions(scope, thread.id), []);
  assert.deepEqual(await store.getShellCommand(scope, command.id), null);
  assert.deepEqual(await store.getShellCommandLogs(scope, command.id), []);
});


test('executeRun: external runtimeEnv 只注入主 agent shell，不进提示词、不传给 subagent 并在结束后回收', async () => {
  const store = defaultStore;
  const thread = await store.createThread(scope);
  const run = await store.createRun(scope, thread.id, 'check runtime env');
  const secretToken = 'bot_work_token_only_for_main_agent_12345';
  setRunRuntimeEnv(run.id, {
    BOT_API_BASE: 'http://bot.ubuntu.lan:18080/api/agent/v1',
    BOT_WORK_TOKEN: secretToken,
  });

  let systemPrompt = '';
  let mainShellOutput = '';
  let subagentShellOutput = '';
  let mainTurn = 0;
  let subTurn = 0;

  await executeRun(run.id, {
    store,
    provider: {
      name: 'runtime-env-check',
      async completeStream(messages) {
        const joined = messages.map((message) => message.content ?? '').join('\n');
        if (joined.includes('异步 writer subagent')) {
          subTurn += 1;
          if (subTurn === 1) {
            return {
              content: null,
              toolCalls: [{
                id: 'sub_shell',
                name: 'shell',
                arguments: JSON.stringify({
                  command: 'printf "sub_has_token=%s sub_base=%s\\n" "${BOT_WORK_TOKEN:+yes}" "${BOT_API_BASE:-none}"',
                }),
              }],
            };
          }
          subagentShellOutput = messages.filter((m) => m.role === 'tool').map((m) => m.content ?? '').join('\n');
          return { content: subagentShellOutput, toolCalls: [] };
        }

        mainTurn += 1;
        if (mainTurn === 1) {
          systemPrompt = messages.find((m) => m.role === 'system')?.content ?? '';
          return {
            content: null,
            toolCalls: [{
              id: 'main_shell',
              name: 'shell',
              arguments: JSON.stringify({
                command: 'printf "main_len=%s main_base=%s raw=%s\\n" "${#BOT_WORK_TOKEN}" "$BOT_API_BASE" "$BOT_WORK_TOKEN"',
              }),
            }],
          };
        }
        if (mainTurn === 2) {
          mainShellOutput = messages.filter((m) => m.role === 'tool').map((m) => m.content ?? '').join('\n');
          return {
            content: null,
            toolCalls: [{
              id: 'start_writer_sub',
              name: 'subagent_run',
              arguments: JSON.stringify({
                runtimeProfileId: 'writer',
                task: '检查环境变量',
              }),
            }],
          };
        }
        if (mainTurn === 3) {
          const subagentRunId = joined.match(/subagentRunId: (sr_[A-Za-z0-9]+)/)?.[1];
          return {
            content: null,
            toolCalls: [{
              id: 'poll_writer_sub',
              name: 'subagent_poll',
              arguments: JSON.stringify({ subagentRunId }),
            }],
          };
        }
        return { content: '检查完成', toolCalls: [] };
      },
    },
    publish: () => {},
    hardStepCap: 6,
    generateThreadTitle: false,
    traceWriter: null,
    toolSettings: testToolSettings(),
    workloadRuntimeEnv: async () => ({ env: { WORKLOAD_TOKEN: 'wlt_test_runtime_env' }, summary: '' }),
  });

  assert.match(systemPrompt, /BOT_API_BASE, BOT_WORK_TOKEN/);
  assert.equal(systemPrompt.includes(secretToken), false);
  assert.match(mainShellOutput, new RegExp(`main_len=${secretToken.length}`));
  assert.match(mainShellOutput, /main_base=http:\/\/bot\.ubuntu\.lan:18080\/api\/agent\/v1/);
  assert.match(mainShellOutput, /raw=\[redacted\]/);
  assert.equal(mainShellOutput.includes(secretToken), false);
  assert.match(subagentShellOutput, /sub_has_token= sub_base=none/);
  assert.equal(getRunRuntimeEnv(run.id), undefined);
});
