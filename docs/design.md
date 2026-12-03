# Crewline design.md

> 赛道 1：The Voice AI Agent。Crewline 是给外勤水暖/暖通技师用的免提工单热线：技师在梯子上、手上全是水的时候打一个电话，agent 用工具真的改排班、订配件、转调度并带上下文。
>
> 官方依据（2026-12-04 用 curl 重新抓取 https://twilio.devpost.com/ 、/rules 、/resources 核对）：
> - 截止 "Jan 25, 2027 @ 5:00pm PST"（= 北京时间 2027-01-26 09:00）；评审期 "February 4, 2027 – February 16 (5:00 pm Pacific Time)"，项目须 "available free of charge and without any restriction … until the Judging Period ends"。
> - 资源页 Track 1 原文："your agent does "big work, not small talk". Tack on tool calling to look things up, book, update, hand off … callers interrupt, change their minds, and come to the point in circuitous ways"。
> - 总览页视频建议原文："Show a live call working in the first 10 to 15 seconds."
> - 官方 Anthropic starter（pkamp3/cr-anthropic-demo, step4-tool-calling）只读参考：Fastify + @fastify/websocket + Anthropic 流式。它在打断时只截断历史、不中止生成，工具调用后也不把结果交回模型继续推理；Crewline 补上这两处（见 D2、D5）。

## D0 比赛与时间
- 截止：2027-01-26 09:00（北京时间）；计划提交日：2027-01-19（留一周缓冲）。
- 每周结束必须有一个能真实拨通的版本（commit + 号码可用）。例外：第 1 周（2026-12-04～12-10）账号还没升级，拿不到 Conversation Relay，这一周的验收换成"本地模拟通话脚本 `npm run sim` 全部场景通过"。
- 2027-01-13～01-19 只做录制和验收，不加功能（详见 docs/plan.md 第 6、7 周）。
- 评委可拨打的号码保持到 2027-02-16 17:00 PT（北京时间 2027-02-17 09:00），之后再关。

## D1 五项标准对照（照抄官方，逐条）
| 标准（官方原文） | 视频第几秒 / README 哪节体现 | 原文或数字 |
|---|---|---|
| **Technological Implementation** — "Does it use Twilio Conversation Relay … Does it handle real-time speech, interruptions, latency? Is the code a working, non-trivial implementation? Does it integrate an AI model to power voice interactions?" | 视频 0:15–0:40（打断）、2:25–2:45（指标画面）；README "Architecture"、"Call metrics" 两节 | 打断原话：agent 正在报 "…until 2 PM. Eastside is at 1200 Industrial—"，来电者插话 "yeah yeah I know where it is"，agent 停下后说 "Got it. How late are you running?"（`npm run sim -- interrupt` 输出原文）。画面叠加 `logs/metrics.jsonl` 里这一轮的 `interrupt.server_abort_ms` 值。指标画面显示 `npm run metrics` 输出的首句延迟 p50/p95、工具成功率 x/y |
| **Design** — "Does the call feel natural to a real caller? … clear turn-taking, a fitting voice, and graceful handling of errors" | 视频 0:40–1:15（改主意）、1:30–1:55（绕弯说话）；README "Conversation design" | 改主意原话："Yes — actually no, put Rossi on the day after instead." agent 回答 "Done. Greenway Dental 1:50 PM, Okafor 3:40 PM, and Rossi <weekday> at 8 AM. All three customers get a text." 绕弯原话："the dental place… the one down by the harbor, what's the door code?" agent 回答 "Greenway Dental, 5 Harbor Road. Back door code 4 4 1 9."（均为 `npm run sim -- callback` 输出原文） 出错兜底原话见 D3 第 5 列 |
| **Potential Impact** — "Does the project solve a real problem for a specific audience … Does the demo show the agent actually delivers on that promise?" | 视频 0:40–1:15（迟到改排）、1:55–2:25（转调度）；README "Why field crews" | 一句 "I'll be about ninety minutes late" → 3 个客户预约被改（2 个顺延，1 个改天），3 条客户通知进入 outbox，调度看板同屏刷新。数字来源：`npm run sim -- late-day` 输出的 `caller_turns=2 changes=3 notifications=3` |
| **Innovation/Idea** — "Does it go beyond a standard support bot or a basic chatbot on a phone line" | 视频 0:12–0:15 签名句、1:55–2:25；README "What's different" | 和普通客服机器人比多 2 个行为：① 来电者是干活的人，agent 替他做一整串写操作并可撤销（原话 "I've held one three-quarter inch brass ball valve for you at Eastside until 2 PM."）；② 转人工时调度员接起电话先听到一段上下文播报（原话 "Crewline transfer, ticket H-1. Alex Rivera at the Patel job, 220 Oak Avenue. Urgent. Slab leak at Patel, needs a supervisor. Changes today: one three-quarter inch brass ball valve held at Eastside depot; day pushed back 90 minutes, three appointments moved."，`test/field-tools.test.ts` 逐字断言） |
| **Presentation** — "Does the video show a live call working end to end? Does it clearly explain what the agent does, who it is for, and how Twilio powers it?" | 视频 0:00–0:12 真实通话开场；1:15–1:30 架构图；2:45–3:00 拨打号码；README 顶部 | 0:00 第一帧就是手机来电界面 + 调度看板分屏；0:12 签名句 "Crewline: field techs call; it reschedules their afternoon hands-free."（10 个英文词）；1:15 架构图与 README 同一张 |

