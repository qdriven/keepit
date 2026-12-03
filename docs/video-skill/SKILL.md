---
name: video-as-code
description: >
  Video-as-Code 流水线工作流：用纯 HTML + JSON 脚本 + 零依赖 Node 渲染器，把产品讲解片（HTML 幻灯片 + 虚拟时钟动画演示）和电影感宣传片（3D 运镜舞台 + 程序化音效）从零生成到 1080p MP4。
  覆盖：舞台 HTML 契约、口播脚本 Spec、多音字纠音、TTS 多引擎（edge/minimax/openai/say/off）、
  Headless Chrome CDP 确定性逐帧捕获、ffmpeg 合成、生成前预检。
  当用户要求：制作/重制/更新产品介绍视频、宣传片、演示视频、讲解片；把页面/产品变成视频；
  提到 video-as-code、口播脚本、旁白渲染、逐帧渲染、虚拟时钟；或要修改 docs/intro-deck、docs/promo-film 的口播/画面并重新出片时使用。
---

# Video-as-Code：产品视频生成工作流

把「一个视频」拆成三个纯文本资产 + 一条确定性流水线：

| 资产 | 是什么 | 在哪 |
|---|---|---|
| **舞台** `index.html` | 1920×1080 画面 + 纯函数动画（虚拟时钟驱动，浏览器打开即可交互预览） | `docs/<pipeline>/index.html` |
| **脚本** `*.json` | 口播词（spoken）+ 烧录字幕（sub）+ TTS 配置 + 多音字纠音表 | `docs/<pipeline>/voiceover.json` 或 `promo-script.json` |
| **渲染器** `render-*.mjs` | 零 npm 依赖：预检 → TTS → Headless Chrome CDP 逐帧捕获 → ffmpeg 合成 | `docs/<pipeline>/render-*.mjs` |

两套参考实现（先读再改，不要凭空写）：

| 形态 | 目录 | 适用 |
|---|---|---|
| **讲解片** intro-deck（8 页幻灯 + 动画实操演示，~2-3 分钟） | `docs/intro-deck/` | 讲清原理、架构、功能细节 |
| **宣传片** promo-film（6 幕连续运镜 + 音效卡点，~80 秒） | `docs/promo-film/` | 发布传播、抓眼球 |

新做一条片 = **复制一个参考目录 → 改 `index.html` + 脚本 JSON → 跑 check → 跑渲染**。渲染器通用，不需要动代码（除非换输出文件名，改 `DEFAULT_OUT_MP4`）。

## 前置条件

- Node ≥ 18（用内置 fetch / WebSocket，**零 npm 依赖**）
- ffmpeg + ffprobe（`brew install ffmpeg`）
- Chrome 或 Edge（`/Applications`）
- TTS 引擎任选其一：`edge-tts`（免费自然，装在 `.run/tts-venv`：`python3 -m venv .run/tts-venv && .run/tts-venv/bin/pip install edge-tts`）、MiniMax（`MINIMAX_API_KEY`）、OpenAI 兼容接口（`OPENAI_API_KEY`）、macOS `say`（兜底）、`off`（静音按字数估算时长）
- 构建产物一律进 `build/`，**不入库**（仓库 `.gitignore` 已含 `docs/**/build/`）

## 素材从哪里来（没有拍摄，全部提取自真实产品）

这套流水线**没有外拍、没有录屏、没有外部素材库**。所有原始素材来自五类真实来源：

| 素材类型 | 来源 | 采集方法 |
|---|---|---|
| **产品 UI**（弹窗 / 终端 / 卡片） | 真实产品代码：`extension/popup.html` + `popup.css` | **Lift UI**：把真实 DOM 结构与 CSS token（颜色、圆角、字体、间距）原样复制进舞台，绝不凭印象重画 |
| **命令与终端输出** | 真实跑一遍：`scripts/install.sh`、`node server/keepit-cli.mjs clone/collect/…` | 在真实环境执行，把**原样输出**（含进度格式、对齐、语义）粘进 demo 终端的 `renderAt` 分镜 |
| **数字与事实** | `server/jobs.json`、`server/collected.json`、`http://127.0.0.1:7420/api/ping` | 渲染时读取注入（`setFacts` 模式），画面数字与真实状态一致；数据缺失时渲染器回退默认值 |
| **叙事与文案** | 项目文档：README（Why）、docs/STATUS.md、docs/TODO.md、commit/issue 历史 | 第 0 步定叙事的全部输入（痛点、卖点、路线图）来自文档，不编造 |
| **音效与音乐** | 程序化生成 | 无音频文件：点击、转场风声、提示音、环境铺底全部代码合成（`addCue` 音效表 / `buildSoundtrackBed` 正弦和弦铺底） |

