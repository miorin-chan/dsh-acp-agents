把一个独立任务交给外部 ACP agent。
选择已配置的 profile；当目标 agent 暴露 ACP 会话配置项时，还可以选择模型或推理档位。

子 agent 只运行一次并返回最终文本。它有自己的工具与上下文；本插件不展示它的工具调用，也不统计它的费用。
权限请求由 profile 固定的 `reject` 或 `allow` 策略回答，不是沙箱。

需要 DSH 0.2.2-rc.5 与已登录的厂商 CLI。
在 bundle 行中配置 profile。
