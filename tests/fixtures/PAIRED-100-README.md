# 百首成对对照复测夹具说明（R46）

- 样本文件：`tests/fixtures/paired-100-samples.json`（共 **100** 首公开唯一网易云曲目，按 `id` 与 `r23Seq` 去重；原 18 首历史样本文件 `tests/fixtures/historical-playback-failures.json` 保持不变）。
- 数据来源：`.codex-attachments/qa-weak-recovery/r22/r23-100-samples.json`、`.codex-attachments/qa-weak-recovery/r25/qa25-desensitized.log`（仅提取 `PICK` 预期毫秒时长）及 `tests/fixtures/historical-playback-failures.json`。
- 安全与隐私约束：仅保留公开 `id`、`r23Seq`、歌名、歌手、`expectedDurationMs`、`mode: "pick"`、`sourceRounds`、`faultCategory`、`group`；**严禁写入任何播放 URL、Cookie、Token、账号或设备序列号**。历史结果绝不可自动视为当前版本通过。

## 固定顺序与分组（`r47-nogd` 与 `r48-default` 完全一致）

| 顺位 | 分组 (`group`) | 数量 | 说明 |
| --- | --- | ---: | --- |
| 1–3 | `r42_priority_3` | 3 | R42 重点复测：`#82`、`#87`、`#89` |
| 4–8 | `r42_hist8` | 5 | R42 8 首故障组其余曲目：`#23`、`#53`、`#68`、`#91`、`#88` |
| 9–10 | `r42_control2` | 2 | R42 对照曲目：`#14`、`#22` |
| 11–18 | `historical18_other` | 8 | 18 首历史库其余曲目（按原 `r23Seq` 升序：`#1`、`#4`、`#26`、`#27`、`#45`、`#56`、`#62`、`#90`） |
| 19–100 | `cohort100_rest` | 82 | 其余 82 首（按原 `r23Seq` 升序） |

## 模式与验收口径

- 默认访问模式为随机点播 **`pick`**（区别于相邻顺序切歌 `adjacent` 统计）。
- 整批复核沿用 R31 离线验收器 `scripts/verify-playback-regression.mjs`，缺测曲目仍计入 **100** 完整分母（不得以缩小分母或挑最好一次掩盖失败）。
- 离线校验测试：`tests/playback-regression-verifier.test.mjs`（随 `npm run test:security` 运行）。

## 离线复核命令

```bash
node scripts/verify-playback-regression.mjs verify \
  --fixture tests/fixtures/paired-100-samples.json \
  --log .codex-attachments/qa-weak-recovery/r47/qa46-r47-nogd-desensitized.log \
  --batch r47-nogd \
  --out-json .codex-attachments/qa-weak-recovery/r47/r47-nogd-report.json \
  --out-summary .codex-attachments/qa-weak-recovery/r47/r47-nogd-summary.txt
```
