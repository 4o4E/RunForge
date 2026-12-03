import type { Tool } from './types.js';

export const skillActivateTool: Tool = {
  name: 'skill_activate',
  description: '激活一个 skill，读取该 skill 的入口说明，并把它加入当前 run 的工作上下文。',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '初始 Skill 列表中的 source:name 唯一 id' },
    },
    required: ['id'],
  },
  async run() {
    throw new Error('skill_activate 只能由当前 run 根据空间授权执行');
  },
};
