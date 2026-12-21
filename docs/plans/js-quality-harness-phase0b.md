# JS/TS 质量工具 Phase 0B：去依赖安装耦合、无版本 Monorepo typecheck 与目标一致性门禁

> 修订：v0.1。状态：**DESIGN FREEZE（用户已于 2026-12-21 批准并授权执行）**。
> 规划基线：`bd5bb506fde9c80220d1c756e9a6d60ff30355c1`，分支 `feat/js-quality-harness-skill`。
> 上位规划：[总体方案 v1.5](js-quality-harness-plan-v1.md)；历史实施规格：[Phase 0A](js-quality-harness-phase0.md)。

## 1. 状态与替代边界

本文件是 Phase 0B 的唯一执行规格，仅针对跨项目复用阻塞做职责收口与减法；`docs/plans/js-quality-harness-phase0.md` 作为 Phase 0A 历史规格完整保留，不重写历史。

| 条款分类 | Phase 0B 处置 |
| --- | --- |
| `prepareDependencies` / `--prepare-dependencies`、`pnpm install --offline` 沙箱、单 importer 限制、`pnpm@10.6.5` 与 `typescript@5.5.4` 硬编码 | **被本规格替代**（移除） |
| `RunReport` JSON v1 (`schemaVersion: 1`)、`quality-policy.json` (`version: 1`) | **保持兼容** |
| `expressions` / `parameters` 规则语义、AST 区间、增量选取与 `INCOMPARABLE` 配对 | **保持不变** |
| `typecheck` 配置预检、只读基线、禁 `--update-baseline`、严格退出码/信号/`stderr`/未知输出分类 | **保持不变**（仅调整编译器解析与允许 `--noEmit`） |

## 2. 职责边界与非目标

| 归属方 | 职责 |
| --- | --- |
| 消费仓库 | 维护包管理器（pnpm/npm/yarn/bun 任意版本）、依赖安装、Monorepo/workspace 布局、`typecheck` 所需的内部包产物（如 `packages/*/dist`）与生成代码（如 Prisma Client） |
| `@tauruswood/js-quality-harness` | ① `expressions` / `parameters`：基于不可变 Git 快照运行，零依赖消费仓环境；② `typecheck`：纯粹的 fail-closed `tsc` 门禁包装（配置与路径防逃逸预检、只读基线、禁 `--update-baseline`、严格进程与输出分类） |
| `skills/js-quality-harness/SKILL.md` | 不含具体消费仓版本号的规范约定、策略说明、调用入口与退出码语义 |
| `packages/js-quality-harness/README.md` | 工具包自身的安装、导出、CLI 参数与运行说明 |

**非目标**：

- 不在 harness 内实现三方依赖版本一致性或锁文件审计（由消费仓自身包管理器与 CI 承担）。
- 不引入任何新 npm 依赖；不新增外部生成器（如 `prisma`）执行器或构建编排层。
- 不修改 `expressions` / `parameters` / `syntax` 核心实现，不改变既有 `RunReport` 结构。

## 3. 接口与行为合同变更

### 3.1 CLI、API 与公共错误码

- **CLI (`src/cli.mjs`)**：彻底移除 `--prepare-dependencies`；传入该 flag（或任何未知 flag）一律返回 `INVALID_ARGUMENT`（exit `2`）。
- **API (`runChecks(options)`)**：彻底移除 `options.prepareDependencies`；传入该字段一律返回 `INVALID_ARGUMENT`（exit `2`）。
- **公共错误码**：在 Phase 0A 最小集合基础上新增 `WORKTREE_MISMATCH`（`kind: "tool-error"`，exit `2`）。
- **移除依赖安装层**：删除 `packages/js-quality-harness/src/snapshot/prepare.mjs` 及 `src/snapshot/session.mjs` 中对 `prepareOfflineDependencies` 的引用与调用。

### 3.2 快照会话与目标一致性（`capture.mjs` / `session.mjs`）

