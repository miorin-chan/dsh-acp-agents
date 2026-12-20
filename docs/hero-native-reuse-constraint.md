# 新会话 Hero 页无法直接复用原生界面的困境与权宜方案

- 状态：现状记录（面向 DSH `0.3.0-rc.4`）
- 日期：2026-12-20
- 范围：`plugins/dsh-acp-agents`，不修改 DSH 本体
- 相关：[产品设计](../DESIGN.md)、[ACP 单一机制与预设目录](proposals/acp-single-mechanism-presets.md)、
  [实现与验证](VERIFICATION.md)

## 结论先行：当前做法是无奈之举、权宜之计

本插件已经把对话主体完全迁入 DSH 原生会话（`main.conversation`），消息流、工具卡片、
右栏预览、搜索与归档都直接由宿主渲染，不再维护第二套聊天界面。
唯独「新 ACP 会话」准备页（[hero-page.tsx](../src/client/hero-page.tsx)）仍然以独立 `main` 面板的形式，
在插件内镜像复刻 DSH 原生空白页的几何、排版、列宽同步与输入栏布局，并配套静态与实机两层回归测试来追随宿主样式。

**需要明确说明：这套「插件内镜像原生 Hero + 回归测试防漂移」的做法绝非理想架构，而是受限于 DSH `0.3.0-rc.4` 公开扩展边界下的无奈之举与阶段性权宜之计。**
理想状态下，新建 ACP 会话应当直接复用 DSH 的原生 Hero 壳子（甚至与原生「新会话」合二为一），
而不是由插件再维护一份高度相似的布局代码与样式镜像。
本记录留存调研时的源码实证、已排除的复用路径、当前权宜方案的代价，以及未来撤除这套镜像实现的退场条件。

## 为什么现在无法直接复用原生 Hero（DSH `0.3.0-rc.4` 实证）

在 DSH `0.3.0-rc.4` 中，原生空白会话 Hero 由 `@deepseek-ai/dsh-client-ui-conversation` 内部的 `ConversationMainPanel`、
`ConversationHeader`、`ConversationContent`、`EmptyHero` 与 `InputBar` 协同拼装，
其槽位边界与「一条原生空白 `Session` + DSH 自有 Agent 循环」强耦合。
逐一核对三条可能的直接复用路径后，均存在插件侧无法绕过的硬障碍：

| 尝试路径 | DSH `0.3.0-rc.4` 源码现状 | 阻塞原因 |
| --- | --- | --- |
| **直接导入原生 Hero 组件** | `@deepseek-ai/dsh-client-ui-conversation/client` 仅导出 `UiConversation`、`ConversationController`、`ConversationNodeAssembler` 等服务与类型，不导出 `HeroShell`、`WorkspaceChip`、`ConversationHeader` 或 `InputBar`。 | 没有公开 UI 组件可供导入；同时项目规范禁止静态复制或打包 `@deepseek-ai/*/src/*` 私有源码。 |
| **调用 `conversation.content` 工厂槽位**（类似 `ReviewChat` / `SidebarChatTab`） | `conversation.content`（`scope: 'session-maybe'`）固定渲染 `HeroShell` + `heroWorkspaceRow` + `InputBar`，并将三者整体打包作为 `conversation.composer` 链的 `fallback`。 | ① 不挂真实 `SessionProvider` 时 `sessionId === undefined`，原生 `InputBar` 进入虚线禁用占位态（`inert = true`），且 `fallbackOnly: true` 会跳过 `conversation.composer` 链。<br>② 即使绑定原生空白会话，其内部挂载的全是全局单值槽（原生 `AgentPresetSeat`、`WorktreeToggle`、DeepSeek 模型与权限选择器）；一旦经 `conversation.composer` 链覆盖输入区，原生 `HeroShell` 与 `heroWorkspaceRow` 会随 `fallback` 一起被 `display: none` 隐藏。 |
| **借 `ctx.agentPresets.register` 共用唯一原生「新会话」页** | Host 端 `AgentPresetRegistry` 暴露 `register()`，可把条目放进原生 `AgentPresetSeat` 并在空白会话切换。 | ① 输入栏子槽 `conversation.input.model`、`conversation.input.permission`、`conversation.input.plan` 均为 **`kind: 'single'`**（非 `chain`），无法按会话切换为 ACP 广告的模型、推理档位、权限模式或预加载交互。<br>② 若在选中 ACP 预设后经 `conversation.composer` 链整体替换，同样会隐藏 `HeroShell` 和上方预设选择器，用户无法切回原生模式或更换工作区。<br>③ 右侧 `conversation.hero.options`（如 Forge「新建工作树」）与左侧 `+` 附件上传仍按原生 DSH Agent 语义运作，不作用于外部 ACP 子进程。 |

