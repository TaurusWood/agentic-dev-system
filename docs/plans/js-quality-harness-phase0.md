# JS/TS 质量工具 Phase 0A：实施规格与执行审计入口

> 修订：v0.2，按交叉审计及锁定版本实证收敛。状态：**用户已确认交叉审计完成，授权进入 Phase 0A 执行**；冻结及完成证据见任务包。
> 长期方向见[总体方案 v1.5](js-quality-harness-plan-v1.md)。本文件是 T1–T5 的唯一执行规格；任务包引用场景编号，不复制验收标准。

## 1. 目标、证据和范围

本批只统一**类型检查、三条表达式规则、max-params**的输入快照、失败结果和调用入口。REIO 其他 ESLint 规则、lint:deps、lint:structure 保持原流程；不将它们搬入通用执行器、不承诺原流程具有本批快照语义。后续扩展须单独设计。

| 已核实事实                                                                                    | 执行含义                                                   |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 源仓调查基线 `b59913bded9240e4dc9e0b20abae929e17762145`，分支 `codex/js-quality-harness-plan` | 当前只有文档和既有协议，没有 harness 实现                  |
| REIO 调查基线 `ef26d82f32a0acdba3fd5cd0afd7da1295c3587e`，分支 `feat/fm/PR-1751`              | 既有工作区改动须保留；调查 SHA 不是新合同的冻结 SHA        |
| 本地 Node 24.19.0；REIO 使用 pnpm 10.6.5、TS 5.5.4、ESLint 10.13.0、typescript-eslint 8.71.2  | 首轮按锁定版本验证；其他环境先做兼容检查，不自动升级消费者 |
| TS 5.5.4 实测：配置错误可带位置，退出 2；composite 构建成功也生成 tsbuildinfo                 | 不能靠位置或退出码排除配置失败；编译只在临时树进行         |
| ESLint 10.13.0 实测：no-nested-ternary 报完整外层节点；核心 max-params 支持 TS 特殊参数       | 按实际规则定义和选项实施，不照搬旧版推断                   |
| REIO 的 flexi-api 是源码路径别名，不是本次查到的 pnpm workspace 包                            | 首轮支持单 importer 项目；不先建设通用 workspace 隔离层    |
| REIO 曾缺 sonarjs；共享 CI 模板源码、Node 和调用入口未验证                                    | T5 前置核实，未验证不等于已实现缺陷，也不标 ready          |

权威来源：[阶段合同](../../skills/agentic-development/references/stage-contracts.md)、[冻结合同](../../skills/agentic-development/references/freeze-output.md)、[任务包模板](../../templates/task-packet.yaml)。用户于 2026-12-11 授权执行本规格，允许将计划及任务包提交为本地基线，并为实施和阶段冻结执行范围内本地提交；不 push、不改远端配置。按 T1 → T2 → T3 → T4 推进独立 Test、Coding 与独立 Module CR；T5 前核实环境与 CI 前提。冻结与执行基线在任务包记录真实 SHA。

## 2. 模块所有权与依赖

以下是待实现结构，不生成空壳源码。只固定跨任务接口和可观察行为，AST 的内部存储结构由实现选择。

```text
packages/js-quality-harness/
├── package.json / pnpm-lock.yaml       T1 初始化，T2/T3 按下文更新
├── README.md
├── src/
│   ├── result.mjs                     T1：统一结果与退出码
│   ├── typecheck/
│   │   ├── inspect-project.mjs         T1：配置/项目图预检
│   │   ├── read-baseline.mjs           T1：只读基线解析
│   │   ├── run-tsc.mjs                 T1：进程结果保留
│   │   └── check-types.mjs             T1：CheckContext → CheckResult
│   ├── snapshot/
│   │   ├── capture.mjs                 T2：固定 before/after 内容和身份
│   │   ├── prepare.mjs                 T2：临时树及隔离依赖
│   │   └── session.mjs                 T2：复检、finally 清理
│   ├── read-policy.mjs                 T2：共享策略结构
│   ├── run-checks.mjs                  T2：唯一编排，T3/T4 注册固定检查
│   ├── cli.mjs                        T2：唯一公开命令入口
│   ├── expressions/
│   │   ├── check-expressions.mjs       T3：规则及增量选择
│   │   └── rules/*.mjs                 T3：两条自定义规则与类型解包
│   ├── syntax/*.mjs                    T3：解析及区间/指纹辅助，T4 可复用
│   └── parameters/check-parameters.mjs T4：参数统计、配对和判定
└── tests/
    ├── typecheck.test.mjs
    ├── snapshot-session.test.mjs
    ├── expressions.test.mjs
    ├── parameters.test.mjs
    └── fixtures/<task>/
```

顺序：**T1 → T2 → T3 → T4 → T5**。T1 是只接收临时测试项目的检查库，不发布独立工作区 CLI；T2 建立一次性会话后，才公开调用入口。T3/T4 只消费会话，不自行再次读取 Git。T5 只定位工具、映射旧参数和配置范围，不负责复制、复检、进程聚合。

