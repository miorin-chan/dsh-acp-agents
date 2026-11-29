把一个独立任务交给外部 ACP agent。
选择已配置的 profile；当目标 agent 暴露 ACP 会话配置项时，还可以选择模型或推理档位。

默认情况下，调用在子 agent 启动后立即返回，答案稍后以完成通知到达。
需要同一次调用拿到最终文本时传 `wait: true`。
在交互式界面中，每个已配置的 profile 还会注册一条 `/acp-<profile> <任务>` 斜杠命令，
按该 profile 默认配置直接发起后台委派，不产生模型消息。

用 `title` 简述任务。打开根会话顶部的多智能体菜单，展开对应的 ACP 卡片可查看模型、当前工具、调用次数和耗时。
子 agent 只运行一次，有自己的工具和上下文。
权限请求由 profile 固定的 `reject` 或 `allow` 策略回答，不是沙箱。

需要 DSH 0.2.2-rc.5 与已登录的厂商 CLI。
在 bundle 行中配置 profile 与 `maxDepth` 上限。
