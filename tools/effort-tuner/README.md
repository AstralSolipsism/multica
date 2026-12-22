# effort-tuner

Codex 推理强度（effort/thinking level）自动调档脚本。从 codexradar.com 的四题静态数据源
`intelligence-trends.json` 取各模型各档位最近一个有效批次的分数，把在管 agent 统一到"并列最高分里
最便宜"的档位。每轮结果写回跟踪 issue 正文的 `## 最新状态` 区（原地覆盖，结果无实质变化时跳过），
评论区只留边沿告警。规则来自 [OL-252](https://multica.outlune.com/issues/OL-252)，实现对应 OL-259，
数据源迁移对应 OL-1463，gpt-6.3-astra 入表（`persistent` 静默忽略）与 omp `openai-codex/*` agent
的纳入对应 OL-1767，正文原地刷新与边沿告警对应 OL-1794，指纹行与 `params` 行在协同编辑器往返后
保持原样对应 OL-1814。现行跟踪单为 [OL-1793](https://multica.outlune.com/issues/OL-1793)。

只依赖 Python 3 标准库；`multica` CLI 需可用且已登录（脚本优先使用环境变量
`MULTICA_CLI_PATH`，未设置时回退到 PATH 里的 `multica`）。

## 用法（在仓库根目录执行）

```sh
python3 tools/effort-tuner/effort_tuner.py --tracking-issue OL-1793            # 正式执行：改 agent + 刷新正文状态区 + 按需发边沿告警
python3 tools/effort-tuner/effort_tuner.py --tracking-issue OL-1793 --dry-run  # 只抓数据、计算、打印，不改不写不发
```

- `--tracking-issue`：跟踪单的 key 或 ID。脚本从它的正文读排除名单，把结果写回它的 `## 最新状态`
  区，边沿告警评论也发到这里。跟踪单正文须有且仅有一个 `## 最新状态` 二级标题（OL-1793 已预置）。
- `--dry-run`：照常抓数据和计算，打印本轮预期的状态区全文、它会被写回还是因无实质变化跳过、
  以及预期的告警评论正文（若有）；不改任何 agent、不写正文、不发评论。开发和验证只用这个模式。
- 退出码：正常结束（无论这一轮有没有改动、有没有异常）为 0；脚本自身出错（例如读不到跟踪单）为非 0。
- stdout 打印本轮状态区全文；正式执行时另打印写回结果与发出的告警正文，便于和 OL-1793 上的实际
  内容比对。

## 数据源与运行时长

每轮只发**一次 GET** `https://codexradar.com/data/intelligence-trends.json`
（User-Agent `labrastro-effort-tuner/1`），失败重试一次。整轮抓取受硬预算约束：默认 600 秒
（环境变量 `EFFORT_TUNER_BUDGET_S` 可覆盖），单次请求超时被剩余预算封顶（最多 130 秒），
所以抓取阶段的总耗时不会明显超过预算。数据源是一次性静态 JSON，正常处理时间远小于 1 秒。

注意：边沿告警发的是跟踪单的顶层评论（不带 `--parent`）。如果这一轮运行本身是由跟踪单上的评论
触发的，服务端会返回 409 拒绝发评论，脚本以非 0 退出；此时状态区已刷新，该条告警不在下一轮
重发。由 autopilot 或定时唤醒触发的运行不受影响。

## 规则摘要

1. **在管 agent**：`multica runtime list` 里 provider 为 `codex` 的 runtime 上的 agent，加上
   provider 为 `omp` 的 runtime 上 model 形如 `openai-codex/<model>` 的 agent，去掉已归档的。
   omp 上其他厂商的 model（`zhipu-coding-plan/*`、`kimi-code/*`、`google-ai-ultra/*` 等）不在
   调档范围内，不改也不报。先应用排除名单（第 2 条），再查模型：model 为空的（daemon 会丢掉
   档位设置）、model 不在档位表里的（omp 按 `<model>` 查），跳过并报异常。
2. **排除名单**：跟踪 issue 描述中的 ` ```effort-tuner-exclude ` 围栏代码块，每行一个
   agent ID，`#` 后为注释，空行忽略。名单里的 agent 完全静默跳过（包括模型检查，不报异常）。
   代码块缺失或某行不是合法 UUID 时，这一轮不改任何配置，并把该异常写进状态区并按第 9 条告警
   （异常带行号；该行内容同样经 `safe()` 白名单化，从界面复制的提及链接不会原样回显）。
3. **档位表**（codex-cli 0.177.4 `codex debug models`；2026-11 补充 GPT-6.2，2026-12 补充
   gpt-6.3-astra）：
   - gpt-6.3-astra / gpt-6-astra / gpt-6.1-sol / gpt-6.1-terra / gpt-6.2-sol / gpt-6.2-astra /
     gpt-6-sol / gpt-5.6-sol / gpt-5.6-terra：low..ultra 六档
   - gpt-6-luna / gpt-5.6-luna：low..max 五档
   - `persistent` **静默忽略**（脚本顶部 `IGNORED_EFFORTS`）：codexradar 会给 gpt-6.3-astra 测
     `persistent` 档，但它是 codex-cli 的持续模式（单次任务 24 小时预算），不是推理深度档。
     脚本不入表、不参与选档、不计入 7 天降智峰值，状态区不列它的分数；网站列出它不算档位表
     不一致，它的分数点也不做数值校验（坏了不阻断该模型）
   - omp 的 `openai-codex/<model>`：去掉前缀后按基础模型取分数，但只取 low..max 五档（omp 合法
     档位枚举见 `server/pkg/agent/thinking.go`，没有 `ultra`），与 codex 上同一模型的 agent
     **各自独立选档、互不影响**（含第 7 条的冻结和第 8 条的降智峰值）
4. **按模型定位最新批次（从新到旧判断，损坏即阻断）**：网站每轮不一定重测所有型号（例如
   2026-11-19 轮只测 6.1/6.2 系列，没有 gpt-6-astra）。只使用 `batches[]`；
   `legacy_batches` 是旧接口的历史视图，不参与选档与降智比较。数据源顶层 `schema` 必须为
   `intelligence-trends/1`、`score_max` 必须为 150、`batches` 必须是对象列表，否则整轮不改
   任何 agent 并报异常。对每个在管模型，把声明或测过它的批次（`model_efforts` 列出该模型，
   或 `points` 含该模型）按 `completed_at` 解析成 UTC 时间戳后**从新到旧**判断（网站混用
   `+00:00` / `+08:00` 偏移，不能按字符串排序）：
   - 任一相关批次时间戳无法解析 → 该模型报异常阻断；
   - 批次 `points` 结构损坏（不是列表，或列表项不是含非空 `model`、非空 `effort` 和
     `score` 键的对象，例如 `[null]`、`[{}]`）且该批次声明了该模型 → 该模型报异常阻断；
   - 结构合法但确实没测该模型 → 继续看更早批次，因此**更早、日期明确的坏记录不会否决可用的
     新批次**；
   - 找到测过该模型的最新批次后校验 `score_max == 150`（排除 `bool`），不满足 → 该模型
     报异常阻断。

   任何情况下都不会回退到旧批次调档。批次里 `model_efforts[model]` 与脚本档位表不一致时，
   只在两边都有的档里挑，并报异常（`IGNORED_EFFORTS` 先从网站档位里剔除，omp 组只在 omp
   合法档位内比较，所以网站的 `persistent` 与 omp 取不到的 `ultra` 都不算不一致）。所有来自
   网站的值（档名、benchmark、批次日期等）进入状态区或告警前一律经 `safe()` 白名单化（只放行
   `[A-Za-z0-9._:-]{1,80}`，其余显示为"\<非法值，已省略>"）。
5. **新鲜度与未来时间**：某模型最新有效批次的 `completed_at` 距当前时间超过 72 小时，视为
   数据过期；完成时间晚于当前时间超过 24 小时，视为非法未来记录（会一直压过真实批次）。
   两种情况都对该模型报异常、本轮不动。阈值是脚本顶部常量 `FRESHNESS_HOURS` 与
   `FUTURE_TOLERANCE_HOURS`。
6. **选档（即时分选，不做均线平滑）**：直接使用该模型最新有效批次的各候选档分数。候选 =
   两边都有 + 该档有分数；`S` 为候选最高分，`score >= S − 5` 算并列，取并列里最便宜的
   （low < medium < high < xhigh < max < ultra）。`score` 为 `null` 的档不参与候选，
   `IGNORED_EFFORTS` 档的分数点直接丢弃；分数必须是 **0..150** 的有限数值：`bool`、非数字、
   `NaN` / `Inf`、负数、超过满分 150 以及大整数（含 `-(10**400)` 这类值，不会触发
   `OverflowError`）都属于格式错误，并在**任何写入之前**完成校验、阻断该模型；同一批次内
   重复的 `(model, effort)` 点同样属于格式错误。异常只写类型名，不回显原始值。无候选则该
   模型本轮不动。
7. **写入**：agent 当前档在档位表里时，该档在最新有效批次里必须有分数，否则这个 agent
   （连同同模型的所有在管 agent）本轮不动并报异常；当前档为空或不在表里（含被忽略的
   `persistent`，要保留它就用第 2 条的排除名单）则不做此检查，照常改到目标档。
   目标档 ≠ 当前档时执行 `multica agent update <id> --thinking-level <档>` 并
   `agent get` 读回校验。**单个 agent 写入失败或回读不一致只记异常，不中断整轮**：已改成功的
   照常列进状态区的"本轮换档"，后面的 agent 继续处理。同模型的在管 agent 统一同一档。
8. **整体降智**：在最新批次的 `compatibility_key`（必须是**非空字符串**）下，取**同一模型、
   同一 key** 的历史批次，每个 UTC 日取当天各在管档的最高分（不含 `IGNORED_EFFORTS`），
   在**以今天为终点的最近 7 个 UTC 日**
   （`[今天-6, 今天]`）里取峰值；S 比峰值低 ≥ 10 分时提醒"整体降智，换档没用，要不要换模型
   由 Master 决定"。历史批次中 `score_max` 不是 150（含 `bool`）、`compatibility_key` 不是
   非空字符串、或分值非有限/不在 0..150 的，直接跳过；不同 key（裁判模型或题面规则变更）
   的批次不参与比较，避免误报。脚本不换模型。该峰值无论是否触发提醒都显示在状态区里供对照。
9. **输出**：结果分两处。
   - **正文 `## 最新状态` 区**：每轮通过 `multica issue edit-description <issue> --old <旧状态区>
     --new <新状态区>` 原地覆盖。状态区从 `## 最新状态` 标题行起，到下一行以 `#` 开头的标题
     （或正文末尾）止，按行切分定位；区末的空行留在区外，正文其余部分（排除名单、维护说明等）
     原样保留。内容依次为：状态指纹行（``state: `<16 位小写十六进制指纹>` ``）、刷新时间（UTC）、
     结论（换档 / 异常 / 整体降智的计数）、本轮换档、各模型最新批次
     各档分数与所选档位及 7 天峰值对照、所有在管 agent 的当前档位（本轮改成功的按新档位列出）、
     异常、整体降智。异常部分写明这一轮因此没改哪些 agent。**相邻两轮结果无实质变化时跳过
     写回**：比较时忽略指纹标记行、刷新时间行与空行，其余行相同即视为无变化，所以页面上的刷新
     时间是最近一次有变化的写回时间。
   - **评论区**：只发边沿告警，每轮最多一条。本轮全部异常与整体降智各带一个稳定的原因标签：
     数据问题在判定处命名（`fetch` 抓取失败、`payload:schema` / `payload:score_max` 等数据契约
     违反、`completed_at:<model>` / `points:<model>` / `score_max:<model>` / `scores:<model>`），
     运行期问题按发生位置命名（`stale:<model>`、`write:<agent-id>`、`degrade:<model>` 等），
     报错正文里的动态内容（时间、回显的 stderr）不进标签。标签集合排序
     去重后取 SHA-256 前 16 位作为状态指纹，随状态区以 ``state: `<指纹>` `` 行内代码写回：跟踪单
     正文经协同编辑器往返落盘时，HTML 注释会被剥离成空行、裸下划线会被转义成 `\_`，而行内代码
     原样保留，所以指纹不用隐藏注释，区末 `params:` 行的参数也整行包在行内代码里。回读只用字符串
     切分加十六进制字符校验（不用正则），恰好 16 位小写十六进制才算指纹，否则视为没有上轮指纹。
     仅当本轮有异常或整体降智，且指纹与状态区里记录的上轮指纹不同（首次进入异常、首次触发整体
     降智或告警原因变化）时发一条提醒，正文列出当前全部异常与整体降智并指向正文状态区；同一
     原因持续存在时不重复发。去重只依赖状态区里的指纹，不引入额外文件或数据库。不 @ 任何人。通过
     `multica issue comment add <issue> --content-file <文件>` 发送，文件
     `effort-tuner-comment.md` 写在**当前工作目录**，发送后自动删除。
   - **兜底**：跟踪单正文缺少 `## 最新状态` 标题（或出现多次）时不写正文，把该问题作为异常
     告警；状态区写回失败（例如有人同时编辑了正文，旧状态区不再唯一匹配）时本轮其余工作照常，
     写回失败作为异常并入告警；`runtime list` / `agent list` 失败同样记为异常、本轮不改任何
     agent，其余流程照常走完。

## 参数常量

都定义在 `effort_tuner.py` 顶部：`TIE_RANGE=5`、`FRESHNESS_HOURS=72`、
`DEGRADE_THRESHOLD=10`、`HISTORY_WINDOW_DAYS=7`、`FUTURE_TOLERANCE_HOURS=24`、
`FETCH_BUDGET_S=600`（环境变量
`EFFORT_TUNER_BUDGET_S` 可覆盖）、`TRENDS_URL`、`TRENDS_SCHEMA`、`SCORE_MAX`，以及状态区的
`STATUS_HEADING="## 最新状态"` 与指纹行前后缀 `STATE_PREFIX` / `STATE_SUFFIX`、指纹长度与
十六进制字符集 `FINGERPRINT_LEN` / `FINGERPRINT_HEX`。

## 测试

```sh
python3 tools/effort-tuner/test_effort_tuner.py   # 或 python3 -m pytest tools/effort-tuner/test_effort_tuner.py
```

不访问网络，112 个用例约 0.3 秒跑完。`fixtures/intelligence-trends.json` 是数据源的精简样例
（含 `+00:00` / `+08:00` 混合偏移、最新批次缺 gpt-6-astra、不同 compatibility_key 的批次、
GPT-6.2 两个型号，以及网站列了 `persistent` 七档的 gpt-6.3-astra 批次）。覆盖：排除名单
解析与注入、在管 agent 过滤、时间戳归一化、按 UTC 从新到旧选批次、损坏批次（时间戳 /
`points` 元素结构 / `score_max`）阻断而非回退、更早坏记录不否决新批次、档位表与网站不一致、
并列选档边界、null / bool / NaN / Inf / 非数字 /
负数 / 超过满分 150 / 大整数分数（均在写入前阻断）、
重复 `(model, effort)` 点、新鲜度与未来批次阈值、同 compatibility_key 的
7 天峰值与窗口边界（含历史批次的 `score_max` / key 类型过滤）、抓取重试与
schema/score_max/`batches` 结构校验、`MULTICA_CLI_PATH` 优先级、gpt-6.3-astra 入表、
`persistent` 静默忽略（不选档、不计入峰值、不报不一致、坏分数点不阻断）、omp
`openai-codex/` 组独立选档（档位上限、不一致判定、降智峰值）与排除边界（omp 其他厂商
model、排除名单）、状态区按行定位（到下一标题为止、空行留在区外、缺节与重复标题）、指纹行
回读（纯字符串切分 + 十六进制校验）、协同编辑器往返后指纹行与反引号 `params` 行原样保留、
无实质变化判定、状态区与告警正文的渲染，以及用假 multica / 假 HTTP 的端到端轮次测试（假
multica 落盘同样经编辑器往返；dry-run 只打印不写不发、原地替换且正文其余部分保留、无变化
跳过写回、同一异常只告警一次、
原因变化再次告警、网络失败与数据契约违反按原因区分（切换再告警、同因持续静默、报错正文不进
指纹）、真实轮次的整体降智告警（首次写入状态区并发一条评论、持续降智不重复发）、
缺节 / 写回冲突 / agent 列表失败的兜底、写入失败继续、回读不一致继续、
名单非法不抓不改、告警经 `--content-file` 发出、提及注入不生效等）。

## 文件

- `effort_tuner.py` — 脚本本体
- `test_effort_tuner.py` — 单元测试（112 个，离线）
- `fixtures/intelligence-trends.json` — codexradar.com 数据源的精简样例