包采用 ESM、`private: true`、`packageManager: "pnpm@10.6.5"`，不创建根 workspace。所有安装命令在包目录执行；先禁用 Corepack 下载并核对 pnpm 版本，缺缓存时作为环境准备事项，不等待交互或接受其他版本。T1 固定测试依赖 TS 5.5.4；T3 固定 ESLint 10.13.0 和 typescript-eslint 8.71.2。消费者编译器仍从隔离消费者树解析。

公开 exports：T1 提供 `"./typecheck": "./src/typecheck/check-types.mjs"`；T2 增加 `".": "./src/run-checks.mjs"`。T3/T4 是同包内部模块，不新增公开 exports。T2/T3 对 manifest/lock 的写入权明确列入任务包。

## 3. 跨任务接口与输出

### 3.1 检查会话接口

```typescript
runChecks(options: RunOptions): Promise<RunReport>; // T2 持有完整生命周期
checkTypes(ctx: CheckContext, policy: TypePolicy, scopes: string[]): Promise<CheckResult>;
checkExpressions(ctx: CheckContext, policy: ExpressionPolicy[]): Promise<CheckResult>;
checkParameters(ctx: CheckContext, policy: ParameterPolicy): Promise<CheckResult>;
```

| 边界类型      | 必需字段与语义                                                                                                                                                                                                                         |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RunOptions    | repoRoot；target：worktree/index/明确 commit SHA；base：可省略的 commit SHA；policyPath：消费者相对路径；checks：非空且不重复的 typecheck/expressions/parameters 数组；scopes：默认 ["all"]；prepareDependencies：none/offline-install |
| FileEntry     | path：仓内 POSIX 相对路径；mode：Git 模式；contentHash：内容 SHA-256。按 UTF-8 路径字节排序；二进制也参与身份                                                                                                                          |
| Change        | oldPath/newPath：路径或 null；kind：add/modify/delete/rename；hunks：{oldStart,oldCount,newStart,newCount}[]，采用 Git unified diff 的 1-based 行语义                                                                                  |
| CheckContext  | beforeFiles/afterFiles：FileEntry[]；readBefore(path)/readAfter(path)：读取捕获的 Buffer，不存在返回 null；changes：Change[]；baseRevision、targetIdentity；root：after 临时树绝对路径；policyHash                                     |
| ProcessResult | status：number/null；signal：string/null；error：{name,message,code,stack}/null（缺 code/stack 用 null）；timedOut：boolean；stdout/stderr：原始字符串                                                                                 |

只有 T2 负责建立、验证和销毁 context。固定一次捕获 → 读取该快照的策略 → 必要的离线依赖安装 → 顺序运行所选检查 → 复检原始输入身份 → finally 清理 → 输出报告。复检或清理失败均返回 tool-error；不能先打印成功再复检。任何未实现却被选择的检查返回 UNSUPPORTED_CHECK，不作为空结果通过。

T1 单测显式创建 disposable root 来验证编译；T2 集成后禁止直接编译原 repoRoot。检查器可在临时树产生构建缓存，但不得修改捕获内容、消费者文件或 index。T3/T4 从 readBefore/readAfter 取源码，不读取编译过程中可能产生的文件。

### 3.2 JSON v1 合同

| 类型         | 字段                                                                                                                                                                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Diagnostic   | kind：violation/tool-error；code：稳定原因标识；rule：固定规则 ID/string 或 null；message；path：相对路径/null；range：{start:{line,column},end:{line,column}}/null，1-based、end exclusive；scope：string/null；metric：下述对象/null                                |
| MetricDetail | before：number/null；after、limit；match：stable-owner/unchanged-span/unique-structure/new/ambiguous；candidates：{path,range,count}[]。INCOMPARABLE 必须带候选和原因                                                                                                 |
| Execution    | scope；argv：参数数组；status/signal/error/timedOut/stdout/stderr 同 ProcessResult                                                                                                                                                                                    |
| CheckResult  | id；outcome：pass/violation/tool-error；diagnostics：Diagnostic[]；baselineHits：string[]；scopes：{name,outcome,baselineHits:string[]}[]；executions：Execution[]；filesExamined：number/null（AST 检查为实际文件数；typecheck 不为计数额外重建 Program，使用 null） |
| RunReport    | schemaVersion：1；outcome；diagnostics：会话级 Diagnostic[]；snapshot：{baseRevision,targetIdentity,policyHash}/null；tool：{revision:string/null,dirty:boolean,lockHash:string}/null；checks：CheckResult[]                                                          |

tsc 文本诊断只有起点时，range.end 与 range.start 相同，表示零宽点；不推测诊断长度。无位置诊断的 range 为 null。

