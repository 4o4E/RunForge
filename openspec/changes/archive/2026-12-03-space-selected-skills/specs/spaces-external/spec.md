## ADDED Requirements

### Requirement: 提示词按交付渠道和可用能力生成
系统 SHALL 只向 Web 对话追加网页文件预览链接说明；external 交付由调用方约定。图片输入真实性要求对两类空间均有效。按需工具目录 SHALL 排除初始或已经激活的工具。

#### Scenario: external 运行激活工具
- **WHEN** 外部调用选择按需加载并激活一个待加载工具
- **THEN** 下次请求获得该工具定义，不再将它列为待加载项，也不包含 Web 文件面板指令