此外，原生空白页的背景装饰层 `conversation.hero.frame`（官方像素鲸）与品牌图标 `conversation.hero.brand.mark`（悬停摆
尾动画鲸鱼）均由 `conversation.content` 声明为私有子槽；`dsh-client-ui-renderer` 的 `boundRenderSlot` 会校验子槽归属，
其他 `main` 面板无法直接渲染这两个槽位。

## 权宜之计的代价与刻意保留的差距

在不能修改 DSH 本体的前提下，为了让「新 ACP 会话」切页时不与原生「新会话」产生明显割裂，插件只能采取折中方案：
在 [hero-page.tsx](../src/client/hero-page.tsx) 与 [session-styles.ts](../src/client/session-styles.ts) 中
逐项对齐原生 Hero 的结构、透明 40 px 拖拽顶栏、窄屏抽屉居中补偿、工作区与智能体左排布局以及底栏预加载芯片，
并在 [hero-width.ts](../src/client/hero-width.ts) 中镜像 `ConversationWidthControls` 的列宽轴公式（同步
`dsh.conversation.contentWidth`）。

镜像实现天生有随宿主演进而漂移的风险，因此本插件额外引入了两层回归护栏，把维护成本显性化为自动失败而非肉眼漏检：

- **上游源码契约测试**（[hero-style-parity.test.mts](../test/hero-style-parity.test.mts)，
  随 `npm test` 与 `npm run check` 自动运行）：直接解析钉住版本中的 `ConversationRoot.module.css`、
  `HeroShell.module.css`、`InputBar.module.css`、`AppFrame.module.css`、
  `ConversationWidthControls.tsx` 以及本机桌面版的 `AgentPresetSeat.module.css`，任何尺寸、间距、字号、
  主题 token 或宽度公式变化都会立即报错。
- **实机浏览器 A/B 盒模型对照**（[check-hero-parity.mts](../fixtures/check-hero-parity.mts)）：
  在一次性 DSH Web + 无头 Chrome 中对比原生「新会话」与「新 ACP 会话」在深浅主题、
  桌面与 390 px 窄屏及自定义列宽下的计算盒模型，要求关键位置与尺寸误差不超过 `1–2 px`。

即便如此，这套权宜方案仍然存在无法在插件侧优雅抹平的差距：没有 `conversation.hero.frame` 的像素鲸背景交互，
输入框仍为纯文本 `<textarea>`（不具备原生 Lexical `DraftEditor` 的 `/` 命令菜单、`@` 文件/会话引用芯片与附件拖拽），
且入口仍需以「新会话」与「新 ACP 会话」双按钮并存。

## 退场条件（何时废除这套镜像实现）

只要 DSH 本体在未来版本补齐以下任一最小扩展能力，
就应当**立即废弃并移除 `AcpHeroPage`、镜像 Hero 样式、`hero-width.ts` 以及对应的样式镜像回归测试**，
转而直接复用 DSH 原生 Hero：

1. **输入区细粒度按会话接管（首选，可与原生「新会话」合二为一）**：
   `ui-conversation` 将 `conversation.composer.bar` 或 `conversation.input.{model,permission}` 开放为按会话选举的
   `chain` 槽位（或新增仅替换输入卡、不隐藏 `HeroShell` 与 `heroWorkspaceRow` 的槽位），
   并允许 `AgentPreset` 或外部执行器接管空白会话的首轮提交与选项显隐。
2. **可复用的无会话 Hero 壳子工厂（次选）**：
   `ui-conversation` 公开不强制绑定原生空白 `Session` 的 `HeroShell` / 空白页外框工厂槽位，
   自动携带 `conversation.hero.frame`、`conversation.hero.brand.mark`、透明顶栏与列宽轴，
   允许插件仅提供配置档选择器与输入栏。
