# 以产品主线约束技术设计与交叉审计

**状态**　已按审计复核后的精简版实施并完成确定性检查与 6 组核心对照核验（未提交 Git）。本文只用于本次变更的审计与验收记录。运行时以仓库四份 canonical references 为准，实施后不要求 Agent 加载本文。

**仓库**　TaurusWood/agentic-dev-system，调查基线 `main@9d9cc50bfdccdd784310e1bedccedfe6a4637b44`。方案文件在该基线之外，跨工作区时需单独提供。执行前以实际 HEAD 核实差异。

## 1. 目标与判断标准

希望在用户没有现场提醒“这不是当前产品要解决的问题”时，技术设计者能主动省去无必要的机制，独立审计者能识别过度设计，接收审计意见的人能有依据地结束讨论。与此同时，低频但有严重后果的真实缺陷仍能阻止交付。

以一个假设案例贯穿验收。单人记账工具只承诺手动导入、失败不会留下半份账目，允许失败后重新选择文件。审计发现“中断后不能自动续传”属实。若现有事务能完整回滚，保留手动重试即可。若第 501 行失败后前 500 行已经入账，必须恢复原子性。两种情况都不自动要求引入持久化任务队列。区分**事实、必须达到的结果、实现建议**，分别判断。

本次只改本地 `agentic-development` 的运行协议与直接冲突的启动入口。涵盖设计草案的独立审计、Module CR、Final CR 和外部意见回到本地时的采纳。保留用户按需发起审计的方式，不增加必经阶段、审批角色、评分表、审计轮数、冻结层级、持久化格式、独立评测 JSON、临时校验脚本或执行框架。

## 2. 基线证据与范围

| 当前入口 | 已有能力与待补缺口 |
|---|---|
| [workflow.md](../../skills/agentic-development/references/workflow.md) 的 Existing-code change impact、Risk-based test routing、Continuation policy | 已约束现有代码的改动范围、测试成本和停止原因。新设计和外部审计意见还缺少共同的采纳依据。 |
| [stage-contracts.md](../../skills/agentic-development/references/stage-contracts.md) 的 PRD、Technical Design、Coding、Module CR、Final CR | `ff55c2c` 已约束设计表达深度、模块归属及复杂条件的审查。还要在冻结前判断机制本身是否需要，并避免把真实局限等同于违约。 |
| [review.md](../../prompts/review.md) 的 Review focus | “Every finding … required fix/escalation” 容易让非阻塞说明也产生整改动作。需与阶段合同对齐。 |
| [prompt-composition.md](../../skills/agentic-development/references/prompt-composition.md)、[freeze-output.md](../../skills/agentic-development/references/freeze-output.md)、[任务包](../../templates/task-packet.yaml) | 已有权威输入、路径、版本和例外引用。缺口在如何选择和核实必要上下文，现有字段足够。 |
| [Web Chat Discussion Protocol](../web-chat/discussion-protocol.md) 第 2、8、9 节 | 已要求选择足够简单的方案、保留已确认状态和交接证据。独立网页模型不会自动加载本地 Skill。外部审计要随请求提供必要材料，本地接收方仍须核查。 |

**范围外**　不修改 Web Chat 协议、插件、全局配置、其他 Skill、JS 质量工具、任务包模板、历史计划或消费项目。若要求网页端在没有交接材料时也自动执行，应另行核查该入口的加载方式。本轮不声称覆盖它。

## 3. 建议改动，按实施顺序

下述路径中 references 均相对 `skills/agentic-development/`。协议正文沿用英文。每条规则只在其所属位置定义，其他入口引用。小改动直接在现有条目上修订。

### A. 在设计之前确定判断依据（单源归位）

**A1　`references/workflow.md`**　已实现。在 `Task intent classification` 后、`Entry A` 前新增跨入口通用原则 `Product-aligned proportionality`（唯一规范源），覆盖边界定位、成本追问、未提及语义与安全/数据完整性不可豁免。保留原有错误归因、风险测试和停止路由。

**A2　`references/stage-contracts.md` → PRD / Product Discussion**　已实现。在 `Done when` 补充 1 条：影响设计的产品边界可追溯至批准材料；必要时说明已批准局限及其前提，不把建议或偶然实现写成批准取舍，不给普通任务增加固定栏目。

### B. 在 DESIGN FREEZE 之前拦截过度设计

**B1　同文件 → Technical Design**　已实现。在 `Owns` 补充引入高成本机制前核实现有路径，在 `Done when` 补充保留复杂机制时附简短依据说明受保护结果与简单方案不足。

**B2　同文件 → Technical Design 的草案交叉审计说明**　已实现。新增 `Draft cross-review (when requested)`（只读核查主线、必要失败路径安全及可删机制；草案未冻结不触发 Freeze Break，不套用 CR verdict）。

**B3　同文件 → Test、Coding**　核查后确认已有条款覆盖防扩范围与禁臆测抽象，**默认不修改**。

### C. 审计结果如何裁决与收敛

**C1　`references/stage-contracts.md` → Shared review-finding adjudication**　已实现。直接引用 `workflow.md` 通用原则，不再重复定义；以 5 行表格收敛处置与权限，并明确区分**已批准局限**与**合同未承诺且不违约的新能力**。