不适用的数组为空；快照创建失败时 snapshot 为 null；工具元数据尚无法读取时 tool 为 null。可捕获异常由公开入口转为 tool-error report；执行器被信号终止等无法返回报告的情况由调用方按非零失败处理。T1-01 的基线场景使用 baselineHits，T1 多 scope 用 scopes/executions，T4 歧义用 metric；不靠拼接 message 提取结构。内部 Error 必须转成上述可序列化字段，不能 JSON.stringify(Error) 后只剩空对象。首轮不引入 ReviewSignal schema；原结构提示仍由 REIO 原命令展示。

code 的公共最小集合：INVALID_ARGUMENT、INVALID_POLICY、CONFIG_ERROR、BASELINE_ERROR、PROCESS_ERROR、OUTPUT_ERROR、DEPENDENCY_PREPARATION_FAILED、INPUT_CHANGED、CLEANUP_FAILED、SYNTAX_ERROR、UNSUPPORTED_CHECK、UNSUPPORTED_DEPENDENCY_LAYOUT、INCOMPARABLE、UNEXPECTED_ERROR；普通 TS 诊断使用其 TS 数字码；AST 确定违规使用 RULE_VIOLATION 并填写 rule。新原因若可归入已有分类，细节写 message 与原始执行结果，不让 Test 自创另一套退出状态。

聚合：任一 tool-error → 退出 2；否则任一 violation → 1；否则 0。输出顺序按检查顺序、路径、位置、code 稳定排序。JSON stdout 仅一个对象；人类提示写 stderr。非法参数也输出同一错误 envelope。原始进程输出有明确上限，溢出按工具失败处理，不截断后当作检查成功。

### 3.3 首个试点策略

```json
{
  "version": 1,
  "typecheck": {
    "baseline": "scripts/tsc-error-baseline.txt",
    "timeoutMs": 300000,
    "scopes": { "app": ["-b", "--force"], "test": ["-p", "tsconfig.test.json"] }
  },
  "expressions": [],
  "parameters": null
}
```

scopes 必须非空、去重；all 只能单独出现且是保留选择，不能作为策略中的 scope 名；其他名字必须在 typecheck.scopes 声明。T2 校验顶层键及 version、选择项是否已实现；各检查器验证自己部分。T3/T4 可修改 read-policy.mjs 的分派接线，语义校验归对应模块，T1 不预先实现未来规则白名单。

表达式条目为 `{rule,mode,files,ignores}`：files/ignores 是字符串数组，files 非空；mode 为 full-file/changed-expression。参数策略为 `{files,ignores,limit}`，limit 非负整数。glob 使用锁定 ESLint 的匹配语义；先算实际快照命中集合，同一 rule、同一文件命中不同 mode 才报冲突，相同声明去重。不做静态 glob 求交推理。未知 rule/字段/非法类型返回 INVALID_POLICY。选中的策略字段必须齐全；timeoutMs 为正整数，baseline 为相对路径或 null，scope 参数数组不能为空。未选 typecheck 可将其设为 null。

未选 typecheck 时 scopes 只能保持默认 all，prepareDependencies 必须为 none；选 typecheck 必须为 offline-install。

所有策略路径相对被检查仓根；禁止绝对路径和逃逸。空表达式数组、parameters:null 只能在未选择该检查时使用；选择了检查却没有有效范围报错。合法范围匹配零个文件可通过，但 filesExamined 必须为 0。

## 4. T1 — 类型检查与基线边界

权威对照为 REIO 调查 SHA 的 [tsc-gate.mjs](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/tsc-gate.mjs) 及 [既有测试](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/tsc-gate.test.mjs)。任务 read_scope 明确允许读取这个外部仓的固定文件；不足时依据本节最小反例，不能凭聊天重建旧行为。

**配置先于基线。** 用消费者 TS 5.5.4 的配置读取 API 预检实际 -p/-b 项目、extends、references 及编译选项，保留配置文件集合和诊断。配置名不限 tsconfig*.json。任何预检诊断均为 CONFIG_ERROR、退出 2，即使带行号也不可基线化。循环/缺项目、配置/输出路径逃出临时树均阻断。首轮 scope argv 只支持 `["-p", relativeJson]` 或 `["-b", optionalRelativeJson?, "--force"?]`；固定追加 --pretty false --locale en。其他参数返回不支持，不隐式接受 watch、verbose 或任意输出目录。

| 编译进程结果                                           | 分类                                                   |
| ------------------------------------------------------ | ------------------------------------------------------ |
| status=0，配置预检成功且无诊断/异常输出                | pass                                                   |
| status=1/2，完整有效的普通源码诊断                     | 按只读基线判断；这些退出码本身不证明配置合法           |
| status=3/4 或其他非零值                                | tool-error，不进入基线                                 |
| error/signal/timeout，或 stderr 非空                   | tool-error；首轮连 Node warning 也明确阻断，不静默忽略 |
| 非零退出无诊断；status=0 却有错误；stdout 混入未知输出 | tool-error                                             |

