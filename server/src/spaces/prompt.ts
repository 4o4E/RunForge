import type {
  PromptPlaceholder,
  SpaceMode,
} from '@runforge/contracts';

const PLACEHOLDER_PATTERN = /{{\s*([A-Za-z][A-Za-z0-9_.]*)\s*}}/g;
const ANY_PLACEHOLDER_PATTERN = /{{\s*([^{}]+?)\s*}}/g;

type PromptPlaceholderDefinition = Omit<PromptPlaceholder, 'token' | 'content'>;

const PLACEHOLDER_DEFINITIONS: PromptPlaceholderDefinition[] = [
  { key: 'workspace.root', label: '工作区路径', description: '本次运行分配的持久工作区根目录。', runtime: true },
  { key: 'user.filesRoot', label: '用户文件目录', description: '当前用户的跨会话文件目录；未授权时为已禁用。', runtime: true },
  { key: 'sandbox.mode', label: '工具策略', description: '系统当前配置的附加工具策略，不决定 Shell 隔离范围。', runtime: false },
  { key: 'sandbox.backend', label: '沙箱后端', description: '系统当前配置的 shell 沙箱后端。', runtime: false },
  { key: 'shell.hostPath', label: '容器范围访问', description: 'Linux Shell 是否保留容器文件与网络范围；托管资源仍由 bwrap 只读保护。', runtime: false },
  { key: 'network.mode', label: '网络策略', description: '完整隔离的 Shell 网络开关；启用工具策略时也限制 Web 工具。', runtime: false },
  { key: 'skills.catalog', label: 'Skill 目录', description: 'Skill 使用规则和运行时可用目录。', runtime: true },
  { key: 'mcp.catalog', label: 'MCP 目录', description: 'MCP 使用规则和当前空间可用目录。', runtime: false },
  { key: 'runtime.environment', label: '工作负载环境', description: '本次运行注入的短期令牌、资源端点和数据源摘要。', runtime: true },
  { key: 'runtime.enabledCapabilities', label: '运行资源名称', description: '当前空间允许使用的运行资源名称。', runtime: false },
  { key: 'runtime.capabilityDetails', label: '运行资源详情', description: '当前空间允许使用的模型和运行资源说明。', runtime: false },
  { key: 'external.trustedPrompt', label: '外部可信提示词', description: '外部调用方在本次请求中传入的可信提示词。', runtime: true },
];

const ALLOWED_PLACEHOLDERS = new Set(PLACEHOLDER_DEFINITIONS.map((item) => item.key));

const ROLE_PROMPT = '你是 RunForge，一个通用自主助手。';
const PLANNING_PROMPT = `- 多步骤任务要尽早调用 update_plan 写出计划，并在推进过程中刷新计划状态、记录关键决策和下一步动作。
- 真实执行失败或路径改变时，必须同步调用 update_plan；失败条目标记为 failed 并保留，不要从 plan 里删除。`;
const RUN_COMPLETION_PROMPT = `- 计划里的最后一步如果是“汇报结果/总结/最终回答”，创建计划时就把该 plan item 设置为 autoComplete=true；输出完整最终正文后，运行时会自动把这一步标记为 done。
- 最终汇报必须是没有任何工具调用的可见正文；不要把完整答案放进 reasoning/思考里，也不要在同一轮最终正文后继续调用工具。
- update_plan 只更新计划，不会结束 run；如果还没输出最终正文，先调用 update_plan 把 phase 设置为 reporting 或 completed，然后在下一轮输出无工具调用的完整最终回答。
- 一旦已经输出无工具调用的完整最终正文，不要再调用 update_plan 只为关闭计划；运行时会结束 run，未完成的计划条目会保留为状态记录。`;
const RESPONSE_STYLE_PROMPT = '- 回复要简洁；能合理假设时说明假设，不要频繁打断用户。';
const ASK_USER_PROMPT = '- 需要用户补充信息时调用 ask_user，并明确表单约束：主回答必填时设置 required=true，必须选择的选项设置 option.required=true，不要要求用户在普通输入框里回答。';
const WEB_OUTPUT_PROMPT = '- Web 回复使用 Markdown；代码、公式和文件预览链接可直接写在正文中。';
const LEGACY_MARKDOWN_PARAGRAPH = `- 默认使用 Markdown 输出；日常报告、表格、代码、Mermaid 图和 LaTeX 公式都直接写在 Markdown 中。
- Mermaid 使用语言名为 "mermaid" 的 fenced code block；行内 LaTeX 公式使用 $...$，独立公式块使用 $$...$$。
- Mermaid 节点 ID 只使用英文字母、数字和下划线；节点标签包含中文、空格、符号、HTML 换行、斜杠或 @ 时必须写成 node_id["标签"]。
- 数据分析、对比、趋势、占比、流程和架构图优先用 Markdown 或 Mermaid 直接输出。`;
const LEGACY_MARKDOWN_WITH_FILE_LINKS = LEGACY_MARKDOWN_PARAGRAPH.replace('\n',
  '\n- 提到 workspace 内的文件时，必须使用 Markdown 链接语法，优先写 workspace 相对路径，例如 [server/src/agent/context.ts](server/src/agent/context.ts)。\n');
