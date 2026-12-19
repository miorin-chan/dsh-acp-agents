# 交互式 ACP 会话中的本地文件与原生预览

**待评审 · 2026-12-19**。本文记录调研和候选方案，尚未纳入[产品设计](../../DESIGN.md)，也不表示功能已经实现。
范围限于 `acp-sessions` 全局面板中的交互式对话。
单次 `ask_acp` 委派继续使用父 DSH 会话的展示路径。

用户在前端项目的 ACP 标签中点开 `./src/config.ts#L24`，随后切换到后端项目。
两个项目都有这个文件，后台还有第三个 DSH 会话。
用户应看到前端项目的第 24 行，后端标签不应收到迟到的预览，后台会话也不应被改动。
同一条消息里的图片、右键菜单和重试按钮都应遵守这条规则。

**建议让 ACP 对话记录确定工作目录和访问范围，复用 DSH 的渲染、文件系统和桌面能力。** 在 ACP 内优先提供有界只读预览。
完整原生文档预览需要用户明确切换到真实 DSH 会话，是否提供这个入口待定。

## 一、调研基线和证据

调研时挂载目录解析到本仓库，版本为 `@miorin/dsh-acp-agents` 0.2.2，提交 `e8cba6272c2a5b6b56877aebcb48eb2f16bf3b96`。
下文的项目相对链接指向当前源码，复现时以该提交为准。
DSH Desktop 运行时与安装包版本均为 [0.3.0-rc.4](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-rc.4)，
Electron 44.11.5，Node.js 24.22.3。
上游链接固定到该版本。源码中的私有符号用于解释行为，不作为插件运行时依赖。

