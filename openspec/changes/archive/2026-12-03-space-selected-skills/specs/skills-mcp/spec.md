## MODIFIED Requirements

### Requirement: 受控资源发现
系统 SHALL 仅向运行提供空间选中的内置 Skill 和业务插件资源。内置 Skill 默认空选，选择以接纳运行时的配置副本为准。普通会话不得创建、修改或发布运行 Skill，源码仓库开发助手的 `.agents/skills` SHALL 不进入产品运行目录发现。

#### Scenario: 会话自行写入 SKILL.md
- **WHEN** 普通会话工作目录中出现自行创建的 Skill 文件
- **THEN** 系统不将其注册为可激活的运行 Skill

#### Scenario: 移除内置图表 Skill
- **WHEN** 管理员取消选择图表 Skill 后在同一会话接纳新运行
- **THEN** 新运行的目录、激活和受控入口均不提供该 Skill，既有运行配置副本不改变