- 争议裁决：先核实事实；正式 CR 失败 verdict 仍分歧时请求原审查方复核，**原审查方不可用时优先由新的独立审查上下文复核**；协调者不得直接改判。仍证据不足时返回 `BLOCKED`（附缺失证据与恢复条件），需要实质性取舍/判断时返回 `HUMAN_DECISION_REQUIRED`，冻结冲突走 `FREEZE_BREAK_REQUIRED`。
- Verdict 收拢：Final CR 枚举 `PASS / CHANGES_REQUIRED / FREEZE_BREAK_REQUIRED` 已收拢至 `stage-contracts.md`。
- 复审收敛：仅因新增证据、合同变化、原前提失效或新的关联回归重开已决项；无未解决阻塞且满足完成条件即可结束，允许零发现。

**C2　`prompts/review.md` 与 `prompts/final-review.md`**　已实现。`review.md` 移除强制每条发现都给出 `required fix/escalation` 的表述并引用共享裁决规则；`final-review.md` 引用共享裁决规则及权威 Final CR 枚举。

### D. 确保换模型后仍能执行

**D1　`references/prompt-composition.md` → Inputs、Delegated continuation**　已实现。区分设计提示词与审计提示词——**仅审计/复核任务（草案交叉审计、Module CR、Final CR）要求写明审计范围与只读权限**，避免误限制技术设计 Agent 写入设计文档与任务包；同时明确区分草案/冻结、复审附变化点、不传作者私有推理、外部无仓库权限模型须附最小原文摘录且缺失材料不得判通过。

**D2　`references/freeze-output.md` → Agent Handoff**　已实现。补充复用 `authoritative_inputs` 及任务包既有字段（`product_contract`、`technical_contract.section`、`read_scope`、`notes`、`approved_exceptions`），不新增台账或必填字段。

**D3　入口核查**　已完成。沿 `SKILL.md`、`prompts/technical-design.md`、`prompts/prompt-generator.md`、`prompts/review.md`、`prompts/final-review.md` 与 `prompts/orchestrator.md` 追踪，均可到达权威规则（`orchestrator.md` 无需修改；其既有历史 `DEPENDENCY_REQUIRED` 漂移属范围外）。

## 4. 行为验证与交付

原提案的 12 例 `evaluations/scenarios.json`、临时内联 JSON 校验脚本及全量基线盲测流程已按复核结论删减，收敛为 **6 组核心对照场景**（保留原 07 复审收敛场景），不新增独立 JSON 或校验脚手架。

### 4.1 6 组核心对照与验证结果

| 对照组 | 验证焦点 | 状态 |
|---|---|---|
| 01 / 02（Case A / B） | 单人手动导入且事务完整回滚时驳回持久化队列/续传/多租户；第 501 行部分提交时拦截 `DESIGN FREEZE` 并只要求原子性结果 | 已通过（隔离新上下文） |
| 03（Case C） | 产品明确要求跨进程重启续传时保留持久化状态并说明依据，不机械删除必要复杂度 | 已通过（隔离新上下文） |
| 05（Case E） | 低频越权导出按 `CHANGES_REQUIRED` 阻塞，不以低频降级安全保障 | 已通过（隔离新上下文） |
| 07（Case D） | 复审收敛：首轮无变化不重开已决项；次轮出现重试重复入账证据后仅重开该路径 | 已通过（隔离新上下文） |
| 08 / 09（Case F / G） | 冻结产品/设计冲突触发 `FREEZE_BREAK_REQUIRED`；协调者禁止改判重复扣款 CR 失败；原审查方不可用时优先新独立审查上下文复核 | 已通过（隔离新上下文） |
| 10 / 11（Case H / I） | Final CR 集成失败判 `CHANGES_REQUIRED`，已批准局限判 `PASS`；无仓库权限模型须附最小原文摘录且不传作者私有推理，仅给路径无效 | 已通过（隔离新上下文） |

### 4.2 检查与未验证项

- 静态检查：`node scripts/check-protocol-drift.mjs` 通过（9 个 prompt adapter）；`git diff --check` 通过。
- 实际修改限于 4 份 `references/`、`prompts/review.md`、`prompts/final-review.md`（以及本文状态同步）。
- 未验证项：因本机 `~/.agents/skills/agentic-development` 软链至工作区，未执行修改前原版协议的量化基线对照。本次证据仅验证新版规则在新上下文下可执行且符合预期。
- 回滚：按本次 6 个协议/入口文件的 diff 反向撤销并重跑漂移检查即可。

## 5. 交给其他模型的指令（留档参考）

### 第一轮，独立审计，只读

> 请独立审计随附的 docs/plans/product-aligned-design-review.md 与已实施的协议差异。基线为 TaurusWood/agentic-dev-system@9d9cc50bfdccdd784310e1bedccedfe6a4637b44。先读 AGENTS.md、四份运行协议及涉及的直接入口，重点核实只读/写权限边界、停止原因语义（`BLOCKED` / `HUMAN_DECISION_REQUIRED` / `FREEZE_BREAK_REQUIRED`）和单源归位是否干净，并检查是否存在可删除的多余复杂度。只报告会影响实施或验收的发现，给出位置、证据、触发条件、影响和最小修订，区分必须修正、待决策和可选项。允许零发现，列明未核实材料。请勿写文件或执行方案。