## D2 签名行为（一句话 + 前后数字）
- 一句话（10 个英文词，视频 0:12–0:15 用字幕+旁白说出）：**"Crewline: field techs call; it reschedules their afternoon hands-free."**
- 前→后的数字（均由离线模拟脚本测得，真实通话后用同一脚本复测并更新本节）：
  1. 迟到 90 分钟后改下午排班，来电者需要说的请求句数：只有单个改期工具 `reschedule_job` 时 4 句（报迟到 1 句 + 受影响的 3 个预约各 1 句）→ 有 `shift_my_day` 时 2 句（报迟到 + 说 "yes"）。来源：`npm run sim -- late-day-manual` 与 `npm run sim -- late-day` 输出的 `caller_turns`。
  2. 转人工时调度员拿到的上下文字段（技师名、工单号、地址、原因、紧急度、今天通过 Crewline 做过的改动）：普通 `<Dial>` 转接 0/6 → Crewline 6/6。来源：`test/field-tools.test.ts` 的 "creates a ticket with 6 context fields" 用例、`npm run sim -- handoff` 输出的 `handoff_fields=6/6`，以及 `data/runtime/handoffs.jsonl` 每条记录。
  3. 第二次来电开场白里提到的上次未结事项：无记忆 0 条 → Crewline 2 条（配件保留 + 改期结果）。来源：`npm run sim -- callback` 输出的 `greeting_open_items=2` 和 greeting 原文。
- 2026-12-04 实测（离线脑）：第 1 组 4 → 2、第 2 组 0/6 → 6/6、第 3 组 0 → 2，与上面一致；命令输出摘要见 docs/REPORT.md。
- 实现文件：`src/field-tools.ts`（9 个工具定义与实现）、`src/job-store.ts`（排班计算、改动日志、撤销）、`src/relay-session.ts`（流式回合、打断、转人工）、`src/caller-memory.ts`（跨通话记忆）。
- 证明脚本/日志：`npm test`、`npm run sim -- <scenario>`、`npm run metrics`、`logs/metrics.jsonl`、`data/runtime/handoffs.jsonl`。

## D3 工具表
所有工具都按来电号码隔离到各自的沙盒数据（`data/runtime/tenants/<号码哈希>.json`，每天首次来电从 `data/seed/` 重新生成），评委之间互不影响。失败时工具返回 `say` 字段，系统提示要求 agent 原样说出；该原话写在 `src/field-tools.ts` 的 `FAILURE_LINES` 常量里，并由 `test/field-tools.test.ts` 逐条断言。

