# Crewline 阶段 1 + 阶段 2 完成报告（2026-12-04）

## 1. 做了什么

**选定场景**：Crewline，给外勤水暖/暖通技师用的免提工单热线（赛道 1）。技师说一句 "I'll be about ninety minutes late"，agent 会重算下午所有预约：仍在客户时间窗内的顺延，超出的改到客户可约的下一个时段，并给每个客户排一条短信。它还能订配件、按"港口边那家牙医"这种绕弯说法查门禁码、撤销刚才的改动，转调度时调度员接起电话会先听到上下文。来电者是干活的人，不是客户，这是它和普通客服机器人的根本区别。

**阶段 1（文档）**
- `docs/design.md`：按 lesson.md 第 3 节模板填满 D0–D8，文末附第 4 节自检表，8 项全"是"。第一轮有两项"否"，已改文档后重新自检，修改记录写在文末。实现完成后又复查一次，把 D1/D4 的原话换成了模拟器的实际输出，并在 D5 填入离线实测值。
- `docs/plan.md`：7 周计划（12-04 → 01-19 提交），每周有可核对的验收项；附录是每次改版都要跑的 5 通真实通话脚本。
- 官方信息复核：WebFetch 抓 Devpost 被 403，改用 curl 抓取成功，结论与 lesson.md 第 1 节一致。另外发现三点 lesson.md 没写的：
  1. 资源页答疑时间共 6 场，lesson.md 只记了 2 场 APJ（另 4 场：12-08 NAMER、12-21 EMEA、01-18 EMEA、01-21 NAMER）；
  2. 总览页要求 "Show a live call working in the first 10 to 15 seconds"；
  3. 评审期为 2027-02-04 至 02-16 17:00 PT，号码须 "free of charge and without any restriction" 可用到那时。

**阶段 2（代码，Node.js + TypeScript + Fastify + Twilio ConversationRelay + Claude）**

| 要求 | 实现位置 |
|---|---|
| 工具表全部工具 + 模拟数据 | `src/field-tools.ts`（9 个工具，每个都有失败话术）、`src/job-store.ts`、`data/seed/*.json` |
| 打断处理 | `src/relay-session.ts`：收到 `interrupt` 就中止模型流，并按 `utteranceUntilInterrupt` 截断历史；生成已结束、只剩播放时也截断 |
| 改主意 | 写操作都有改动日志，`undo_change` 可撤销；"yes — actually no…" 按最后一句执行；被覆盖的客户短信自动取消，撤销时恢复 |
| 跨通话记忆 | `src/caller-memory.ts`：挂断时根据改动日志生成摘要（不调模型）；下次来电 `/twiml` 直接拼出个性化 `welcomeGreeting` |
| 转人工带上下文 | `transfer_to_dispatcher` 或按 0 → `end` + `handoffData` → `/connect-action`：白名单号码 `<Dial>` 调度并播 whisper，其余号码只生成看板工单 |
| 通话指标日志 | `src/call-metrics.ts` → `logs/metrics.jsonl`；`npm run metrics` 汇总首句延迟、打断停止时间、工具成功率 |
| 防盗打 | `src/call-guard.ts`：所有 webhook 和 WebSocket 握手都校验签名；一次性会话令牌；每号码 5 通/天、隐藏号码 10 通/天、全线 150 通/天；每通 240 s、30 回合；转接只拨固定号码且只对白名单；Usage Trigger 回调可暂停整条线路 |
| 测试 | `test/` 6 个文件共 76 个用例；`scripts/simulate-call.ts` 扮演 Twilio，通过真实 WebSocket 跑 5 个场景 |
| 英文 README（运行步骤 + 架构图） | `README.md`（Mermaid 架构图、本地/真号码两套步骤、防护表） |
| MIT 许可证 | `LICENSE` |
| 调度看板（视频右半屏用） | `src/dashboard.ts` → `/dashboard`，2 秒刷新，号码打码 |
| 不调付费 API 也能跑通 | `src/llm-offline.ts`：离线规则脑，和 Claude 走同一套流式/工具协议 |

官方 starter（pkamp3/cr-anthropic-demo, step4-tool-calling）只读参考，没有复制代码。比 starter 多做了两件事：打断时真正中止模型生成，工具结果交回模型继续推理。

**Git 提交（main 分支，未推送）**
```
1c94784 feat: VERIFY_WS_SIGNATURE escape hatch for the WebSocket upgrade check
4a5e734 docs: README with architecture, MIT license, .env.example; metrics + usage-trigger scripts
8e7c673 test: ConversationRelay simulator + 75 tests (tools, interrupts, guard, e2e)
58e7115 feat: Crewline relay server, 9 field tools, memory, guard, dashboard
cd22d2f docs: Crewline design (D0-D8 + self-check) and weekly plan
```
（本报告随后单独提交一次。）为了能提交，在本仓库设置了本地 git 身份 `user.name=bigb`，email 用你的账号邮箱；只作用于这个仓库，没改全局配置。