**素材真实性四原则**：

1. **能跑的命令必须真跑**——demo 终端里展示的是真实输出，不是编的；
2. **能注入的数字必须真读**——统计数字从数据文件读取后注入画面。前车之鉴：字幕硬编码「25 次克隆」，数据涨到 39 后画面字幕不一致，整条重渲；
3. **UI 必须 Lift**——直接复制产品 CSS，颜色圆角与真实产品逐像素一致，观众看到的就是产品本身；
4. **缺的素材程序化生成**——不引入外部素材库/音乐库，保持零依赖、任何人可复现。

## 第 0 步 · 定叙事

先写好故事线再动手，两类结构都经过实战验证：

- **讲解片（幻灯结构）**：痛点钩子 → 为什么 → 架构/解法 → 实操演示 ×N → 效果/数据 → 一页总结。每页 2-3 句口播，每句配一条字幕。
- **宣传片（幕结构）**：Cold Open 钩子 → 实操幕 ×N（每幕一个"看见 → 动作 → 结果"）→ 收束升华。每幕 1-2 句，全片 75-90 秒。

要点：**每句话都要有画面职责**（这句话在屏幕上发生什么）。写不出画面动作的句子删掉。

## 第 1 步 · 写舞台 index.html

复制参考实现的 index.html，遵守以下契约（渲染器靠它们工作）：

### 讲解片契约

```html
<section class="slide" data-id="01-cover" data-tag="01 / 08 · OVERVIEW">…</section>
<section class="slide" data-id="05-demo-clone" data-demo="demo-clone" data-tag="…">…</section>
```

- 静态页只写 `data-id`；动画演示页额外加 `data-demo="demo-xxx"`（kind 必须与脚本 JSON 的 `kind` 一致）。
- `data-id` 顺序 = 播放顺序 = JSON 里的顺序，**两边必须一一对齐**（预检会校验）。
- 页面 JS 必须暴露纯函数入口：

```js
window.renderAt = function (slideId, p, subtitle, globalProg) {
  // p: 本页进度 0→1；globalProg: 全片进度 0→1
  // 根据 p 设置本页一切状态（进度条、打字机、光标位置、步骤高亮…）
  // subtitle 写入 #subtitle-box；不要用 setTimeout / requestAnimationFrame / Date.now()
};
```

- **虚拟时钟铁律**：一切动画是 `p` 的纯函数。渲染器按 `p` 逐帧截图，任何真实时间依赖都会导致掉帧/卡顿。
- `?capture=1` 查询参数时隐藏交互控件（`body.capture-mode #deck-controls { display:none }`）。
- 需要注入真实数据时暴露 `window.setFacts({...})`，渲染器可在导航后 `Runtime.evaluate` 注入。

### 宣传片契约

- 每幕一个舞台层：`<div class="layer" data-act="01-hook">`；多幕共用舞台用 `data-acts="03-clone,04-retry"` 声明。
- 页面 JS 必须暴露：`window.renderPromoAt(actId, p, subtitle, globalProg)` → `showOnlyLayer(actId)` → 相机插值（关键帧表 `{p, cx, cy, zoom, rx, ry, rz, dim, spotR}`，弹簧/缓动插值）→ 聚光暗角 → 光标弧线轨迹与点击波纹。
- **Lift 真实 UI，不要重画**：产品弹窗/终端直接复制真实 CSS token（颜色、圆角、字体），字体引入真实字体或等宽栈。
- 宣传片骨架：`interpCam` 关键帧运镜（推进 1.4→1.8× 看清按钮、全片收尾拉远）+ 聚光灯压暗非焦点区 + 光标弧线跟随（滞后 ~0.18s）+ 点击波纹。

#### Lift UI 详解（这套流水线的灵魂概念）

**Lift UI = 把产品的真实 UI 源码原样"搬"上视频舞台**，让观众看到的就是产品本身——既不是录屏，也不是美术重绘。宣传片舞台上的注释就是宣言：`/* LIFTED REAL KEEPIT MV3 POPUP (verbatim tokens from extension/popup.css) */`。

三种做法对比：

| 做法 | 说明 | 问题 |
|---|---|---|
| 录屏 | 真人操作真实产品并录制 | 实时性不可控、掉帧、光标抖动，改一版 UI 全部重录 |
| 美术重绘 | 在 AE/Figma 里仿制 UI | 与真实产品永远有出入，产品改版后假 UI 更假，成本最高 |
| **Lift UI** | 复制真实 UI 源码上舞台，渲染器完全控制它 | 零漂移；可做录屏做不到的镜头；重渲即同步 |