| 工具 | 输入 | 输出 | 失败时 agent 说什么 | 数据文件 |
|---|---|---|---|---|
| `get_my_day` | 无 | 今天全部工单：id、客户、地址、时间窗、状态、当前所在工单 | "I can't pull up your schedule right now. Want me to get dispatch?" | `data/seed/crew-day.json` |
| `find_job` | `query`（客户名、街名、"dentist"、"next"、"current"、工单号都行） | 最佳匹配工单全部字段（含门禁码、备注）；有歧义时返回 ≤3 个候选 | 无匹配："I don't see a job matching '<query>' today. Which customer or street is it?"；有歧义："Did you mean <A> or <B>?" | `data/seed/crew-day.json` |
| `update_job_status` | `job_id`、`status`（en_route / on_site / completed / needs_parts / cannot_complete）、可选 `note` | 更新后的工单 + `change_id` | "I couldn't update <job> — that status change isn't allowed from <current status>." | 租户文件 `jobs` |
| `check_parts` | `part_query`（如 "three quarter inch ball valve"） | 匹配配件、车上库存、各仓库库存和地址 | "I can't find a part called '<query>'. Can you give me the size or the part number?" | `data/seed/parts-inventory.json` |
| `reserve_part` | `part_id`、`depot_id`、`quantity` | `reservation_id`、取货截止时间、`change_id` | "<depot> only has <n> of those. Want me to hold <n>, or check the other depot?" | 租户文件 `reservations` |
| `shift_my_day` | `delay_minutes`、`commit`（false=预览，true=执行） | 每个后续工单的新时间、是否仍在客户时间窗内、窗外的改约建议；commit 时返回 `change_id` 和客户通知条目 | "I can't work out a new plan for a delay of <n> minutes. Tell me which job you want to move and I'll do it one by one." | 租户文件 `jobs`、`outbox` |
| `reschedule_job` | `job_id`、`new_start`（`YYYY-MM-DDTHH:MM`） | 新时间、客户通知条目、`change_id`；不在客户可约时段时返回可选时段 | "<customer> isn't available then. I can do <slot 1> or <slot 2>." | 租户文件 `jobs`、`outbox`；客户可约时段在 `crew-day.json` 的 `alt_slots` |
| `undo_change` | `change_id` 或 `"last"` | 已撤销的改动列表 | "There's nothing left to undo from this call." | 租户文件 `changes` |
| `transfer_to_dispatcher` | `reason`、`urgency`（normal / urgent）、`summary` | 工单号 `ticket_id`；说完 "Okay, passing this to dispatch now." 后发送 Conversation Relay `end`（`handoffData` 带 `ticketId`），`/connect-action` 据此取出 6 个上下文字段 | 调度没接（`<Dial>` 20 秒超时）："Dispatch didn't pick up. I've posted ticket <id> with everything we covered, and they'll call you back." | `data/runtime/handoffs.jsonl` |

不做成工具、但同样会写数据的两件事：
- 跨通话记忆：挂断（WebSocket close）时 `src/caller-memory.ts` 根据本通电话的改动日志生成确定性摘要（不再调一次模型，避免编造），存到 `data/runtime/memory.json`；下次来电时 `/twiml` 直接用它拼出 `welcomeGreeting`，所以开场白不经过 LLM。
- 按 0 键：`dtmfDetection="true"`，工地太吵时按 0 直接走 `transfer_to_dispatcher`。

## D4 三分钟视频分镜（每段一行）
画面布局：左边手机通话（录屏 + 外放收音），右边 `/dashboard` 调度看板，底部字幕。全程单人用真实手机拨打真实号码。

| 时间 | 画面/通话原话 | 对应 D1 哪条 | 示例数字 |
|---|---|---|---|
| 0:00–0:12 | 真实来电。Agent（welcomeGreeting）："Hi Alex, it's Crewline. You're on the Patel job, one of five done today. What do you need?" 来电者："I need a three-quarter inch ball valve, and I'm gonna be late." | Presentation、Technological Implementation | 开场白由 TwiML 直接给出，没有 LLM 首句延迟 |
| 0:12–0:15 | 字幕+旁白签名句："Crewline: field techs call; it reschedules their afternoon hands-free." | Innovation/Idea、Presentation | 10 个英文词 |
| 0:15–0:40 | Agent："One sec. None on the van. Eastside depot has four. I've held one three-quarter inch brass ball valve for you at Eastside until 2 PM. Eastside is at 1200 Industrial—" 来电者打断："yeah yeah I know where it is." Agent："Got it. How late are you running?" 看板出现保留单 R-1 | Technological Implementation（打断）、Impact | 叠加该轮 `server_abort_ms` 与 `durationUntilInterruptMs` |
| 0:40–1:15 | 来电者："Like an hour and a half." Agent（shift_my_day 预览）："That pushes Greenway Dental to 1:50 PM and Okafor to 3:40 PM, both still inside their windows. Rossi would run past 6 PM, so I'd move Rossi to tomorrow at 8 AM. Want me to do that?" 来电者："Yes — actually no, put Rossi on the day after instead." Agent："Done. Greenway Dental 1:50 PM, Okafor 3:40 PM, and Rossi <weekday> at 8 AM. All three customers get a text." 看板 3 行变色 | Impact、Design（改主意）、Innovation | 1 次请求 → 3 个预约改动、3 条通知 |
| 1:15–1:30 | 架构图（Twilio number → Conversation Relay → WebSocket server → Claude + 9 tools → job store / memory / dashboard） | Technological Implementation、Presentation | 9 个工具名 |
| 1:30–1:55 | 挂断后重拨。Agent："Welcome back, Alex. Your three-quarter inch ball valve is held at Eastside until 2 PM, and Rossi is now <weekday> at 8 AM. What's next?" 来电者绕弯："the dental place… the one down by the harbor, what's the door code?" Agent："Greenway Dental, 5 Harbor Road. Back door code 4 4 1 9." | Design（记忆、绕弯）、Impact | 开场白里 2 条上次未结事项 |
| 1:55–2:25 | 来电者："Patel's got water coming up through the slab, I need a supervisor." Agent："Okay, passing this to dispatch now." 主叫听到 "Connecting you to dispatch."；第二部手机响，接起先听到："Crewline transfer, ticket H-1. Alex Rivera at the Patel job, 220 Oak Avenue. Urgent. <原因>. Changes today: one three-quarter inch brass ball valve held at Eastside depot; day pushed back 90 minutes, three appointments moved." 看板出现工单 H-1 | Innovation、Impact | 6/6 上下文字段 |
| 2:25–2:45 | 终端运行 `npm run metrics`，显示首句延迟 p50/p95、打断后服务端中止时间、工具成功率；一行字幕说明防盗打：每号码每天 5 通、每通 4 分钟上限 | Technological Implementation、Presentation | 全部来自 `logs/metrics.jsonl`，与 README 表格同一批数据 |
| 2:45–3:00 | 字幕：评委拨打号码、仓库地址、"Built on Twilio ConversationRelay + Claude"。总时长控制在 2:55 | Presentation | ≤3:00 |

