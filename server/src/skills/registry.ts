import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { ensureManagedDirectory, ensureManagedLink } from '../files/managedResources.js';

export type SkillSource = 'builtin' | 'business';

export interface SkillIndexItem {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
  root: string;
  readonly: boolean;
  hash: string;
}

export interface SkillActivation {
  skill: SkillIndexItem;
  systemMessage: string;
}

interface Frontmatter {
  name: string;
  description: string;
}

export interface SkillEntryDocument {
  name: string;
  description: string;
  content: string;
}

export interface BuiltinSkillDocument extends SkillEntryDocument {
  id: string;
}

const SKILL_NAME_RE = /^[a-z0-9-]+$/;
const BUILTIN_SOURCE_ROOT = resolve(process.cwd(), 'src/skills/builtin');

function unquoteScalar(value: string): string {
  return value.trim().replace(/^["']|["']$/g, '');
}

function foldYamlBlock(lines: string[], folded: boolean): string {
  const normalized = lines.map((line) => line.replace(/^\s+/, '').trimEnd());
  if (!folded) return normalized.join('\n').trim();
  return normalized
    .join('\n')
    .split(/\n{2,}/)
    .map((part) => part.replace(/\n+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function parseFrontmatterFields(raw: string): Map<string, string> {
  const fields = new Map<string, string>();
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length;) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!m) {
      i += 1;
      continue;
    }
    const key = m[1];
    const value = m[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const block: string[] = [];
      i += 1;
      while (i < lines.length && !/^([A-Za-z0-9_-]+):\s*/.test(lines[i])) {
        block.push(lines[i]);
        i += 1;
      }
      // skill 入口只需要 YAML 标量字段，支持 description: > 这类常见折叠写法。
      fields.set(key, foldYamlBlock(block, value.startsWith('>')));
      continue;
    }
    fields.set(key, unquoteScalar(value));
    i += 1;
  }
  return fields;
}

export function parseSkillDocument(content: string, file: string): { frontmatter: Frontmatter; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(content);
  if (!match) throw new Error(`${file} 缺少 SKILL.md YAML frontmatter`);
  const raw = match[1];
  const body = match[2];
  const fields = parseFrontmatterFields(raw);
  const name = fields.get('name') ?? '';
  const description = fields.get('description') ?? '';
  if (!SKILL_NAME_RE.test(name)) throw new Error(`${file} 的 skill name 无效: ${name}`);
  if (!description) throw new Error(`${file} 缺少 description`);
  return { frontmatter: { name, description }, body };
}

export async function readSkillEntryDocument(root: string): Promise<SkillEntryDocument> {
  const skillPath = join(root, 'SKILL.md');
  const { frontmatter, body } = parseSkillDocument(await readFile(skillPath, 'utf8'), skillPath);
  return { ...frontmatter, content: body.trim() };
}

function stripInternalComments(content: string): string {
  return content.replace(/<!--\s*@internal[\s\S]*?-->\n?/g, '');
}

function hashContent(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

async function hashDir(root: string): Promise<string> {
  const parts: string[] = [];
  async function walk(dir: string) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile()) {
        const rel = path.slice(root.length + 1);
        parts.push(`${rel}\0${createHash('sha256').update(await readFile(path)).digest('hex')}`);
      }
    }
  }
  await walk(root);
  return hashContent(parts.join('\0'));
}

async function sanitizeSkillDir(sourceRoot: string, targetRoot: string): Promise<void> {
  await rm(targetRoot, { recursive: true, force: true });
  await mkdir(targetRoot, { recursive: true });
  await cp(sourceRoot, targetRoot, {
    recursive: true,
    filter: (src) => !src.includes(`${resolve(sourceRoot)}/agents/`) && basename(src) !== 'openai.yaml',
  });

  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && /\.(md|txt|sh|py|mjs|js|ts|json|yaml|yml|sql)$/i.test(entry.name)) {
        await writeFile(path, stripInternalComments(await readFile(path, 'utf8')), 'utf8');
      }
    }
  }
  await walk(targetRoot);
}

export async function readSkillIndexItem(
  root: string,
  source: SkillSource,
  readonly: boolean,
  id = `${source}:${basename(root)}`,
  expectedName = basename(root),
): Promise<SkillIndexItem> {
  const entry = await readSkillEntryDocument(root);
  if (entry.name !== expectedName) {
    throw new Error(`${join(root, 'SKILL.md')} 的 name 必须是 ${expectedName}`);
  }
  return {
    id,
    name: entry.name,
    description: entry.description,
    source,
    root,
    readonly,
    hash: await hashDir(root),
  };
}

