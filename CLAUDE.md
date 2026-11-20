# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概述

这是一个 Chrome 浏览器扩展（Manifest V3），用于从 YouTube、小红书、Bilibili 和抖音下载视频/图片，并支持导出 YouTube 与 Bilibili 字幕（SRT / LRC）。

## 架构概览

```
├── manifest.json       # 扩展配置（Manifest V3）
├── background.js       # Service Worker，处理下载核心逻辑
├── content.js          # 页面注入脚本，创建浮动按钮和面板 UI
├── caption-hook.js     # YouTube 字幕响应捕获（document_start, MAIN world）
├── content.css         # 注入样式
├── popup.html/js/css   # 扩展弹窗设置页面（悬浮球开关）
└── icons/              # 插件图标
```

## 消息通信流程

1. **content.js** (页面注入) → **background.js** (Service Worker)
   - 监听用户点击，通过 `chrome.runtime.sendMessage` 发送任务请求
   - 接收状态更新，同步 UI 进度

2. **background.js** 处理逻辑：
   - YouTube: 调用 loader.to API 进行视频转换和下载
   - 小红书: 使用 `chrome.scripting.executeScript` 在 MAIN world 执行 `extractXhsMedia()` 提取 CDN 原始链接
   - 字幕（YouTube / Bilibili）: 取轨后在 background 内转 SRT/LRC，再把文本回传给 content 落盘

## 关键实现细节

### 小红书媒体提取
由于 content script 无法直接访问页面 MAIN world 的 `window.__INITIAL_STATE__`，提取逻辑放在 background.js 中通过 `world: 'MAIN'` 执行脚本。

### YouTube 字幕
- **YouTube 视频链路拿不到字幕**：视频走 loader.to 第三方转换，页面里没有可复用的视频数据，字幕必须单独取。
- 字幕轨来自播放器响应 `#movie_player.getPlayerResponse().captions.playerCaptionsTracklistRenderer.captionTracks`；Shorts 页面的容器是 `#shorts-player`，所以 `extractYouTubeCaptions()` 按 `#movie_player → #shorts-player → ytInitialPlayerResponse` 依次回退。
- **主方案是"读"而不是"请求"**：`caption-hook.js` 以 `document_start` + `world: MAIN` 注入，hook 住 `fetch` / `XMLHttpRequest`，把播放器自己请求到的 `/api/timedtext` 响应体缓存到 `window.__puredownCaptions`。导出时直接读缓存，**零请求**。
- 缓存里没有时，用 `player.setOption('captions','track',track)` 切到目标轨道，让播放器自己去请求，我们只等缓存出现（`grabCapturedCaption` 内部轮询 5s），结束后恢复原轨道。**不自己发 timedtext 请求，也就不需要 pot。**
- 解析统一走 `parseAny()`：json3 / XML（srv1、srv3）/ VTT 都能接住，因为播放器返回的格式不固定。
- `baseUrl` 已带签名参数，直接追加/覆盖 `fmt=json3` 即可拿到 JSON，不需要额外签名。
- json3 结构：`events[].tStartMs` / `dDurationMs` / `segs[].utf8`；自动字幕的滚动追加事件带 `aAppend: 1`，要合并进上一条而不是新起一条。
- 字幕 CDN 是 `www.youtube.com/api/timedtext`，已被现有 `host_permissions` 覆盖，无需新增权限。
- **POT 限制（重要）**：web 客户端的 timedtext 现在必须带 `pot` 令牌，否则返回 **200 + 空 body**（不是 403，容易被误判为解析失败）。页面 `getPlayerResponse()` 给的正是 web 客户端的 `baseUrl`，所以自动字幕经常取不到内容。
- 兜底顺序：SW 直连 → 页面上下文（同源+Cookie）→ **复用播放器自身的 pot** → innertube 换客户端取轨。
- **复用 pot 是主力方案**：播放器请求字幕时 URL 上带 `pot`，会留在 `performance.getEntriesByType('resource')` 里；取出来拼成 `&c=WEB&potc=1&pot=<token>` 附加到我们自己的 URL 即可（yt-dlp#13075 已验证）。没有记录时点一次 `.ytp-subtitles-button` 触发；Shorts 无此按钮，改用 `player.setOption('captions','track',track)` 触发。
- innertube 换 iOS/ANDROID/TV 客户端在浏览器里**通常失败**：User-Agent 是受限头改不了，YouTube 会判定 `LOGIN_REQUIRED` / 400。仅作最后兜底，别指望它。
- 解析同时兼容 json3 与 XML（srv1 `<text start dur>`、srv3 `<p t d>`），因为 `fmt` 不一定被接受。

### 字幕序列化（两平台共用）
- 统一转成 `{ from, to, content }` 再序列化：B 站走 `biliBodyToCues()`，YouTube 走 `ytJsonToCues()`，最后由 `buildSubtitleFile()` 统一输出。
- 三种输出格式：`srt`（逐句 `HH:MM:SS,mmm`）、`lrc`（`[mm:ss.xx]`）、`txt`（文稿，按 30 秒窗口合并成段，时间戳 `mm:ss`）。
- 文稿分组用 `groupCuesByWindow(cues, 30)`，按 `floor(from/30)` 固定分桶；段标题只显示该段起点 `mm:ss`（不显示结束时间）。
- `withPunctuation()` 逐句补标点：中文补 `，`（段末 `。`），英文补 `,`（段末 `.`），已有标点则跳过。
- `joinCueText()` 去掉中文之间以及全角标点后的空格，保留英文词间空格。
- `sanitizeCues()` 负责兜底：负数时间归零、`to <= from` 补足 0.5 秒、压平内嵌换行、丢弃空条目。

### Bilibili 字幕
- 字幕列表来自 `/x/player/wbi/v2`，该接口**强制 WBI 签名**（`w_rid` + `wts`），缺签名返回 `-403`。
- `crypto.subtle` 不提供 MD5，因此 background.js 内置 `md5()` 实现与 `WBI_MIXIN_TAB` 混淆表。
- 签名密钥从 `/x/web-interface/nav` 的 `wbi_img.img_url` / `sub_url` 提取，缓存在 SW 内存 1 小时（SW 被回收后自动重建）。
- `extractBiliIds()` 是独立的 ID 提取函数：`extractBiliMedia()` 在有合并流时只返回 `url`，拿不到 bvid/cid。
- 字幕 JSON 托管在 `*.hdslb.com`，必须在 `host_permissions` 中声明，否则后台 fetch 会被拦截。
- 时间戳：SRT 用 `HH:MM:SS,mmm`，LRC 用 `[mm:ss.xx]`，输出带 UTF-8 BOM 以兼容播放器。
- 文件落盘走 content script 的 Blob + `<a download>`（Service Worker 无 `URL.createObjectURL`）。

### 浮动按钮
- 位置存储在 `chrome.storage.local` (`floatBtnBottom`)
- 使用 MutationObserver 守护防止被网页动态重写

### 样式隔离
content.js 使用 Shadow DOM 挂载面板，样式通过 `chrome.runtime.getURL('popup.css')` 加载。

## 开发说明

- 无需构建工具，直接修改源文件后重新加载扩展即可测试
- 调试：在 Chrome 扩展管理页开启"开发者模式"，点击"service worker"的检查链接查看 background.js 日志
- 页面注入脚本通过 Chrome 开发者工具 Console 查看 content.js 日志