Lift 之后舞台获得了对 UI 的**完全控制权**，所以能做出录屏做不到的事：把弹窗放进 3D 透视舞台推拉变焦、聚光灯只照亮正在点的按钮、光标走弧线轨迹点击带波纹、把 60 秒下载压缩成 2 秒进度跃迁——UI 是代码，镜头想怎么拍就怎么拍。

操作五步：

1. **找源码**：定位产品的页面/组件源文件（如 `extension/popup.html` + `popup.css`）；
2. **复制 token**：颜色变量、border-radius、字体栈、间距逐项抄进舞台样式表（注释声明出处：`verbatim tokens from extension/popup.css`）；
3. **复制 DOM**：卡片层级、按钮文案、输入框占位符与真实产品一致（tab 叫"稍后读"就叫"稍后读"）；
4. **同步纪律**：产品 UI 改版后，舞台的 Lift 副本要跟着更新再重渲——文案同步是 Lift UI 唯一的维护成本；
5. **舞台只取景**：相机、光标、聚光、时序归渲染编排负责，UI 本体不装饰、不改形。

边界与现状：**只有 Web 技术（HTML/CSS）做的产品才能 Lift**——浏览器插件、网页、Electron 应用都行；原生 App 拿不到可上舞台的源码，只能退回录屏或重绘。同类工具现状：Remotion（用 React 写视频，理念同源但通常重写组件而非复用产品源码）、Screen Studio 类（录屏 + 自动运镜）——"直接把产品源码当视频道具"的公开工具几乎没有，这是这套流水线最值得保留的特色。

## 第 2 步 · 写口播脚本 JSON

### 讲解片 voiceover.json Schema

```jsonc
{
  "title": "片名",
  "provider": "edge",              // edge | minimax | openai | say | off
  "voice": "zh-CN-YunxiNeural",    // edge 音色；say 时用 sayVoice
  "rate": "+12%",                  // 语速：中文 +10~14% 更利落
  "pitch": "+0Hz",
  "sayVoice": "Tingting",          // macOS say 兜底音色
  "sayRate": 205,
  "pronunciations": {              // 覆盖内置纠音表；值=值 表示"锁定原音不纠"
    "弹窗": "谈窗"
  },
  "slides": [
    {
      "id": "01-cover",            // 必须与 index.html data-id 对齐、顺序一致
      "kind": "slide",             // 静态页 "slide"；动画页与 data-demo 相同（demo-cli…）
      "title": "本页主题",
      "sentences": [
        { "spoken": "口播词（自然口语，不放代码符号）",
          "sub": "烧录字幕（可保留符号）" }
      ]
    }
  ]
}
```

### 宣传片 promo-script.json Schema

```jsonc
{
  "title": "…", "provider": "edge", "voice": "…", "rate": "+14%", "pitch": "+0Hz",
  "sayVoice": "Tingting", "sayRate": 210,
  "fps": 30, "sfx": true, "bgm": true,       // fps=全局虚拟时钟帧率；sfx/bgm 开关音效轨
  "pronunciations": { "…": "…" },
  "acts": [
    { "id": "01-hook",                       // 必须与 index.html data-act/data-acts 对齐
      "title": "幕标题",
      "sentences": [ { "spoken": "…", "sub": "…" } ] }
  ]
}
```

### spoken / sub 分工（重要）

- `spoken`：送给 TTS。**纯自然口语**，不含 `--flag`、`>=`、`.mjs`、URL 等符号（预检会告警）；多音字在这里被同音字替换，但 JSON 原文不改。
- `sub`：烧录到画面。可以保留符号；**视觉宽度 ≤ 48**（CJK=1、ASCII=0.55，超宽会双行拥挤，预检告警）。

## 第 3 步 · 预检（--check）

```bash
node docs/intro-deck/render-video.mjs --check        # 讲解片
node docs/promo-film/render-promo.mjs --check        # 宣传片
```

预检做三类事，**全过才能渲染**：

1. **结构同步**：HTML 页/幕数量、`data-id`/kind/act 声明与 JSON 逐一对齐，错位直接报错退出（0.3 秒内定位，避免白跑渲染）。
2. **多音字纠音**：内置表（命令行→命令航、重试→虫试、弹窗→谈窗…，只替换送 TTS 的文本）+ JSON 覆盖表，按词长优先替换；检测口播里的代码符号并告警。`--strict` 把告警升级为致命。
3. **字幕宽度**：视觉宽度 >48 提醒精简。

## 第 4 步 · 试听纠音句

```bash
node docs/intro-deck/render-video.mjs --check-audio   # 只合成含纠音/告警的句子 → build/check/
node docs/intro-deck/render-video.mjs --audition      # 5 款神经网络音色试听 → build/auditions/
```

