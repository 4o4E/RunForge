## Why
QQ 不能打开 Web 文件面板；未选的内置 Skill 却进入所有空间的目录。

## What Changes
内置 Skill 按空间显式选择。模板预览、实际运行与托管入口统一按该选择过滤；外部调用不再自动附加网页交付指令。

## Capabilities
### Modified Capabilities
- `skills-mcp`: 内置资源发现、显式选择与运行副本。
- `spaces-external`: 区分 Web 与外部调用的输出说明。

## Impact
空间编辑与空间配置 JSON、运行时提示词和资源装配；无表结构变更。