stdout 只接受空行、文件诊断头（path(line,column): error TS数字: 或 path:line:column - error TS数字:，行列为正整数），以及紧跟诊断的缩进续行；不接受无归属续行、进度/汇总或任意未识别行。首轮实际命令不启用 pretty/verbose。全局无位置诊断、位于预检配置集合的诊断、无法归属到支持的源码文件的诊断不得基线放行。源文件范围为 .ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs（包含 .d.ts）；其他位置报未受控诊断。保留原始文本，不继承旧脚本对 dist/node_modules 诊断的静默丢弃；T5 需记录其可能暴露的旧失败。

基线语法：每行 trim 后，空行及以 # 开头的行忽略；其余严格为 `<relative-path>(line <positive-integer>): TS<one-or-more-digits>`。支持空格路径和 TS18046 等五位码；路径分隔符归一为 /，去掉前导 ./，拒绝绝对路径、.. 和配置文件条目。用 Set 去重；跨 scope 相同签名仍只一条，不改变既有去重口径。baseline:null 明确全量检查；指定文件却缺失/损坏返回 2。

**撤出 --update-baseline。** 本批工具以及 T5 的新适配器一律拒绝该选项，不论 scope 为 all/app/test 或 baseline 是否为 null，均不写文件。后续基线维护单独授权，不透传旧脚本更新入口。这消除局部 scope 覆盖共同基线的风险；旧 --app-only/--test-only 查询参数仍由 T5 映射。

| 场景                                                               | 预期                                                 |
| ------------------------------------------------------------------ | ---------------------------------------------------- |
| T1-01 无错误／仅基线错误／新增错误                                 | 分别 0／0（有 baselineHits）／1                      |
| T1-02 带位置 TS5024、TS1005；自定义配置名、extends/references 错误 | 2，不能通过基线放行                                  |
| T1-03 启动失败、超时、信号、未知退出码、stderr、混合无效输出       | 2；真实子进程注入，不只 mock 结果函数                |
| T1-04 注释/空行/重复项/五位码、非法基线、无位置诊断                | 按上述语法和分类，非法或未受控输入非零               |
| T1-05 多 scope 一成一败／重复诊断                                  | 整体非零；保留逐 scope 结果，Set 口径可核验          |
| T1-06 任意 --update-baseline 请求                                  | 参数错误 2，原文件字节不变                           |
| T1-07 composite 编译生成 tsbuildinfo                               | 仅 disposable root 改变，消费者与捕获内容不变        |
| T1-08 包目录外调用、项目路径含空格                                 | 使用指定隔离项目的编译器；不使用工具仓 TS 冒充消费者 |

旧包装反例只模拟“进程失败 → 输出字符串 → 无匹配诊断返回成功”这条已核实链路；记录旧策略失败、新检查正确拒绝的证据，不复制完整 REIO 实现。T1 不自行复制真实消费者目录或发布工作区 CLI。

## 5. T2 — 唯一快照会话与公开入口

### 5.1 捕获、身份和清理

| 模式                                          | before / after 与失败条件                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| worktree                                      | before 默认 HEAD；after 为当前 tracked 文件内容加未忽略 untracked，删除文件移出集合；不是 index 与工作区拼接 |
| index                                         | before 默认 HEAD；after 为 git ls-files --stage -z 的 stage 0 blob；有 unmerged stage 返回 2                 |
| commit SHA                                    | 必须显式 base；读取两棵提交树。CI 在调用前计算唯一 merge-base 并传入 SHA                                     |
| 无 HEAD／无 base／浅历史不足／多个 merge-base | 2；本批不支持空仓默认基线，不自动 fetch 或回退                                                               |

整个受检仓树参与捕获，包含源码、配置、脚本、manifest/lock；不是仅复制改动文件。排除 .git、任意 node_modules 和 .harness/cache 运行产物；这些目录若包含 tracked 文件则报告不支持，不能静默省略合同输入。其他 tracked 构建产物保留；未跟踪的忽略产物不捕获。二进制按字节复制并参与身份，只有匹配 TS/JS 检查范围却无法解码才报解析错误。内部 symlink 必须解析到已捕获树内，循环/外逃和 submodule 首轮返回 2。

targetIdentity = SHA-256(按 UTF-8 路径字节排序的 [path,mode,contentHash] 数组的 JSON UTF-8)。index 的 contentHash 由 stage 0 blob 内容得到；不哈希带 stat/cache 的 .git/index，也不在原 index 执行 write-tree。捕获完成后以及报告前重新枚举并计算原目标身份；不同即 INPUT_CHANGED。commit 模式核对显式 SHA，不依赖当前工作树。所有 Git 读取禁用外部 diff/textconv，文件名按 NUL 解析。changes/hunks 从已经捕获的两版内容计算，不再次针对活动工作区计算另一份 diff；可使用临时内容的 diff，不能把实时 Git 输出与旧捕获混合。