改口播后：`--check` → 逐条试听受影响句子 → 满意再全量渲染（省 5-10 分钟）。

## 第 5 步 · 全量渲染

```bash
node docs/intro-deck/render-video.mjs --provider edge --voice zh-CN-YunxiNeural --rate "+12%"
node docs/promo-film/render-promo.mjs                 # provider/voice 默认读脚本 JSON
```

渲染器内部四阶段（了解即可，一般不用改）：

| 阶段 | 做什么 | 关键参数 |
|---|---|---|
| [1/4] TTS | 每句并发合成 → ffmpeg 去**句首静音**（silenceremove -45dB 起）+ 统一 48kHz 立体声 + 尾部 pad（讲解片 0.12s / 宣传片 0.22s 呼吸感）→ ffprobe 测准每句时长 → 句连句、页连页，算出每句在舞台上的绝对时间窗 | TTS 失败重试 3 次（edge） |
| [2/4] 逐帧 | Headless Chrome（`--headless=new --remote-debugging-port=0`，从 stderr 抓 WS 地址，`Emulation.setDeviceMetricsOverride 1920×1080 DSF=1`）逐帧调 `renderAt/renderPromoAt` 截图 | 静态页每句 1 张 PNG（`-loop 1 -t 时长` 编码）；动画页/宣传片按**虚拟时钟步进**：20fps（讲解片 demo）/ 30fps（宣传片），JPEG q92/94 |
| [3/4] 音画 | 讲解片：分段 concat（`-c copy`，各段编码参数必须一致）；宣传片：VO concat + 程序化音效床（Cmaj7/Am9 环境铺底 ~-30dB + 按**幕内 p 值**精确放置 whoosh/click/thock/chime 音效）`amix`（VO 1.0 + bed 0.85）`alimiter=0.95` | `-movflags +faststart` |
| [4/4] 体检 | ffprobe 校验总时长、报告分辨率/大小；宣传片先导出每幕高清剧照（`build/stills/`），讲解片导出每页预览 PNG（`build/previews/`） | CRF 18（讲解片）/ 17 medium（宣传片），yuv420p + AAC 192k 48kHz |

## 第 6 步 · 验收

- 时长合理（讲解片 2-3 分钟、宣传片 75-90 秒）；`build/previews/*.png`、`build/stills/*.png` 抽查每一页/幕的构图与字幕。
- 交付物只有 `build/*.mp4`；build/ 不入库，交付即本地文件。

## 硬规则（踩过的坑）

1. **虚拟时钟纯函数**——舞台动画禁止 setTimeout/rAF/Date.now，一切状态 = f(p)。
2. **纠音只动 TTS 文本**——`spoken` 原文与 `sub` 字幕保持原样，观众看到的是原词、听到的是同音替换词。
3. **HTML ↔ JSON 必须同步改**——增删页/幕后先跑 `--check` 再继续；顺序即播放顺序。
4. **spoken 无符号、sub 可有**；`sub` 视觉宽度 ≤ 48。
5. **改文案先 `--check-audio`**，不要每轮全量渲染。
6. **画面数字用真实数据**——需要统计数字时从 `server/jobs.json` / `collected.json` 读取注入（`readRepoFacts` 模式），不要在字幕里硬编码会过期的数字；不想要数字就不要在画面出现数据。
7. **分段 concat 必须 `-c copy` 且参数一致**（分辨率/帧率/编码器/音频规格全同），否则花屏或无声。
8. **TTS 产物必须统一规格**（48kHz 立体声 + 去句首静音 + 尾部 pad）再做时长测量，否则字幕/画面时间轴漂移。
9. 中文语速 `rate` 建议 +10%~+14%，默认音色 Yunxi（男）/Xiaoxiao（女）/HsiaoChen（台湾腔）。
10. 工作目录 `.run/video-work-<pid>` 按进程隔离，渲染失败残留不影响下一次。

## 新做一条片的 Checklist

- [ ] 选形态：讲解片（intro-deck）还是宣传片（promo-film）？复制整个参考目录到 `docs/<新片名>/`
- [ ] 改 `render-*.mjs` 里的 `DEFAULT_OUT_MP4`（输出文件名）
- [ ] 写 `index.html` 舞台（对齐参考实现：渲染入口、capture-mode、层结构）
- [ ] 写脚本 JSON（第 0 步的叙事 → sentences；sub 视觉宽度 ≤48）
- [ ] `--check` → 修掉所有 error 与告警
- [ ] `--check-audio` 试听纠音句 → 不顺口回改 spoken
- [ ] 全量渲染 → 抽查 `build/previews|stills` 与成片时长
- [ ] 确认 `git status` 不出现 `build/`（gitignore 已覆盖）
