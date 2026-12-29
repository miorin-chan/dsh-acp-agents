# 宣传片《隔壁的琴声》

一支 141 秒的短片。
前 87 秒讲一个冬天的故事：「我」在琴房练吉他，总在同一个地方弹错；隔壁有人用钢琴跟上来，隔着墙把那几个音弹对。
点下「嗯，交给我」之后，画面变成真实的 DSH：Codex 做完前半段，由 DSH 接手做完后半段。
随后逐项对照：隔壁的人，就是另一个进程里的 agent。

场景和氛围向《白色相簿2》的经典段落致敬：隔墙合奏、选曲、门口的暗号、楼下的电话、祭典之后、机场、天台。
没有使用原作的人物、画面、音乐和歌词；台词为本片所写，其中「你怎么会这么熟练啊？」
和「……明明是我先来的。」化用原作名句。
人物形象设计来自 **ZipZipPipe**，见「角色形象」；门牌和谱子封面上的图标来自 DeepSeek Harness 官方仓库，见「图标来源」。
本目录不随 npm 发布（`package.json` 的 `files` 不包含 `assets/`）；成片是生成物，不入库，按「重新生成」渲染。

| 文件 | 内容 |
| --- | --- |
| `dsh-acp-agents-promo.mp4` | 成片（生成物，不入库）：1920×1080，24fps，141 s，H.264 / yuv420p + AAC 48 kHz 立体声 |
| `poster.png` | 封面帧（t = 5 s，片名），不透露这是宣传片 |
| `promo.html` | 动画源文件：画面是时间 `t` 的纯函数，负责镜头、飘雪、光尘和字幕；`<script id="timeline">` 是画面与声音共用的 cue sheet |
| `scenes/` | 每场一到两张插画；**不在 MIT 许可内，不可商用** |
| `takeover/` | 接管段的实拍画面，以及拍摄脚本 `capture.mts` 和代演 Codex 的 `agent.mjs` |
| `characters/` | 角色设计的来源、授权原文和参考原图 |
| `soundtrack.mts` | 读同一份 cue sheet，合成配乐与音效 |
| `render-video.sh`、`render-html.sh` | 逐帧截图、合成音轨并编码，取自 `dsh-next-actions` 的同名脚本；`render-video.sh` 多了两步：把 `scenes/` 和 `takeover/` 接到逐帧页面旁边，补渲缺帧 |

## 创作提示词

下面是交给 agent 的提示词，经润色和脱敏，并按后来的反馈更新过：

> **为一款「在宿主应用里调用其他 Agent」的插件制作宣传片。**
>
> 核心立意：在自己的主场里，也能请别家的 Agent 一起做事。
>
> 情感基调取自《白色相簿2》一类的冬日恋爱故事：雪、错过、迟来的告白、说不出口的话。
> 可以向其中的经典场景致敬，角色、台词、画面和音乐要自己创作。
>
> 请尽情发挥。观众第一眼不该看出这是插件宣传片，而应先陷进一段感情，到最后才发现讲的是什么。
>
> 影片的全部素材与制作脚本放进插件仓库，沿用同系列插件已有的宣传片工作流。

第一版按这段提示词完成后，又根据反馈调整了六次方向：

1. 台词有 AI 味，引导也刻意。去掉争抢的情节，只留两个人。
2. 每句话都想博人眼球，观众不知道该看哪里。
   删掉全部旁白，只留两个人闲聊，双关保留。
3. 在家门上挂 DeepSeek Harness 的门牌，使用官方图标。
4. 访客换成 ZipZipPipe 设计的 GPT 龙娘和 Claude 大小姐，片尾再加上 Gemini 猫娘。
5. 当时的故事是帮忙修门锁，台词太实在，几何色块的背景也粗糙。
   故事换成《白色相簿2》式的场景，话只说一半，对照段再揭晓另一半；每场改用完整的插画。
6. 接管那一段是手画的示意界面，不够写实，也看不出发生了什么。
   换成在真实 DSH 里拍下的画面，只加三句说明。