通过 Cordis Inspect 核对了 Host 的 `fs`、`desktopFiles`、`workspaceFiles`，
以及 Client 的 `layout`、`uiWorkspace` 和插槽作用域。
运行时存在根作用域的 `contextMenu.button`，
`sidebar.right.pane.tab` 与 `sidebar.right.tab.document` 均为 Session 作用域。
检查了安装版源码，并运行了[两组纯字符串实验](#解析实验)。
没有通过文件服务打开样例文件、启动桌面应用、连接真实 agent 或验证页面点击。

| 已核实的现状 | 证据 | 对接入的影响 |
|---|---|---|
| ACP 主面板注册在全局 `main`。新建页从工作区选择器取路径，也接受预填和默认目录 | [面板注册](../../src/client/index.tsx#L342-L366)、[目录选择](../../src/client/session-page.tsx#L771-L800) | 切换标签时不能从后台 DSH Session 推断根目录 |
| 对话记录保存 `id`、`cwd` 和可选的 `acpSessionId`。创建时检查绝对路径和暂存进程匹配 | [持久化与请求格式](../../src/lib/session-schema.ts#L149-L198)、[创建记录](../../src/lib/session-manager.ts#L917-L957) | 已存的路径说明运行位置，缺少独立的文件读取授权来源 |
| 子进程、`session/load` 和 `session/new` 使用启动目录。当前 `session_info_update` 只处理标题 | [进程启动](../../src/lib/acp-session.ts#L448-L455)、[恢复与新建](../../src/lib/acp-session.ts#L615-L655)、[会话更新](../../src/lib/session-manager.ts#L2328-L2336) | 首版按对话创建时的目录解释相对路径 |
| ACP 正文与思考内容使用原生 Markdown，工具位置目前只显示图标和文字 | [正文与思考](../../src/client/session-transcript.tsx#L934-L984)、[工具位置](../../src/client/session-transcript.tsx#L1079-L1087) | 可在对话外层统一提供委托，工具行显式接入同一动作 |
| `textOf` 只提取文本。工具解析另存 `diff.path`、`locations[].path` 与整数行号 | [内容提取](../../src/lib/acp-core.ts#L249-L254)、[消息汇总](../../src/lib/session-manager.ts#L2192-L2239)、[工具解析](../../src/lib/acp-session.ts#L181-L242) | Markdown 图片和 ACP 结构化图片需要分别接入，旧记录无法恢复已丢弃的字节 |
| 原生 Chat 按 Session 提供文件、网址、图片和菜单委托。缺少 `openFile` 时本地文件链接显示为文字 | [Chat 委托][chat]、[渲染分支][render]、[公开导出][exports] | 单独复用 `MarkdownText` 无法获得这些操作 |
| `workspaceFiles` 的远程调用由真实 Session 定位根目录。文件读取可超出该目录，目录列举另有规则 | [工作区文件契约][workspace-files]、[读取范围与沙箱][sandbox] | Session 身份、路径基准、目录包含关系需分别核实 |
| `desktopFiles` 验证宿主路径和执行环境的映射，参数没有行号 | [桌面文件服务][desktop] | ACP 先完成目录和动作授权，系统打开不承诺跳行 |
| `/api/file` 接受绝对路径，不按目录或 MIME 限制，版本化响应可长期缓存 | [媒体路由][media] | 不把 agent 输出的任意路径拼成自动加载地址 |
| 全局面板激活时原生右栏的 `mounted` 变为 `undefined`。公开打开动作要求已挂载的会话布局 | [挂载条件][mounted]、[打开方法][open]、[挂载检查][require] | 单有有效文件地址仍不能在 ACP 旁边显示原生右栏 |

## 二、身份、目录与访问边界

### 由谁决定文件属于哪段对话

| 标识 | 负责的事 | 不可替代的边界 |
|---|---|---|
| ACP `conversation.id` | 在 Host 定位持久化对话，隔离菜单、预览、缓存和取消操作 | ID 本身不授予文件权限 |
| ACP `acpSessionId` | 外部 agent 通信、加载与恢复 | 可能缺失、重建或跨厂商重复，不用于文件授权 |
| DSH `WorkspaceId` | 候选目录来源，供 Host 查询工作区注册记录 | 不代表具体 Session，也不自动授予目录内全部内容的读取权 |
| DSH `SessionId` | 明确交接后的原生资源地址、文件读取和右栏布局 | 不从 ACP ID 强制转换，不按同名目录猜测，不借用后台选中项 |

建议把启动目录与用户同意的读取范围分开记录。新建或暂存时保留选择的 `WorkspaceId`，
由 Host 通过 [`workspaceRegistry.get`][registry] 核对注册目录、规范路径和实际启动目录。
暂存转正式对话时重新核对来源。对 Host 配置的默认目录记录配置来源。
预填目录只在原授权仍有效且范围不扩大时继承。
文件系统根目录也可注册为工作区，不能据此推断用户同意自动加载整台机器上的图片。

历史记录可尝试匹配已注册目录或可信默认目录。
缺少授权依据、目录消失、根符号链接改指、执行环境变化时，保留历史文字和复制原始引用，暂停文件读取并说明原因。
重新确认仅作用于对应对话。Agent 休眠不影响有效授权，删除对话则撤销授权并释放资源。
若以后支持中途更改 cwd，消息应记录产生时的目录版本，旧链接仍按旧上下文解析。
不能从终端输出中的 `cd` 猜测目录。

### 哪些动作允许自动发生

以下是建议默认值。范围外单文件授权和自动图片策略仍需评审。

| 动作 | 已核实的授权范围内 | 范围外或来源不明 |
|---|---|---|
| 展示引用、复制消息中的原始路径 | 允许，无需读取文件 | 允许，不探测存在性或披露真实路径 |
| 本地图片自动加载、悬停缩略图 | 仅在图片策略允许且通过类型与大小检查后加载 | 不读取，显示替代文字和原因 |
| 预览正文、复制图片、下载原件 | 按用户动作和对应权限读取 | 默认拒绝。若支持例外，先确认单个目标和具体动作 |
| 系统打开、查询关联应用、显示位置 | 明确手势后检查可用性，危险类型额外确认 | 不自动查询或执行。拒绝或单次确认后重验 |
| 枚举目录、批量探测文件 | 首版不提供 | 不提供 |

`sessionPermission` 处理外部 agent 发来的权限请求。
这里的策略约束 ACP 界面的读取、导出和桌面动作，无法把已启动的外部进程变成受限进程。
参见[现有运行边界](../../README.md#requirements)和 [ACP v1 的文件位置约定][acp-locations]。

## 三、候选接口和调用顺序

以下名称用于讨论接口职责，尚未注册新服务、路由或持久化字段。

```text
正文、思考、工具位置、Diff、图片
  → 客户端识别来源，捕获 conversationId、entryId、目标与导航位置
  → 原生 Markdown 委托 / 菜单 / 图片组件
  → ACP 已认证请求，携带具体动作和取消信号
  → Host 查对话及授权目录，解析并检查目标
  → ctx.fs 有界读取，或 desktopFiles 执行明确的桌面动作
  → 仅将结果交给发起请求且仍有效的视图
```

### 客户端与 Host 的分工

| 边界 | 输入及结果 | 约束 |
|---|---|---|
| 客户端文件引用 | `conversationId`、`entryId`、来源、目标、可选 `line`、`endLine`、`column` | 区分已解码路径、原始 URI 与结构化文件名。保留原消息，避免重复解码 |
| 元数据 | 引用与动作 → 文件类型、版本、大小、允许的动作和可展示路径 | Host 决定根目录。客户端不能指定授权根、文件系统后端或替代 Session |
| 文本预览 | 引用、目标行、读取窗口、可选版本 → 起始行、文本、版本、是否到末尾 | 限制单次字节数、行数、扫描量和耗时。遇到版本变化重新加载，不能拼接不同版本 |
| 图片与原件 | 引用与用途 → 经过检查的二进制数据或短期媒体地址 | 显示、复制与导出分别检查。禁止把授权凭据和临时地址写入对话 |
| 桌面操作 | 引用、`open` 或 `reveal`、可选应用 ID → 已受理或类型化错误 | 应用来自 Host 对该文件的查询结果，禁止传命令行。已受理不代表应用已加载文件 |
| 失败与取消 | 区分无授权、目标已失效、不支持、过大、设备不可用、取消 | 静默处理过期响应，其他错误给出本地化说明。重试保留原行号，重验权限 |

建议沿用 [ACP Host 注册和清理机制](../../src/host/index.ts#L43-L52)。
文件请求继承[现有请求校验方式](../../src/lib/session-routes.ts#L262-L309)。
DSH 的 [`connection.fetch` 精确路由][connection] 只允许 `owner` 主体，并绕过 Gateway 方法级资源判定。
插件要校验请求结构、大小、会话开关、记录与资源归属，不能把同源或已登录当作文件授权。
产生桌面副作用的动作使用显式 POST。
二进制响应按用途设置类型、`nosniff`、`private, no-store` 和必要的沙箱策略，不返回可执行的应用同源文档。

### Host 每次操作的检查顺序

1. 查找 `conversationId` 对应的记录，核实 `entryId` 与来源。
   结构化位置可从原记录取回，Markdown 目标作为不可信输入重新校验。
   客户端的行号、路径、文件类型和显示文字均不能扩大权限。
2. 结合目录来源和执行环境核实根目录。仅对原始 URI 解码一次，已解码路径和结构化文件名不再解码。
   先排除非法格式、网络路径、设备路径、控制字符和明显越界的目标，避免无谓探测。
3. 用同一个 [DSH 文件系统提供方][fs] 解析根目录与目标。
   `lstat` 检查末端链接，`resolve` 解析真实目标，`contains(root, target)` 检查规范包含关系。
   默认拒绝末端符号链接、通过中间目录逃逸的链接、特殊设备和管道。
   目录仅开放明确适用的动作。
4. `stat` 检查类型、大小和版本。用 `streamText`、`readBytes` 或 `readByteRange` 有界读取，传递取消信号。
   调用桌面服务前复核真实目标及宿主映射。
   执行环境与本机无法验证对应关系时不执行桌面操作。
5. 每次选择菜单、重试、保存或消费短期授权时重新核实目标。
   授权绑定对话、目录版本、文件、用途和有效期。目标变化时拒绝旧操作。
   路径检查和系统打开之间仍有文件被替换的风险，不能宣称原子隔离。
   高风险目标可仅提供复制或显示位置。

视图使用对话 ID、目录版本、规范文件身份和内容版本隔离缓存。
行号属于导航参数，重复打开同一文件时只更新位置。菜单在手势开始时捕获目标。
标签切换、删除、插件卸载或新请求取代旧请求时取消未完成工作，并用请求序号丢弃迟到的结果。
取消不会撤回操作系统已经受理的动作。

## 四、原生交互如何复用

### Markdown、文件 URI 与行内引用

每个 ACP 对话共享一组文件操作。公开的 [`MarkdownDelegateProvider`][delegate] 提供 `openFile`、
`getTriggerProps`、`fileImages` 和可用的 `openExternalLink`。
这些回调不会收到 `entryId`，因此在消息渲染处用闭包绑定对话和条目 ID。
正文及原生 [reasoning 工厂][reasoning] 继承所在消息的委托。
嵌套 Provider 会替换外层能力，应一次传齐所需回调。
保留流式渲染、代码块、主题、图标和无障碍行为。
工具位置与 Diff 路径使用同一点击和菜单动作，保留 `FileTypeIcon` 与 `PathLabel`，避免点击文件的同时展开或收起工具行。
行内代码只在 `fileMentions` 能从对话已知位置唯一识别时转为按钮，不扫描正文猜测文件，也不为每个词发起请求。

原生 [文件解析器][parser] 先识别普通路径，`file:` 会进入网址分支，
而 [链接渲染器][render] 只把 HTTP(S) 交给 `openExternalLink`。
因此只补 `openFile` 或网址回调都无法接管文件 URI。
候选方案是在展示前按 Markdown 语法定位链接目标、图片目标、引用定义和自动链接，按原始区间改写可确认的文件目标。
例如把 `file:///project/a%20b.ts#L24` 映射为 `</project/a%20b.ts#L24>`，让原生解析器完成一次解码。
这一步只转换展示语法，是否可访问仍由 Host 决定。

- 原始消息保留给复制、导出和协议恢复。
  保留标签、标题、alt 与引用关系，跳过代码块、转义示例和普通文本。
- 仅接受明确的本机绝对 `file:` URI，authority 为空或 `localhost`。
  按执行环境识别盘符，拒绝远程 authority、UNC、设备路径、查询、非法编码和编码后的路径分隔符。
- 在 URL 规范化前检查原始语法，分离导航片段后再转换文件名。
  `%23`、`%3F` 与 `%25` 可表示真实文件名字符。
  普通 Markdown 回调收到的是已解码路径，ACP 结构化路径保持字面值。
- 不允许的文件 URI 只能显示为不可激活的文本。
  流式分片、引用定义尚未闭合或无法可靠判断时也要阻止原始 `file:` 落入可点击锚点。
  若局部转换不能可靠覆盖，相关片段先按纯文本显示。
- HTTP(S) 维持安全的外部链接行为和修饰键操作。全局面板没有浏览器右栏时明确采用外部打开。
  远程图片有独立的直接加载分支，需另行评审同源 API、重定向和外部跟踪风险，不能靠 `fileImages` 拦截。

### 图片、灯箱和导出

原生 [图片渲染][images] 支持懒加载、悬停卡片、失败替代文字、灯箱和拖拽。
`fileImages.resolve` 是同步接口，不能在渲染时等待 Host 读取。
`pathImages` 可为已完成消息补充图片目标转换，但不能替代普通链接处理。
链接包裹图片时只保留一个主点击目标。

| 方案 | 保留的能力 | 必须验证的成本 |
|---|---|---|
| 专用同源媒体路由 | 同步返回地址，浏览器按需加载，适合原生懒加载 | Desktop 自定义协议与路径前缀、短期引用撤销、缓存、认证、失败反馈和菜单重读 |
| 经授权读取后生成 Blob URL | 不把真实路径暴露在长期媒体 URL 中，便于随视图释放 | 先异步取得字节，更新同步映射并触发重新渲染，控制并发和内存，避免灯箱或拖拽中途失效 |

建议先在 Desktop 和 Web 验证专用路由。若无法保证协议兼容或授权生命周期，优先采用 Blob 方案。
首版候选为 PNG、JPEG、WebP、GIF。检查真实格式、字节数、像素规模与并发，拒绝伪装文件。
SVG、HTML 不进入普通位图预览。加载失败保留替代文字。
菜单、灯箱、拖拽和保存结束后释放最后一份临时引用。
使用 [fileDrag][drag] 时不构造虚假的 Session 资源地址。

ACP 的 `image`、`resource_link`、`resource` 需要单独保留内容类型和顺序，参考 [ACP v1 工具内容][acp-content]。
直接返回的字节先验证编码和大小。文件资源进入相同授权流程，其他协议不解释为本机文件。
结构化图片持久化、容量上限和历史迁移需独立评审。

### 行号和预览

ACP `locations[].line` 与 DSH 导航均从 1 开始。
结构化行号只接受正整数并检查协议范围，缺失或非法时打开文件，不擅自加一。
原生 Markdown 只传首行。其他来源若提供结束行或列可保留，用于复制位置，不承诺原生选区或列定位。
复制路径不附带行号，复制位置可带 `:24`。
系统打开传真实文件路径，不拼接后缀或调用编辑器命令。

建议宽屏在 ACP 的 `main` 内显示一个只读预览区，窄屏用原生 `Modal` 或面板内全屏。
保留原对话滚动位置、草稿与键盘焦点。
普通文本和代码可复用 [ReadBlock][read-block] 或 `CodeBlock` 展示目标行附近的窗口。
目标行居中、突出显示或超出文件末尾的提示需要另验。
Markdown 有行号时优先展示源码，无行号时可渲染正文。
预览文档中的相对资源以该文档目录为基准，仍受原授权根限制。
图片进入原生灯箱，复杂格式先提供系统操作。
首版不复制文件树、DockKit、多标签、浮窗或 Office 渲染器。

### 原生右栏的可选交接

原生 `dsh-resource://file/session/<sessionId>/<path>` 同时标识授权 Session 和文件。
`absolute/<path>` 可以解析但没有授权，原生预览不认领。
参见[资源地址契约][address]。`rightbar` 是宿主占用的[单例插槽][layout]。
布局开关、自定义资源协议、浮动面板、`openContent` 都不能补足挂载条件。
`openResourceIn` 属于[内部 Tab 操作][open]。
不建议借用后台会话、创建影子会话、接管右栏或复制整套预览实现。

若保留「在 DSH 会话中预览」，由用户明确选择真实会话并确认页面切换。
先核对目标、授权和执行环境，保存 ACP 标签、草稿与阅读位置。通过 `uiWorkspace.openSession` 进入目标 Conversation，
等待 `sidebarRight.mounted` 命中预期 ID 且布局已就绪，再次核对身份。
若宿主模块表提供 `fileAddressFor`，用它构造规范绝对路径地址，
调用 `sidebarRight.openResource(address, { params: { line } })`。
若模块不可用、超时、授权变化或用户再次切换，则取消交接，不写入其他布局。
提供返回原 ACP 标签的入口。原生[导航契约][navigation]中只有声明 `sourceLines` 的渲染器会定位行号。
渲染后的 Markdown 和二进制预览不保证跳行。

### 上下文菜单

复用 [DSH 菜单系统][menus] 的 `useContextMenu`、`getTriggerProps`、`contextMenu.button`、
`ctx.contextMenus.register` 和通知机制。
鼠标右键、Shift+F10、ContextMenu 键与更多按钮共享目标。
注册随插件卸载清理，监听取消信号，不改变全局快捷键。

| 目标 | 复用方式 | 具体动作 |
|---|---|---|
| 文件与目录 | 原生 `file`、`directory` 要求 SessionId，独立面板扩展 `acp.file` 等目标 | 预览、复制路径或位置、系统打开、打开方式、显示位置。只展示适用的目录操作 |
| 网址 | 原生 `url` 也要求 SessionId，可用 `acp.url` | 外部打开、复制完整网址，不把网址交给文件服务 |
| 已授权图片 | 原生 `image` 可省略 SessionId，以已验证的原图来源接入 | 复用复制、下载和可用的另存为。若出现重复或不可用的显示位置项，改用专属目标调用 `fileActions` |

详见[菜单目标类型][menu-types]、[图片菜单实现][image-menu]和[文件动作接口][actions]。
`fileActions` 支持授权的 `read(signal)`，下载保留原字节，复制图片使用原生剪贴板行为。
按 `canSaveAs`、`desktopFiles.canOpen()`、`hostDesktop()` 与 `applications()` 的结果决定可用操作。
远程浏览器应说明实际执行设备。关联应用查询失败时仍可提供有效的显示位置动作。
菜单关闭后不使用旧目标推断新会话。

## 五、未决取舍与升级条件

| 待评审问题 | 当前倾向 | 决策依据或退出条件 |
|---|---|---|
| 普通点击默认行为 | 可安全预览时留在 ACP，其他格式给出明确的系统操作 | 对照原生点击习惯、窄屏空间和危险文件确认流程 |
| 是否支持目录外单文件例外 | 禁止自动读取，先保留复制，按临时产物场景评估单次授权 | 能否限定到对话、真实文件、动作和时效，并处理目标被替换 |
| 自动图片策略与上限 | 仅已确认范围内的合格位图，远程图片另行决策 | 验证格式、资源预算、同源直连和远程跟踪风险后确定阈值 |
| 图片交付与保存 | 比较受控路由与 Blob，结构化内容持久化单独评审 | Desktop、Web、拖拽、缓存、撤销与历史容量测试结果 |
| 文件 URI 转换 | 只转换语法明确的目标，无法判定时留作文字 | DSH 公开目标转换钩子或原生支持 `file:` 后移除对应适配 |
| 右栏交接是否值得提供 | 先验证单个轻量预览区，交接保留为可选项 | 用户能否接受页面切换，是否确有复杂文档预览需求 |
| 何时移除 ACP 专用实现 | 按能力逐项替换 | 宿主提供独立文件授权范围、非 Session 菜单来源或全局预览工厂时，先用下表验收等价行为 |

建议按三段独立评审。第一段覆盖目录授权、URI、工具位置、菜单与系统操作。
第二段覆盖图片、导出、文本窗口和导航。第三段只验证有明确目标的原生会话交接。
第一段未具备内部预览时，点击应提供可用动作，不能把「打开文件」描述为已定位到行。

升级时先核对 DSH 版本、公开导出、Client 模块表、Slot 作用域和 Host 契约，
再对照[插件构建外置规则](../../scripts/build.mts#L35-L44)更新类型与依赖声明。
文件组件只消费统一的预览、复制、保存、显示位置等操作。
避免依赖私有 `src/*`、CSS Modules 类名、全局点击拦截或 Electron 私有 IPC。
可选服务缺失时隐藏对应动作，保留正文和复制引用。
迁移完成后删除已被宿主覆盖的分支。

## 六、验收矩阵

下表是后续实现的验收条件，尚未执行。实际结果应另记入[验证记录](../VERIFICATION.md)。
授权被拒时，检查未读取文件内容、未启动桌面应用、未改变其他会话，且错误未泄露未授权的规范路径。
已获授权但内容校验失败时，检查读取未超预算、未显示或导出不合格内容，且已释放临时资源。

| 范围 | 正向场景 | 拒绝、降级或隔离场景 |
|---|---|---|
| 路径与 URI | 相对路径、绝对路径、中文、空格、括号、`localhost`、盘符、字面 `%20` 与 `#` | 非法转义、NUL、UNC、远程 authority、设备路径和含歧义查询不能回退为可激活链接 |
| Markdown | 内联、引用式定义、图片链接、已知行内文件，复制原始消息保持不变 | 代码围栏、转义示例、未完成或中断的流式内容不触发文件请求或裸 URI 跳转 |
| 工具与协议 | 多个位置、Diff、后续更新、结构化图片顺序正确 | 字面文件名不二次解码，未知资源协议不转成本地路径，工具折叠状态不被误触 |
| 行号 | 单行、范围、列、相同文件多次导航、超出首个窗口 | 零、负数、倒序、溢出和超过 EOF 有明确回退。桌面打开不污染路径 |
| 身份 | A、B、后台 C 均有同名文件，A 的请求只使用 A 的根 | 快速切换、菜单过期、迟到响应、重试不得改写 B 或 C |
| 生命周期 | 休眠、刷新、正常恢复、协议 ID 更换后可按有效授权访问历史 | 删除对话、插件停用、目录变更时取消请求、清理短期授权和 Blob，旧记录无依据时不自动读取 |
| 文件检查 | 根内普通文件、允许的子目录与显式用户操作 | `..` 越界、相似前缀、末端链接、中间链接逃逸、根改指、设备、管道和目标被替换均拒绝或重验 |
| 认证和资源预算 | owner 经已认证请求访问，文本分页和二进制读取受限 | 非 owner、缺失会话、伪造 cwd、超大响应、超长行、过期引用和请求取消均安全结束 |
| 图片 | 位图、悬停、灯箱、拖拽、下载原件、复制图片，切换后释放 | 目录外自动加载、伪装格式、损坏图片、SVG、同源 API 与外部跟踪按评审后的策略处理 |
| 桌面与 Web | 默认应用、指定应用、Finder 或 Explorer、下载、可用时另存为 | 无桌面、远程设备、用户取消、应用查询失败和高风险文件都有准确反馈 |
| 原生交接 | 明确选中真实会话，挂载成功后打开预期地址，返回 ACP 保留草稿与滚动位置 | 无 Session、挂载超时、二次切换、无渲染器时不借用后台布局 |
| 界面与升级 | 原生对照深浅主题、窄屏、字号、八种语言、键盘与焦点恢复 | 缺少可选服务、动态卸载或升级后仍能阅读和复制，不重复注册菜单 |

## 解析实验

### 安装版 `parseFileLink`，17 组

使用桌面版 Electron 的 Node 模式在内存中移除[原生解析器][parser]的 TypeScript 类型后调用 `parseFileLink(value)`。
下表只记录该函数的输出。「无」表示 `undefined`，不能据此判断最终是否生成锚点、文件是否存在或能否访问。

| 输入 | 返回的 `path` | `line` |
|---|---|---|
| `./src/a.ts#L24-L30` | `./src/a.ts` | 24 |
| `./src/a.ts:24:5` | `./src/a.ts` | 24 |
| `src/a.ts:24-30` | `src/a.ts` | 24 |
| `src/a.ts:0` | `src/a.ts` | 无 |
| `src/a.ts#L30-L24` | `src/a.ts` | 无 |
| `a.ts:24` | 无 | 无 |
| `/tmp/a%20b%23c%2520.ts#L12` | `/tmp/a b#c%20.ts` | 12 |
| `file:///tmp/a%20b.ts#L24` | 无 | 无 |
| `FILE://localhost/tmp/test.png` | 无 | 无 |
| `file://remote/path` | 无 | 无 |
| `https://example.org/a.ts` | 无 | 无 |
| `C:/src/a.ts:8` | `C:/src/a.ts` | 8 |
| `//server/share/x` | `//server/share/x` | 无 |
| `./bad%GG` | 无 | 无 |
| `../p?q=1` | 无 | 无 |
| `./bad%00x` | 无 | 无 |
| `./a%2Fb` | `./a/b` | 无 |

### Node.js `fileURLToPath`，11 组

同一运行时分别调用 `fileURLToPath(value, { windows: false })` 和 `{ windows: true }` 选择平台语义，
未在 Windows 真机启动应用。
「路径错误」指 `ERR_INVALID_FILE_URL_PATH`，「主机错误」指 `ERR_INVALID_FILE_URL_HOST`。
`␀` 代表实际 NUL 字符。

| 输入 | POSIX 语义 | Windows 语义 |
|---|---|---|
| `file:///tmp/a%20b.ts#L24` | `/tmp/a b.ts` | 路径错误 |
| `file://localhost/tmp/a%23b.ts` | `/tmp/a#b.ts` | 路径错误 |
| `file:///tmp/a%2520b.ts` | `/tmp/a%20b.ts` | 路径错误 |
| `file://server/share/a.ts` | 主机错误 | `\\server\share\a.ts` |
| `file:relative.txt` | `/relative.txt` | 路径错误 |
| `file:////server/a` | `//server/a` | 路径错误 |
| `file:///x%2Fy` | 路径错误 | 路径错误 |
| `file:///C:/src/a.ts#L2` | `/C:/src/a.ts` | `C:\src\a.ts` |
| `file:///tmp/a?foo=1` | `/tmp/a` | 路径错误 |
| `file:///tmp/%2e%2e/bar` | `/bar` | 路径错误 |
| `file:///tmp/a%00b` | `/tmp/a␀b` | 路径错误 |

[chat]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-chat/src/client/chat/ChatView.tsx#L290-L301
[render]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-primitives/src/client/markdown/render.tsx#L592-L664
[exports]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-primitives/src/client/index.ts#L122-L147
[workspace-files]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/api/workspace-files/README.md#L28-L57
[sandbox]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/fs/fs-sandbox/README.md#L30-L34
[desktop]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/api/workspace-files/src/desktop-files.ts#L76-L139
[media]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/api/session-controller/src/media-references.ts#L17-L54
[mounted]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-sidebar-right/src/client/index.ts#L167-L182
[open]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-sidebar-right/src/client/service.ts#L406-L440
[require]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-sidebar-right/src/client/service.ts#L907-L918
[registry]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/workspace/workspace/src/index.ts#L380-L386
[acp-locations]: https://agentclientprotocol.com/protocol/v1/tool-calls#following-the-agent
[connection]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/connection/src/rpc-host.ts#L143-L166
[fs]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/fs/fs/src/index.ts#L152-L264
[delegate]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-primitives/src/client/markdown/MarkdownDelegate.tsx#L34-L102
[reasoning]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-chat/src/client/chat/ReasoningContent.tsx#L9-L17
[parser]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-primitives/src/client/markdown/file-link.ts#L23-L45
[images]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-primitives/src/client/markdown/render.tsx#L686-L733
[drag]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-file-drag/README.md#L25-L31
[acp-content]: https://agentclientprotocol.com/protocol/v1/tool-calls#content
[read-block]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-primitives/src/client/ReadBlock.tsx#L23-L57
[address]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/util/workspace-path/README.md#L25-L29
[layout]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-layout/src/client/index.ts#L80-L91
[navigation]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-sidebar-documentpreview/README.md#L133-L138
[menus]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-context-menu/README.md#L26-L46
[menu-types]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-context-menu/src/client/types.ts#L28-L42
[image-menu]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-file-actions/src/client/context-menus.tsx#L83-L106
[actions]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/client/ui-file-actions/src/types.ts#L1-L45
