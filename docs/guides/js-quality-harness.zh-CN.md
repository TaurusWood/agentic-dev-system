# JS/TS Quality Harness 使用指南

[`packages/js-quality-harness`](../../packages/js-quality-harness/README.md) 是本仓库在 Phase 0A 构建的独立质量检查包，用于在单次不可变 Git 快照会话中执行 fail-closed 的类型检查、表达式规则检查与参数个数门禁。

> 权威规格与边界以 [Phase 0A 实施规格](../plans/js-quality-harness-phase0.md) 为准；本指南提供快速上手与调用说明。

## 1. 解决什么问题

- **单次不可变快照**：在 `worktree`、`index` 或显式 `commit` + `base` 模式下捕获一次输入树并计算 `targetIdentity`，所有检查共享同一快照并在结束前复检原始输入身份（变化即返回 `INPUT_CHANGED` / 退出 `2`）。
- **隔离依赖准备**：启用 `typecheck` 时，在临时树中以 `pnpm install --frozen-lockfile --offline --ignore-scripts` 离线安装消费方依赖，不复用或污染原工作区的 `node_modules`。
- **Fail-closed 分类**：区分业务违规（退出 `1`）与工具/配置/解析/歧义失败（退出 `2`），并拒绝 `--update-baseline`。

## 2. 当前包含的检查项

| 检查项 | 覆盖能力 |
| --- | --- |
| `typecheck` | 配置图预检（`extends` / `references` / 输出边界）、只读基线匹配与去重、TS 进程与输出严格分类 |
| `expressions` | `no-nested-ternary`、`harness/no-mixed-conditional`、`harness/no-conditional-object`，支持 `full-file` 与 `changed-expression`（含纯删除 `+b,0` 间隙与未变 diff token 映射） |
| `parameters` | 核心 `max-params`（`countThis: "except-void"`）、1-to-1 函数配对（`stable-owner` / `unchanged-span` / `unique-structure`）与 `INCOMPARABLE` 歧义阻断 |

当前状态：`T1`–`T4` 已在本仓实现并通过独立审查与全部 `30` 项自动化测试；`T5`（REIO 仓薄适配与真实 CI 验证）因目标仓依赖及 CI 前置条件尚未就绪而暂未启动。

## 3. 本地准备与测试

在工具包目录核对固定 `pnpm@10.6.5` 并离线安装工具自身依赖：

```bash
cd packages/js-quality-harness
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm --version
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm install --frozen-lockfile --offline --ignore-scripts
```

从仓库根目录运行全套测试：

```bash
node --test packages/js-quality-harness/tests/*.test.mjs
```

## 4. CLI 与编程入口

### CLI 调用

```bash
node packages/js-quality-harness/src/cli.mjs \
  --repo /path/to/consumer-repo \
  --target worktree \
  --policy quality-policy.json \
  --checks typecheck,expressions,parameters \
  --scopes all \
  --prepare-dependencies offline-install \
  --format json
```

- **Commit 模式**：需额外传入 `--base <sha>`，且 `--target` 为目标 commit SHA。
- **纯 AST 检查**：仅运行 `expressions` / `parameters` 时，传 `--prepare-dependencies none`（且不传或保持 `--scopes all`），无需安装消费方依赖。
- **输出与退出码**：`stdout` 始终输出单个 JSON v1 `RunReport` 对象，工具错误摘要写 `stderr`；退出码 `0` = 通过，`1` = 存在违规，`2` = 工具/配置/不可比失败。

### Node.js 编程调用

```js
import { runChecks } from "@tauruswood/js-quality-harness";

const report = await runChecks({
  repoRoot: "/path/to/consumer-repo",
  target: "worktree",
  policyPath: "quality-policy.json",
  checks: ["typecheck", "expressions", "parameters"],
  scopes: ["all"],
  prepareDependencies: "offline-install",
});
```

## 5. 策略文件（`quality-policy.json`）

```json
{
  "version": 1,
  "typecheck": {
    "baseline": "scripts/tsc-error-baseline.txt",
    "timeoutMs": 300000,
    "scopes": {
      "app": ["-b", "--force"],
      "test": ["-p", "tsconfig.test.json"]
    }
  },
  "expressions": [
    {
      "rule": "no-nested-ternary",
      "mode": "changed-expression",
      "files": ["src/**/*.{ts,tsx}"],
      "ignores": []
    }
  ],
  "parameters": {
    "files": ["src/**/*.{ts,tsx}"],
    "ignores": [],
    "limit": 4
  }
}
```

策略中的路径与 glob 均须相对被检查仓库根目录，禁止绝对路径或 `..` 逃逸。更多细节见 [包 README](../../packages/js-quality-harness/README.md) 与 [Phase 0A 实施规格](../plans/js-quality-harness-phase0.md)。
