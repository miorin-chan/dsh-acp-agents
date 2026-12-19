把独立任务委派给外部 ACP agent，或在原生界面中开启多轮交互式 ACP 会话。
选择已配置的 profile；当目标 agent 暴露 ACP 会话配置项时，还可以选择模型、推理档位与运行模式。

单次委派通过 `ask_acp` 或 `/acp-<profile> <任务>` 斜杠命令发起，
默认后台运行并在完成通知中返回最终文本（也可传 `wait: true` 同步等待），并在根会话多智能体菜单展示活动卡片。

点击左上角 **ACP** 进入全局面板，从标签栏的 **＋** 新建对话，或从中控台和历史菜单打开已有会话。
全屏面板原生呈现代码 diff、终端输出与工具细节，
支持 `session/load` 重启续接上下文与按请求人工审批权限（默认 `sessionPermission: ask`）。
同时支持按 profile 的常驻保活与分离收尾策略、
自主唤醒轮次（`kind: 'wake'`）以及面向伴侣插件的可选 Host/Client 服务接缝（`acpSessions` / `acpActiveSession`）。

需要 DSH 0.2.3-alpha.4 与已登录的厂商 CLI。
在 bundle 行中配置 profile、`sessionPermission`、`sessions` 与 `maxDepth` 上限。

[查看中文使用指南](https://github.com/miorin-chan/dsh-acp-agents/blob/main/README.zh.md)
