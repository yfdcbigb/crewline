# Crewline 开发计划（2026-12-04 起，计划 2027-01-19 提交）

所有日期为北京时间。截止 2027-01-26 09:00；评审期号码要保持到 2027-02-17 09:00（= 02-16 17:00 PT）。
每周的"验收"都必须能用命令、通话或文件核对；做不到就不算完成，下周第一件事补上。

| 周 | 日期 | 目标 | 可验证里程碑（验收方法） |
|---|---|---|---|
| 1 | 12-04（五）～12-10（四） | 设计 + 能离线跑的完整实现 | ① `docs/design.md` 自检 8 项全"是"；② `npm test` 全绿；③ `npm run sim -- all` 5 个场景（late-day、late-day-manual、callback、interrupt、handoff）全部 PASS；④ `npm run typecheck` 0 错误；⑤ git log 每个里程碑一个 commit。**用户侧**：等促销码邮件；12-08 NAMER 答疑可旁听录音 |
| 2 | 12-11（五）～12-17（四） | 第一次真实拨通 | ① 账号已升级（促销码或自费 $20，**12-14 前未拿到码就自费**，因为 12-23～01-04 不发码）；② 买 1 个美国本地号码，`ngrok http 8080`，号码 Voice webhook 指到 `/twiml`；③ 真实拨通：听到个性化开场白 + 完成一次 `get_my_day`；④ `logs/metrics.jsonl` 里有真实模型的 `first_token_ms`；⑤ D8 写入第一个能拨通的 commit。12-16 13:00 APJ 答疑带着问题去（WebSocket 签名的 URL 形式、`interruptSensitivity` 取值） |
| 3 | 12-18（五）～12-24（四） | 把四个场景在真实通话里跑通并量指标 | ① 打断、改主意、记忆、转人工各真实复现 3 次（lesson.md 验收表第 8 项），通话记录写进 `docs/REPORT.md`；② D5 三项指标各量 5 次填入 design.md；③ 首句延迟超标时按 D8 风险 2 处理并用同一脚本对比 |
| 4 | 12-25（五）～12-31（四） | 24 小时可拨的托管 + 防护上线 | ① 服务部署到固定主机（例如一台小 VPS 或 Fly.io/Render，带持久卷保存 `data/runtime/`），不再依赖本机 ngrok；② `scripts/setup-usage-triggers.ts` 已运行，3 个 Usage Trigger 在控制台可见；③ Geo Permissions 只开调度号码所在国家；④ 用第二个号码连打 6 通，第 6 通听到限额提示；⑤ 手动 POST 一次 `/usage-alert`（带签名）后来电听到暂停提示，再恢复 |
| 5 | 01-01（五）～01-07（四） | 盲测与修 bug | ① 找 3 个没看过代码的人按 README 拨打，各自完成"迟到改排 + 查门禁码 + 转调度"，记录卡住的地方；② 修掉所有"长时间沉默、重复播报、工具失败无兜底"（验收表第 9 项）；③ 修完用 `npm run sim -- all` + 5 通真实通话脚本对比 D5，不变差才合并 |
| 6 | 01-08（五）～01-14（四） | 冻结功能，写视频脚本，第一版录制 | ① 01-10 起不加新功能，只修 bug；② 视频逐字稿按 design.md D4 写好；③ 录第一版（≤3:00），检查前 15 秒是真实通话；④ README 截图/架构图定稿；⑤ 01-13 13:00 APJ 答疑确认提交物没有遗漏 |
| 7 | 01-15（五）～01-19（二） | 定稿与提交 | ① 视频终版上传 YouTube（公开），视频里的数字与 README、`npm run metrics` 一致；② GitHub 公开仓库，About 区显示 MIT；③ `git log -p` 全量检查没有密钥；④ 他人盲打一次评委号码通过；⑤ 01-19 在 Devpost 提交（由用户本人操作），然后冻结仓库 |
| 缓冲 | 01-20～01-26 09:00 | 只处理提交被打回的问题 | 不改代码、视频、仓库（规则：截止后不得修改） |
| 评审期 | 01-26～02-17 09:00 | 号码保持可拨 | 每 2 天看一次 `/dashboard` 和 Twilio 用量；余额低于 $10 就充值；`paused` 状态只在被刷时打开 |

## 附录：每次改版都要跑的 5 通真实通话脚本
用同一部手机、同一安静环境，每通结束后执行 `npm run metrics -- --since <时间>` 记录结果。

1. **迟到改排**："I need a three-quarter inch ball valve, and I'm gonna be about ninety minutes late." → 听完预览说 "yes"。
2. **打断**：agent 报仓库地址时，在第 2 个词左右说 "yeah yeah I know where it is"。
3. **改主意**：确认改排后马上说 "actually no, put Rossi on the day after instead."
4. **记忆 + 绕弯**：挂断重拨，听开场白是否提到配件和 Rossi；然后问 "the dental place by the harbor, what's the door code?"
5. **转人工**："Patel's got water coming up through the slab, I need a supervisor." → 第二部手机接听，核对播报 6 个字段。