## 2. 已测试通过（命令 + 输出摘要）

全部在本机离线运行，没有调用任何付费或外部 API。

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 0 错误 |
| `npm test` | `Test Files 6 passed (6)`，`Tests 76 passed (76)`；连续跑 3 次都全绿 |
| `npm run sim -- all` | `5/5 scenarios passed` |
| `npm run sim -- interrupt` ×5（每次换新号码） | 5/5 通过；服务端中止时间 1.8 / 0.6 / 0.6 / 0.8 / 1.1 ms；中断后多发出的 token 数都是 0 |
| `npm start` + curl + `npm run sim -- all --url http://127.0.0.1:8091` | 真实入口启动正常：`/healthz` 返回 `{"ok":true,"llm":"offline-rules"}`，`/twiml` 返回正确的 ConversationRelay TwiML，5 个场景对运行中的服务全部通过 |
| `npm run setup:usage-triggers` | 只打印计划（3 个 trigger），没有创建 |
| `npm run metrics -- --file logs/sim-metrics.jsonl` | 汇总正常输出 |

**模拟器关键数字**（对应 design.md D2）
- `late-day`：`caller_turns=2 changes=3 notifications=3`；对照组 `late-day-manual`（禁用 shift_my_day）：`caller_turns=4 changes=3`。即说 4 句 → 2 句。
- `handoff`：`handoff_fields=6/6`。白名单号码得到 `<Dial timeLimit="300">` 和 whisper；陌生号码不外呼，只得到看板工单。
- `callback`：第二通开场白 "Welcome back, Alex. Your three-quarter inch ball valve is held at Eastside until 2 PM, and Rossi is now Saturday at 8 AM. What's next?"，`greeting_open_items=2`；"the dental place… the one down by the harbor" 解析为 "Greenway Dental, 5 Harbor Road. Back door code 4 4 1 9."
- 指标（离线脑，最后一次全量运行）：首句 p50 2.9 ms / p95 19.3 ms（12 个回合）；工具 15/15 ok，0 次兜底，0 次异常。各次运行有几毫秒波动，design.md D5 记的是另一次运行的 2.5 / 18.1 ms。

**测试覆盖的要点**：
- 9 个工具的失败话术逐字断言；
- 打断发生在生成中、播放中、工具回合中三种情况，历史始终合法（每个 tool_use 后面都跟着 tool_result）；
- 模型报错或返回空时不会冷场；
- 工具轮数、回合数、通话时长三种上限；
- 签名校验（webhook 和 WebSocket，用 twilio 官方库生成的签名）、会话令牌一次性/过期/绑定 CallSid；
- 每日上限和跨日重置；暂停开关的去重和按日解除；
- 看板只显示打码号码；
- Anthropic 流事件解析（用假客户端回放原始事件，确认 tool_use 的 JSON 拼接和缓存标记正确）。

## 3. 需要凭据才能验证的部分

| 项目 | 为什么离线验证不了 | 怎么验证 |
|---|---|---|
| 真实 Claude 的对话质量与首句延迟 | 不能发起付费调用。离线脑只懂演示场景，数字也不含模型网络时间 | 填 `ANTHROPIC_API_KEY` 后跑 `npm run sim -- all --url …`，再打真实电话；看 `npm run metrics` |
| ConversationRelay 实际行为 | 试用账号没有 ConversationRelay | 升级账号 → 拨打 → 按 plan.md 附录 5 通脚本 |
| WebSocket 握手签名的确切 URL 形式 | 文档只说"和 webhook 一样校验"，没写签哪个 URL；代码同时接受 `wss://` 和 `https://` 两种形式 | 第一次真实来电看日志；若 `/ws` 返回 403，设 `VERIFY_WS_SIGNATURE=false`（一次性会话令牌仍然保护 WebSocket） |
| `/connect-action` 收到的参数名（`HandoffData`、`SessionStatus`） | 来自文档摘要，没有逐字核对 | 第一次转人工时看服务日志 `relay session ended` 那一行 |
| 来电者听到的延迟和打断停止时间 | 包含 Twilio STT/TTS | 录屏后量音频波形，5 次取中位数（design.md D5） |
| whisper 和 `<Dial>` 转接 | 需要真实号码和第二部手机 | 把你的手机号填进 `CREW_NUMBERS`，第二部手机号填进 `DISPATCHER_NUMBER` |
| Usage Trigger 回调 → 暂停 | 需要账号 | `npm run setup:usage-triggers -- --yes` |

