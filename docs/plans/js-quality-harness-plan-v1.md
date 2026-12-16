# JS/TS AI 软件工程质量车床与结构索引体系规划（v1.5 · 执行边界收敛稿）

> - **状态**：用户于 2026-12-11 确认交叉审计完成并授权 Phase 0A 执行；仅允许范围内本地提交，不 push。冻结和任务结果以任务包中的真实 Git SHA 与证据为准。
> - **执行入口**：[Phase 0 实施规格与审计入口](js-quality-harness-phase0.md)，其任务索引链接 T1–T5 的独立任务包。
> - **归属**：本仓是本方案唯一维护位置；REIO 持有自身规范、适配与验证记录。由 REIO 的 v1.3 迁入；v1.5 根据执行审计补齐接口，并收窄首轮统一执行范围。
> - **代码参考基线**：`ef26d82f`（依据历次交叉评审意见及 REIO 仓内实证修订；文中所有量化预期与试验性流程均标明为待实测验证项）

- **定位**：面向 AI Coding Agent 的 **JS/TS 确定性架构防护网、反模式治理漏斗与模块结构/测试索引体系**。
- **演进路径**：在本仓开发最小、可选、暂不发布的 `packages/js-quality-harness` 本地试验包；以 REIO 的 [ESLint 配置](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/eslint.config.mjs)、[结构探针](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/lint/structure.mjs)、[依赖规则](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/.dependency-cruiser.cjs)和[类型门禁](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/tsc-gate.mjs)为真实问题来源，在 REIO 校准与接入。首轮仅执行实施规格中的 T1–T5：统一类型、三条表达式与 max-params 的快照检查；其余 REIO 工具保留原流程；候选规则、索引与后续能力各自验收，第二个真实项目接入后才收敛跨项目配置与发布边界。工具迁入本仓不代表这些能力已经成熟。

---

## 一、核心问题诊断与四条设计铁律

### 1. 要解决的 6 个工程痛点

