# 历史失败歌曲复测样本库说明

- 样本文件：`tests/fixtures/historical-playback-failures.json`（共 **18** 首唯一公开网易云歌曲，按 `id` 去重）
- 数据来源：仓库 `bug/2026-12-20-终轮百首实测与快切验收.md` 及本地脱敏记录 `.codex-attachments/qa-weak-recovery/{r22,r23,r24,r25}/`（`r23-100-samples.json` 与 `r23/r24/r25-analysis.json`）。
- 隐私与安全约束：仅保存公开 `id`、歌名、歌手、预期毫秒时长、来源轮次与故障类别；**严禁写入任何播放 URL、Cookie、Token 或账号信息**。历史轮次的通过记录**绝不可**自动视为本轮通过。

## 故障类别（`faultCategory`）

| 类别 | 说明 | 数量 |
|---|---|---:|
| `timeout` | 历史上出现 16.5s 超时未起播 | 5（#23 #91 #88 #90 #82） |
| `playback_failed` | 历史上明确 `fail` / 失败 | 7（#53 #68 #87 #89；以及 R12 早期失败 #26 #27 #62） |
| `insufficient_evidence` | 历史上证据不足未确认（如缺少有效 `STORE ok` 或 `AUDIO playout`） | 1（#4） |
| `version_mismatch` | 时长偏差 `>10s` 的疑似错版负例 | 2（#45 #56） |
| `control` | 正常对照样本（覆盖官方、酷我、咪咕） | 3（#14 #1 #22） |

> 注：以上数量按样本实际 `faultCategory` 统计为 `timeout=5`、`playback_failed=7`、`insufficient_evidence=1`、`version_mismatch=2`、`control=3`，合计 `18` 首。

## 离线复核与导出命令

脚本：`scripts/verify-playback-regression.mjs`（默认纯离线，不发起任何网络请求）

1. **导出隔离测试 APK 播放入参 JSON（供 R32 使用）**：

   ```bash
   node scripts/verify-playback-regression.mjs export \
     --fixture tests/fixtures/historical-playback-failures.json \
     --out .codex-attachments/qa-weak-recovery/r31/r32-regression-input.json \
     --batch r32-retest-01
   ```

2. **用脱敏 QA 日志离线逐首复核**（存在多个批次时必须显式传 `--batch`，禁止挑最好一次）：

   ```bash
   node scripts/verify-playback-regression.mjs verify \
     --fixture tests/fixtures/historical-playback-failures.json \
     --log path/to/desensitized.log \
     --batch r32-retest-01 \
     --out-json out/report.json \
     --out-summary out/summary.txt
   ```

3. **用结构化 JSON 证据复核**：

   ```bash
   node scripts/verify-playback-regression.mjs verify \
     --fixture tests/fixtures/historical-playback-failures.json \
     --evidence path/to/evidence.json \
     --batch r32-retest-01
   ```

4. **用 R25 历史记录做工具自检（仅证明解析器可用，不代表当前版本通过）**：

   ```bash
   node scripts/verify-playback-regression.mjs verify \
     --fixture tests/fixtures/historical-playback-failures.json \
     --log .codex-attachments/qa-weak-recovery/r25/qa25-desensitized.log \
     --self-check-historical \
     --out-json .codex-attachments/qa-weak-recovery/r31/r25-selfcheck.json \
     --out-summary .codex-attachments/qa-weak-recovery/r31/r25-selfcheck-summary.txt
   ```

5. **运行行为测试**：

   ```bash
   npm run test:security
   ```