## 台词与功能

双关藏在闲聊里，不另外点明。改台词时先保证它像一句普通的话。

| 台词 | 对应的插件行为 |
| --- | --- |
| 你先弹着，我一会儿过来。 | `ask_acp` 单次委派立即返回，答案稍后以通知送回 |
| 想快点听到，还是让我多想一会儿？ | 选择智能体、模型和推理等级 |
| 可以进去吗？／就这一次 | 外部 agent 请求权限，由用户放行一次或拒绝 |
| 不用过来，就在这儿说吧。 | 不用切回终端，在 DSH 里就能多轮对话 |
| 你不说话，我就睡了。接着来吧，就从你老弹错的地方。 | 进程空闲后休眠，发送时恢复会话，上下文还在 |
| 后面那段，你自己弹吧。谱子一直在你那儿。／嗯，交给我 | 「由 DSH 接管」：ACP 进程停止，DSH 凭完整历史继续 |
| 这首歌，我也会唱。算我一个！……明明是我先来的。 | 可以同时配置多个 ACP agent |

## 分镜

| 时间 | 画面 |
| --- | --- |
| 0–9 s | 雪中的音乐楼，楼上相邻的两扇窗亮着；片名 |
| 9–24 s | 「我」的琴房，隔墙传来钢琴；切到隔壁，看见弹琴的她（GPT 龙娘） |
| 24–33 s | 夜里，她在琴边翻谱子 |
| 33–42 s | 她在走廊敲门，门上挂着 DSH 图标的小木牌；点「就这一次」，门打开 |
| 42–57 s | 手机亮起，来电「ClosedAI」，头一次暗示她是谁；从窗口往下看，她站在路灯下 |
| 57–69 s | 祭典之后，她趴在琴盖上睡着，被叫醒 |
| 69–81 s | 清晨的机场，窗外大雪 |
| 81–87 s | 她留下的谱子，封面是图标和「DeepSeek Harness」；点「嗯，交给我」 |
| 87–99 s | 真实的 DSH 界面：点「由 DSH 接管」并确认，Codex 退出，DSH 接着读文件、改代码、跑测试 |
| 99–117 s | 六组对照，左边是刚才的画面和台词，右边是对应的界面与功能 |
| 117–126 s | 片尾：图标、名称、「隔壁的 Agent，也能和你合奏。」、安装命令、署名 |
| 126–141 s | 天台：Claude 大小姐和 Gemini 猫娘在唱歌，GPT 龙娘在楼梯口不服气 |

对照段的界面是按插件文案重画的示意：运行详情、审批和进程状态的文字取自 `locale/zh.json`，
权限按钮的文字实际由外部 agent 提供，`ask_acp` 默认关闭，需在插件设置里开启。
改动插件行为或文案后，先核对这一段和上面的台词表。

## 接管段的实拍

87–99 s 的窗口画面是真实的 DSH Web 0.4.0-rc.1 和本插件，由 `takeover/capture.mts` 在一次性环境里点完整个接管流程后截下。
界面、接管过程和 DSH 的工具调用都真实发生过；示例项目、测试命令和两边的回复是脚本写好的：
Codex 由 `takeover/agent.mjs` 代演，DSH 的模型由本地服务代答，不连接任何账号。
推近、光标、蓝色描边、逐字输入和下方三句说明由 `promo.html` 加上，等待时间也压缩过。

重拍需要工作区里的 `tools/dsh-web-dev.mts` 和 `tools/dsh-web-drive/`，并在沙箱外运行：

```sh
node takeover/capture.mts /tmp/takeover-png     # PNG 留在该目录，WebP 写回 takeover/
```

脚本会打印按钮位置；界面布局变了，就更新 `promo.html` 里的 `SPOT`。

## 角色形象

