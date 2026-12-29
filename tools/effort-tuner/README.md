# effort-tuner

Codex 推理强度（effort/thinking level）自动调档脚本。从 codexradar.com 首页内嵌的五题数据块
`codex-five-task-trend` 取各模型各档位最近一个有效批次的五题总分，把在管 agent 统一到**分数最高**的
档位（只有分数完全相同才取其中最便宜的）。每轮结果只写回跟踪 issue 正文的 `## 最新状态` 区
（原地覆盖，结果无实质变化时跳过）。
规则来自 [OL-252](https://multica.outlune.com/issues/OL-252)，实现对应 OL-259，
数据源迁移对应 OL-1463，改接五题数据并取消并列带宽、改为严格最高分对应 OL-2015，gpt-6.3-astra 入表（`persistent` 静默忽略）与
omp `openai-codex/*` agent 的纳入对应 OL-1767，正文原地刷新对应 OL-1794，`params` 行在协同编辑器
往返后保持原样对应 OL-1814，纯正文刷新模式对应 OL-1838，动态标识与异常行包进行内代码对应 OL-1869。
现行跟踪单为 [OL-1793](https://multica.outlune.com/issues/OL-1793)。

只依赖 Python 3 标准库；`multica` CLI 需可用且已登录（脚本优先使用环境变量
`MULTICA_CLI_PATH`，未设置时回退到 PATH 里的 `multica`）。

## 用法（在仓库根目录执行）

```sh
python3 tools/effort-tuner/effort_tuner.py --tracking-issue OL-1793            # 正式执行：改 agent + 原地刷新正文状态区
python3 tools/effort-tuner/effort_tuner.py --tracking-issue OL-1793 --dry-run  # 只抓数据、计算、打印，不改不写
```

- `--tracking-issue`：跟踪单的 key 或 ID。脚本从它的正文读排除名单，把结果写回它的 `## 最新状态`
  区。跟踪单正文须有且仅有一个 `## 最新状态` 二级标题（OL-1793 已预置）。
- `--dry-run`：照常抓数据和计算，打印本轮预期的状态区全文、它会被写回还是因无实质变化跳过；不改任何
  agent、不写正文。开发和验证只用这个模式。
- 退出码：跟踪单正文缺少 `## 最新状态` 标题（或出现多次）、状态区写回失败、读不到跟踪单时为 1，并在
  stderr 打印错误（Autopilot 按非 0 退出码兜底处理）；其余情况为 0，无论这一轮有没有改动、有没有异常。
- stdout 打印本轮状态区全文；正式执行时另打印写回结果（原地刷新 / 无实质变化跳过），便于和 OL-1793
  上的实际内容比对。

## 数据源与运行时长

每轮只发**一次 GET** `https://codexradar.com/`（User-Agent `labrastro-effort-tuner/1`），失败重试一次，
从首页 HTML 里切出 `<script type="application/json" id="codex-five-task-trend">` 的 JSON 块。网站自
2026-12-12 起首页"总分"按五题加权计分（奶龙 90 / 秦始皇 24 / 庞贝 18 / 鹈鹕 9 / 糖果 9，满分 150），
这块数据只内嵌在首页，不在 `intelligence-trends.json` 里；后者仍是四题口径（秦始皇 60 / 庞贝 45 /
鹈鹕 22.5 / 糖果 22.5），各档位分数挤在 127.5 附近分不出档，所以不再使用。整轮抓取受硬预算约束：
默认 600 秒（环境变量 `EFFORT_TUNER_BUDGET_S` 可覆盖），单次请求超时被剩余预算封顶（最多 130 秒），
所以抓取阶段的总耗时不会明显超过预算。首页约 3 MB，解析只做一次字符串定位加 `json.loads`，
正常处理时间远小于 1 秒。

## 规则摘要

1. **在管 agent**：`multica runtime list` 里 provider 为 `codex` 的 runtime 上的 agent，加上
   provider 为 `omp` 的 runtime 上 model 形如 `openai-codex/<model>` 的 agent，去掉已归档的。
   omp 上其他厂商的 model（`zhipu-coding-plan/*`、`kimi-code/*`、`google-ai-ultra/*` 等）不在
   调档范围内，不改也不报。先应用排除名单（第 2 条），再查模型：model 为空的（daemon 会丢掉
   档位设置）、model 不在档位表里的（omp 按 `<model>` 查），跳过并报异常。
2. **排除名单**：跟踪 issue 描述中的 ` ```effort-tuner-exclude ` 围栏代码块，每行一个
   agent ID，`#` 后为注释，空行忽略。名单里的 agent 完全静默跳过（包括模型检查，不报异常）。
   代码块缺失或某行不是合法 UUID 时，这一轮不改任何配置，并把该异常写进状态区
   （异常带行号；该行内容同样经 `safe()` 白名单化，从界面复制的提及链接不会原样回显；
   缺块提示整行是行内代码，编辑器往返后不变，所以持续缺块时状态区只写一次）。
3. **档位表**（codex-cli 0.177.4 `codex debug models`；2026-11 补充 GPT-6.2，2026-12 补充
   gpt-6.3-astra）：
   - gpt-6.3-astra / gpt-6-astra / gpt-6.1-sol / gpt-6.1-terra / gpt-6.2-sol / gpt-6.2-astra /
     gpt-6-sol / gpt-5.6-sol / gpt-5.6-terra：low..ultra 六档
   - gpt-6-luna / gpt-5.6-luna：low..max 五档
   - `persistent` **静默忽略**（脚本顶部 `IGNORED_EFFORTS`）：codexradar 会给 gpt-6.3-astra 测
     `persistent` 档，但它是 codex-cli 的持续模式（单次任务 24 小时预算），不是推理深度档。
     脚本不入表、不参与选档、不计入 7 天峰值，状态区不列它的分数；网站列出它不算档位表
     不一致，它的分数点也不做数值校验（坏了不阻断该模型）
   - omp 的 `openai-codex/<model>`：去掉前缀后按基础模型取分数，但只取 low..max 五档（omp 合法
     档位枚举见 `server/pkg/agent/thinking.go`，没有 `ultra`），与 codex 上同一模型的 agent
     **各自独立选档、互不影响**（含第 7 条的冻结和第 8 条的 7 天峰值）
4. **按模型定位最新批次（从新到旧判断，损坏即阻断）**：数据块顶层是网站最新一轮，`previous[]`
   是更早的轮次（旧到新），脚本把两者合起来按 `completed_at` 解析成 UTC 时间戳后**从新到旧**
   排序（网站混用 `+00:00` / `+08:00` 偏移，不能按字符串排序）。顶层 `protocol` 必须为
   `five-nailong-weighted-150-20261212`，`points` 与 `previous` 必须是列表、`previous` 的元素
   必须是对象，否则整轮不改任何 agent 并报异常。对每个在管模型：
   - 某轮 `completed_at` 无法解析，且该轮 `points` 含该模型（或 `points` 本身已损坏）→ 该模型
     报异常阻断：无法排序的轮次可能就是最新一轮，不能当作没测过；
   - 某轮 `points` 结构损坏（不是列表，或列表项不是含非空 `model`、非空 `effort` 和
     `score150` 键的对象，例如 `[null]`、`[{}]`）且比该模型最新可读轮次更新 → 该模型报异常
     阻断。五题数据没有按模型的档位声明（四题数据的 `model_efforts`），坏掉的轮次可能测过
     任何模型，所以只能阻断；
   - 结构合法但确实没测该模型 → 继续看更早轮次，因此**更早、日期明确的坏记录不会否决可用的
     新轮次**；
   - 找到测过该模型的最新轮次后校验该轮 `protocol == five-nailong-weighted-150-20261212`，
     不满足 → 该模型报异常阻断。

   任何情况下都不会回退到旧批次调档。网站对某模型的档位表就是该轮该模型 `points` 的
   `effort` 集合（没有单独的 `model_efforts`），与脚本档位表不一致时只在两边都有的档里挑，
   并报异常（`IGNORED_EFFORTS` 先从网站档位里剔除，omp 组只在 omp 合法档位内比较，所以网站的
   `persistent` 与 omp 取不到的 `ultra` 都不算不一致）。所有来自网站的值（档名、`round_id`、
   批次日期等）进入状态区前一律经 `safe()` 白名单化（只放行
   `[A-Za-z0-9._:-]{1,80}`，其余显示为"\<非法值，已省略>"）。
5. **新鲜度与未来时间**：某模型最新有效批次的 `completed_at` 距当前时间超过 72 小时，视为
   数据过期；完成时间晚于当前时间超过 24 小时，视为非法未来记录（会一直压过真实批次）。
   两种情况都对该模型报异常、本轮不动。阈值是脚本顶部常量 `FRESHNESS_HOURS` 与
   `FUTURE_TOLERANCE_HOURS`。
6. **选档（即时分选，严格最高分，没有并列带宽）**：直接使用该模型最新有效批次的各候选档分数。
   候选 = 两边都有 + 该档有分数；`S` 为候选最高分，只取 `score == S` 的档，分数完全相同的
   档里取最便宜的（low < medium < high < xhigh < max < ultra）；差 0.1 分也不算并列。
   `score150` 为 `null` 的档不参与候选，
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
8. **7 天峰值**：在最新批次的 `parent_key`（必须是**非空字符串**，即该轮所依附的四题批次的
   兼容键）下，取**同一模型、同一 key** 的历史批次，每个 UTC 日取当天各在管档的最高分
   （不含 `IGNORED_EFFORTS`），在**以今天为终点的最近 7 个 UTC 日**（`[今天-6, 今天]`）里
   取峰值。历史批次中 `protocol` 不是 `five-nailong-weighted-150-20261212`、`parent_key`
   不是非空字符串、或分值非有限/不在 0..150 的，直接跳过；不同 key（裁判模型或题面规则变更）
   的批次不参与比较，避免误导。峰值只作对照
   显示在状态区各模型行内供人查阅（无候选档的模型显示 `—`）；脚本不换模型。
9. **输出**：结果只写在正文 `## 最新状态` 区。每轮通过
   `multica issue edit-description <issue> --old <旧状态区> --new <新状态区>` 原地覆盖。状态区从
   `## 最新状态` 标题行起，到下一行以 `#` 开头的标题（或正文末尾）止，按行切分定位；区末的空行
   留在区外，正文其余部分（排除名单、维护说明等）原样保留。内容依次为：刷新时间（UTC）、
   结论（换档 / 异常的计数）、本轮换档、各模型最新批次各档分数与所选档位及 7 天峰值对照、
   所有在管 agent 的当前档位（本轮改成功的按新档位列出）、异常（如有；写明这一轮因此没改哪些
   agent），区末 `params:` 行列出参数常量。**相邻两轮结果无实质变化时跳过写回**：比较时忽略
   刷新时间行与空行，并把两侧文本都还原成脚本渲染时的原样，其余行相同即视为无变化，所以页面上
   的刷新时间是最近一次有变化的写回时间。还原撤销的是协同编辑器保存正文时的 Markdown 规整
   （`packages/views/editor/schema/codec.ts`）：解析时吞掉 `\` + ASCII 标点的反斜杠，序列化时把
   行内代码之外的 `& < >` 存成 HTML 实体、`` \ ` * _ [ ] ~ `` 加反斜杠转义，行内代码里的内容
   原样保留。所以智能体名或异常文本里带下划线、尖括号、反斜杠也不会每轮重写；传给 `--old`
   的始终是落盘原文。`params:` 行的参数包在行内代码里，编辑器往返时原样保留（OL-1814）。
   动态文本同样全是行内代码（OL-1869）：每个智能体名、模型名和整条异常文本（含回读档位与
   `stderr` 摘录）各包在一对反引号里。比较不重建 Markdown 结构——裸 URL 或邮箱地址、`_x_`、
   `~x~`、孤立反引号或 `**` 会被编辑器改成链接、`*x*`、`~~x~~`、代码段或加粗——而行内代码
   不会，所以这类内容持续期间也不再每轮写回。行内代码按行写：其中的空白（含换行）折叠成一个
   空格，反引号以 `´` 代替，因为编辑器只会用单个反引号包住行内代码。
   **兜底**：跟踪单正文缺少 `## 最新状态` 标题（或出现多次）时不写正文，本轮其余工作照常，
   结束时把该问题打印到 stderr 并以退出码 1 结束；状态区写回失败（例如有人同时编辑了正文，旧
   状态区不再唯一匹配）同样以退出码 1 结束。`runtime list` / `agent list` 失败记为异常、
   本轮不改任何 agent，其余流程照常走完。

## 参数常量

都定义在 `effort_tuner.py` 顶部：`FRESHNESS_HOURS=72`、`HISTORY_WINDOW_DAYS=7`、
`FUTURE_TOLERANCE_HOURS=24`、`FETCH_BUDGET_S=600`（环境变量
`EFFORT_TUNER_BUDGET_S` 可覆盖）、`HOME_URL`、`TREND_BLOCK_ID`、`FIVE_TASK_PROTOCOL`、`SCORE_MAX`，以及状态区的
`STATUS_HEADING="## 最新状态"` 与刷新时间行前缀 `REFRESHED_PREFIX`。

## 测试

```sh
python3 tools/effort-tuner/test_effort_tuner.py   # 或 python3 -m pytest tools/effort-tuner/test_effort_tuner.py
```

不访问网络，112 个用例约 0.3 秒跑完。`fixtures/codex-five-task-trend.json` 是数据块的精简样例
（顶层为最新一轮、`previous` 三轮，含 `+00:00` / `+08:00` 混合偏移、最新两轮缺 gpt-6-astra、
不同 parent_key 的批次、GPT-6.2 两个型号，以及网站列了 `persistent` 七档的 gpt-6.3-astra 轮次）。
覆盖：排除名单解析与注入、在管 agent 过滤、时间戳归一化、按 UTC 从新到旧选批次、损坏批次
（时间戳 / `points` 元素结构 / `protocol`）阻断而非回退、更早坏记录不否决新批次、档位表与网站
不一致、严格最高分（贴近最高分的不选、完全同分取便宜档）、null / bool / NaN / Inf / 非数字 /
负数 / 超过满分 150 / 大整数分数（均在写入前阻断）、
重复 `(model, effort)` 点、新鲜度与未来批次阈值、同 parent_key 的
7 天峰值与窗口边界（含历史批次的 `protocol` / key 类型过滤）、首页数据块的定位（多个 script
元素之间、缺块、未闭合、非法 JSON）与抓取重试、protocol / `points` / `previous` 结构校验、
`MULTICA_CLI_PATH` 优先级、gpt-6.3-astra 入表、
`persistent` 静默忽略（不选档、不计入峰值、不报不一致、坏分数点不阻断）、omp
`openai-codex/` 组独立选档（档位上限、不一致判定、峰值）与排除边界（omp 其他厂商
model、排除名单）、状态区按行定位（到下一标题为止、空行留在区外、缺节与重复标题）、
无实质变化判定（忽略刷新时间行与空行，并撤销编辑器的反斜杠转义与 HTML 实体编码）、
状态区的渲染（动态标识与异常行为行内代码，含换行折叠与反引号兜底），以及用假 multica /
假 HTTP 的端到端轮次测试（假 multica 落盘同样经编辑器往返，`agent list` 反映已写入的档位；
dry-run 只打印不写、原地替换且正文其余部分保留、无变化跳过写回、带下划线的智能体名与持续
异常跨轮只写一次、含 Markdown 结构字符的智能体名与报错摘录原样落盘且持续异常跨轮只写一次、
状态区跟随文本变化、首轮换档 / 次轮清除换档记录 / 第三轮不再写回、旧格式状态区（指纹行、
整体降智段、旧 `params`）首轮整体覆盖后下一轮稳定跳过、7 天峰值只显示在模型行内、
缺节 / 写回失败以退出码 1 结束并把错误打到 stderr、写入失败继续、回读不一致继续、
名单非法不抓不改、首页缺块不改只报异常、持续缺块只写一次、提及注入不生效等）。

## 文件

- `effort_tuner.py` — 脚本本体
- `test_effort_tuner.py` — 单元测试（112 个，离线）
- `fixtures/codex-five-task-trend.json` — codexradar.com 首页数据块的精简样例
