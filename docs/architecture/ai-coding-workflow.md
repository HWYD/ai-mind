# AI Coding Workflow

## 摘要

AI Mind 使用 spec-anchored workflow 管理 Codex 和其他 AI coding agent 的代码变更。

这套流程的目的不是让每个小改都变重，而是在跨边界、跨 package、涉及 Agent / Graph / DB / Stream / API 的改动中，先把边界说清楚，再让 AI 执行。

修改代码前，先判断 Change Level。

v0.3.3 起，official Spec Kit full skills 是 Level C / D 的默认执行入口。`speckit-*` 命名空间代表 official generated / vendored skills；AI Mind 项目约束通过 constitution、specs、ADR、architecture docs、template overrides 和 AGENTS 注入。

## Level A：Small Change

适用范围：

- 文案。
- 样式。
- README 小修。
- 非核心组件小 bug。
- 局部文档纠错。

要求：

- 不需要完整 spec。
- 需要说明修改范围和验证方式。
- 保持 diff 小，不做无关格式化。
- 不修改 runtime、协议、数据库或 Agent 行为。

## Level B：Module Change

适用范围：

- 单组件行为调整。
- 单 API 小字段。
- prompt 小范围调整。
- 单 Graph node 内部逻辑调整。
- 单模块测试或校验增强。

要求：

- 需要 mini spec 或明确引用现有 spec。
- 需要 targeted tests。
- 需要检查相关 Non-goals。
- 不一定需要 ADR；除非该改动形成长期架构决策。

## Level C：Cross-boundary Change

适用范围：

- GraphState。
- stream protocol。
- Prisma schema。
- AgentRun status。
- AgentInterrupt payload。
- CheckpointerProvider。
- API contract。
- 跨 package 改造。
- HITL 行为变化。

要求：

- 必须完整 `spec.md / plan.md / tasks.md`。
- 必须检查 `.specify/memory/constitution.md`。
- 默认使用 official Spec Kit full skills 执行 specify / clarify / plan / checklist / tasks / analyze。
- 实现后执行 `speckit-converge` 或人工等价收口检查。
- 如果本地没有 CLI、skills 或 slash command，则执行人工等价检查并记录结论。
- 必须更新相关 docs / contracts。
- 必须执行 targeted tests、typecheck、`git diff --check`。
- 必须确认 public DTO 不泄露 raw GraphState / checkpoint / error / API Key / session。

## Level D：Architecture Change

适用范围：

- Agent 边界变化。
- 数据库职责变化。
- runtime 主链路变化。
- checkpoint / resume 语义变化。
- 部署拓扑变化。
- 新 service 接入。

要求：

- 必须完整 Spec Kit 风格流程。
- 默认使用 official Spec Kit full skills，并把 clarify、checklist、analyze、converge 结果进入 PR / review 记录。
- 如果 tooling 不可用，必须执行人工等价流程并记录结论。
- 必须新增或更新 ADR。
- 必须更新 architecture docs。
- 必须进行完整版本验收 review。
- 必须最终人工 review 后再收口版本。

## Spec Kit Full Skills

Spec Kit full skills 是复杂变更的默认执行入口，不是所有任务都必须跑的固定仪式。

在 Codex skills 集成中，`$speckit-*` 表示 official generated / vendored skills。支持 slash command 的 agent 可以使用对应 `/speckit.*` 命令。如果仓库或当前环境没有 Spec Kit tooling，则执行人工等价检查。

推荐位置：

1. specify：版本启动时创建或定位正式 `specs/<version-topic>/`。
2. clarify：在 `spec.md` 初稿之后、`plan.md` 之前使用，用来消除目标、用户行为、Non-goals、边界和验收口径中的歧义。
3. plan：形成真实实施路径、职责边界、兼容性和验证策略。
4. checklist：在 `acceptance.md` 初稿之后、`tasks.md` 定稿之前使用，用来检查需求是否完整、可验收、没有把 Non-goals 写成隐性任务。
5. tasks：把实现拆成有顺序、有暂停点、可验证的任务。
6. analyze：在 `tasks.md` 定稿之后、实现之前使用，用来检查 spec / plan / tasks / acceptance / decisions 是否一致，是否存在遗漏、冲突或 spec drift 风险。
7. implement：只实现当前 task，不提前实现后续 task。
8. converge：实现后检查 spec / plan / tasks / docs / ADR / diff 是否收口。

按 Change Level 使用：

- Level A：不需要。
- Level B：不强制；只有 mini spec 仍有明显歧义，或执行中发现影响面可能升级时才使用 clarify 或人工澄清。
- Level C：默认使用 official full skills；无法运行命令时做人工等价检查。
- Level D：official full skills + ADR + architecture docs + 人工 review；无法运行命令时做人工等价检查。

如果本地没有 Spec Kit CLI、Codex skills、slash command 或自动化脚本，不阻塞实现；但不能跳过质量判断，需要用人工方式回答同样的问题并写明结论。

`speckit-taskstoissues` 暂时是 optional，不进入 AI Mind 默认主流程。双轨职责、official baseline 和失败回退见 [Spec Kit Tooling](./spec-kit-tooling.md)。