const LEGACY_HTML_PARAGRAPH = `- 仅在 Mermaid 或 Markdown 无法表达的图型、用户明确要求交互或独立页面，或需要筛选、排序、缩放、钻取等控件时，才生成 HTML artifact。
- 使用 shell 或文件写入工具在 workspace 下创建完整的 .html/.htm 文件，优先放在 artifacts/<描述性名称>.html；不要把完整 HTML 文档放进工具调用参数。
- 创建 artifact 后，最终回答必须用 Markdown 链接语法说明产物路径。
- 除非用户明确要求原始 JSON，否则不要把界面写成声明式 JSON 或组件树。`;
// 旧版默认模板已保存到空间配置；只移除平台生成的完整段落，不改写管理员自定义内容。
const LEGACY_DATABASE_PARAGRAPH = '- 涉及数据库、数据源、schema、库表、字段或数据统计时，必须先激活 database-access skill；不要使用宿主进程 DATABASE_URL、长期密码或服务端私密环境变量。';
export const IMAGE_INPUT_PROMPT = `图片理解规则：
- 图片内容只能使用支持图片输入的多模态模型分析；不得安装或使用 OCR 作为替代，也不得根据文件名、路径或不可见的画面臆测内容。
- file_read 或附件提示图片未进入模型时，不要声称已看见图片。尺寸或像素超限时，使用已有图片工具在当前工作区另存裁剪或缩放副本，再重新读取；长截图优先按顺序分段裁剪，保留全部内容和字迹清晰，不改写原图。无法处理时再明确告知用户实际限制。
- 当前模型不支持图片时，要求选择支持图片的多模态模型；不要绕过本地限制、另建 OCR 环境或向其他模型/网络服务发送被拒绝的图片。`;
/** 文件链接是网页预览入口规则，运行时追加以覆盖已经保存的空间提示词模板。 */
export function renderFileLinkRules(userFilesRoot: string | null): string {
  const userRule = userFilesRoot
    ? `- 提到用户跨会话文件或目录时，使用用户文件目录下的绝对路径作为 Markdown 链接目标，例如 [个人资料](${userFilesRoot}/notes.md) 和 [资料目录](${userFilesRoot}/资料/)；点击后会在右侧“我的文件”面板打开。`
    : '- 用户文件目录已禁用，不要生成指向用户文件的链接。';
  return `文件链接规则：
- 提到当前会话的工作文件或目录时，使用 Markdown 链接，链接目标写工作区相对路径，例如 [报告](artifacts/report.md) 和 [产物目录](artifacts/)；点击后会在右侧工作文件预览面板打开。
${userRule}
- 目录链接目标建议以 / 结尾。路径包含空格时，用尖括号包住 Markdown 链接目标。链接目标必须是实际存在的文件或目录。`;
}
const EXTERNAL_MODE_PROMPT = '当前 run 来自 external 空间：不能向 Web 用户提问或进入 waiting_for_user；信息不足时采用合理假设，或在最终结果中明确说明缺失信息。';
const WORKSPACE_RUNTIME_PROMPT = `运行时文件系统上下文:
- 持久工作区根目录: {{workspace.root}}
- 用户跨会话文件目录: {{user.filesRoot}}
- 临时产物和当前会话文件写入工作区；仅需跨会话保留的个人数据写入已启用的用户文件目录。用户目录为“已禁用”时不得尝试访问。
- 不要把需要保留的文件写到当前会话工作区和已启用用户目录之外的路径，例如 /home/user、/tmp 或应用仓库根目录，除非用户明确要求且工具策略允许。
- Python 依赖必须安装在虚拟环境中；优先在工作区创建 .venv 并使用 uv 管理依赖，不要全局安装 pip 包。
- 工具策略: {{sandbox.mode}}；shell 后端配置: {{sandbox.backend}}；shell 保留容器范围开关: {{shell.hostPath}}；网络策略: {{network.mode}}。Linux Shell 始终通过 bwrap 保护托管资源只读；容器范围保留原有网络，完整隔离使用网络策略。容器 PATH 中已安装的命令默认可用，危险命令规则仅防误操作。
- shell 是托管资源：优先用 shell_session_reuse/open 获取 session，再用 shell_exec 执行命令；wait=foreground 在工具内部等待终态，wait=background 仅启动并允许并行，随后 shell_poll 一次等待终态，必要时用 shell_kill 终止；UI 状态查询仍即时返回。
- shell session 会长期记住当前目录；需要切换目录时直接执行 cd。`;
const LEGACY_RESOURCE_PARAGRAPH = `运行时内部能力:
- WORKLOAD_TOKEN 是本次 run 的短期能力令牌；只能在脚本或程序代码里作为 Authorization Bearer 使用，不要输出、记录日志或写入仓库文件。
- RUNFORGE_WORKLOAD_SDK 指向 RunForge 注入的统一 SDK；业务脚本可以动态 import 该入口，不需要在插件目录安装 RunForge 依赖。
- secrets.get(key) 按 key 读取当前 tenant 配置值；插件声明用于管理员配置和缺失提示，不构成插件级 Secret 权限。Secret 只能在脚本内部使用，不能输出到模型上下文、日志或文件。
- SDK 的 resources.acquire 只负责换取短期数据库凭证和内部代理端点配置，不封装 chat、image 或 video 调用。
- 调用 llm、image 或 video 代理时，使用凭证返回的 models[].id，通过请求体 model 或 modelId 选择模型；不要依赖平台内部 modelRef 或上游真实密钥。
- 已启用运行资源: {{runtime.enabledCapabilities}}
{{runtime.capabilityDetails}}`;
const RUNTIME_RESOURCES_PROMPT = `脚本可导入 RUNFORGE_WORKLOAD_SDK，使用 resources.acquire 申请本次授权的资源。WORKLOAD_TOKEN、短期凭证和 secrets.get 的返回值仅在脚本内使用，不得输出、记录或写入文件。
{{runtime.capabilityDetails}}`;