- **`expressions` / `parameters`**：保持 100% 既有行为——只读 `ctx.readBefore` / `ctx.readAfter` 与 `ctx.changes`，`worktree`、`index`、`commit` 及部分暂存均照常按快照执行。
- **`captureSnapshot` 轻量化**：不再将全仓镜像写入 `/tmp`；仅保留轻量会话临时目录用于 `computeChanges` 与 `ctx.cleanup()` 生命周期（维持 `CLEANUP_FAILED` 语义）。新增返回字段/方法：
  - `repoRoot`：`realRepoRoot`（消费仓真实根目录绝对路径）；
  - `assertWorktreeMatchesTarget()`：重新调用 `captureWorktreeTree(realRepoRoot)`（沿用既有排除规则，天然排除 `node_modules`、`.harness/cache` 与 `.gitignore` 产物）并计算工作树身份；若与 `targetIdentity` 不一致，抛出 `HarnessError("WORKTREE_MISMATCH", ...)`。
- **`typecheck` 执行与防冒充护栏**：
  - 当 `checks` 包含 `typecheck` 且 `target` 为 `index` 或 `commit` 时，必须在执行 `typecheck` **前**（以及执行后 `recheck` 阶段）调用 `assertWorktreeMatchesTarget()`；若工作树与目标快照不一致（如部分暂存、脏工作树或检出在其它 commit），直接 fail-closed 返回 `WORKTREE_MISMATCH`（exit `2`），绝不静默用工作区代码冒充 `index` 或 `commit`。
  - `typecheck` 以 `{ ...ctx, root: ctx.repoRoot }` 在消费仓已就绪的 `repoRoot` 上执行；只读基线仍经 `ctx.readAfter` 读取，会话前后仍执行 `ctx.recheck()` 以拦截检查期间的并发修改。
  - 若 `typecheck` 未被选中，不调用 `assertWorktreeMatchesTarget()`，也不检查消费仓 `node_modules/typescript`。

### 3.3 `typecheck` 编译器解析、能力校验与预检（`inspect-project.mjs` / `run-tsc.mjs` / `check-types.mjs`）

- **就近向上解析 `typescript`（去 `5.5.4` 硬编码）**：
  - 从每个 scope 的 `tsconfig` 所在目录开始，逐级向上查找最近的 `node_modules/typescript`，直到 `realRoot`（含 `realRoot` 本身），同时兼容单包与 Monorepo 子包独立安装。
  - 校验该目录下 `package.json`、`lib/typescript.js`、`bin/tsc` 均真实存在（非目录），且经 `confined` / `realpath` 校验均严格落在 `realRoot` 内；任一路径逃逸或缺失一律 fail-closed。
- **编译器 API 能力校验**：
  - 校验 `typescript/package.json` 为合法 JSON 对象、`name === "typescript"` 且具备非空 `version` 字符串（不再锁死 `5.5.4`）。
  - 校验导入的 `lib/typescript.js` 暴露所需配置与程序 API：`readConfigFile`、`parseJsonConfigFileContent`、`createProgram`、`resolveProjectReferencePath`、`flattenDiagnosticMessageText`、`sys`。
  - 缺失 `node_modules/typescript`、入口文件缺失或能力不满足时，一律抛出 `HarnessError("DEPENDENCY_PREPARATION_FAILED", ...)`（exit `2`）。
  - `check-types.mjs` 调用 `inspectProject` 时必须透传 `HarnessError.code`（如 `DEPENDENCY_PREPARATION_FAILED`），不得将其改写为 `CONFIG_ERROR`；其他配置读取/路径逃逸/循环引用错误仍归为 `CONFIG_ERROR`。
- **编译器二进制单一来源**：
  - `inspectProject(root, argv)` 返回 `{ errors, tscBin }`；
  - `runTsc(root, argv, timeoutMs, tscBin)` 严格使用 `inspectProject` 返回的同一份已校验 `tscBin`，不再硬编码 `path.join(root, "node_modules/typescript/bin/tsc")`。