0:00–0:15 是真实通话；打断（0:15–0:40）、改主意（0:40–1:15）、跨通话记忆（1:30–1:55）、转人工带上下文（1:55–2:25）四项都在片中。

## D5 通话指标清单
每个事件写一行 JSON 到 `logs/metrics.jsonl`（`src/call-metrics.ts`），`npm run metrics`（`scripts/metrics-report.ts`）汇总 p50/p95。

| 指标 | 目标值 | 实测方法 | 实测值 |
|---|---|---|---|
| 首句延迟（服务端） | p50 ≤ 900 ms，p95 ≤ 1500 ms | 收到 `prompt`（`last=true`）到发出第一个非空 `text` token 的毫秒数，字段 `turn.first_token_ms`；工具回合另记 `turn.first_token_after_tools_ms` | 离线脑（不含模型网络时间，只证明服务端链路本身不拖慢）：p50 2.5 ms / p95 18.1 ms，12 个回合（`npm run sim -- all`，2026-12-04）。真实模型：待凭据 |
| 首句延迟（来电者听到的） | ≤ 1.8 s | 真实通话录屏，用音频波形量"来电者说完"到"agent 开口"的间隔，5 次取中位数 | 待真实通话 |
| 打断停止时间 | 服务端中止 ≤ 50 ms；来电者听到的停止 ≤ 600 ms | 服务端：收到 `interrupt` 到 LLM 流 abort 完成、不再发 token 的毫秒数，字段 `interrupt.server_abort_ms`，同时记录 Twilio 给的 `durationUntilInterruptMs`。来电者侧：录屏波形里"来电者开口"到"agent 声音消失"，5 次 | 服务端（离线脑）：5 次 1.8 / 0.6 / 0.6 / 0.8 / 1.1 ms，中位数 0.8 ms；中断后多发出的 token 数 0（`npm run sim -- interrupt` ×5，2026-12-04）。来电者侧：待真实通话 |
| 工具调用成功率 | ≥ 95%（"成功"= 工具返回 `ok:true`，或返回 `ok:false` 但带了 `say` 兜底话术且 agent 说出） | 每次工具调用记一行 `tool`（name、ok、ms、input 摘要），`npm run metrics` 统计 ok/总数；另统计 "抛异常次数"，目标 0 | 离线：15/15 ok，0 次兜底，0 次异常（`npm run sim -- all`）；另有 11 个失败话术单测全部通过。真实通话：待测 |

改版前后都用 `npm run sim -- all` 加同一份 5 通真实通话脚本（`docs/plan.md` 附录）对比这三项，变差就回退（lesson.md 第 6 节）。