临时树保持同样的相对路径。配置、基线和策略只从捕获内容读取；不从原工作区补缺文件。检查成功/失败/异常都 finally 清理；内部所有派生资源由会话释放。原 repoRoot/index 在工具流程中只读。改变工具快照内部的编译缓存不等于消费者输入变化。

### 5.2 依赖隔离：不用安装态指纹猜测

首轮支持**单 importer 的 pnpm 10.6.5 消费者**。如有 pnpm-workspace.yaml、workspace:/link:/file: 本地包协议、pnpmfile 自定义安装钩子或外部依赖目录配置，返回 UNSUPPORTED_DEPENDENCY_LAYOUT；REIO 当前源码别名由同树配置解析，不属于 workspace 协议。其他项目拓展另立任务。

选 typecheck 必须显式 `prepareDependencies: "offline-install"`；纯 expressions/parameters 使用工具包依赖，不需要消费者安装。会话在全新的 after 临时树执行 **pnpm install --frozen-lockfile --offline --ignore-scripts**，不借用或链接消费者原 node_modules，不自动在线下载，不执行 prepare/husky 等生命周期。不复用自建安装收据或长期 snapshot 缓存。

pnpm 从工具包目录启动，以 --dir 指向临时树；先在相同环境核对版本为 10.6.5，禁用 Corepack 网络/下载提示。消费者 packageManager 如存在须匹配。隔离目录中使用默认 node_modules/.pnpm；外部 virtual-store/modules-dir 配置不在首轮支持范围。退出非零、缺 store 缓存、锁不一致或被忽略的生命周期产物是运行必需时，均报依赖准备失败；由环境准备任务处理，不降级到原 node_modules。manifest/lock 安装前后须字节一致。

安装后从临时树解析需要的 TS 包，版本必须为试点支持的 5.5.4；realpath 必须落在临时树 node_modules 内。源码别名和项目引用不得逃出捕获树。pnpm 的内容存储可共享，但工作区源码、配置、模块软链接不可回指原 repoRoot。此方案依赖包管理器完成冻结安装，免去自研“证明已有 node_modules 完整”的算法；冷/热耗时在 T5 实测，成本过高则回到设计，不偷偷加缓存。

### 5.3 入口与验收

T2 公开 `runChecks` 和 `src/cli.mjs`。命令参数：--repo、--target、可选 --base、--policy、--checks（逗号分隔）、可选 --scopes（默认 all）、--prepare-dependencies none/offline-install、--format json。--base 仅在 worktree/index 可省略；所有检查共享一个 context 和 targetIdentity。T2 初期仅支持 typecheck；T3/T4 注册固定检查，不能声称尚未实现的检查已通过。

| 场景                                                             | 预期                                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| T2-01 index 坏/工作区好，以及反向                                | 各自检查正确内容，部分暂存不要求全部暂存                                              |
| T2-02 暂存配置、策略、源码别名与工作区不同                       | 全部来自同一快照；不读取原配置                                                        |
| T2-03 新增/删除/重命名/空格和非 ASCII 路径、内部/外部链接        | 内容和身份正确；不支持输入明确返回 2                                                  |
| T2-04 index stat 更新不改变 blob；输入在检查中改变               | 前者身份稳定，后者 2，不输出旧快照成功                                                |
| T2-05 缺 base、冲突、空仓、缺缓存、坏 lock、生命周期必需产物缺失 | 明确 2，无 fallback、无交互等待                                                       |
| T2-06 多 scope 共享会话、未知检查拒绝、最终复检失败、清理异常    | 准备一次，身份一致；未知检查返回 UNSUPPORTED_CHECK/2；失败覆盖成功；原文件/index 不变 |
| T2-07 临时树生成构建缓存；node_modules 解析                      | 缓存随会话清理；依赖没有链接回消费者原目录                                            |

T2-06 在 T2 阶段使用 typecheck 的多个 scope 验证共用同一 context、依赖仅准备一次，并验证选择尚未实现的检查返回 UNSUPPORTED_CHECK；不新增公开自定义检查器参数。T3 接入后补 typecheck + expressions 组合回归，T4 接入后补三项组合回归，验证同一 targetIdentity、单次准备/复检/清理；T2 的多 scope 证据不能替代真实多检查组合证据。

测试在临时 Git 仓构造真实 index/worktree；禁止在 REIO 创建试验提交。必要的 store 填充属于明确环境准备，环境准备与正式离线检查分别记录。

## 6. T3 — 表达式范围、规则来源与删除型 diff

固定规则：

| rule ID                                  | 报告节点与规则语义                                                                                                                                              | 正反最小样例                                                                           |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| no-nested-ternary（ESLint 10.13.0 核心） | ConditionalExpression 的 consequent/alternate 直接为三目时报该外层完整节点                                                                                      | 拒绝 a ? b : c ? d : e；允许 a ? b : c                                                 |
| harness/no-mixed-conditional             | 三目分支解包后为 LogicalExpression 或被 TS 包装的三目，报告外层 ConditionalExpression；LogicalExpression 的直接左右操作数解包后为三目，报告该 LogicalExpression | 拒绝 `a ? (b \|\| c) : d`、`a && (b ? c : d)`；允许命名值选择 `a ? b : c`              |
| harness/no-conditional-object            | 任一三目分支解包后是复杂 ObjectExpression，报告完整三目。复杂指多于一个属性，或含 spread/computed/method/getter/setter/函数属性值                               | 拒绝 a ? {x:1,y:2} : other、a ? {...b} : other；允许 a ? {x:1} : other、a ? {} : other |