1. **软约束失效**：不同大模型偏好不同、Author 工程与驭模水平参差不齐，长篇 `AGENTS.md` / Markdown 规范在长上下文下易发生注意力稀释。
2. **表层指标掩盖上游腐化**：消费层 `if` 条件复杂、Props/State 膨胀，根源常在上游数据转换或状态 Owner 缺失；仅在报错处拆小函数只会掩盖结构缺陷。
3. **开发前方案难审阅**：大段文字的 Plan 既费人工阅读成本，也难核验模型是否真正规划清楚了模块、组件与函数契约。
4. **高危“逃生舱 API”失控与现有门禁 Fail-Open 隐患**：`useEffect`、`useRef`、`setTimeout`、类型断言等高危用法兼具“常见反模式”与“少量合法刚需”双重属性，一刀切禁死会阻塞合法场景，设 `warn` 或允许行内 `eslint-disable` 则形同虚设；同时现有门禁包装器（如 [scripts/tsc-gate.mjs](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/tsc-gate.mjs#L48-L58)）存在工具执行失败时仍返回 `0` 的 Fail-Open 缺陷，必须先修死。
5. **测试定位混乱与削足适履**：实现复读测试泛滥；AI 修 Bug 时常顺手修改既有测试断言或删减参数表用例以换取测试变绿。
6. **开发后业务文档腐烂**：手写目录文档与开发前 Plan 极易滞后于代码事实，过期文档反而误导后续 AI 开发。

### 2. 四条不可妥协的设计铁律

1. **确定性优先于提示词，且门禁必须 Fail-Closed**：凡能用 AST / 类型 / 依赖图静态判定的规则，一律下沉为确定性脚本；所有门禁包装器在工具启动失败、非零退出且无匹配诊断、信号中断、基线缺失或解析 diff 基线失败时，一律非零退出阻断。
2. **源码与业务合同是事实源，索引只做导航与测试锚点**：不维护需要人工双写同步的目录级自然语言业务文档；《模块结构与规则测试索引》由脚本从源码 AST 与 `*.rule.test` 提取，只承接“结构导航 + 已覆盖规则测试锚点 + 未覆盖盲区提示”，绝不替代对目标源码与产品合同的直接阅读。
3. **分级漏斗而非二元一刀切**：先为已批准的架构合同与框架合法惯用法建立集中出口和白名单，再锁死行内豁免；其余高危灰名单走 **Tier A（已校准硬阻断）→ Tier B（探针台账登记 → L2 尝试消解 → 留存项强制走集中台账与 MR 审批）** 漏斗。
4. **存量项目按作用域分级增量纳管**：结合基线锁定、AST 节点区间重叠判定与基线逐项差分策略（区分完整表达式 AST 区间级、受触碰函数/组件 AST 区间对比基线、模块依赖边级），使存量老项目能平滑接入，同时防止跨行表达式修改、多行函数新增参数或函数体恶化等漏检，且不追缴组件内未变存量债务。

---

## 二、总体架构：双层解耦与闭环流转机制

### 1. 与 `agentic-dev-system` 的双层解耦关系

保持现有 `agentic-development`（[SKILL.md](../../skills/agentic-development/SKILL.md)）作为**语言无关的流程与权责控制面**。JS/TS 检查是可选能力，不修改基础阶段协议或要求所有项目安装 Node 工具。下图是目标结构；Phase 0 仅在包内实现 T1–T5 需要的模块，其他命令和 Skill 尚未实现，协议对接须等对应试验有证据后再评估：

```text
TaurusWood/agentic-dev-system
├── skills/
│   ├── agentic-development/         【控制面 · 语言无关 · 后续评估两处协议对接】
│   │   ├── Technical Design 产物接口：试验「1 页签名级结构树 + *.rule.test 契约草案」
│   │   └── CR / Human Gate 接口：接入外部车床的「结构探针报告 + 逃生舱台账未核销项」
│   └── js-chain-review/             【L2 专项审查 Skill · 仅消费探针信号与逃生舱台账】
│
└── packages/
    └── js-quality-harness/          【可选确定性工具 · Phase 0 本地试验，验证后再通用化/发布】
        ├── eslint-plugin & presets  （已校准规则集；双版本比较由独立模块承担，不强塞入 IDE Processor）
        ├── depcruise-templates      （参数化分层与模块公开入口依赖门禁）
        ├── fail-closed tsc-gate     （保留退出码与信号校验的增量 TS 基线门禁）
        ├── cli: harness probe       （Tier B 逃生舱扫描 + 结构规模探针 → 输出 suspects.json）
        ├── cli: harness approve     （集中式逃生舱台账登记 CLI；受远端 CODEOWNERS 保护）
        ├── cli: harness guard-tests （测试合同与支撑依赖只读冻结，不冻结被测生产实现）
        ├── cli: harness diff-plan   （Coding 后实际导出 AST 与开发前签名树偏差比对 · 试验项）
        └── cli: harness index       （源码 AST + *.rule.test 编译《模块结构与规则测试索引》）
```

### 2. 单次需求端到端流转图（4 个主环节 + 1 条旁路进化环）

```mermaid
flowchart TD
  IDX["既有《模块结构与规则测试索引》\n(结构导航 + 规则测试锚点 + 未覆盖盲区标记)"] --> L0

  subgraph L0["Loop 0 · 开发前：结构与规则契约对齐（含试验项）"]
    P1["[试验] 输出 1 页《TS 签名级结构树》\n(目录/导出组件Props/核心Hook与函数签名/状态Owner)"]
    P2["涉及核心业务规则新增/变更时：\n先编写/更新 *.rule.test.ts(x) 用例并建立 TEST FREEZE"]
    P3["人工快速审阅：核对 1 页签名树 + 规则测试变更集"]
    P1 --> P2 --> P3
  end

  L0 --> L1

  subgraph L1["Loop 1 · 开发中：L1 确定性车床自愈（机器 Fail-Closed 循环）"]
    C1["AI 编写业务实现 + 必要的 *.unit.test"]
    C2["L1 硬门禁执行（全 Fail-Closed）：\n1. 已校准 Tier A 规则 & 复杂度 & 禁行内 eslint-disable\n2. 依赖方向 (depcruise) & 修复版 tsc-gate\n3. guard-tests (测试合同与支撑依赖只读，生产实现按授权修改；禁 .skip/.only)\n4. vitest 跑通全部规则与单测"]
    C1 --> C2
    C2 -->|"任一失败：结构化教学报错打回"| C1
  end

  L1 --> L2

  subgraph L2["Loop 2 · 开发后：探针驱动的 L2 链路与逃生舱窄审"]
    S1["运行 harness probe + diff-plan：\n输出 suspects.json（Tier B 逃生舱 + 规模信号 + 签名树偏差）"]
    S2["独立上下文运行 js-chain-review Skill：\n1. 沿调用链追查上游职责错位\n2. 优先尝试重构消解 useEffect / useRef / setTimeout"]
    S1 --> S2
    S2 -->|"判定属滥用或上游失职"| C1
  end

  L2 --> L3

  subgraph L3["Loop 3 · 准出与远端合入：台账审计 + 索引缓存 + 平台受保护合并门禁"]
    H1{"基线差分仍有新增/修改逃生舱\n或存在契约级结构偏离？"}
    H2["集中台账登记：仅针对新增或修改的逃生舱节点，附原因并在 .harness/escape-approvals.json 登记 AST 指纹\n（注：本地命令行不伪称真人身份；若宿主支持写隔离则拦截 Agent 写入）"]
    H3["本地提交与独立 CI/MR 终审：\n1. 本地按需生成/更新索引缓存（.harness/cache/，Phase 0 不入库）\n2. 独立只读 CI Job 从待审核源码重新扫描生成内存待审集并校验台账、基线与 merge-base 增量门禁\n3. 平台开启受保护分支 CODEOWNERS 强制审批、新推送失效旧审批与流水线必过（覆盖台账/检查器/基线/CI入口）"]
    H1 -->|"是"| H2
    H2 -->|"打回"| C1
    H2 -->|"登记入账并推进评审"| H3
    H1 -->|"否（无未核销新增/修改逃生舱）"| H3
  end

  H3 --> IDX
  L2 -.->|"旁路进化环：高频重复问题提取正反最小样例 → 校准后升级规则"| L1
```

---

## 三、五大核心子系统详细技术规格

### 子系统 A：开发前「1 页 TS 签名级结构树」（待验证试验项）

- **定位与试验状态**：作为“替代重型磁盘空壳伪代码”的轻量方案保留为**待验证试验项**，需在实际业务需求中验证其可理解性、审阅耗时与编码偏差率。
- **取舍依据**：不在磁盘预先生成空壳 `.ts/.tsx` 文件（避免为凑编译/过 Lint 被迫填充假返回值、翻倍交互摩擦、以及锁死正常的内部辅助函数微调）。
- **标准产物格式（唯一审阅面，严格控制在 1 页内，禁长篇散文解释）**：

  ```text
  src/modules/facility-management/
  ├─ shared/work-orders/
  │  ├─ quote-estimate.ts
  │  │  ├─ quoteEstimate(values, taxAmount, scale): QuoteEstimate | null   [纯领域计算 · 有 *.rule.test]
  │  │  └─ quoteMoney(currency, amount): string                            [纯格式化]
  │  └─ supplier-task-queries.ts
  │     └─ supplierTaskQueries.list(sessionScope, filters)                 [Owner: React Query]
  └─ h5/TaskListPage/
     ├─ index.tsx :: TaskListPage()                                        [Owner: URL 筛选同步 + 页面编排]
     ├─ task-list-filters.ts :: filtersFrom(search) / paramsFor(filters)   [URL <-> 筛选输入纯转换]
     └─ TaskFilterSheet/
        ├─ index.tsx :: TaskFilterSheet({ visible, applied, onApply, onClose })
        └─ FilterDraftForm.tsx :: FilterDraftForm({ initialValues, options, onSubmit }) [Owner: 弹层局部草稿]
  ```

- **机械校验（`harness diff-plan`）**：
  - Coding 完成后用 TS AST 提取实际新增/修改文件的导出符号、Props 顶层字段与跨目录 import，与签名树比对。
  - **放行**：文件内部新增私有 helper 函数、局部类型细化。
  - **标记待审**：公开目录层级变化、组件/Hook 拆分粒度与树不一致、新增未声明的跨模块依赖或状态存储（如意外引入 `useState`/`atom`）。

---

### 子系统 B：L1 静态规则矩阵与 Tier B 逃生舱双层审计机制

#### 1. Fail-Closed 门禁底座、三粒度 Diff 作用域与合法出口

> 本节是长期目标。首轮实施只承诺 Phase 0A v0.2 的选定检查：T1 检查库、T2 唯一快照会话、T3/T4 规则、T5 薄适配；不宣称已统一原 ESLint/依赖/结构流程。首轮撤出基线写入，采用固定工具源码与包内锁文件，不打 tgz。

1. **Fail-Closed 工具包装硬标准（Phase 0 首要修复项）**：
   - 核查实证：[scripts/tsc-gate.mjs](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/tsc-gate.mjs#L48-L58) 当前在 `runTsc` 的 `catch` 中丢弃了子进程退出码与信号，若 `tsc` 启动失败、配置语法损坏或被信号终止，输出中无 `TS\d+` 行时 `executeGate` 会错误返回 `exitCode: 0`（已由交叉评审通过故障模拟验证）。
   - 修复与通用化约束：所有门禁脚本（`tsc-gate`、`lint:deps`、`lint:structure`、`harness` CLI）必须保留 `status`、`signal` 与 `error`；凡工具启动异常、被信号终止、或非零退出且未能解析出有效受控诊断，一律返回非零退出码阻断，并补充对应的故障注入单元测试。
2. **三粒度增量 Diff 过滤与三端明确基线（解决单行号过滤漏检跨行表达式与函数级恶化）**：
   - 现有缺陷：基于 `eslint-plugin-diff` 的单点行号过滤器（[eslint.config.mjs](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/eslint.config.mjs#L45-L77)）仅看 `message.line` 是否落在改动行内。实际复现表明，两类规则都会被漏放：
     - **跨行复合表达式规则**：如 `no-nested-ternary` 与 [no-mixed-conditional.mjs](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/lint/no-mixed-conditional.mjs) 均将报错定位在外层表达式首行，若只修改跨行三目的第三行加入嵌套或混合分支，单行号过滤后会变成零报错；
     - **函数/组件声明级规模规则**：如 `max-params`、`cognitive-complexity` 报错挂在函数声明首行，多行函数新增第 5 个参数或修改函数体导致复杂度超标时同样会被漏掉。
   - 修正方案废除单点 `message.line` 过滤，按规则作用域分为三类 AST 粒度：
     - **完整表达式/语句 AST 区间级规则**（含 `no-nested-ternary`、`no-mixed-conditional`、`no-conditional-object` 等）：取目标 AST 节点的完整 `[startLine, endLine]` 区间，与 diff 改动行/删除 gap 有交集即进入候选；首轮同时用两版 token/AST 证据排除注释、空白和位移产生的未变旧命中，细则见实施规格；
     - **声明/函数/组件作用域规模规则**（如 `max-params`、`cognitive-complexity`、`hook-return-size`、`condition-inputs`、`useState` 计数）：取受触碰外层函数/组件 AST 节点的 `[startLine, endLine]` 区间，按同一规则的实际统计节点与比较基线逐项对照。对已校准的 Tier A 数值门禁，统一阻断条件为 `after > limit && (isNew || after > before)`：`isNew` 表示新增统计节点，`before` / `after` 为该节点前后指标，`limit` 为规则阈值。新增节点超限、既有合规节点首次越线、既有超标节点继续恶化均阻断；仍在阈值内、存量超标但保持不变或改善时，不因该项指标阻断。条件输入按对应条件节点比较，不用整个函数的最大值掩盖新条件超限。`hook-return-size`、`useState` 数量等 Tier B 信号仍按矩阵进入职责审查，不因共用增量范围而自动升级为 Tier A；
     - **模块依赖边与死代码规则**（`dependency-cruiser`、目录入口导入、`knip`）：按受影响文件及关联依赖边（或全图）检查。
   - **首轮实施边界**：Processor 不直接提供历史 AST；工具自行读取两版源码，在独立模块完成比较。T3 先解决增量目录的完整表达式范围；T4 仅实现 `max-params` 的跨版本判定。REIO 已有全文件规则（包括 `condition-inputs`）保持现有范围；`cognitive-complexity` 与其他指标的切换另行校准，未实现的能力不得报告为已覆盖。诊断 `endLine` 不直接当作完整 AST 区间，配对歧义也不当作“无问题”。
   - 明确三端比较基线（任一环境无法解析基线时 Fail-Closed 报错阻断）：
     - **本地工作区检查（`pnpm lint`）**：`HEAD` 对比工作区 + 暂存区 + 未忽略 untracked 文件；
     - **本地提交钩子（`.husky/pre-commit`）**：`HEAD` 对比暂存区（`git diff --cached`），源码、解析配置和实际检查输入均来自 index 快照，不能只选暂存文件名后读取工作区版本；
     - **CI / MR 流水线**：`merge-base(origin/<targetBranch>, HEAD)...HEAD`（CI 须确保拉取足够目标分支历史用于计算共同祖先）。
3. **先建合法合同出口与白名单，再锁死行内豁免（禁止先关后门再误杀合同）**：
   - 仓内实证：[admin-visit-import.ts](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/src/modules/facility-management/shared/visit-schedules/admin-visit-import.ts#L149) 当前使用 `// eslint-disable-next-line no-restricted-globals` 放行项目合同明确允许的预签名 S3 `fetch` 直传；React 官方文档亦允许渲染期对 `useRef` 进行确定性惰性单次初始化（`if (ref.current === null) { ref.current = createExpensiveValue(); }`）。
   - 实施硬次序：
     1. **架构级合法例外先收口**：将预签名上传等底层能力收敛至 `src/infrastructure/` 薄封装，或在受 `CODEOWNERS` 保护的顶层 `eslint.config.mjs` 中以精确文件路径 + 精确规则 ID 的 `files` override 集中豁免，业务代码不再需要行内注释；
     2. **语言/框架合法范式写入白名单**：在 AST 规则中显式豁免 `ref.current === null` / `ref.current == null` 的单次惰性初始化（配正反单测验证）；
     3. **核验现有业务目录零误杀后**，再开启 `noInlineConfig: true`（或 `@eslint-community/eslint-plugin-eslint-comments/no-use`）物理禁止源码内的行内 `eslint-disable`。
   - **类型逃生注释与 React 版本兼容**：`@typescript-eslint/ban-ts-comment` 禁止 `@ts-ignore`、`@ts-nocheck`；`@ts-expect-error` 列入 Tier B 台账追踪。内置 `reactVersion: "17" | "18+"` 配置开关（例如 React 17 关闭依赖 React 18+ API 的推荐规则）。

#### 2. 规则与候选域分级矩阵（区分为「已验证落地」与「Phase 0 候选待校准」）

> **版本与校准声明**：第三方插件的规则名称和默认行为随版本演进存在差异（例如 `eslint-plugin-react-you-might-not-need-an-effect` 历史版本曾移除 `no-empty-effect`，`@eslint-react` 当前已将相关规则整理为 `set-state-in-effect` 等）。下表中所有第三方候选规则**仅列出治理目标域，不在此静态锁定旧版 rule ID**；必须在 Phase 0 锁定具体 npm 包版本、完成 React 17 兼容性与正反样例误报校准后，再将最终确定的 rule ID 放入 Tier A 或降级至 Tier B。

| 治理维度                                   | REIO 已验证 Rules + 拟定 Tier A 硬约束（`error`，校准零误杀后启用）                                                                                                                                                                                                                                                                                                                                                                                     | 拟定 Tier B 逃生舱/结构信号（`suspects.json` → L2 消解 → 留存须入台账并由 MR 终审）                                                                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`useEffect` / `useLayoutEffect` 反模式** | **Phase 0 候选插件校准**：锁定 `eslint-plugin-react-you-might-not-need-an-effect` 与 `@eslint-react` 版本后，仅将经过复杂表单/异步回填校准、误报可接受的规则（如派生 State、级联状态更新、把交互回调写成 Effect、同步直接 `setState` 等）纳入 Tier A；存在高误报风险的条目降级到 Tier B。                                                                                                                                                               | **所有通过 Tier A 后仍幸存的 `useEffect` / `useLayoutEffect`**。<br>L2 必审：同步的外部系统是什么？cleanup 是否完整？异步回调是否有过期 identity 丢弃保护？                                                                                              |
| **`useRef` 隐式状态机**                    | 自定义 AST + `@eslint-react` 候选命名规则：<br>• **禁渲染期非惰性初始化的 `*.current` 读写**（显式放行 `if (ref.current === null)` 确定性单次初始化，禁止在渲染期无条件读写、在 JSX 中读取或在条件/权限/按钮 `disabled` 中读取 `*.current`）<br>• **禁 `const flagRef = useRef(false)` + `if (!flagRef.current)` 伪造单次挂载绕过依赖检查**<br>• `useRef` 变量名强制遵循 `*Ref` / `ref` 命名规范（按锁定插件版本核对 rule ID）                          | AST 自动识别并放行纯 DOM 绑定（仅用于 `ref={domRef}` 且仅调原生 DOM 方法）及受认可的惰性初始化；**其余存储业务值、布尔锁、请求序号、timer、第三方实例的控制型 `useRef`** 打标审理。                                                                      |
| **定时器与异步凑时序**                     | `@eslint-react` Web API 候选规则 + 自定义 AST：<br>• **禁无配对 cleanup 的定时器与监听器泄漏**（如 `setTimeout`/`setInterval`/事件监听/Observer 未清理，按锁定版本核实 rule ID）<br>• **禁 `setTimeout(..., 0)` 或硬编码延迟调用 `setState` / `form.*` / `refetch`**（严禁拿宏任务掩盖渲染时序）                                                                                                                                                        | **所有带合法 cleanup 的幸存 `setTimeout` / `setInterval` / `requestAnimationFrame` / `queueMicrotask`**。<br>L2 核查能否复用标准防抖/动画机制；留存必进逃生舱台账。                                                                                      |
| **React 渲染稳定性与组件结构**             | REIO 已验证规则 + `@eslint-react` 候选规则：<br>• `reio/one-component-per-file`（单文件单组件，已验证）<br>• `reio/component-directory-imports`（强制走组件目录 `index` 入口，已验证）<br>• 候选校准：禁组件内嵌套定义子组件、禁不稳定 Context value / 默认引用 props、禁动态数组用 `index` 作 `key`（待 Phase 0 校准）                                                                                                                                 | **规模与膨胀信号（受触碰函数/组件范围纳管）**：<br>• 单组件/Hook 内 `useState > 3`（疑似隐式状态机或镜像 State）<br>• 业务组件顶层 `Props > 8`<br>• 自定义 Hook 返回项 `> 5`（现有 `hook-return-size`）<br>• 有效代码行 `> 200`（提示）/ `> 300`（必审） |
| **表达式复杂度与命名自解释**               | REIO 已验证规则 + `sonarjs`：<br>• `reio/condition-inputs`（单条件输入变量 `<= 4`，已验证）<br>• `reio/no-mixed-conditional` & `no-nested-ternary`（已验证）<br>• `reio/no-conditional-object`（已验证）<br>• `max-depth <= 2`、`max-params <= 4`、`sonarjs/cognitive-complexity <= 15`（已验证，须改按受触碰函数作用域纳管）<br>• `reio/max-comment-lines`（已验证）<br>• 拟增：**禁新建 `utils.ts` / `helpers.ts` / `common.ts` 万能垃圾桶文件**      | L1 条件/复杂度接近阈值或刚通过抽函数消警的文件：L2 检查是否属于“原地拆无意义 helper 刷指标”。                                                                                                                                                            |
| **错误透传、Promise 与防静默兜底**         | `typescript-eslint`（类型感知）+ REIO 已验证规则：<br>• `reio/no-silent-catch`（禁空 `catch` 与 `.catch(() => undefined)`，已验证）<br>• 拟增：**禁 `catch` 块返回空字面量 `[]` / `{}` / `null` 伪装请求成功**<br>• 候选校准：`no-floating-promises`、`no-misused-promises`、`no-async-promise-executor`；以及类型感知 `no-unnecessary-condition`（**必须先完成表单空初始值与接口合法 `null` 场景校准，未校准前不得直接阻断**）                         | 业务模块内手写的 `try / catch`（正常应交由统一请求层与 Query/Mutation 错误 owner；局部捕获必审是否造成吞错或重复弹窗）及 `as unknown as T` / `@ts-expect-error`。                                                                                        |
| **架构分层与死代码清理**                   | 参数化 `dependency-cruiser` + `no-restricted-globals/imports` + 死代码候选工具：<br>• 禁循环依赖、禁跨域 deep import 私有路径、禁基础层/共享层反向依赖端 UI、禁生产代码引 `tests/`（已验证）<br>• 禁业务层直调 `fetch` / `XMLHttpRequest` / `localStorage` / `sessionStorage`（预签名直传等已批准合同通过集中基础设施或顶层 `files` override 放行）<br>• 候选评估：`knip` 拦截重构遗留孤儿文件与未消费导出（先在 Phase 0 评估动态路由与配置文件误报率） | 跨模块新增公开入口导出（`modules/<domain>/index.ts` 变更）。                                                                                                                                                                                             |

#### 3. Tier B → 基线 AST 逐项差分、集中台账与远端可信执行边界

- **基线逐项差分（不因触碰组件而追缴未变存量债务）**：
  - 仓内对照实证：[TaskListPage/index.tsx](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/src/modules/facility-management/h5/TaskListPage/index.tsx#L114-L147) 第 114 行存在存量 `document.title` `useEffect`，若本次仅修改第 146 行 `<img alt="">` 属性，按“整个组件逃生舱全量报审”会误把完全未变的 `document.title` `useEffect` 拉入审批。
  - 因此 `harness probe` 可以解析受触碰组件/函数的完整 AST 获取上下文归属，但必须读取比较基线版本（`git show <base>:<file>`）中同文件的逃生舱节点集合进行**逐项差分**：
    - **`LEGACY_UNCHANGED`（未变存量）**：基线已存在同规则、同归属符号与相同 `astHash`，且该逃生舱节点自身 AST `[startLine, endLine]` 未被本次 diff 修改 → 不要求补签台账、不追缴历史债务；
    - **`NEW_OR_MODIFIED_SUSPECT`（新增或修改）**：基线无对应 `astHash`、同组件内同类逃生舱计数增加、或该逃生舱节点自身 AST `[startLine, endLine]` 与改动行有交集 → 必须进入 L2 消解或台账审批。
- **协议定位（诚实区分“本地台账”与“远端可信执行器与审批边界”）**：
  - 本地运行 `harness probe` 生成的 `.harness/suspects.json`（每条含 `{ id, rule, file, symbol, line, codeSnippet, astHash }`）**列入 `.gitignore` 绝不入库**，仅作本地开发与 L2 审查的临时清单。
  - **本地层（显式审计台账，非独立身份鉴权）**：在单机共享 Shell 权限的常规运行环境下，本地 `npx harness approve` 脚本无法在密码学或系统权限层面区分“人敲的命令”还是“Agent 敲的命令”。因此本地层定位为**集中式逃生舱审计台账（`.harness/escape-approvals.json`）**——若宿主支持路径级写拦截（如沙箱只读挂载或 `PreToolUse` 钩子），可额外阻止 Agent 修改台账与门禁配置；即使宿主无物理写隔离，它仍把分散隐蔽在业务文件里的 `eslint-disable` 集中到唯一顶层台账文件中暴露在 `git diff` 下。
  - **远端 CI 可信执行器与全链路保护**：
    - **禁止信任客户端上传清单**：CI 执行 `harness verify` 时不读取工作区或仓库中的任何现成 `suspects.json`，而是针对待合入 commit 相对目标分支 `merge-base` **从源码重新扫描生成内存待审集**，再与 `.harness/escape-approvals.json` 逐条核对 `astHash`。
    - **门禁执行器、基线与 CI 入口同级受保护**：除 `.harness/escape-approvals.json` 外，`CODEOWNERS` 保护范围必须同时覆盖检查器实现与脚本入口（`scripts/lint/**`、`scripts/tsc-gate.mjs`、`packages/js-quality-harness/**`、`package.json` 及锁文件）、规则与基线文件（`eslint.config.*`、`.dependency-cruiser.*`、`scripts/tsc-error-baseline.txt`）、CI 入口文件（如 [.gitlab-ci.yml](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/.gitlab-ci.yml) 或 workflow 配置，并优先将核心校验托管在独立受保护的 CI 模板仓库如 `reio-cicd-manager` 中）以及 `CODEOWNERS` 自身，防止通过修改检查脚本或基线绕过审计。
    - **平台级强制设置核验（不凭存在 `CODEOWNERS` 文件认定生效）**：必须核实 GitLab/GitHub 仓库配置已实际启用：① 受保护分支强制要求 Code Owners 审批；② 新提交推送后自动失效/重置已有审批；③ 流水线成功作为合并前置条件。在平台设置未启用或未完成核验前，仅能声明为“CI 校验 + 变更审计可见性”，不得宣称具备不可绕过的身份边界。
- **变更失效机制**：一旦后续修改变动了已登记逃生舱代码块的 `astHash`，既有条目自动失效，必须重新经过 L2 消解审查与台账登记。

---

### 子系统 C：L2 信号驱动的链路职责窄审 Skill（`js-chain-review`）

- **触发边界**：不让大模型无焦点通读全仓；**仅消费 `suspects.json` 中的规模信号与逃生舱条目 + `diff-plan` 结构偏差**。
- **固定溯源路径**：

  ```text
  报错/信号点 → 上游数据来源 (API/URL) → 领域转换与业务规则 (shared/) → 状态/缓存 Owner → 参数传递链 → 消费组件
  ```

- **强制输出格式（防和稀泥）**：
  1. **针对规模/复杂度信号**：必须回答“消费层之所以需要判断这么多变量，是不是上游 Query / 领域模型没把状态收敛成明确的判别联合或具名业务属性？”——若是，**严禁在消费组件原地拆小函数消警，必须打回将规则上移到正确 Owner**。
  2. **针对 Tier B 逃生舱**：默认立场为“优先消解”，给出不依赖 `useEffect` / `useRef` / `setTimeout` 的重构方案打回 Coding；仅在确有外部 DOM/SDK/物理时序刚需时，标记 `ESCALATE_TO_LEDGER` 并附上简洁保留依据，进入 `.harness/escape-approvals.json` 台账供人类 MR 终审。

---

### 子系统 D：双轨测试体系（`*.unit.test` vs `*.rule.test`）与测试支撑依赖冻结锁

#### 1. 三分法重构测试职责

| 分类                    | 文件命名规范        | 职责与覆盖对象                                                                                                                                                                                                                                                                                                                                                         | 是否纳入结构与规则测试索引？                    | Coding 阶段修改权限                                  |
| ----------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------- |
| **0. 禁写区（伪测试）** | **禁止创建**        | 严禁测试 Mock 状态机逻辑、严禁断言内部实现调用次序、严禁为纯静态布局/常规薄 CRUD 编写快照或胶水测试。                                                                                                                                                                                                                                                                  | 否                                              | 发现即删除                                           |
| **1. 技术底座单测**     | `*.unit.test.ts(x)` | **与具体业务策略无关的纯技术功能正确性**：底层请求客户端、Token 刷新并发锁、通用路由参数解析器、基础 UI/H5 通用交互组件、通用数学/日期工具。                                                                                                                                                                                                                           | **否**（过滤底层技术噪音）                      | 允许随技术签名演进维护；禁止弱化既有边界断言         |
| **2. 业务规则契约**     | `*.rule.test.ts(x)` | **纯业务不变量与领域状态规则**：金额/税费/精度规则、权限与操作可用性矩阵、URL 筛选与路由状态恢复合同、未提交草稿保留与重置生命周期、真实业务 Bug 回归契约（参考 [quote-estimate.test.ts](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/tests/foundation/facility-management/quote-estimate.test.ts)）。 | **是（提取 `describe / it` 标题作为测试锚点）** | **冻结测试合同及支撑依赖；生产实现不冻结（见下条）** |

> **反教条约束**：不要求每个源文件配齐两类测试；绝大多数薄页面组合组件与 API 透传文件应按风险路由保持零测试。若某单一源文件同时需要沉重的 `.unit.test` 与 `.rule.test`，L2 审查应提示将该文件中的“通用底层算法”与“业务领域规则”拆分为两个独立模块。

#### 2. `harness guard-tests` 测试支撑依赖冻结与双通道变更路径

- **为何仅冻结 `it` 块或仅追测试静态 import 都不够**：
  - 仓内实证一：[task-status-strip.test.tsx](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/tests/foundation/facility-management/task-status-strip.test.tsx#L39-L57) 由外层 `describe.each` 驱动多语言覆盖，且顶层共享 `awaitingAssessment` 夹具对象；如果只校验 `it(...)` 块未改动，删减 `describe.each` 参数表、改动共享 fixture 或追加 `.skip`/`.only` 都能在不改 `it` 块的情况下削弱覆盖。
  - 仓内实证二：[vitest.config.ts](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/vitest.config.ts#L11) 通过配置字符串 `setupFiles: ["tests/setup.ts"]` 加载全局测试环境，测试文件自身并没有对 `tests/setup.ts` 的静态 `import`；若仅从测试文件追踪静态 import 图，仍可绕过测试文件直接篡改测试运行时环境或调整测试 `include` 发现范围。
- **多根节点测试支撑依赖冻结保护机制**：
  1. **L1 测试完整性 Lint**：在测试目录启用规则禁止 `.skip`、`.only` 及空 `it.todo` 绕过。
  2. **冻结测试合同与支撑文件，在被测生产实现处停止遍历**：在 `Coding` / `fix` / `refactor` 阶段，`harness guard-tests` 的冻结根节点同时包括：① 既有 `*.rule.test.ts(x)` 整文件；② 测试与模块解析配置文件自身（`vitest.config.*`、`vite.config.*`、`tsconfig*.json`、`package.json` 测试脚本）；③ 从测试配置解析出的全部环境与钩子入口路径（`test.setupFiles`、`test.globalSetup`、自定义 `environment` / `snapshotSerializers` 等配置指向的文件）。
     - 从这些根节点递归冻结测试支撑依赖，包括断言、输入样本、fixture、测试 helper、setup 及配置加载能力。解析路径别名与再导出后，遇到被测生产实现（SUT）或其生产依赖即记录边界并停止冻结遍历；不能因生产代码被测试导入就将其冻结。
     - 文件职责按测试合同、任务可写范围与实际代码核对，结果必须形成可供本地与 CI 读取的版本化声明；检查器不读取聊天中的授权。路径模式仅作分类线索，不按 `src/` 或 `packages/` 整目录豁免。职责混合、无法判定或动态配置路径无法静态解析时，Fail-Closed 阻断并要求声明；声明与冻结基线同样受审查，不能在当前改动中自改声明来把测试支撑文件放行。该机制属于 Phase 3，首轮 T1–T5 不实现。
     - 被测生产实现仍按 Coding 授权范围修改，并运行冻结测试验证行为；只修改生产实现不触发测试合同的 `FREEZE_BREAK`。例如报价测试归类为 `*.rule.test.ts` 后，应保护其断言与测试支撑文件，但允许修改其导入的 `quote-estimate.ts` 来修复计算逻辑。若修复确需更改冻结断言、测试输入或环境配置，再走下述合法更新通道。
  3. **两条明确的合法更新通道（拒绝在 Coding 中静默改旧测试）**：
     - **通道一（修 Bug 新增回归）**：允许新建独立的 `*.rule.test.ts(x)` 文件，或在进入 `Coding` 前的 `Test` 阶段先提交新用例（附修复前失败敏感性证据）并刷新冻结基线；
     - **通道二（合法签名重构适配 / 修正错误旧测试）**：统一走显式独立的 `FREEZE_BREAK`（测试合同变更）步骤，单独提交或单独标注审批原因并经 `CODEOWNERS` / MR 审查放行，不在业务修复中静默顺手改动既有测试文件或测试环境配置。

---

### 子系统 E：AST 驱动的《模块结构与规则测试索引》（替代手写现状文档）

- **定位边界（诚实收窄，不宣称替代源码阅读）**：
  - 仓内实证：[quote-estimate.ts](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/src/modules/facility-management/shared/work-orders/quote-estimate.ts#L18-L35) 包含 `scale` 非法整数/负数判断、空白自定义行排除等细粒度分支，而对应测试标题并未完整列出每一个条件边界；修改这些分支行为可能不改变任何导出签名或测试标题。
  - 因此，`harness index` 产出的 **`<domain>.index.md` 定位为《模块结构与规则测试索引》**——它**只能保证目录结构、导出签名与已覆盖测试锚点随代码同步**，**不能**保证业务语义完整覆盖。它永远只是加速定位的导航目录，修改业务逻辑前**仍必须直接阅读对应源码与权威业务合同**。
- **`harness index` 提取内容与强制盲区标注**：
  1. **入口与组件装配树**：从模块路由注册表（如 `pages.ts`）出发，沿静态/动态 import 与 JSX 渲染关系生成页面 → 子组件层级树。
  2. **共享数据流与具名导出签名**：提取 `shared/` 及页面级导出的 Query/Mutation 工厂、URL 转换器、领域计算/判断谓词的 TS 类型签名。
  3. **规则测试锚点与显式盲区标记**：
     - 扫描引用了该模块符号的 `*.rule.test.ts(x)`，将 `describe` / `it(...)` 标题作为可跳转测试锚点挂到对应文件/导出节点下（附源码与测试行号）；
     - **必须显式标注两类盲区**：① 未关联任何 `*.rule.test` 的导出函数/组件（明确标注 `[未关联 rule.test，行为以源码与合同为准]`）；② 动态 `import()`、高阶工厂或反射路径等无法静态展开的依赖边（明确标注 `[存在动态引用，结构树非全量覆盖]`）。
- **缓存与入库策略（Phase 0 先行缓存，禁止静默留旧的合并策略）**：
  - 索引由纯本地静态分析执行（零 LLM 调用）。
  - **Phase 0 先采用不入库的本地按需缓存方案**：直接将生成的索引写入 `.gitignore` 忽略的 `.harness/cache/<domain>.index.md`，由本地 Hook 或 Agent 启动时按需刷新，避免多分支/多 Worktree 并行开发同一模块时产生合入冲突，专注先验证导航价值。
  - **禁止使用静默保留当前分支的 Git `ours` 合并策略**（如配置 `ours` merge driver 只会无冲突地留下过期旧索引）。若 Phase 0 之后评估确需将索引提交入库，则必须规定：任意合并完成后须基于合并结果源码重新运行 `harness index` 生成，并在 CI 中对合并结果树执行 `harness index --check` 强校验（源码与索引不一致即阻断）。

---

## 四、实施路线图（源仓开发最小工具，REIO 校准与接入）

| 阶段                                           | 交付与边界                                                                                                                                                                                                            | 验收与后继条件                                                                                                                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 0A：门禁可靠性 T1–T5**                 | 按[实施规格](js-quality-harness-phase0.md)依次交付类型失败处理、Git 快照、表达式区间、`max-params` 比较和 REIO 接入。本仓只建立私有本地试验包；项目规则与接入在 REIO；CI 共享模板改动须先取得其源码与批准的可写范围。 | T1 配置/进程/只读基线；T2 单会话、隔离离线安装与复检；T3 跨行/删除表达式；T4 阈值与歧义；T5 四条规则去重、固定源码接入与真实 CI 证据。执行与冻结状态见任务包；本路线图不作为实现通过记录。 |
| **Phase 0B：候选规则校准、合法例外与索引样稿** | 分别创建后续任务：锁版本只读校准 React/TS/knip 候选；先处理 S3 合法出口及对应单测，再讨论行内禁用；从真实模块生成不入库的索引缓存；REIO 历史文档清理单独交付。                                                        | 规则命中、误报切片和耗时报告；合法例外正反样例；索引实际定位与盲区反馈。未选规则不升级 Tier A；每项需补齐自己的实施规格，不能因 T5 完成自动启动。                                      |
| **Phase 1：第二个真实项目接入**                | 在本仓已有试验包上收敛跨项目配置与版本兼容；依据实际重复责任通用化。                                                                                                                                                  | 第二项目的接入成本、存量放行和新增违规证据；通过后评估包发布。REIO 目录、React 17 和布局要求不成为通用默认。                                                                           |
| **Phase 2：Tier B、L2 与可信远端审批**         | 实现逐节点探针、集中台账和链路窄审；CI 重扫源码并核验受保护门禁。                                                                                                                                                     | 无关 JSX 修改不追缴存量 Effect；修改 Effect 才进入审查；真实平台设置证明审批与流水线生效。                                                                                             |
| **Phase 3：测试冻结与自动索引**                | 冻结测试合同/支撑依赖；在生产实现边界停止；依据版本化声明判定；索引标注未覆盖和动态引用。                                                                                                                             | fixture、setup、配置篡改被阻断；授权生产修复可运行冻结测试；若索引入库，配套重生成与 `--check`，禁用 `ours` 合并策略。                                                                 |
| **Phase 4：真实需求中的签名树试验**            | 在真实新需求中验证开发前签名树和开发后结构偏差；稳定后评估基础 Skill 的协议对接。                                                                                                                                     | 实测审阅成本、偏差和返工；不虚构业务，不创建空壳生产代码，不把未验证试验设为强制流程。                                                                                                 |

---

## 五、总体方向的历史复核清单

下列项目保留长期方向的历史审计记录，涉及尚未实施的后续阶段，不是本轮额外开工要求。本轮执行复核以 [Phase 0A 第 10 节](js-quality-harness-phase0.md#10-本轮复核重点与停止点)为唯一入口：

1. **安全与门禁漏洞闭环**：`tsc-gate` Fail-Closed 修复、按完整表达式 AST 区间与受触碰函数 AST 区间解决跨行三目与多行函数参数漏检、规模阈值的首次越线与存量恶化判定，以及多根节点测试支撑依赖冻结（含 `vitest.config.*` 与 `setupFiles`/`globalSetup` 解析入口，在被测生产实现处停止冻结遍历）是否已覆盖漏检与误冻结场景？
2. **远端可信执行与身份边界**：CI 从源码重新扫描（不读 `.harness/suspects.json`）、将检查器/基线/CI 入口与台账一并纳入 `CODEOWNERS` 保护、并强制核验平台“必需 Code Owners 审批 + 新推送失效旧审批 + 流水线必过”设置，这套组合在落地操作上是否完备？
3. **Rule ID 与插件演进风险**：Phase 0 先锁定插件版本并只在 `src/modules` 只读试跑校准后再决定 Tier A/B 边界，以及先建集中例外出口（如预签名直传和 `ref.current === null` 初始化）再锁死行内 `eslint-disable` 的次序，是否可防止后续开发陷入死锁？
4. **存量组件内逃生舱基线差分**：按“扫描组件取得上下文 + 与基线逐项差分 `LEGACY_UNCHANGED` vs `NEW_OR_MODIFIED_SUSPECT`”界定新增/修改逃生舱，能否彻底解决“仅改无关联 JSX 属性却误触发存量 `useEffect` 审批”的问题？
5. **跨项目配置（留待 Phase 1 实证）**：不在当前提前固定 `harness.config.mjs` 契约，而是先通过 Phase 0 在 REIO 校准规则、待 Phase 1 接入第二个真实 JS/TS 项目时再收敛最小配置，这一节奏是否最省设计成本？
6. **`harness index` 先行缓存验证**：Phase 0 先使用不入库的 `.harness/cache/` 按需生成方案验证导航价值，禁止使用静默留旧索引的合并策略；若后续需要入库再配套合并后重生成与 CI `--check` 校验，是否足够克制？

> 本文回答长期方向；本轮是否可以执行、各任务可写范围、函数接口、失败语义和验收场景，以 [Phase 0 实施规格](js-quality-harness-phase0.md) 的明确范围为准。范围外能力仍待设计，不由执行 Agent 自行补齐。