async function listSkillDirs(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const dirs: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (existsSync(join(path, 'SKILL.md'))) dirs.push(path);
  }
  return dirs.sort();
}

/** 随服务发布的目录；只读取入口名称，不为每次接纳 run 读取所有 Skill 正文。 */
export async function listBuiltinSkillIds(): Promise<string[]> {
  return (await listSkillDirs(BUILTIN_SOURCE_ROOT)).map((root) => `builtin:${basename(root)}`);
}

export async function loadBuiltinSkillDocuments(
  selected: readonly string[],
): Promise<BuiltinSkillDocument[]> {
  const roots = (await listSkillDirs(BUILTIN_SOURCE_ROOT)).filter((root) => selected.includes(`builtin:${basename(root)}`));
  return Promise.all(roots.map(async (root) => {
    const entry = await readSkillEntryDocument(root);
    const expectedName = basename(root);
    if (entry.name !== expectedName) {
      throw new Error(`${join(root, 'SKILL.md')} 的 name 必须是 ${expectedName}`);
    }
    return { id: `builtin:${entry.name}`, ...entry };
  }));
}

export async function loadSkillIndex(
  workspaceRoot: string,
  selected: readonly string[],
  builtinSourceRoot = BUILTIN_SOURCE_ROOT,
  spaceRoot = workspaceRoot,
): Promise<SkillIndexItem[]> {
  const linkedBuiltinRoot = resolve(workspaceRoot, '.agents/skills');
  const materializedBuiltinRoot = resolve(spaceRoot, '.skills/builtin');
  await mkdir(linkedBuiltinRoot, { recursive: true });

  const builtinItems: SkillIndexItem[] = [];
  const linkedNames = new Set<string>();
  for (const sourceDir of await listSkillDirs(builtinSourceRoot)) {
    const name = basename(sourceDir);
    if (!selected.includes(`builtin:${name}`)) continue;
    linkedNames.add(name);
    const version = (await hashDir(sourceDir)).slice('sha256:'.length);
    const targetDir = join(materializedBuiltinRoot, name, version);
    await ensureManagedDirectory(targetDir, (staging) => sanitizeSkillDir(sourceDir, staging));
    const linkedDir = join(linkedBuiltinRoot, name);
    await ensureManagedLink(targetDir, linkedDir);
    builtinItems.push(await readSkillIndexItem(linkedDir, 'builtin', true));
  }
  for (const entry of await readdir(linkedBuiltinRoot, { withFileTypes: true })) {
    if (!linkedNames.has(entry.name)) await rm(join(linkedBuiltinRoot, entry.name), { recursive: true, force: true });
  }
  return builtinItems.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
}

export function renderSkillCatalog(
  skills: ReadonlyArray<Pick<SkillIndexItem, 'id' | 'description'>>,
): string {
  if (!skills.length) return '';
  return [
    '可用 Skill（按需用 skill_activate 激活对应 ID；脚本和引用相对于 Skill root，只读，产物写到工作区）：',
    ...skills.map((skill) => `- ${skill.id}: ${skill.description}`),
  ].join('\n');
}


export function selectSkill(skills: SkillIndexItem[], nameOrId: string): SkillIndexItem | undefined {
  const wanted = nameOrId.trim();
  if (!wanted) return undefined;
  const exactId = skills.find((skill) => skill.id === wanted);
  if (exactId) return exactId;
  const matches = skills.filter((skill) => skill.name === wanted);
  return matches[0];
}

export async function activateSkillItem(skill: SkillIndexItem, workspaceRoot?: string): Promise<SkillActivation> {
  const skillPath = join(skill.root, 'SKILL.md');
  const { body } = parseSkillDocument(await readFile(skillPath, 'utf8'), skillPath);
  const relativeRoot = workspaceRoot ? relative(resolve(workspaceRoot), resolve(skill.root)) : '';
  const displayedRoot = relativeRoot && relativeRoot !== '..' && !relativeRoot.startsWith(`..${sep}`) && !isAbsolute(relativeRoot)
    ? relativeRoot
    : skill.root;
  const systemMessage = [
    '当前 run 的 Skill 激活结果 / Skill activation result for the current run:',
    '- 这段入口说明只在当前 run 生效；如果它出现在后续 run 的历史里，不代表仍处于激活状态。',
    '- These entry instructions apply only to the current run; seeing them in later run history does not mean the skill is still active.',
    `- name: ${skill.name}`,
    `- id: ${skill.id}`,
    `- root: ${displayedRoot}`,
    '',
    '正文 / Instructions:',
    body.trim() || '（空正文）',
  ].join('\n');
  return { skill, systemMessage };
}

