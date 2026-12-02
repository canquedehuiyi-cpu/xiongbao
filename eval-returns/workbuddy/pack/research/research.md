# 国产大模型 API 价格与上下文窗口对比

检索日期：2026-12-02

口径说明：均取厂商官方文档上的**标准按量计费原价**（不含 Batch 折扣、免费额度、限时活动）；阿里云百炼取「华北2（北京）」地域、人民币价格；DeepSeek 与 Kimi 为其官网人民币价目。

| 厂商 | 模型 | 输入价格 | 输出价格 | 上下文窗口 | 出处 |
|---|---|---|---|---|---|
| DeepSeek | deepseek-flash（DeepSeek-V4.1-Flash-1017） | 1 元 / 百万 tokens（缓存未命中，空闲时段）；高峰 2 元；缓存命中 0.02 元（空闲）/ 0.04 元（高峰） | 4 元 / 百万 tokens（空闲时段）；高峰 8 元 | 1M tokens（最大输出 384K） | 价格与窗口：https://api-docs.deepseek.com/zh-cn/quick_start/pricing |
| DeepSeek | deepseek-v4-pro（DeepSeek-V4-Pro-0813） | 4.5 元 / 百万 tokens（缓存未命中，空闲时段）；高峰 9 元；缓存命中 0.15 元（空闲）/ 0.30 元（高峰） | 13.5 元 / 百万 tokens（空闲时段）；高峰 27 元 | 1M tokens（最大输出 384K） | 价格与窗口：https://api-docs.deepseek.com/zh-cn/quick_start/pricing |
| 阿里云百炼（通义千问） | qwen4-max | 10 元 / 百万 tokens（单次请求 ≤1M 档） | 30 元 / 百万 tokens | 1M tokens（最大输出 131,072，思考模式 262,144） | 价格：https://help.aliyun.com/zh/model-studio/model-pricing ；窗口：https://help.aliyun.com/zh/model-studio/text-generation-model |
| 阿里云百炼（通义千问） | qwen3.7-plus | 2 元 / 百万 tokens（≤256K 档，限时 8 折）；256K–1M 档 6 元 | 8 元 / 百万 tokens（≤256K 档，限时 8 折）；256K–1M 档 24 元 | 1M tokens（最大输出 128K） | 价格：https://help.aliyun.com/zh/model-studio/model-pricing ；窗口：https://help.aliyun.com/zh/model-studio/text-generation-model |
| 阿里云百炼（通义千问） | qwen3.8-flash | 0.8 元 / 百万 tokens（≤1M 档） | 2.7 元 / 百万 tokens | 1M tokens（最大输出 128K） | 价格：https://help.aliyun.com/zh/model-studio/model-pricing ；窗口：https://help.aliyun.com/zh/model-studio/text-generation-model |
| 月之暗面（Kimi） | kimi-k3 / kimi-k3.1-pro | 20 元 / 百万 tokens（缓存未命中）；缓存命中 2 元；缓存写入 5min 档 20 元、1h 档 40 元 | 未查到（见下方说明） | 1,048,576 tokens（最大输出 max_completion_tokens 上限 1,048,576） | 输入与缓存价：https://platform.kimi.com/docs/guide/context-caching ；窗口：https://platform.kimi.com/docs/api/models-overview ；官方价目页：https://platform.kimi.com/docs/pricing/chat |

## 补充说明

- **DeepSeek 分时计价**：高峰时段为北京时间周一至周五（不含法定节假日）9:00–12:00、14:00–18:00，其余时段为空闲时段，空闲价为高峰价的一半。其英文站同一价目以美元列示（deepseek-flash 输入 $0.15/百万 tokens、输出 $0.6，空闲时段），两站数字按汇率约略对应，上表统一采用中文站人民币价。
- **阿里云百炼阶梯计价**：单价取决于单次请求的输入 token 总量，整单按所落档位结算；Batch 调用为实时价的 50%，上下文缓存命中按标准输入价的 10% 计费；表中为原价，控制台另有活动优惠。
- **Kimi 输出价格未查到的原因**：官方「模型推理价格说明」页（https://platform.kimi.com/docs/pricing/chat ）的 K3 / K2 价格表在页面源码中是空表（`<tbody>` 无数据行），正文与 `llms.txt`、`llms-full.txt`、模型参数页均未复述单价，静态抓取拿不到输出价；仅官方「上下文缓存」文档以 kimi-k3 为例给出了输入 20 元、缓存命中 2 元、缓存写入 20/40 元的完整输入侧价目。网上有第三方博客称输出为 100 元/百万 tokens，但非官方页面，未采信。
- **Kimi K2 系列**已公告 2026-10-31 起停止向新注册用户开放，并计划 2026 年 12 月底下线，故表中只列 K3 系列。

## 结论

- **最便宜**：阿里云百炼的 **qwen3.8-flash**，输入 0.8 元、输出 2.7 元（每百万 tokens），三项指标均为三家最低；DeepSeek 的 deepseek-flash 次之（空闲时段输入 1 元、输出 4 元，高峰时段翻倍至 2 元 / 8 元）。
- **最贵**：DeepSeek 的 deepseek-v4-pro 高峰时段输出达 27 元/百万 tokens，阿里 qwen4-max 输出 30 元/百万 tokens，二者同属高价档，qwen4-max 略高。
- **上下文窗口**：三家主力模型基本都到 **1M tokens** 量级；其中 Kimi K3 系列标注最精确、数值最大（1,048,576 tokens），DeepSeek 两个模型与千问 Max/Plus/Flash 均标称 1M，实际差异可忽略。
- **综合看**：追求低成本选 qwen3.8-flash 或 DeepSeek flash（后者可用空闲时段再省一半）；追求长上下文与推理能力，Kimi K3 与 qwen4-max、deepseek-v4-pro 都在同一档，需要按输出价与限时折扣进一步比价。