GPT 龙娘、Claude 大小姐和 Gemini 猫娘的设计来自 ZipZipPipe（[B 站](https://space.bilibili.com/4168597)、
[Pixiv《AI娘化》](https://www.pixiv.net/artworks/148186519)）。
作者允许取用，条件是标注作者、不可商用；片尾已写明。
授权原文、发布时间和参考原图见 [`characters/SOURCES.md`](characters/SOURCES.md)。

片中的插画由 Codex 的图像生成功能按参考原图重画。
相对原设计的改动：加了一条红围巾，衣着改得更适合冬天，衣饰上的公司徽标和星形饰物换成花饰，大小姐不带书。

`scenes/` 里的插画，以及含有这些形象的成片和截图，不在插件的 MIT 许可范围内，使用时需标注作者，且不可商用。
改作他用前，先核对作者的最新说明。

## 图标来源

门牌和谱子封面上的图标是 DeepSeek Harness 官方仓库的
[`apps/web/public/favicon.svg`](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/apps/web/public/favicon.svg)
（MIT），原样内嵌在 `promo.html`，不改形、不改色；门打开后，门牌上的图标随门板的透视变窄。官方
的[品牌素材使用规范](https://github.com/deepseek-ai/deepseek-harness/blob/a27af8b2726eccfcbdbffc1c79b5100248bb81bc/BRAND_GUIDELINES.zh.md)要
求宣传中使用官方素材时，不得让人误以为有官方背书：图标只用来表示宿主应用，片尾写明「社区插件，非 DeepSeek 官方出品」。

## Cue sheet

所有时间都是成片绝对时间（秒），80 BPM 下一小节 3 s，场景起点落在小节线上。

- `duration` 决定帧数和音轨长度；`scenes` 是各场景的 `[开始, 结束]`。
- `lines` 是字幕：`[开始, 结束, 说话人, 文字]`；彩蛋的三句另有 `名牌变化时刻, 新名牌`。
- `nextDoor` 是从「我」的琴房切到隔壁，`knocks` 是敲门，`choice*` 是选项出现，`choose*` 是点击，`enter` 是门打开。
- `ring` 是手机震动，`window` 是从手机切到窗外，`wake` 是她醒来。
- `takeover` 与 `confirm` 是点「由 DSH 接管」和确认，`typing`、`send`、`finish` 是输入、
  发送和 DSH 做完；`notes` 是下方的说明。
  `icon` 是片尾图标落下。
- `sulk` 是天台上切到 GPT 龙娘，`out` 是全片淡出。

## 预览与重新生成

浏览器直接打开 `promo.html` 即循环播放（无声），`scenes/` 和 `takeover/` 需在同一目录：
空格暂停，←/→ 跳 1 s；URL 加 `?t=12` 显示该时刻的静帧。
渲染需要 macOS 上的 Google Chrome、ffmpeg 和 Node.js：

```sh
cd assets/promo
JOBS=14 ./render-video.sh video promo.html dsh-acp-agents-promo.mp4 24     # 全部重渲染，约 20 分钟
./render-video.sh soundtrack promo.html dsh-acp-agents-promo.mp4          # 只换音轨，几秒钟
./render-video.sh stills promo.html /tmp/promo-stills 5                   # 封面帧
node soundtrack.mts promo.html /tmp/soundtrack.wav                         # 只试听音轨
```

`stills` 的时间不要补前导零，页面会把它当作八进制数。
Chrome 无法在嵌套的 seatbelt 沙箱里创建 socket 目录，渲染需在该沙箱外运行。

## 声音

声音里也有这段故事。吉他先是独自练习，每次都在同一处抢拍、弹错；钢琴隔着墙闷闷地响起，把那几个音弹对。
镜头切到隔壁，两边的远近随之对调。
她离开以后只剩吉他，这一次弹对了。DSH 接手后，吉他轻轻接着弹后半段。
对照段开始，同一段旋律换成 lo-fi 鼓组与电钢琴，落在 D 大九和弦；天台上是两个声部的哼唱。
合成原语与母带沿用 `dsh-next-actions` 的 `soundtrack.mts`，本片新增吉他、钢琴、弦乐、
人声和风声；同一输入输出按字节一致。