- **scope 参数扩展**：
  - `parseScopeArgv` 在既有 `["-p", "<relative.json>"]` 与 `["-b", "<optional-relative.json>"?, "--force"?]` 之外，新增支持 `["-p", "<relative.json>", "--noEmit"]`，便于 Monorepo 复用带 `outDir` 的构建型 `tsconfig`。其他参数仍报 `INVALID_POLICY`（exit `2`）。

## 4. `skills/js-quality-harness/SKILL.md` 更新边界

- **彻底移除**所有消费仓版本与布局耦合信息：`Node 24.x`、`pnpm 10.6.5`、`TS 5.5.4`、`single-importer`、`workspace:` 禁令、`--prepare-dependencies` 及依赖离线安装的指令。
- **仅保留纯粹约定**：
  1. 工具定位与职责边界（消费仓自备依赖与构建前提，缺失即 fail-closed）；
  2. `quality-policy.json` (`version: 1`) 配置要点；
  3. 本地 `worktree` / `pre-commit` `index` / CI `commit` 推荐调用方式（提示部分暂存下 `typecheck` 会触发 `WORKTREE_MISMATCH`）；
  4. 退出码 `0/1/2` 语义及 `WORKTREE_MISMATCH`、`DEPENDENCY_PREPARATION_FAILED` 的处置方式。
- **执行时机**：在 `P0B-1` 通过独立 Module CR 后，于 `P0B-2` 与 `packages/js-quality-harness/README.md` 同步更新，不先于代码落地。

## 5. 验收场景表

| 编号 | 场景 | 预期 |
| --- | --- | --- |
| `P0B-01` | 移除 `--prepare-dependencies` / `options.prepareDependencies` | 不传该参数正常执行；传入旧 CLI flag 或 API 字段报 `INVALID_ARGUMENT`（exit `2`） |
| `P0B-02` | 去 TS `5.5.4` 硬编码与能力校验 | 其他 TS 版本（如 `5.9.3` fixture）且 API 完整时通过；缺失 `node_modules/typescript`、缺 `bin/tsc` 或 API 不完整报 `DEPENDENCY_PREPARATION_FAILED`（exit `2`） |
| `P0B-03` | Monorepo 兼容与防逃逸 | 含 `pnpm-workspace.yaml`、`workspace:*`、子包独立 `node_modules/typescript`、预构建 `packages/shared/dist` 与生成类型、`["-p", "<relative.json>", "--noEmit"]` 在 `worktree` 与干净 `commit` 下通过；逃出 `repoRoot` 的 `typescript` 或 `tsconfig` 软链报 exit `2` |
| `P0B-04` | `index` / `commit` 目标一致性格栏 | `--target index` 部分暂存时：`expressions`/`parameters` 按暂存区正常判定，含 `typecheck` 报 `WORKTREE_MISMATCH`（exit `2`）；全量暂存（工作树 == `index`）时 `typecheck` 通过；`--target <commit>` 干净 checkout 通过、脏树或非当前 commit 报 `WORKTREE_MISMATCH`（exit `2`） |
| `P0B-05` | Phase 0A 核心不变量全量回归 | T1 配置预检/只读基线/故障注入/`--update-baseline` 拒绝；T2 `INPUT_CHANGED`/`CLEANUP_FAILED`/非法软链与 submodule；T3 表达式增量；T4 参数配对与 `INCOMPARABLE` 全部通过 |
| `P0B-06` | 文档、Skill 与端到端验证（`P0B-2`） | `SKILL.md` 无消费仓版本硬编码、`README.md` 与 CLI 一致、`node scripts/check-protocol-drift.mjs` 通过，并记录真实消费仓（如 `what-to-eat`）端到端验证结果与未覆盖项 |

## 6. 任务索引

| 任务包 | 依赖 | 测试模式 | 当前状态 |
| --- | --- | --- | --- |
| [P0B-1](js-quality-harness-tasks/P0B-1-pure-typecheck-and-cli.yaml) | 批准并提交本规格 | `independent` | `planned` |
| [P0B-2](js-quality-harness-tasks/P0B-2-docs-and-skill-sync.yaml) | `P0B-1` | `lightweight` | `planned` |
