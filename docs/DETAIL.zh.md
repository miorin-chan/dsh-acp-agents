把独立任务委派给外部 ACP agent，或在原生界面中开启多轮交互式 ACP 会话。
选择已配置的 profile；当目标 agent 暴露 ACP 会话配置项时，还可以选择模型、推理档位与运行模式。

单次委派通过 `ask_acp` 或 `/acp-<profile> <任务>` 斜杠命令发起，
默认后台运行并在完成通知中返回最终文本（也可传 `wait: true` 同步等待），并在根会话多智能体菜单展示活动卡片。

点击左上角 **ACP** 新建对话，在工作区侧栏找回历史，在中控台管理进程与审批。
交接预览随对话更新。可由 DSH 接管原对话，或复制、按轮分支到独立的原生会话。

[查看中文使用指南](https://github.com/miorin-chan/dsh-acp-agents/blob/main/README.zh.md)