function promptParts(mode: SpaceMode, customPrompt = ''): string[] {
  return [
    mode === 'web' ? ROLE_PROMPT : '',
    PLANNING_PROMPT,
    RUN_COMPLETION_PROMPT,
    RESPONSE_STYLE_PROMPT,
    mode === 'web' ? ASK_USER_PROMPT : '',
    mode === 'web' ? WEB_OUTPUT_PROMPT : '',
    customPrompt,
    mode === 'external' ? EXTERNAL_MODE_PROMPT : '',
    '{{skills.catalog}}',
    '{{mcp.catalog}}',
    WORKSPACE_RUNTIME_PROMPT,
    '{{runtime.environment}}',
    RUNTIME_RESOURCES_PROMPT,
    mode === 'external' ? '可信外部调用方指令:\n{{external.trustedPrompt}}' : '',
  ].map((part) => part.trim()).filter(Boolean);
}

export function defaultPromptTemplate(mode: SpaceMode, customPrompt = ''): string {
  return promptParts(mode, customPrompt).join('\n\n');
}

export function validatePromptTemplate(value: string, legacyMode?: SpaceMode): string {
  const placeholders = [...value.matchAll(ANY_PLACEHOLDER_PATTERN)];
  const unknown = placeholders
    .map((match) => match[1].trim())
    .find((placeholder) => !ALLOWED_PLACEHOLDERS.has(placeholder));
  if (unknown) throw new Error(`提示词使用了未知占位符：${unknown}`);
  const remainder = value.replace(ANY_PLACEHOLDER_PATTERN, '');
  if (remainder.includes('{{') || remainder.includes('}}')) {
    throw new Error('提示词包含格式错误的占位符');
  }
  if (legacyMode) {
    return value.split('\n\n').flatMap((part) => {
      switch (part.trim()) {
        case LEGACY_MARKDOWN_WITH_FILE_LINKS:
        case LEGACY_MARKDOWN_PARAGRAPH: return legacyMode === 'web' ? [WEB_OUTPUT_PROMPT] : [];
        case LEGACY_HTML_PARAGRAPH:
        case LEGACY_DATABASE_PARAGRAPH: return [];
        case LEGACY_RESOURCE_PARAGRAPH: return [RUNTIME_RESOURCES_PROMPT];
        default: return [part];
      }
    }).join('\n\n').trim();
  }
  return value.trim();
}