## D6 公开号码防护
威胁：评委期号码公开（到 2027-02-16），可能被刷通话时长、刷 LLM 费用、或利用转接拨打高价号码。措施全部在 `src/call-guard.ts`，阈值在 `.env.example`：
- **签名校验**：`/twiml`、`/connect-action`、`/whisper`、`/usage-alert` 校验 `X-Twilio-Signature`；`/ws` 的 WebSocket 握手也校验同一个头（Twilio onboarding 文档要求）。生产模式缺 `TWILIO_AUTH_TOKEN` 时服务拒绝启动。
- **一次性会话令牌**：`/twiml` 生成一次性 token，经 `<Parameter name="sessionToken">` 传进 `setup.customParameters`；`setup` 里没有有效 token 的 WebSocket 直接关闭。
- **每日通话上限**：每个来电号码每天 5 通（`MAX_CALLS_PER_CALLER_PER_DAY=5`），全线每天 150 通（`MAX_CALLS_PER_DAY=150`），隐藏号码共用一个额度且每天 10 通。超限时 TwiML 只返回一句 `<Say>` 后 `<Hangup/>`。
- **每通时长上限**：服务端计时器，第 220 秒提醒，第 240 秒发送 `end` 挂断（`MAX_CALL_SECONDS=240`）；每通最多 30 个模型回合（`MAX_LLM_TURNS_PER_CALL=30`），每回合 `max_tokens=300`。
- **转接防盗打**：`transfer_to_dispatcher` 只会拨 `.env` 里固定的 `DISPATCHER_NUMBER`，模型无法传入号码；只有 `CREW_NUMBERS` 白名单里的号码才真的拨出，评委等陌生号码只生成看板工单并语音告知，不产生外呼。转接 `<Dial timeLimit="300">`。Twilio 控制台 Voice Geo Permissions 只开调度号码所在国家（手动步骤，写在 README）。
- **费用告警阈值**：`scripts/setup-usage-triggers.ts`（用户拿到凭据后自己运行）创建 3 个 Usage Trigger：`totalprice` 每天 $5、`calls` 每天 150 通、`totalprice` 每月 $40；回调 `/usage-alert` 触发后服务进入"暂停"状态（`data/runtime/guard.json` 的 `paused=true`），新来电只听到 "This demo line is paused for today." 然后挂断。Anthropic 控制台另设月度花费上限（手动步骤）。
- **看板只读且打码**：`/dashboard` 只显示 `***1234` 形式的号码；设置 `DASHBOARD_TOKEN` 后需要 `?token=` 才能看。
- **数据隔离与提示注入**：工具只能读写本号码的沙盒数据；工具参数在服务端逐项校验（枚举、长度、日期格式）；没有任何工具能发短信、外呼或访问网络。日志只记工具名和参数摘要，不记完整转写（`LOG_TRANSCRIPTS=false` 默认）。

## D7 仓库结构
许可证：MIT（`LICENSE`，GitHub About 区会显示）。README 英文，含运行步骤和架构图（Mermaid）。

```
.
├── LICENSE
├── README.md
├── package.json
├── package-lock.json
├── tsconfig.json
├── vitest.config.ts
├── .env.example
├── .gitignore
├── docs/
│   ├── design.md
│   ├── plan.md
│   └── REPORT.md
├── data/
│   └── seed/
│       ├── crew-day.json          # 技师、5 个工单、客户时间窗与可约时段、仓库
│       └── parts-inventory.json   # 配件与各仓库/车上库存
├── src/
│   ├── server.ts                  # Fastify：/twiml /connect-action /whisper /dial-result /usage-alert /dashboard /healthz /ws
│   ├── config.ts                  # 读取并校验环境变量（生产模式安全检查）
│   ├── twiml.ts                   # ConversationRelay、转接（含 whisper）、超限的 TwiML
│   ├── relay-session.ts           # 每通电话：消息处理、流式回合、打断、改主意、DTMF、时长上限、转人工
│   ├── llm.ts                     # LLM 接口 + Anthropic 流式实现（工具和静态提示可缓存）
│   ├── llm-offline.ts             # 离线规则脑（测试与本地模拟用，不调任何外部服务）
│   ├── agent-prompt.ts            # 系统提示、每通电话上下文、个性化开场白
│   ├── field-tools.ts             # 9 个工具的 schema、参数校验、实现、失败话术
│   ├── job-store.ts               # 按号码隔离的工单/配件数据、排班顺延计算、改动日志与撤销
│   ├── caller-memory.ts           # 跨通话记忆
│   ├── call-guard.ts              # 签名校验、会话令牌、限额、暂停开关
│   ├── call-metrics.ts            # 指标 JSONL 与汇总
│   └── dashboard.ts               # 调度看板 HTML
├── scripts/
│   ├── simulate-call.ts           # 本地模拟 Conversation Relay 的 WebSocket 客户端 + 5 个场景
│   ├── metrics-report.ts          # 汇总 logs/metrics.jsonl
│   └── setup-usage-triggers.ts    # 创建 Twilio 用量告警（默认只打印计划，加 --yes 才创建）
└── test/
    ├── test-helpers.ts            # 临时数据目录、脚本化假模型
    ├── job-store.test.ts
    ├── field-tools.test.ts
    ├── relay-session.test.ts
    ├── call-guard.test.ts
    ├── llm-anthropic.test.ts      # Anthropic 流事件解析（假客户端，不联网）
    └── server.e2e.test.ts
```
运行期生成、不进仓库：`.env`、`data/runtime/`、`logs/`。私人工作笔记 `BRIEF.md`、`lesson.md` 也在 `.gitignore` 里（含个人账号信息，不进公开仓库）。