类型解包仅循环去掉 TSAsExpression、TSNonNullExpression、TSSatisfiesExpression、TSTypeAssertion。来源均锁定 REIO 调查 SHA：[no-mixed-conditional](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/lint/no-mixed-conditional.mjs)、[no-conditional-object](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/lint/no-conditional-object.mjs)、[type-expression](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/lint/type-expression.mjs)和[config 测试](https://gitlab.com/REInventVenturesPteLtd/super-apps/fe/reio/-/blob/ef26d82f32a0acdba3fd5cd0afd7da1295c3587e/scripts/lint/config.test.mjs)。本节是跨仓可读的行为摘要，源码与摘要冲突时停在 Design，不擅自改语义。

按这三条规则的实际节点收集完整 range，不依赖 LintMessage.nodeType，也不假设所有规则诊断可通用提升。核心规则已报告外层节点；自定义规则可直接收集同一报告节点的位置。AST 内部类型不是冻结的公开输出。

**文件集合**：full-file 检查 after 快照中所有命中 files 且未被 ignores 排除的文件，包括完全未改动文件；changed-expression 只检查新增/修改/重命名后的命中文件，删除文件无 after 诊断。语法/配置错误不参与增量过滤。

**增量选取**采用两版源码、Git hunk 和对应规则的完整报告节点：

1. 新文件的所有命中都纳管。有新增行的 hunk 与节点行范围相交则为候选。
2. 纯删除 `+b,0` 是 after 第 b 行结束后的 gap（b=0 为文件起点）。gap 落在节点起止字节位置的**闭区间**时为候选，因此节点边界删除也会检查。
3. 位移仅指未变 diff 区域因前方增删行而移动，真实剪切/粘贴仍按受改表达式处理。为避免边界、注释删除和空白位移追缴未变旧命中，对候选查找 before 同规则/节点类型、相同规范化 AST 的命中：必须还能通过未变 diff 区域映射首尾语法 token 到唯一旧节点，才认定未变并排除。规范化去掉 loc/range/start/end/comments/tokens/parent，不改标识符和字面量。新增重复表达式不能仅因 hash 相同借用旧命中。
4. 无法建立未变证据的候选照常作为违规报告；不凭“映射不清”跳过，不扫描无交集的旧违规。解析失败或诊断无法关联上述固定节点才是工具错误。未变区域映射和删除 gap 的辅助实现留在 syntax 模块。

| 场景                                                   | 预期                                             |
| ------------------------------------------------------ | ------------------------------------------------ |
| T3-01 只改跨行三目的第三行引入嵌套/混合分支            | 1，完整外层范围                                  |
| T3-02 未改动文件的旧违规                               | full-file 发现；changed-expression 不追缴        |
| T3-03 纯删除结构 token 在节点内部/边界形成违规         | 命中候选；不能因零新增行放行                     |
| T3-04 删除相邻注释/空行，旧违规 AST/token 对应仍未变   | 增量模式不追缴                                   |
| T3-05 新增重复违规、TS 包装分支、复杂对象              | 按表逐项判定；重复 hash 不能抵消新增             |
| T3-06 部分暂存、非法策略/解析失败、源码 eslint-disable | 用捕获源码；非法输入 2；三条工具检查不被行内禁用 |

T3 接入 run-checks 和 read-policy 分派，不新增第二个读 Git 的 CLI。规则正确性用上述样例和来源测试验证，增量性用真实快照验证。

## 7. T4 — 参数口径、触碰与歧义

口径唯一取 **ESLint 10.13.0 核心 max-params，max=策略 limit，countThis="except-void"**。每个参数项计 1（默认、解构、rest 均如此）；首项 this:void 不计，其他 this 计数。覆盖核心规则实际访问的 FunctionDeclaration、FunctionExpression、ArrowFunctionExpression、TSDeclareFunction、TSFunctionType；不替换成另一插件规则。统计以 AST 为准，用锁定 ESLint 的正反输出做行为对照。

只处理新增或受本次语法改动影响的函数；先以 T3 的未变 token/AST 区间证据排除纯位移、空白/注释变更。完全未触碰的重复匿名回调不进入歧义判定。before 全量节点仅供配对上下文。

配对按先后只接受一对一：

1. 路径经 Git rename 对应；唯一的声明身份由父声明归属 + 函数类型 + 绑定名/成员名组成，重名重载不得强行唯一。
2. 对剩余节点，用未变 token 区间对应同一旧节点；再尝试同文件内唯一的结构指纹。用于改名识别的指纹忽略当前函数自己的绑定名与位置/注释，不忽略参数或函数体含义。
3. 尚未配对的 after 节点，候选集合为对应文件中、相同节点类型、最近已配对父归属下仍未配对的 before 节点；没有已配对父归属时用该文件内同类型未配对集合。不跨任意文件搜索旧债。

设 a=after、L=limit。成功配对时用 `a > L && a > before`。未配对时保留 NEW 可能性及候选旧计数集合 C：

- a<=L：该指标通过，无需猜身份。
- a>L 且 C 为空：明确 new，违规 1。
- a>L 且所有 c∈C 都有 a>c：无论新增还是任一候选均违规，返回 1；例如删除 2 参数函数、新增 5 参数函数。
- a>L 且存在 c∈C 使 a<=c：新增与存量两种解释会改变结果，返回 INCOMPARABLE/2，列出候选；不任选旧节点放行。

因此保留 `after > limit && (isNew || after > before)`，同时定义身份尚不确定时的行为。跨文件移动（非 Git 文件重命名）不尝试全仓配对，按目标文件新增处理；这是首轮支持边界，迁移任务需预先评估，不声称支持任意重构。

| 场景                                                       | 预期                                         |
| ---------------------------------------------------------- | -------------------------------------------- |
| T4-01 limit=4：新增5、4→5、5→6                             | 1                                            |
| T4-02 3→4、5→5、6→5                                        | 该指标通过                                   |
| T4-03 仅在参数尾部加第5项；同文件另一函数改善              | 当前函数独立阻断                             |
| T4-04 文件重命名、唯一函数改名/移动、前方增删行            | 按唯一证据配对；不能仅按行号                 |
| T4-05 未触碰重复回调／删2增5／删6新增身份不明的5           | 分别不纳管／1／2，metric 给出候选            |
| T4-06 this:void、其他 this、重载、函数类型、默认/解构/rest | 与固定核心规则及选项一致                     |
| T4-07 改名又改体、重复结构、跨文件迁移                     | 严格按候选规则或新增边界，不用任意 hash 抵扣 |

T4 只增加参数检查和分派；其他复杂度、状态与 Hook 指标留待后续任务。

## 8. T5 — REIO 薄适配与固定源码接入

**交付收敛**：本批不打 tgz、不建制品服务。使用工具仓已审查的固定 commit，独立 checkout 后进入 packages/js-quality-harness，按包内 packageManager/lock 执行 pnpm install --frozen-lockfile。环境安装与离线检查分开：获准的环境准备可以下载缺依赖并填充 pnpm store；检查命令本身不联网。无对应 commit、lock、工具运行依赖或消费者离线缓存时不得启动正式门禁。

工具路径通过显式环境变量 JS_QUALITY_HARNESS_ROOT 传递，指向包根；不写开发机绝对路径、不使用 latest。CI 核对工具 commit 与包源码/manifest/lock 无修改，再调用同一 CLI；本地开发可报告 dirty，但不能冒充固定版本验收。runChecks 的 tool 信息如实记录，两端按同一工具版本验证。

T5 前置条件：REIO 恢复冻结安装并定位既有测试失败；核实 reio-cicd-manager 的真实模板、Node、目标分支变量、唯一 merge-base 和必跑入口；确认 runner 可取得固定工具源码并完成环境准备。外部模板/权限不在本任务可写范围，未取得证据时只标集成未完成，不改共享仓或虚构 CI 通过。

接线职责：

- scripts/quality-gate.mjs 仅定位工具、转发 repo/target/base/policy/checks/scopes 等参数，转发 JSON 和退出码；spawn 失败、signal 或缺退出码必须非零，不能用 status || 0 抹掉失败。所有捕获、依赖准备、检查聚合和复检都在 T2。
- scripts/tsc-gate.mjs 保留普通检查及 --app-only/--test-only 映射；--update-baseline 明确拒绝。基线文件不修改。
- 本地质量检查选择 worktree；pre-commit 先跑既有 lint-staged，再调用新门禁的 index 模式；CI 显式传入 merge-base 与目标 SHA。typecheck 需显式启用 offline-install。
- 对新工具接管的**四条规则及对应文件范围**，同时完成策略覆盖和旧 ESLint 去重：三条表达式规则、max-params。full-file 覆盖不得缩水；范围以外原规则不变。先证明新入口有效，再移除重叠规则，不能只关旧规则。
- 原 pnpm lint 的其他 ESLint、lint:deps、lint:structure、component-styles 继续原方式执行；不包装其 stdout 为新 JSON、不新增它们的 index/CI 快照保证、不把结构提示升级为阻断。未来若需统一，另建可验证任务。本批的快照一致性验收只针对新工具所选检查。
- .gitlab-ci.yml 只在已核实模板接口内最小接线，并保留用户已有 ref 变更。真实 CI 证据缺失即保留未完成状态。

可写范围仅 REIO 的 scripts/quality-gate.mjs、scripts/quality-gate.test.mjs、scripts/quality-policy.json、scripts/tsc-gate.mjs、scripts/tsc-gate.test.mjs、scripts/lint/config.test.mjs、eslint.config.mjs、package.json、.husky/pre-commit、.gitlab-ci.yml。不改业务、结构脚本、基线或 REIO lockfile；工具依赖安装在独立工具 checkout 内。

| 场景                                                    | 完成证据                                                                           |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| T5-01 既有自测/lint/typecheck 基线与接入后              | 保存实际失败和处置，不把缺 sonarjs 当作所有失败原因                                |
| T5-02 四条规则的范围迁移与去重                          | 未改文件的 full-file 仍检查；新入口遗漏、双报或关闭旧入口不生效均不可通过          |
| T5-03 同一逻辑源码的 worktree/index/commit              | 新工具结果、targetIdentity、policyHash、tool revision 可对应；部分暂存双向案例通过 |
| T5-04 工具缺失、非法 base、坏策略、离线缺依赖、故障 tsc | 实际适配入口非零，原用户文件/index/基线不变                                        |
| T5-05 S3 行内特例、其他 ESLint 与结构/依赖命令          | 原合同保持；本批没有扩充或替换它们的增量语义                                       |
| T5-06 真实 CI 与耗时                                    | job URL/日志、base/target、工具 SHA、安装版本、冷/热耗时；未跑即未覆盖             |

T5 使用 inline 验证，仅测试薄适配和范围迁移；若需要在 REIO 实现快照/依赖/聚合算法，说明上游接口缺失，返回 Design，不能以 inline 名义扩大职责。

## 9. 任务包、验证命令与跨仓冻结

| 任务包                                                  | 依赖                | 当前状态                         |
| ------------------------------------------------------- | ------------------- | -------------------------------- |
| [T1](js-quality-harness-tasks/T1-typecheck.yaml)        | 批准并提交的合同    | planned，independent Test 未开始 |
| [T2](js-quality-harness-tasks/T2-snapshots.yaml)        | T1                  | planned                          |
| [T3](js-quality-harness-tasks/T3-expressions.yaml)      | T2                  | planned                          |
| [T4](js-quality-harness-tasks/T4-parameters.yaml)       | T3                  | planned                          |
| [T5](js-quality-harness-tasks/T5-reio-integration.yaml) | T1–T4 及实际环境/CI | planned，inline                  |

external_read_scope 只声明外仓的 repository/revision/paths 与用途，不授予外仓写入权；须绑定实际只读 checkout 或对应版本的源文件。

任务 validation 只放可直接执行的 shell 命令；验收场景和证据要求放 focused_acceptance/notes。命令均以任务 repository 根目录为 cwd，只有包管理准备显式先 cd 包目录。测试建立并冻结后按阶段运行，不将命令清单当作已执行证据。

新包在调查 SHA 不存在时，不能把 import 缺失当作有意义的红测。Test 应记录 NOT_APPLICABLE 的理由或可运行的最小旧策略对照，再在实现接入后验证目标行为。

T1–T4 在 Test 阶段只可写本任务测试/fixture；Coding 的有效范围 = 设计 write_scope 减去已冻结 test_contract.paths；独立 Test 也不能写实现。handoff 明列计算出的有效范围，不由协调器默改冻结的设计范围。测试合同、审批与实际提交证据齐全后才进入 Coding。

T5 的 product_contract/technical_contract.repository 是工具仓，执行 repository 是 REIO。协调器必须分别在合同仓运行 git -C <contract-root> diff <freeze-sha> -- <frozen-paths>，在执行仓核实 base/依赖/工作区；记录各仓 commit、路径和预检结果于 handoff。缺少任一 checkout 或冻结版本则不启动。不能在 REIO 解析工具仓 SHA，也不能只信前一轮口头 PASS。

## 10. 本轮复核重点与停止点

1. 公开接口、JSON、owner 和任务可写范围能否支撑独立测试，而不冻结所有内部实现？
2. 配置错误/异常退出/基线解析/只读边界是否闭合？任何基线更新请求是否被拒绝？
3. 会话是否只捕获一次，原输入复检、临时依赖和构建产物是否隔离，失败是否覆盖成功？
4. 三条规则、full-file 集合、删除 gap 与未变旧命中排除是否可由样例确定？
5. 参数口径、触碰选择、配对和不确定计数能否得出确定退出状态？
6. T5 是否仍是薄适配，固定源码安装与原门禁覆盖是否完整，未验证 CI 是否被诚实保留？

本轮执行范围仅为上述 T1–T5。候选插件、其他指标、结构报告 JSON、统一旧工具快照、tgz 发布、L2 Skill、guard-tests、harness index、签名树试验不在本批。只有真实反馈证明需要时再设计；总体方向历史复核清单不作为本轮额外实现要求。