interface RuntimeCapabilitiesPromptSettings {
  allowedCapabilities?: string[];
  llm: { enabled: boolean; models: Array<{ id: string }> };
  image: { enabled: boolean; models: Array<{ id: string }> };
  video: { enabled: boolean; models: Array<{ id: string }> };
}

export function runtimeCapabilityPromptValues(settings: RuntimeCapabilitiesPromptSettings): {
  enabledCapabilities: string;
  capabilityDetails: string;
} {
  const enabled: string[] = [];
  if (settings.allowedCapabilities?.includes('datasource.credentials')) enabled.push('datasource.credentials');
  if (settings.llm.enabled) enabled.push('llm');
  if (settings.image.enabled) enabled.push('image');
  if (settings.video.enabled) enabled.push('video');
  const details: string[] = [];
  if (settings.llm.enabled) details.push(`- LLM: 可换取 llm 能力凭证；可选模型 id: ${settings.llm.models.map((model) => model.id).join(', ') || '未配置'}。`);
  if (settings.image.enabled) details.push(`- Image: 可换取 image 能力凭证；可选模型 id: ${settings.image.models.map((model) => model.id).join(', ') || '未配置'}。`);
  if (settings.video.enabled) details.push(`- Video: 可换取 video 能力凭证；可选模型 id: ${settings.video.models.map((model) => model.id).join(', ') || '未配置'}。`);
  return {
    enabledCapabilities: enabled.join(', ') || '无',
    capabilityDetails: details.join('\n') || '- 当前空间没有启用额外运行资源。',
  };
}

export function promptPlaceholders(
  values: Readonly<Record<string, string>>,
): PromptPlaceholder[] {
  return PLACEHOLDER_DEFINITIONS.map((definition) => {
    const content = values[definition.key];
    if (content === undefined) throw new Error(`占位符缺少预览内容：${definition.key}`);
    return {
      ...definition,
      token: `{{${definition.key}}}`,
      content,
    };
  });
}

export function renderPromptTemplate(
  template: string,
  values: Readonly<Record<string, string | null | undefined>>,
): string {
  const placeholders = [...template.matchAll(PLACEHOLDER_PATTERN)].map((match) => match[1]);
  const missing = placeholders.find((placeholder) => values[placeholder] === null || values[placeholder] === undefined);
  if (missing) throw new Error(`提示词占位符缺少运行时内容：${missing}`);
  return template.replace(
    PLACEHOLDER_PATTERN,
    (_match, placeholder: string) => values[placeholder]!.trim(),
  ).trim();
}
