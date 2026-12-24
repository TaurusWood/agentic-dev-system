# JS/TS Quality Harness 路线图落地状态

> 对应总蓝图：[js-quality-harness-plan-v1.md](js-quality-harness-plan-v1.md)。
> 当前分支：`feat/js-quality-harness-skill`（零新增第三方 npm 依赖）。

## 1. 已在本仓落地的能力

| 规划子系统 / 阶段 | 实现模块 | CLI / 导出 | 测试覆盖 |
| --- | --- | --- | --- |
| Phase 0A T1 `typecheck` fail-closed 包装 | `src/typecheck/**` | `check --checks typecheck` | `tests/typecheck.test.mjs` |
| Phase 0A T2 不可变 Git 快照会话 | `src/snapshot/**` | `runChecks` / `cli.mjs` | `tests/snapshot-session.test.mjs` |
| Phase 0A T3 表达式区间规则（3 条） | `src/expressions/**` | `check --checks expressions` | `tests/expressions.test.mjs` |
| Phase 0A T4 `max-params` 跨版本配对 | `src/parameters/**` | `check --checks parameters` | `tests/parameters.test.mjs` |
| Phase 0B 无版本 Monorepo `typecheck` + 去依赖安装 | `src/typecheck/**`, `src/snapshot/**` | 移除 `--prepare-dependencies`，新增 `WORKTREE_MISMATCH` | `tests/typecheck.test.mjs`, `tests/snapshot-session.test.mjs` |
| Flat-config glob 探针修复 | `src/syntax/globs.mjs` | `matchesEslintGlobs` | `tests/globs.test.mjs` |
| `structure` 可配置结构检查（8 项规则） | `src/structure/**` | `check --checks structure` | `tests/structure.test.mjs` |
| `practices` L1 实践与 React/错误/测试完整性规则（11 项） | `src/practices/**` | `check --checks practices` | `tests/practices-dependencies.test.mjs` |
| `dependencies` 纯 AST 依赖环/目录入口/受限导入与全局/未用导出 | `src/dependencies/**` | `check --checks dependencies` | `tests/practices-dependencies.test.mjs` |
| 子系统 B Tier B 探针、基线差分与可信台账 | `src/probe/**` | `probe` / `approve` / `verify` | `tests/probe-ledger.test.mjs` |
| 子系统 C L2 链路窄审 Skill | `skills/js-chain-review/SKILL.md` | Skill 规范 | `scripts/check-protocol-drift.mjs` |
| 子系统 D 多根节点测试支撑依赖冻结 | `src/guard-tests/**` | `guard-tests` | `tests/guard-tests.test.mjs` |
| 子系统 E 模块结构与规则测试索引（含两类盲区标记） | `src/index/build-index.mjs` | `index [--write \| --check]` | `tests/index-diff-plan.test.mjs` |
| 子系统 A 1 页签名级结构树偏差检查 | `src/diff-plan/diff-plan.mjs` | `diff-plan --plan <file>` | `tests/index-diff-plan.test.mjs` |

## 2. 明确不在本仓可写范围的外部依赖项

以下条目属于**外部业务仓或托管平台配置**，需要由对应仓库所有者或平台管理员执行，本仓不伪造完成状态：

1. **Phase 0A T5（REIO 接入）**：修改 `REInventVenturesPteLtd/super-apps/fe/reio` 的 `scripts/quality-gate.mjs`、`eslint.config.mjs`、`.husky/pre-commit`、`.gitlab-ci.yml` 及核实 `reio-cicd-manager` 共享 CI 模板。
2. **托管平台强制设置（GitLab / GitHub）**：在消费仓开启受保护分支必需 Code Owners 审批、新推送自动失效旧审批、以及流水线必过检查。
3. **第三方候选插件在线校准（可选增强）**：`eslint-plugin-react-you-might-not-need-an-effect`、`@eslint-react`、`sonarjs`、`dependency-cruiser`、`knip` 均未引入本仓依赖；本仓已提供零新增依赖的等价纯 AST 实现，若后续项目需要第三方插件规则，再按独立任务锁定版本与误报校准。