## D8 风险与回退
- 上一个能拨通的 commit：暂无（账号未升级，尚未真实拨通）。第一次真实拨通后在这里写 commit 号、号码末四位、测试通话记录文件名。
- 本版与上一版同一脚本对比的结论：本版是第一版，基线 = `npm run sim -- all` 5/5 通过 + `npm test` 76/76 通过（2026-12-04，commit 见 docs/REPORT.md）。
- 主要风险与回退：
  1. Conversation Relay 迟迟开不了（促销码审核 / 12-23～01-04 不发码）→ 12-14 前未到账就自费升级（最低充值 $20），不等促销码。
  2. 真实模型首句延迟超标 → 先换 `ANTHROPIC_MODEL` 到更快的型号并缩短系统提示；仍超标就在工具回合前固定先说 "One sec."（已实现）。
  3. 来电者侧打断停止慢 → 调 `interruptSensitivity`；不改代码结构。
  4. 评审期号码被刷 → D6 的暂停开关；最坏情况把号码改成只放行 `CREW_NUMBERS` + 评委测试说明里给出的预约入口。
  5. 服务托管：评审期要 24 小时在线，ngrok 只用于开发；第 4 周迁到固定主机（见 plan.md）。

---

## 自检结果（lesson.md 第 4 节，2026-12-04）

| # | 检查 | 是/否 | 说明 |
|---|---|---|---|
| 1 | 全文没有禁用说法，每句能答出"原文/时间点/文件" | 是 | 已逐句检查，没有"响应快 / 支持多种工具 / 有记忆 / 自然对话 / 有创新"。指标句都给了字段名和文件；尚未实测的值写的是"待真实通话"，没有编数字 |
| 2 | D1 五项标准都对到视频时间点和原文 | 是 | 每项都有时间段 + 原话 + README 小节 |
| 3 | D2 一句话不超过 12 个英文词，至少 2 组前→后数字 | 是 | 10 个词；3 组前→后数字，各有来源脚本/测试 |
| 4 | D3 每个工具写了失败时 agent 的原话 | 是 | 9 个工具全有，且代码常量 + 测试断言 |
| 5 | D4 视频前 15 秒就是真实通话，含打断/改主意/记忆/转人工 | 是 | 0:00 即真实来电；四项分别在 0:15、0:40、1:30、1:55 |
| 6 | D5 每个指标写了测量方法，不靠感觉 | 是 | 服务端字段名 + 录屏波形 5 次取中位数 |
| 7 | D6 写了防盗打措施和费用告警 | 是 | 限额、时长、转接白名单、Usage Trigger 阈值、暂停开关 |
| 8 | D0 留了至少 1 周专门做录制和验收，且提前 1 周提交 | 是 | 01-13～01-19 只做录制验收；01-19 提交，比截止早 1 周 |

第一轮自检时第 1 项为"否"：D5 实测值一栏原先想写预估数字，属于"数字说不出来源"，已改成"离线值见 REPORT / 待真实通话"。第 8 项原先第 1 周也要求"真实拨通"，与账号现状冲突，已在 D0 写明第 1 周的替代验收。修改后全部为"是"。

实现完成后复查（2026-12-04）：D1、D4 里的 agent 原话已换成 `npm run sim` 的实际输出；D5 填入离线实测值，真实通话值仍标"待"；D7 目录树与仓库一致。8 项仍全部为"是"。
