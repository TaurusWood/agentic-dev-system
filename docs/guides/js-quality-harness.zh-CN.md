# JS/TS Quality Harness 使用指南（轻量版）

> 现行 Skill 入口：[skills/js-quality-harness/SKILL.md](../../skills/js-quality-harness/SKILL.md)。
> 历史重型试验包 [`packages/js-quality-harness`](../../packages/js-quality-harness/README.md) 仅保留作参考，不再作为 Skill 分发前置条件，也不发布独立 npm 包。

## 1. 定位与边界

- **复用消费仓环境**：直接解析并调用消费仓自己安装的 `eslint`、`typescript` 与现有规则配置（`eslint.config.*` / `.eslintrc.*`、`tsconfig*.json`）。
- **只做编排与反馈**：负责组织检查、应用可选只读 TS 基线、汇总结果与输出可执行反馈；不内置 `eslint` / `typescript-eslint` 或自定义规则集。
- **缺依赖 fail-closed**：缺少 `eslint`、`typescript` 或配置文件时以退出码 `2` 明确报错并提示消费仓包管理器安装命令，**绝不自动安装依赖**。
- **随 Skill 一起通过 Git 分发**：零第三方依赖脚本直接位于 `skills/js-quality-harness/scripts/`，团队克隆业务仓即可使用。

## 2. 快速调用

```bash
# 运行 eslint + typecheck（文本汇总）
node .agents/skills/js-quality-harness/scripts/cli.mjs --repo . --format text

# 仅检查相对 HEAD 新增/修改的 JS/TS 文件
node .agents/skills/js-quality-harness/scripts/cli.mjs --repo . --checks eslint --changed --format text

# 机器可读 JSON 输出（默认）
node .agents/skills/js-quality-harness/scripts/cli.mjs --repo . --checks eslint,typecheck
```

## 3. 可选 `quality-policy.json`（`version: 1`）

标准项目**无需**配置文件即可运行：
- `eslint` 自动检测仓库根配置；
- `typecheck` 若 `tsconfig.json` 含 `references` 默认 `["-b"]`，否则默认 `["-p", "tsconfig.json", "--noEmit"]`。

需要覆写路径、`maxWarnings` 或只读 TS 基线时再提供 `--policy <rel-path>`，详见 [SKILL.md](../../skills/js-quality-harness/SKILL.md)。

## 4. 退出码与测试

- `0` (`pass`)：通过；
- `1` (`violation`)：可修复的 ESLint 或 TS 违规；
- `2` (`tool-error`)：缺失依赖（`MISSING_DEPENDENCY`）、配置/基线错误、语法错误或执行/解析失败。

运行本仓测试：

```bash
node --test scripts/check-js-quality-harness.test.mjs
```
