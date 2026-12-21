把独立任务委派给外部 ACP agent，或在 DSH 原生会话中直接进行多轮交互式 ACP 对话。
选择已配置的 profile；当目标 agent 暴露 ACP 会话配置项时，还可以选择模型、推理档位与运行模式。

单次委派通过 `ask_acp` 或 `/acp-<profile> <任务>` 斜杠命令发起，
默认后台运行并在完成通知中返回最终文本（也可传 `wait: true` 同步等待），并在根会话多智能体菜单展示活动卡片。

点击 **新 ACP 会话** 开始对话，首条消息即创建 DSH 原生会话（`session-<uuid>`）并流式复用原生聊天界面。
在中控台管理活跃进程与审批；需要时从会话顶栏菜单选择「由 DSH 接管」，确认后原位零拷贝交回 DSH。

[查看中文使用指南](https://github.com/miorin-chan/dsh-acp-agents/blob/main/README.zh.md)
