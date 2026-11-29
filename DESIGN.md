# 产品设计

本文定义预期体验与验收标准。实现说明和已执行的验证从[项目文档索引](docs/README.md)查阅。

## 要解决的问题

DSH 已有官方 ACP 子代理后端，但它一次只能启动一个固定命令，使用该 agent 的默认模型，
且标准委派工具不能把模型或 effort 传给 ACP provider。
用户需要同时接入多个厂商的 agent，并在每次委派时选择模型与推理档位，而不是为每个组合维护一套工具。
官方后端在进程收尾和递归上限上更完整，本插件按同样形状实现这两点，并保留后台委派。

## 目标体验与边界

一个 `ask_acp` 工具覆盖所有配置的厂商。调用方选择 `profile`，并可选择 `model` 与 `effort`；
插件启动对应 profile 的子进程，建 ACP 会话，应用模型与 effort，执行一次任务。
默认调用立即返回子 agent 名字，答案在子 agent 结束时以完成通知回到父会话；
传 `wait: true` 时工具保持打开，直接返回最终文本。
配置集中在插件行的一张 profile 表里，停用插件后工具与 provider 一起消失。

边界：

- 一次性委派，不支持追问、续接或同一子 agent 的多次任务。
- 三家适配器的权限模式交给各自的会话配置项：Claude 与 Antigravity 默认 `auto`，Codex 默认 `agent`（保留沙箱）。
- 默认后台委派：工具返回 `started` 与子 agent 名字，答案晚到；`wait: true` 才同步返回。
- 递归由 `maxDepth` 限制，按调用方真实的委派深度判断，`0` 完全禁止。
- 只返回最终 assistant 文本；工具调用、计划、思考、usage 留在子 agent 会话内。
- 权限只有 `allow` 与 `reject` 两种固定策略，没有人工审批；两者都不是沙箱。
- 模型与 effort 只在 agent 广告 ACP 配置项时可选；不进入 DSH 全局模型选择器。
- 不改变 DSH 本体，不引入 LLM 路由，不把 ACP agent 伪装成模型。

## 成功标准

| 场景 | 可观察结果 |
| --- | --- |
| 配置两个厂商并各委派一次 | 工具返回各自最终文本，provider 名分别为 `acp:<profile>` |
| 运行时选模型 | `session/new` 后按 `category: model` 找到选项，`set_config_option` 成功，prompt 使用新模型 |
| 运行时选 effort | 按 `category: thought_level` 或显式 id 找到选项并设置；没有该选项时在 prompt 前失败并说明 |
| 同时选择模型与 effort | 两项优先于 profile 的同名 `sessionOptions`；发送 prompt 前以 agent 最新配置核对，任何一项失效都报告失败 |
| 工具调用前后都有助手文本，且没有 `messageId` | 父会话收到工具调用后的最后一条非空助手文本，先前的进度文字不占其长度额度 |
| 请求不存在的模型 | 返回该 agent 实际提供的值列表，不静默使用默认模型 |
| 子 agent 要求权限 | 按 `reject`/`allow` 固定策略回答。取消时，在宽限内给在途请求回 `cancelled`，再关闭 stdin |
| 后台委派 | 立即返回 `started` 与子 agent 名字，答案随后以完成通知到达，不阻塞当前轮 |
| 同步委派 | `wait: true` 时工具等待子进程清理完成，然后直接返回最终文本，不发完成通知 |
| 同步委派已取得答案，仍在等待进程退出 | 收尾期间先超时则报告时限，先由调用方取消则抛 `AbortError`。两种错误都附上已收到的答案 |
| 直接调用已注册的 provider | 握手和 prompt 共用同一份 `timeoutMs` 预算，优先取 profile 值，缺省时取插件默认值 |
| 后台 prompt 超时 | 父会话收到 `aborted` 通知，含超时原因、实际时限和已产生的文本 |
| 递归上限 | 深度达 `maxDepth` 的调用方看不到该工具，直接调用也被拒绝 |
| 取消长任务 | 先发 `session/cancel`，关闭 stdin 等子进程自行退出，超过 EOF 宽限再逐级终止；结果为 `aborted`，不留进程 |
| 子进程忽略 stdin 关闭 | EOF 宽限后升级终止，`waitForExit` 等到进程范围静默 |
| 未登录或命令不存在 | 返回可操作的失败信息，父会话仍可继续使用其他工具 |
| 停用插件 | `ask_acp` 与所有 provider 移除；DSH 原有工具不受影响 |

## 不在范围内

- 人工审批 ACP 权限请求。
- 多轮续接或把子 agent 的工具过程投影到父会话。
- 在 DSH 模型选择器中展示 ACP 模型。
- 为子进程提供操作系统沙箱。
- 统计子 agent 的 token 或费用。