## Complex-work Collaboration And Decision Revalidation

本节约束的是 AI coding 过程，不改变 AI Mind 产品 Runtime 的 Agent、子 Agent、Tool 或并行执行范围。

### Delegability Gate

在进入实施前，满足下列任一条件的任务必须先判断是否可安全委派：

- Level C / D 或跨 Runtime、协议、数据、前后端边界的改动；
- 两个以上可独立验证、可由不同文件或模块承接的工作包；
- 存在多个技术方向、多个未知根因，且单一实现路径尚不足以消除风险；
- 需要独立安全、性能、兼容性或回归判断的高风险变更。

Agent 可用且工作能隔离时，优先使用子 Agent 承接调研、诊断、实现或 review。每项委派必须明确目标、输入、预期产出、文件/模块归属、验证方式和整合 owner。只有不同 Agent 不会修改同一文件或共享核心边界时，才允许并发实施；强耦合核心由单一 owner 集成，其他 Agent 提供独立证据、测试或 review。

如果任务强耦合、范围过小，或当前环境没有可用 Agent，可以不委派；当前 task 或交付记录必须简短说明原因。多 Agent 是交付策略，不是把产品能力提前扩展为多 Agent Runtime。

### Candidate Revalidation Gate

事实来源顺序继续用于确认当前状态和已绑定约束，但不能将“项目已经这样实现”推导为“该方案必然正确”。出现下列任一触发条件时，必须执行候选重评：

- 用户要求最佳实践、调研、替代方案或方案比较；
- 新的架构、依赖、安全、性能、可靠性或可运维性选择；
- 当前代码、测试、规格、运行结果或外部权威资料之间存在冲突；
- 既有决策的前提、依赖版本或运行边界已经变化。

先将输入分为两类：用户明确的不可变需求、外部契约、安全与合规边界只评估可行性和风险；现有实现、spec、plan、decisions、ADR 与 architecture docs 中的可变技术方案则作为候选基线。每次重评至少比较需求匹配、架构边界、安全、兼容性、可运维性、验证成本和迁移风险。

在 `research.md`、`decisions.md` 或等价交付记录中保留：现有基线、可行替代、证据来源、比较结论、保留或拒绝理由及迁移影响。若新结论覆盖既有决定，必须在当前 canonical workspace 同步更新受影响的 spec、plan、tasks、contracts、ADR、architecture docs 和实现，并把旧结论标为 superseded；不得创建第二套默认事实源。Level A / B 的局部变更不因本 gate 自动扩大为完整调研。

## Codex Execution Rule

在修改 AI Mind 代码前，必须先阅读：

1. `.specify/memory/constitution.md`
2. 当前 feature 的 `spec.md`
3. 当前 feature 的 `plan.md`
4. 当前 feature 的 `tasks.md`
5. 相关 ADR
6. 相关 architecture docs

`private-folder/` 仅在用户明确要求回看草稿、历史过程、博客素材或个人内部材料时读取，不作为默认开发事实源。

执行要求：

- Level C / D 默认使用 official full skills；如果 tooling 不可用，则先完成人工等价 specify / clarify / plan / checklist / tasks / analyze，再进入实现。
- Level C / D 实现后执行 converge 或人工等价收口检查。
- 触发 Delegability Gate 时，先记录委派或不委派的判断；触发 Candidate Revalidation Gate 时，先记录候选比较结论，再锁定实施方案。
- 读取中文 specs 时，必须保留原文中的英文技术名词、文件路径、命令、类型名、API 名称和 package 名称。
- 只实现当前 task。
- 不提前实现后续 task。
- 不修改 Non-goals 范围。
- 不因为 specs 正文是中文就忽略 Non-goals、安全边界、兼容性边界和 release closing 检查。
- 不重构无关代码。
- 不新增无复用价值的 helper / mapper / util。
- 不绕过 GraphState。
- 不把数据库副作用塞进 graph node。
- 不把 raw GraphState / checkpoint / error / API Key / session 输出到 API 或 stream。
- 修改协议、数据库、GraphState、API 时必须同步测试和文档。
- 每个 task 结束前执行最相关 targeted tests。
- 每个阶段结束前执行 typecheck。
- 最终执行 `git diff --check`。

## Release Closing Checklist

版本收口前检查：

- spec、plan、tasks、acceptance、decisions 与真实实现一致。
- 按[本地规格流程](./spec-kit-tooling.md#local-specs)备份工作区。公开文档包含验收摘要，链接可在公开克隆中访问。
- 当前版本 docs 和 release note 反映真实行为。
- 架构决策已有 ADR。
- README 已评估是否需要更新当前版本、能力和 Roadmap。
- lockstep package version 在 release 版本中保持同步。
- 已知验证缺口被明确记录。

## 常见判断

- 只改 README 一句话：Level A。
- 调整单个 UI 组件状态：Level B。
- 修改 stream chunk 字段：Level C。
- 改变 AgentRun 与 checkpoint 职责：Level D。
- 新增 pending HITL recovery：至少 Level C；如果改变 resume 语义，则 Level D。
- 新增 Run History Lite：至少 Level C；如果引入长期事件模型，则 Level D。