## 4. 你下一步要做什么（按顺序）

1. **看一眼方案**：读 `docs/design.md` 的 D2 和 D4。如果不认可 Crewline 这个具体场景，在写更多代码之前告诉我。
2. **升级 Twilio 账号**：促销码 12-14 前还没到，就自费充值（plan.md 第 2 周）。原因是 12-23～01-04 不发码，而 ConversationRelay 必须升级后才能用。
3. **Anthropic 控制台**：为本项目单独建一个 API key，并设月度花费上限。
4. **本机准备**：
   - `cp .env.example .env`，填 `TWILIO_ACCOUNT_SID`、`TWILIO_AUTH_TOKEN`、`TWILIO_PHONE_NUMBER`、`ANTHROPIC_API_KEY`、`CALLER_HASH_SALT`；
   - `CREW_NUMBERS` 填你自己的手机号，`DISPATCHER_NUMBER` 填第二部手机号；
   - ngrok 还没装，需要时 `brew install ngrok` 并登录。
5. **启动**：`ngrok http 8080`，把 https 地址填进 `PUBLIC_BASE_URL`，然后 `npm start`。
6. **配置号码**：Twilio 控制台 → 号码 → Voice → "A call comes in" Webhook 设为 `https://<ngrok>/twiml`（POST）。
7. **第一次真实拨打**：确认听到个性化开场白，并能完成一次 "what's my day"。把这个 commit 和号码末四位写进 design.md D8。
8. **按 plan.md 附录跑 5 通脚本**：把 D5 的真实值填进 design.md，有问题带着日志来找我调。
9. **公开号码前**：
   - 运行 `npm run setup:usage-triggers -- --yes`；
   - 控制台 Geo Permissions 只开调度号码所在国家；
   - 第 4 周迁到常驻主机，用 `NODE_ENV=production` 运行。
10. **推送前确认三件事**：
    - `LICENSE` 版权人现在写的是 "Crewline authors"，可改成你的名字或团队名；
    - `BRIEF.md`、`lesson.md`、`claude-run.log` 被 `.gitignore` 排除（里面有 Devpost 用户名等个人信息）。想公开就从 `.gitignore` 删掉这几行；
    - 本地 git 身份 `bigb` 和你的账号邮箱会出现在公开的提交记录里，想换成别的身份要在推送前改。

    推送远程、提交 Devpost 都由你本人操作，我没有做。

## 5. 风险

1. **账号升级时间**（最高）：ConversationRelay 拿不到，第 2 周以后的计划全部顺延。缓解：12-14 前自费。
2. **真实模型延迟**：Claude 首 token 的网络时间，加上 Twilio 的断句和 TTS，可能超过 D5 的 1.8 s 目标。已做的缓解：工具和静态提示可缓存；开场白不经过模型；工具前先说 "One sec."；默认用 `claude-haiku-5-5`，可通过 `ANTHROPIC_MODEL` 切换。
3. **离线脑 ≠ 产品**：所有对话类数字（4→2 句、6/6 字段、2 条未结事项）都是离线脑跑出来的，证明的是工具和数据链路，不是 Claude 的理解能力。真实模型可能不按"先预览再执行"走，或把 "the day after" 算错日期。系统提示里已经写了规则，日历也直接给出，但必须真实通话验证。视频里的数字要换成真实通话的测量值，不能用这里的离线值（lesson.md 第 2 节、验收表第 4 项）。
4. **协议细节未经真机核对**：WebSocket 签名 URL、`/connect-action` 参数名、`hints` 等 TwiML 属性都按文档实现，但还没在真实通话里确认。第一通电话就能暴露问题，且都有开关或日志可定位。
5. **演示时钟固定在 11:15**：`DEMO_CLOCK` 让评委任何时间打来都看到同一个"上午在 Patel 家"的场景。代价是不反映真实时间，README 里写明了这是演示世界。
6. **持久化是 JSON 文件**：单进程够用。部署时 `data/runtime/` 必须放在持久盘上，否则重启会丢记忆和沙盒；不要横向扩多个实例。
7. **评审期被刷**：已有每日上限、时长上限、暂停开关和转接白名单。剩余风险是 150 通/天全部被刷满时评委打不进来，可以按实际流量调 `MAX_CALLS_PER_DAY`。
8. **未做的事**：没有让独立 agent 做代码审查（只有自测）；没有装 ngrok；没有发起任何真实通话、注册、推送或提交。
