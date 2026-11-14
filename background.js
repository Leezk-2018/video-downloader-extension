// ================================================================
// 视频下载器 Pro - Background Service Worker
// ================================================================

// ── 任务状态管理 ──────────────────────────────────────────────────
let currentTask = {
  active: false,
  platform: '',
  progress: 0,
  text: '',
  error: '',
  dlUrl: ''
};

// ── 工具函数 ──────────────────────────────────────────────────────
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function showNotification(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: title,
    message: message,
    priority: 2
  });
}

function triggerDownload(url, filename) {
  console.log('[BG] triggerDownload:', url, filename);
  const options = { url };
  if (filename) options.filename = filename;
  
  chrome.downloads.download(options, id => {
    if (chrome.runtime.lastError) {
      console.error('[BG] 下载错误:', chrome.runtime.lastError.message);
    }
  });
}

// ── 字幕调试日志 ──────────────────────────────────────────────────
// 同时输出到 SW 控制台和页面控制台（转发给 content script），
// 这样用户复制一段日志就能看全前后端
const SUB_TAG = '[PureDown/Sub]';
let subLogTabId = null;
let subDebugBuffer = [];

function safeStringify(value) {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value);
  } catch (e) {
    return String(value);
  }
}

function subPush(level, args) {
  try {
    subDebugBuffer.push(`${level === 'error' ? 'ERR' : 'LOG'} ${args.map(safeStringify).join(' ')}`);
    if (subDebugBuffer.length > 300) subDebugBuffer.shift();
  } catch (e) {}
}

function subForward(level, args) {
  if (!subLogTabId) return;
  try {
    chrome.tabs.sendMessage(subLogTabId, {
      type: 'SUB_LOG',
      level,
      text: args.map(safeStringify).join(' '),
    }).catch(() => {});
  } catch (e) {}
}

const subLog = (...args) => { console.log(SUB_TAG, ...args); subPush('log', args); subForward('log', args); };
const subErr = (...args) => { console.error(SUB_TAG, ...args); subPush('error', args); subForward('error', args); };

function updateTask(data) {
  currentTask = { ...currentTask, ...data };
  chrome.runtime.sendMessage({ type: 'STATUS_UPDATE', task: currentTask }).catch(() => {});
  chrome.tabs.query({ active: true }, (tabs) => {
    tabs.forEach(tab => {
      chrome.tabs.sendMessage(tab.id, { type: 'STATUS_UPDATE', task: currentTask }).catch(() => {});
    });
  });
}

// ── 消息监听 ──────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'START_YT_DOWNLOAD') {
    handleYouTubeDownload(message.videoId, message.formatCode);
    sendResponse({ ok: true });
  } else if (message.type === 'EXEC_YT_SUBTITLES') {
    subLogTabId = sender.tab?.id || null;
    subLog('收到 EXEC_YT_SUBTITLES, tabId =', sender.tab?.id, 'url =', sender.tab?.url || sender.url || '');
    handleYouTubeSubtitleList(sender.tab?.id)
      .then(data => sendResponse({ ok: true, data }))
      .catch(err => { subErr('取字幕轨失败:', err && err.message); sendResponse({ ok: false, error: err.message }); });
    return true;
  } else if (message.type === 'EXEC_YT_SUBTITLE_TEXT') {
    subLogTabId = sender.tab?.id || null;
    handleYouTubeSubtitleText({ ...message, tabId: sender.tab?.id })
      .then(data => sendResponse({ ok: true, data }))
      .catch(err => {
        subErr('导出字幕失败:', err && err.message);
        sendResponse({ ok: false, error: err.message, debug: subDebugBuffer.slice() });
      });
    return true;
  } else if (message.type === 'START_XHS_DOWNLOAD') {
    handleXhsDownload(message.urls, message.type_label);
    sendResponse({ ok: true });
  } else if (message.type === 'GET_STATUS') {
    sendResponse({ task: currentTask });
  } else if (message.type === 'EXEC_XHS_EXTRACT') {
    handleXhsExtract(sender.tab.id).then(sendResponse);
    return true; 
  } else if (message.type === 'EXEC_BILI_EXTRACT') {
    handleBiliExtract(sender.tab.id).then(sendResponse);
    return true;
  } else if (message.type === 'EXEC_BILI_SUBTITLES') {
    handleBiliSubtitleList(sender.tab.id)
      .then(data => sendResponse({ ok: true, data }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  } else if (message.type === 'EXEC_BILI_SUBTITLE_TEXT') {
    handleBiliSubtitleText(message)
      .then(data => sendResponse({ ok: true, data }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  } else if (message.type === 'EXEC_DOUYIN_EXTRACT') {
    handleDouyinExtract(sender.tab.id).then(sendResponse);
    return true;
  }
  return true;
});

async function handleXhsExtract(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractXhsMedia,
      world: 'MAIN',
    });
    return res?.result;
  } catch (e) {
    return null;
  }
}

// 复用原本的小红书媒体提取逻辑
function extractXhsMedia() {
  const allImagesRaw = [];
  const allVideoLinks = [];
  let detectedCover = null;
  let noteType = 'normal';

  function addImage(url) {
    if (!url || typeof url !== 'string') return;
    const cleanUrl = url.trim().replace(/\\u002F/g, '/');
    if (cleanUrl.includes('!nd_prv')) detectedCover = cleanUrl;
    allImagesRaw.push(cleanUrl);
  }

  try {
    const dataRoot = window.__INITIAL_STATE__ || window.__pinia || null;
    if (dataRoot) {
      const noteIdMatch = location.pathname.match(/[/]explore[/]([a-f0-9]+)|[/]discovery[/]item[/]([a-f0-9]+)/i);
      const noteId = noteIdMatch ? (noteIdMatch[1] || noteIdMatch[2]) : null;
      let noteData = null;
      function findNote(obj, depth) {
        if (!obj || depth > 10 || typeof obj !== 'object' || noteData) return;
        if (obj.noteId === noteId || obj.id === noteId) { noteData = obj; return; }
        if (noteId && obj[noteId]) { noteData = obj[noteId]; return; }
        Object.values(obj).forEach(v => { if (v && typeof v === 'object') findNote(v, depth + 1); });
      }
      if (noteId) findNote(dataRoot, 0);
      const scope = noteData || null;
      if (scope) {
        if (scope.type === 'video') noteType = 'video';
        const seen = new WeakSet();
        function walk(obj, depth) {
          if (!obj || depth > 15 || (typeof obj === 'object' && seen.has(obj))) return;
          if (typeof obj === 'object') {
            seen.add(obj);
            if (obj.masterUrl) allVideoLinks.push({ url: obj.masterUrl, source: 'master' });
            if (obj.h265Url)   allVideoLinks.push({ url: obj.h265Url,   source: 'h265' });
            if (obj.h264Url)   allVideoLinks.push({ url: obj.h264Url,   source: 'h264' });
            if (Array.isArray(obj.backupUrls)) obj.backupUrls.forEach(u => allVideoLinks.push({ url: u, source: 'backup' }));
            if (obj.cover && typeof obj.cover === 'string') addImage(obj.cover);
          }
          if (typeof obj === 'string') {
            if (/sns-video|\.mp4/.test(obj)) allVideoLinks.push({ url: obj, source: 'string' });
            if (/sns-img|sns-webpcdn|ci\.xiaohongshu|sns-webpic/.test(obj)) addImage(obj);
            return;
          }
          if (Array.isArray(obj)) { obj.forEach(i => walk(i, depth + 1)); return; }
          ['imageScene', 'urlPre', 'urlDefault', 'infoList', 'imageList', 'imagesList', 'cover'].forEach(k => { if (obj[k]) walk(obj[k], depth + 1); });
          Object.values(obj).forEach(v => { if (v) walk(v, depth + 1); });
        }
        walk(scope, 0);
      }
    }
    if (allVideoLinks.length > 0) noteType = 'video';
  } catch (e) {}

  // 🌟 图片深度智能去重 🌟
  const finalImages = [];
  const idToBestUrl = new Map(); 

  allImagesRaw.forEach(url => {
    const basePath = url.split('?')[0].split('!')[0].split('@')[0];
    const fileId = basePath.split('/').pop();
    if (!fileId || fileId.length < 10) return;

    // 优先级判断：dft (资源) > 其他 > prv (预览)
    let priority = 1;
    if (url.includes('!nd_dft')) priority = 3;
    else if (url.includes('!nd_prv')) priority = 0; 

    const existing = idToBestUrl.get(fileId);
    if (!existing || priority > existing.priority) {
      idToBestUrl.set(fileId, { url: url.replace('http://', 'https://'), priority });
    }
  });

  idToBestUrl.forEach(val => finalImages.push(val.url));

  const uniqueVideos = [];
  const hashSeen = new Set();
  const cleanedList = allVideoLinks.map(item => {
    const url = item.url.trim().replace(/\\u002F/g, '/');
    const base = url.split('?')[0]; 
    const hasParams = url.includes('?');
    const hashMatch = base.match(/\/([a-z0-9]{30,})/i);
    const hash = hashMatch ? hashMatch[1] : base;
    const isWatermarked = base.includes('_259.mp4');
    let weight = 0;
    if (base.includes('_108.mp4'))      weight += 5000;
    else if (base.includes('_115.mp4')) weight += 4000;
    else if (base.includes('_114.mp4')) weight += 3000;
    if (base.includes('1080'))      weight += 2000;
    else if (base.includes('720'))  weight += 1000;
    const sourceWeights = { 'master': 500, 'h265': 400, 'h264': 300, 'backup': 200, 'string': 100, 'dom': 50 };
    weight += (sourceWeights[item.source] || 0);
    if (!hasParams) weight += 100;
    return { url: url.replace('http://', 'https://'), base, hash, hasParams, isWatermarked, weight };
  }).filter(item => item.base.startsWith('http'));

  cleanedList.sort((a, b) => b.weight - a.weight);
  for (const item of cleanedList) {
    if (!hashSeen.has(item.hash)) {
      hashSeen.add(item.hash);
      uniqueVideos.push({ url: item.url, isWatermarked: item.isWatermarked, weight: item.weight });
    }
  }

  return {
    videos: uniqueVideos, 
    noteType: noteType,
    cover: detectedCover,
    images: finalImages
  };
}

// ── YouTube 下载核心逻辑 ──────────────────────────────────────────
async function handleYouTubeDownload(videoId, formatCode) {
  if (currentTask.active) return;
  updateTask({ active: true, platform: 'youtube', progress: 15, text: '正在提交任务...', error: '', dlUrl: '' });

  try {
    const convertUrl = `https://loader.to/ajax/download.php?format=${formatCode}&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)}&timeStamp=${Date.now()}`;
    const r = await fetch(convertUrl, { headers: { Accept: 'application/json' } });
    const convertData = await r.json();
    const taskId = convertData?.id;
    if (!taskId) throw new Error('服务暂不可用');

    updateTask({ progress: 35, text: '视频转换中...' });
    const pollUrl = convertData.progress_url || `https://loader.to/ajax/progress.php?id=${taskId}`;
    let dlUrl = null;

    for (let i = 0; i < 300; i++) {
      await sleep(3000);
      let pd = await (await fetch(pollUrl)).json();
      const pct = Math.min(Math.round((parseInt(pd?.progress) || 0) / 10), 100);
      updateTask({ progress: 35 + Math.round(pct * 0.6), text: `转换中 ${pct}%...` });
      if (pd?.download_url || (pd?.success == 1 && (pd?.url || pd?.link))) {
        dlUrl = pd.download_url || pd.url || pd.link;
        break;
      }
      if (pd?.error) throw new Error('转换失败');
    }

    if (!dlUrl) throw new Error('转换超时');
    updateTask({ progress: 100, text: '✅ 转换完成' });
    triggerDownload(dlUrl);
    showNotification('下载开始', 'YouTube 视频已开始保存。');
    await sleep(5000);
    updateTask({ active: false });
  } catch (err) {
    updateTask({ active: false, error: err.message });
  }
}

// ── YouTube 字幕 ─────────────────────────────────────────────────
// 注意：视频走 loader.to 第三方解析，拿不到字幕，字幕必须从页面播放器响应取
// ⚠️ 本函数会被序列化注入 MAIN world，只能引用自身作用域，日志需写字面量
function extractYouTubeCaptions() {
  const tag = '[PureDown/Sub][MAIN]';
  try {
    let pr = null;
    let usedPlayer = 'none';
    // Shorts 用的是 #shorts-player，普通视频是 #movie_player
    const candidates = [
      ['#movie_player', document.getElementById('movie_player')],
      ['#shorts-player', document.querySelector('#shorts-player')],
      ['reel #shorts-player', document.querySelector('ytd-reel-video-renderer[is-active] #shorts-player')],
    ];
    for (const [name, player] of candidates) {
      if (!player || typeof player.getPlayerResponse !== 'function') continue;
      try {
        pr = player.getPlayerResponse();
      } catch (e) {
        console.warn(tag, `getPlayerResponse 抛错 @${name}:`, e && e.message);
      }
      if (pr) { usedPlayer = name; break; }
    }
    if (!pr) {
      pr = window.ytInitialPlayerResponse;
      usedPlayer = pr ? 'ytInitialPlayerResponse' : 'none';
    }

    const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    console.log(tag, '取轨诊断:', {
      player: usedPlayer,
      hasPlayerResponse: !!pr,
      hasCaptions: !!pr?.captions,
      videoId: pr?.videoDetails?.videoId || '',
      playability: pr?.playabilityStatus?.status || '',
      playabilityReason: pr?.playabilityStatus?.reason || '',
      trackCount: tracks.length,
    });

    const result = tracks
      .filter(t => t && t.baseUrl)
      .map(t => ({
        lang: t.languageCode || '',
        label: t.name?.simpleText || (t.name?.runs || []).map(r => r.text).join('') || t.languageCode || '未知',
        // 部分页面返回的 baseUrl 里是转义过的 \u0026，会导致 URL 解析失败
        url: String(t.baseUrl).replace(/\\u0026/g, '&'),
        asr: t.kind === 'asr',
      }));

    console.log(tag, '字幕轨:', result.map(t => ({ lang: t.lang, label: t.label, asr: t.asr, urlLen: t.url.length })));
    return result;
  } catch (e) {
    console.error(tag, '提取字幕轨失败:', e && e.message, e && e.stack);
    return [];
  }
}

async function handleYouTubeSubtitleList(tabId) {
  subLog('开始取字幕轨, tabId =', tabId);
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractYouTubeCaptions,
      world: 'MAIN',
    });
    const subtitles = res?.result || [];
    subLog('executeScript 完成:', {
      frameId: res?.frameId,
      count: subtitles.length,
      first: subtitles[0] ? { lang: subtitles[0].lang, label: subtitles[0].label, asr: subtitles[0].asr } : null,
    });
    return { subtitles };
  } catch (e) {
    subErr('executeScript 失败:', e && e.message, '（常见原因：页面未刷新、标签页不可注入、非 youtube.com 页面）');
    throw new Error(`读取字幕轨失败：${e && e.message}`);
  }
}

// timedtext 的 json3 结构：events[].tStartMs / dDurationMs / segs[].utf8
function ytJsonToCues(data) {
  const events = Array.isArray(data?.events) ? data.events : [];
  const cues = [];

  for (const ev of events) {
    const segs = ev?.segs;
    if (!Array.isArray(segs)) continue;

    const text = segs.map(s => s?.utf8 || '').join('').replace(/\r?\n/g, ' ').trim();
    if (!text) continue;

    const from = (Number(ev.tStartMs) || 0) / 1000;
    const dur = (Number(ev.dDurationMs) || 0) / 1000;

    // aAppend 是自动字幕的滚动追加，拼到上一条而不是新起一条
    if (ev.aAppend === 1 && cues.length) {
      const last = cues[cues.length - 1];
      last.content = `${last.content} ${text}`.trim();
      last.to = Math.max(last.to, from + dur);
    } else {
      cues.push({ from, to: from + dur, content: text });
    }
  }
  return cues;
}

function tryParseJson(raw) {
  if (!raw) return null;
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  if (!cleaned.startsWith('{') && !cleaned.startsWith('[')) return null;
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    return null;
  }
}

function decodeEntities(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

// fmt 不被接受时会退回 XML：srv1 是 <text start dur>，srv3 是 <p t d><s>
function parseTranscriptXml(raw) {
  if (!raw || raw.indexOf('<') === -1) return [];
  const cues = [];

  const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = textRe.exec(raw))) {
    const attrs = m[1];
    const start = /start="([\d.]+)"/.exec(attrs);
    const dur = /dur="([\d.]+)"/.exec(attrs);
    const content = decodeEntities(m[2]).replace(/<[^>]+>/g, '').replace(/\r?\n/g, ' ').trim();
    if (!content) continue;
    const from = start ? parseFloat(start[1]) || 0 : 0;
    const d = dur ? parseFloat(dur[1]) || 0 : 0;
    cues.push({ from, to: from + d, content });
  }
  if (cues.length) return cues;

  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  while ((m = pRe.exec(raw))) {
    const attrs = m[1];
    const t = /\bt="(\d+)"/.exec(attrs);
    const d = /\bd="(\d+)"/.exec(attrs);
    const content = decodeEntities(m[2]).replace(/<[^>]+>/g, '').replace(/\r?\n/g, ' ').trim();
    if (!content) continue;
    const from = t ? (parseInt(t[1], 10) || 0) / 1000 : 0;
    const dur = d ? (parseInt(d[1], 10) || 0) / 1000 : 0;
    cues.push({ from, to: from + dur, content });
  }
  return cues;
}

// 在页面上下文重试：同源请求会带上 Cookie，最接近播放器自身的行为
// ⚠️ 会被序列化注入 MAIN world，只能引用自身作用域
async function fetchTimedtextInPage(url) {
  try {
    const resp = await fetch(url, { credentials: 'include' });
    const text = await resp.text();
    return { ok: resp.ok, status: resp.status, text };
  } catch (e) {
    return { ok: false, status: 0, text: '', error: String(e && e.message) };
  }
}

// web 客户端的字幕必须带 pot。页面播放器自己请求字幕时会带上，
// 从 resource timing 里把它捞出来复用（必要时点一下 CC 按钮触发一次请求）
// ⚠️ 会被序列化注入 MAIN world，只能引用自身作用域
async function captureCaptionPot() {
  const tag = '[PureDown/Sub][MAIN/pot]';

  const pick = () => {
    let entries = [];
    try {
      entries = performance.getEntriesByType('resource')
        .filter(e => e.name && e.name.indexOf('/api/timedtext') !== -1);
    } catch (e) {
      return null;
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      try {
        const u = new URL(entries[i].name);
        const pot = u.searchParams.get('pot');
        if (pot) return { pot, from: u.searchParams.get('lang') || '', total: entries.length };
      } catch (e) {}
    }
    return null;
  };

  const hit = pick();
  if (hit) {
    console.log(tag, '已从资源记录取到 pot:', { len: hit.pot.length, lang: hit.from });
    return { ...hit, source: 'perf' };
  }

  // 触发一次字幕请求：优先点 CC 按钮，Shorts 等没有按钮的场景改用播放器 API
  let restore = null;
  const btn = document.querySelector('.ytp-subtitles-button');

  if (btn) {
    const wasOff = btn.getAttribute('aria-pressed') === 'false';
    if (wasOff) {
      btn.click();
      restore = () => { try { btn.click(); } catch (e) {} };
    }
    console.log(tag, '点击 CC 触发字幕请求, wasOff =', wasOff);
  } else {
    const player = [document.getElementById('movie_player'), document.getElementById('shorts-player')]
      .find(p => p && typeof p.setOption === 'function');
    if (!player) {
      console.log(tag, '既无 CC 按钮也无播放器 API，无法触发');
      return { error: 'no-trigger' };
    }
    try {
      const list = typeof player.getOption === 'function' ? player.getOption('captions', 'tracklist') : null;
      const track = Array.isArray(list) && list.length ? list[0] : null;
      if (!track) {
        console.log(tag, '播放器未提供字幕轨列表');
        return { error: 'no-track' };
      }
      player.setOption('captions', 'track', track);
      restore = () => { try { player.setOption('captions', 'track', {}); } catch (e) {} };
      console.log(tag, '通过播放器 API 开启字幕轨:', track.languageCode || track.vssId || '');
    } catch (e) {
      console.log(tag, '播放器 API 开启字幕失败:', e && e.message);
      return { error: 'player-api-failed:' + (e && e.message) };
    }
  }

  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 100));
    const found = pick();
    if (found) {
      if (restore) restore();
      return { ...found, source: 'trigger' };
    }
  }

  if (restore) restore();
  console.log(tag, '轮询结束仍未取到 pot');
  return { error: 'no-pot' };
}

// VTT（播放器有时以 webvtt 返回）
function parseVtt(raw) {
  if (!raw || raw.indexOf('-->') === -1) return [];
  const cues = [];
  const timeRe = /(\d{2}):(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[.,](\d{3})/;

  for (const block of raw.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const idx = lines.findIndex(line => timeRe.test(line));
    if (idx === -1) continue;

    const m = timeRe.exec(lines[idx]);
    const from = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000;
    const to = (+m[5]) * 3600 + (+m[6]) * 60 + (+m[7]) + (+m[8]) / 1000;
    const content = lines.slice(idx + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (content) cues.push({ from, to, content });
  }
  return cues;
}

// 播放器返回的格式不固定：json3 / XML / VTT 都要能接住
function parseAny(raw) {
  const data = tryParseJson(raw);
  if (data) {
    const cues = ytJsonToCues(data);
    if (cues.length) return { data, cues, mode: 'json3' };
  }
  let cues = parseTranscriptXml(raw);
  if (cues.length) return { data: null, cues, mode: 'xml' };
  cues = parseVtt(raw);
  if (cues.length) return { data: null, cues, mode: 'vtt' };
  return { data: null, cues: [], mode: 'unknown' };
}

// 读取播放器已捕获的字幕响应体（由 caption-hook.js 在 document_start 埋点）
// 缓存没有时，可选地让播放器自己请求一次，我们只读取结果，不自己发请求
// ⚠️ 会被序列化注入 MAIN world，只能引用自身作用域
async function grabCapturedCaption(options) {
  const tag = '[PureDown/Sub][MAIN/grab]';
  const opts = options || {};
  const langCode = opts.langCode || '';
  const wantAsr = !!opts.asr;
  const doTrigger = !!opts.trigger;
  const timeout = opts.timeoutMs || 5000;

  const readCache = () => (Array.isArray(window.__puredownCaptions) ? window.__puredownCaptions : []);

  const match = () => {
    const list = readCache();
    if (!list.length) return null;

    const scored = [];
    for (const item of list) {
      try {
        const u = new URL(item.url);
        const lang = u.searchParams.get('lang') || '';
        if (langCode && lang !== langCode) continue;
        const kind = u.searchParams.get('kind') || '';
        const score = (wantAsr ? kind === 'asr' : kind !== 'asr') ? 10 : 0;
        scored.push({ item, score });
      } catch (e) {}
    }
    if (!scored.length) return null;
    scored.sort((a, b) => b.score - a.score);
    return scored[0].item;
  };

  const hit = match();
  if (hit) {
    console.log(tag, '缓存命中:', { length: hit.text.length, total: readCache().length });
    return { text: hit.text, url: hit.url, source: 'cache' };
  }

  if (!doTrigger) return { error: 'cache-miss' };

  const player = [document.getElementById('movie_player'), document.getElementById('shorts-player')]
    .find(p => p && typeof p.setOption === 'function');
  if (!player) {
    console.log(tag, '未找到播放器，无法触发');
    return { error: 'no-player' };
  }

  let prevTrack = null;
  try {
    prevTrack = typeof player.getOption === 'function' ? player.getOption('captions', 'track') : null;
    const list = typeof player.getOption === 'function' ? player.getOption('captions', 'tracklist') : null;
    if (!Array.isArray(list) || !list.length) return { error: 'no-tracklist' };

    const picked = list.find(t => t.languageCode === langCode && (wantAsr ? t.kind === 'asr' : t.kind !== 'asr'))
      || list.find(t => t.languageCode === langCode)
      || list[0];

    player.setOption('captions', 'track', picked);
    console.log(tag, '已切换字幕轨触发请求:', { lang: picked.languageCode, kind: picked.kind || '', total: list.length });
  } catch (e) {
    return { error: 'select-failed:' + (e && e.message) };
  }

  const deadline = Date.now() + timeout;
  let found = null;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 120));
    found = match();
    if (found) break;
  }

  try { player.setOption('captions', 'track', prevTrack || {}); } catch (e) {}

  if (!found) {
    console.log(tag, '等待超时，仍未捕获到字幕响应');
    return { error: 'timeout' };
  }
  console.log(tag, '触发后捕获成功:', { length: found.text.length });
  return { text: found.text, url: found.url, source: 'triggered' };
}

// 一次性把字幕相关的页面状态打出来，便于定位问题
// ⚠️ 会被序列化注入 MAIN world，只能引用自身作用域
function probeCaptionState() {
  const out = { cache: [], tracklist: [], currentTrack: null, resources: [] };

  try {
    const cache = Array.isArray(window.__puredownCaptions) ? window.__puredownCaptions : [];
    out.cache = cache.map(c => ({ url: String(c.url).slice(0, 160), len: c.text ? c.text.length : 0 }));
  } catch (e) {
    out.cacheError = String(e && e.message);
  }

  try {
    const player = [document.getElementById('movie_player'), document.getElementById('shorts-player')]
      .find(p => p && typeof p.getOption === 'function');
    if (player) {
      const list = player.getOption('captions', 'tracklist');
      out.tracklist = (Array.isArray(list) ? list : []).map(t => ({
        lang: t.languageCode || '',
        kind: t.kind || '',
        vssId: t.vssId || '',
      }));
      const cur = player.getOption('captions', 'track');
      out.currentTrack = cur ? { lang: cur.languageCode || '', kind: cur.kind || '' } : null;
    } else {
      out.player = 'none';
    }
  } catch (e) {
    out.playerError = String(e && e.message);
  }

  try {
    out.resources = performance.getEntriesByType('resource')
      .filter(e => /timedtext|caption|transcript|subtitle/i.test(e.name || ''))
      .slice(-10)
      .map(e => ({ url: String(e.name).slice(0, 200), size: e.transferSize || 0 }));
  } catch (e) {
    out.resError = String(e && e.message);
  }

  return out;
}

async function handleYouTubeSubtitleText({ url, lang, langCode, asr, format, title, tabId }) {
  subDebugBuffer = [];
  subLog('开始导出字幕:', { lang, langCode, asr, format, title, tabId, urlLen: String(url || '').length });
  if (!url) throw new Error('缺少字幕地址');

  if (tabId) {
    try {
      const [probe] = await chrome.scripting.executeScript({
        target: { tabId },
        func: probeCaptionState,
        world: 'MAIN',
      });
      subLog('字幕状态探针:', probe?.result);
    } catch (e) {
      subErr('状态探针失败:', e && e.message);
    }
  }

  const target = new URL(url);
  target.searchParams.set('fmt', 'json3');
  const finalUrl = target.toString();

  let raw = '';
  let source = 'none';
  let parsed = { data: null, cues: [], mode: 'unknown' };
  let potNote = '未尝试';

  const take = (text, label) => {
    const p = parseAny(text);
    subLog(`解析[${label}]:`, { mode: p.mode, cueCount: p.cues.length, length: (text || '').length });
    if (!p.cues.length) return false;
    raw = text;
    parsed = p;
    source = label;
    return true;
  };

  // ① 首选：直接读播放器已经收到的响应，完全不发请求
  if (tabId) {
    try {
      const [cap] = await chrome.scripting.executeScript({
        target: { tabId },
        func: grabCapturedCaption,
        args: [{ langCode, asr: !!asr, trigger: false }],
        world: 'MAIN',
      });
      const c = cap?.result;
      subLog('读取捕获缓存:', c ? { source: c.source, error: c.error, length: c.text ? c.text.length : 0 } : null);
      if (c?.text) take(c.text, 'captured');
    } catch (e) {
      subErr('读取捕获缓存失败:', e && e.message);
    }
  }

  // ② 缓存里没有：让播放器自己请求一次，我们只取结果
  if (!parsed.cues.length && tabId) {
    try {
      const [cap] = await chrome.scripting.executeScript({
        target: { tabId },
        func: grabCapturedCaption,
        args: [{ langCode, asr: !!asr, trigger: true, timeoutMs: 8000 }],
        world: 'MAIN',
      });
      const c = cap?.result;
      subLog('触发播放器请求后捕获:', c ? { source: c.source, error: c.error, length: c.text ? c.text.length : 0 } : null);
      if (c?.text) take(c.text, `captured-${c.source || 'triggered'}`);
    } catch (e) {
      subErr('触发捕获失败:', e && e.message);
    }
  }

  // ③ 兜底：自己请求（SW → 页面上下文 → 复用 pot）
  if (!parsed.cues.length) {
    subLog('捕获失败，退回自行请求');
    try {
      const resp = await fetch(finalUrl, { credentials: 'include' });
      const text = await resp.text();
      subLog('SW 响应:', { status: resp.status, ok: resp.ok, length: text.length, head: text.slice(0, 160) });
      if (text) take(text, 'service-worker');
    } catch (e) {
      subErr('SW 请求异常:', e && e.message);
    }
  }

  if (!parsed.cues.length && tabId) {
    for (const attempt of [{ url: finalUrl, label: 'page-json3' }, { url, label: 'page-original' }]) {
      subLog('页面上下文重试:', attempt.label);
      try {
        const [res] = await chrome.scripting.executeScript({
          target: { tabId },
          func: fetchTimedtextInPage,
          args: [attempt.url],
          world: 'MAIN',
        });
        const r = res?.result;
        subLog('页面上下文响应:', {
          label: attempt.label,
          status: r?.status,
          length: r?.text ? r.text.length : 0,
          head: (r?.text || '').slice(0, 160),
        });
        if (r?.text && take(r.text, attempt.label)) break;
      } catch (e) {
        subErr('页面上下文重试失败:', e && e.message);
      }
    }
  }

  if (!parsed.cues.length && tabId) {
    subLog('尝试复用播放器自身的 pot 令牌');
    try {
      const [potRes] = await chrome.scripting.executeScript({
        target: { tabId },
        func: captureCaptionPot,
        world: 'MAIN',
      });
      const info = potRes?.result;
      subLog('pot 获取结果:', info ? { source: info.source, error: info.error, potLen: (info.pot || '').length } : null);
      potNote = info?.pot ? `pot 已获取(${info.source})` : `pot 获取失败(${info?.error || 'unknown'})`;

      if (info?.pot) {
        const withPot = new URL(finalUrl);
        withPot.searchParams.set('c', 'WEB');
        withPot.searchParams.set('potc', '1');
        withPot.searchParams.set('pot', info.pot);

        const [res] = await chrome.scripting.executeScript({
          target: { tabId },
          func: fetchTimedtextInPage,
          args: [withPot.toString()],
          world: 'MAIN',
        });
        const r = res?.result;
        subLog('带 pot 的字幕响应:', { status: r?.status, length: r?.text ? r.text.length : 0 });
        if (r?.text) take(r.text, 'page-pot');
      }
    } catch (e) {
      subErr('pot 方案失败:', e && e.message);
    }
  }

  // ④ 最后一次读缓存：触发的字幕响应可能在上面几步执行期间才到达
  if (!parsed.cues.length && tabId) {
    try {
      const [cap] = await chrome.scripting.executeScript({
        target: { tabId },
        func: grabCapturedCaption,
        args: [{ langCode, asr: !!asr, trigger: false }],
        world: 'MAIN',
      });
      const c = cap?.result;
      subLog('最后一次读取缓存:', c ? { source: c.source, error: c.error, length: c.text ? c.text.length : 0 } : null);
      if (c?.text) take(c.text, 'captured-late');
    } catch (e) {
      subErr('最后一次读取缓存失败:', e && e.message);
    }
  }

  subLog('解析结果:', {
    source,
    mode: parsed.mode,
    cueCount: parsed.cues.length,
    firstCue: parsed.cues[0] || null,
  });

  if (!parsed.cues.length) {
    subErr('无可解析字幕内容，原始响应头部:', raw.slice(0, 300));
    throw new Error(`未获取到字幕内容（捕获与自行请求均失败；${potNote}）`);
  }

  const cues = parsed.cues;
  const fmt = format === 'lrc' ? 'lrc' : 'srt';
  const text = fmt === 'lrc' ? cuesToLrc(cues) : cuesToSrt(cues);
  const base = safeFileName(`${title || 'youtube'}_${lang || ''}`) || 'youtube_subtitle';

  subLog('导出完成:', { filename: `${base}.${fmt}`, count: cues.length, textLen: text.length, source });
  return { text, filename: `${base}.${fmt}`, count: cues.length, debug: subDebugBuffer.slice() };
}

// ── 小红书下载核心逻辑 ─────────────────────────────────────────────
async function handleXhsDownload(urls, typeLabel) {
  if (currentTask.active) return;
  updateTask({ active: true, platform: 'xhs', progress: 80, text: `准备下载 ${urls.length} 个${typeLabel}...`, error: '', dlUrl: '' });

  try {
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      const ext = typeLabel === '图片' ? '.webp' : '.mp4';
      const filename = `xhs_${Date.now()}_${i+1}${ext}`;
      triggerDownload(url, filename);
      if (i < urls.length - 1) await sleep(800);
      updateTask({ progress: 80 + Math.round(((i + 1) / urls.length) * 20), text: `正在保存第 ${i + 1}/${urls.length} 个...` });
    }
    updateTask({ progress: 100, text: `✅ 下载已全部开始` });
    await sleep(5000);
    updateTask({ active: false });
  } catch (err) {
    updateTask({ active: false, error: err.message });
  }
}

// ── Bilibili 下载核心逻辑 ──────────────────────────────────────────
async function handleBiliExtract(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractBiliMedia,
      world: 'MAIN',
    });
    
    const result = res?.result;
    if (!result) return null;
    if (result.url) return result.url;

    // 🌟 核心改进：通过 API 换取合并流链接
    if (result.bvid && result.cid) {
      console.log('[BG] Fetching Bili PlayURL via API:', result.bvid, result.cid);
      // fnval=1 强制要求非 DASH 的合并 MP4/FLV 流
      const apiUrl = `https://api.bilibili.com/x/player/playurl?bvid=${result.bvid}&cid=${result.cid}&qn=64&fnval=1`;
      const r = await fetch(apiUrl);
      const data = await r.json();
      
      if (data.code === 0 && data.data?.durl?.[0]?.url) {
        return data.data.durl[0].url;
      } else {
        console.error('[BG] Bili API failed or no durl:', data);
      }
    }
    return null;
  } catch (e) {
    console.error('[BG] Bili Extract Error:', e);
    return null;
  }
}

function extractBiliMedia() {
  try {
    const playinfo = window.__playinfo__;
    if (playinfo && playinfo.data && playinfo.data.durl && playinfo.data.durl.length > 0) {
      return { url: playinfo.data.durl[0].url };
    }
    // 如果页面没给合并流，提取 ID 返回给后台去请求 API
    const bvid = window.bvid || window.__INITIAL_STATE__?.bvid || location.pathname.match(/(BV[a-zA-Z0-9]+)/)?.[1];
    const cid = window.cid || window.__INITIAL_STATE__?.videoData?.cid || window.__INITIAL_STATE__?.cid;
    return { bvid, cid };
  } catch(e) {
    return null;
  }
}

// ── Bilibili 字幕 ────────────────────────────────────────────────
// /x/player/wbi/v2 强制 WBI 签名（w_rid + wts），否则返回 -403
const WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52
];

// WBI 需要 MD5，而 crypto.subtle 不提供 MD5，故自带实现
function md5(str) {
  const rotl = (x, c) => (x << c) | (x >>> (32 - c));
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
  ];
  const K = [];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);

  const bytes = new TextEncoder().encode(str);
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, bitLen >>> 0, true);
  dv.setUint32(padded.length - 4, Math.floor(bitLen / 4294967296), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);

  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16)      { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D;          g = (3 * i + 5) % 16; }
      else             { F = C ^ (B | ~D);       g = (7 * i) % 16; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + rotl(F, S[i])) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }

  const hex = n => [0, 8, 16, 24].map(s => ((n >>> s) & 0xff).toString(16).padStart(2, '0')).join('');
  return hex(a0) + hex(b0) + hex(c0) + hex(d0);
}

let wbiKeyCache = { imgKey: '', subKey: '', expire: 0 };

async function getWbiKeys() {
  if (wbiKeyCache.expire > Date.now()) return wbiKeyCache;
  const resp = await fetch('https://api.bilibili.com/x/web-interface/nav', {
    headers: { Referer: 'https://www.bilibili.com/' },
  });
  const data = await resp.json();
  const imgUrl = data?.data?.wbi_img?.img_url;
  const subUrl = data?.data?.wbi_img?.sub_url;
  if (!imgUrl || !subUrl) throw new Error('获取签名密钥失败');
  wbiKeyCache = {
    imgKey: imgUrl.split('/').pop().split('.')[0],
    subKey: subUrl.split('/').pop().split('.')[0],
    expire: Date.now() + 3600 * 1000,
  };
  return wbiKeyCache;
}

async function signWbi(params) {
  const { imgKey, subKey } = await getWbiKeys();
  const origin = imgKey + subKey;
  const mixinKey = WBI_MIXIN_TAB.map(n => origin[n]).join('').slice(0, 32);
  const all = { ...params, wts: Math.round(Date.now() / 1000) };
  const query = Object.keys(all)
    .sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  return `${query}&w_rid=${md5(query + mixinKey)}`;
}

// 只取 bvid / cid，供字幕接口使用（extractBiliMedia 在有合并流时不返回 ID）
function extractBiliIds() {
  try {
    const state = window.__INITIAL_STATE__ || {};
    const page = Number(new URL(location.href).searchParams.get('p') || 1);
    const pages = state?.videoData?.pages;
    const bvid = state?.bvid
      || state?.videoData?.bvid
      || (location.pathname.match(/(BV[0-9A-Za-z]+)/) || [])[1];
    const cid = window.__playinfo__?.data?.cid
      || window.cid
      || (Array.isArray(pages) && pages[page - 1]?.cid)
      || state?.videoData?.cid
      || state?.cid;
    return { bvid, cid };
  } catch (e) {
    return null;
  }
}

async function handleBiliSubtitleList(tabId) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: extractBiliIds,
    world: 'MAIN',
  });
  const ids = res?.result;
  if (!ids?.bvid || !ids?.cid) throw new Error('无法定位视频 ID，请刷新页面重试');

  const query = await signWbi({ bvid: ids.bvid, cid: ids.cid });
  const resp = await fetch(`https://api.bilibili.com/x/player/wbi/v2?${query}`, {
    headers: { Referer: 'https://www.bilibili.com/' },
  });
  const data = await resp.json();
  if (data.code !== 0) throw new Error(data.message || `字幕列表获取失败 (${data.code})`);

  const raw = data?.data?.subtitle?.subtitles || [];
  const subtitles = raw
    .filter(item => item && item.subtitle_url)
    .map(item => ({
      lan: item.lan,
      label: item.lan_doc || item.lan || '未知',
      url: item.subtitle_url.startsWith('//') ? `https:${item.subtitle_url}` : item.subtitle_url,
      ai: !!item.ai_type,
    }));

  return { bvid: ids.bvid, cid: ids.cid, subtitles };
}

const pad2 = (n, len = 2) => String(n).padStart(len, '0');

// SRT 时间戳：HH:MM:SS,mmm
function fmtSrtTime(sec) {
  const ms = Math.max(0, Math.round(Number(sec) * 1000) || 0);
  return `${pad2(Math.floor(ms / 3600000))}:${pad2(Math.floor(ms % 3600000 / 60000))}:${pad2(Math.floor(ms % 60000 / 1000))},${pad2(ms % 1000, 3)}`;
}

// LRC 时间戳：[mm:ss.xx]
function fmtLrcTime(sec) {
  const cs = Math.max(0, Math.round(Number(sec) * 100) || 0);
  return `[${pad2(Math.floor(cs / 6000))}:${pad2(Math.floor(cs % 6000 / 100))}.${pad2(cs % 100)}]`;
}

// 统一成 { from, to, content } 再序列化，B 站 body 与 YouTube json3 共用
function sanitizeCues(cues) {
  return (Array.isArray(cues) ? cues : [])
    .map(cue => {
      const from = Math.max(0, Number(cue?.from) || 0);
      let to = Number(cue?.to) || 0;
      if (to <= from) to = from + 0.5;
      return { from, to, content: String(cue?.content ?? '').replace(/\r?\n/g, ' ').trim() };
    })
    .filter(cue => cue.content);
}

function cuesToSrt(cues) {
  const blocks = sanitizeCues(cues).map((cue, i) =>
    `${i + 1}\n${fmtSrtTime(cue.from)} --> ${fmtSrtTime(cue.to)}\n${cue.content}`
  );
  return '\uFEFF' + blocks.join('\n\n') + '\n';
}

function cuesToLrc(cues) {
  const lines = sanitizeCues(cues).map(cue => `${fmtLrcTime(cue.from)}${cue.content}`);
  return '\uFEFF' + lines.join('\n') + '\n';
}

function biliBodyToCues(body) {
  return (Array.isArray(body) ? body : []).map(item => ({
    from: Number(item?.from) || 0,
    to: Number(item?.to) || 0,
    content: item?.content ?? '',
  }));
}

function safeFileName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

async function handleBiliSubtitleText({ url, lang, format, title }) {
  if (!url) throw new Error('缺少字幕地址');
  const resp = await fetch(url, { headers: { Referer: 'https://www.bilibili.com/' } });
  if (!resp.ok) throw new Error(`字幕文件获取失败 (${resp.status})`);
  const data = await resp.json();

  const body = Array.isArray(data?.body) ? data.body : [];
  if (!body.length) throw new Error('字幕内容为空');

  const fmt = format === 'lrc' ? 'lrc' : 'srt';
  const cues = biliBodyToCues(body);
  const text = fmt === 'lrc' ? cuesToLrc(cues) : cuesToSrt(cues);
  const base = safeFileName(`${title || 'bilibili'}_${lang || ''}`) || 'bilibili_subtitle';

  return { text, filename: `${base}.${fmt}`, count: body.length };
}

// ── Douyin 下载核心逻辑 ──────────────────────────────────────────
async function handleDouyinExtract(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractDouyinMedia,
      world: 'MAIN',
    });
    return res?.result;
  } catch (e) {
    console.error('[PureDown] Douyin Extract Error:', e);
    return null;
  }
}

function extractDouyinMedia() {
  return (async () => {
    try {
      const url = window.location.href;
      const urlObj = new URL(url);
      const targetId = urlObj.searchParams.get('modal_id') || url.match(/\/video\/(\d+)/)?.[1] || url.split('/').pop();
      
      let result = null;
      let fallback = null;
      const seen = new WeakSet();

      // 验证是否为有效的视频或封面地址
      const isMedia = (u) => {
        if (!u || typeof u !== 'string' || u.startsWith('blob:')) return false;
        return u.includes('http') && (u.includes('tos') || u.includes('aweme/v1/play') || u.includes('/video/') || u.includes('dy') || u.includes('tos-cn-p'));
      };

      // 清理并选择最佳 URL
      const pickUrl = (obj) => {
        if (!obj) return null;
        if (typeof obj === 'string') {
          const clean = obj.replace(/\\u002F/g, '/').replace(/\\u0026/g, '&').replace(/\\+$/, '').replace(/\/+$/, '');
          return isMedia(clean) ? clean : null;
        }
        if (Array.isArray(obj)) return pickUrl(obj[0]);
        if (typeof obj === 'object') {
          const keys = ['url_list', 'urlList', 'play_addr', 'playAddr', 'download_addr', 'cover', 'origin_cover'];
          for (const k of keys) {
            const res = pickUrl(obj[k]);
            if (res) return res;
          }
        }
        return null;
      };

      // 递归扫描对象树
      const walk = (obj, depth = 0) => {
        if (!obj || result || depth > 30 || typeof obj !== 'object' || seen.has(obj)) return;
        seen.add(obj);

        const objId = String(obj.aweme_id || obj.itemId || obj.id || obj.awemeId || obj.group_id || obj.wid || '');
        const isMatch = targetId && (objId === targetId || (targetId.includes(objId) && objId.length > 10));

        const v = obj.video || (obj.play_addr ? obj : null);
        if (v && (v.play_addr || v.playAddr || v.url_list)) {
          const playUrl = pickUrl(v.play_addr || v.playAddr || v.url_list || v);
          if (playUrl) {
            const data = {
              id: objId,
              url: playUrl.replace('playwm', 'play').replace('http://', 'https://'),
              cover: pickUrl(obj.cover || v.cover || v.origin_cover || obj.cover_addr) || '',
              title: (obj.desc || obj.title || document.title).split('\n')[0].trim(),
              author: obj.author?.nickname || obj.nickname || obj.user?.nickname || ''
            };
            if (isMatch) result = data;
            else if (!fallback) fallback = data;
          }
        }

        if (!result) {
          for (const k in obj) {
            if (Object.prototype.hasOwnProperty.call(obj, k)) walk(obj[k], depth + 1);
          }
        }
      };

      // 方案 1: SPA 专项扫描 (针对动态加载的弹窗)
      if (window._ROUTER_DATA?.loaderData) {
        const ld = window._ROUTER_DATA.loaderData;
        for (const k in ld) if (k.includes(targetId) || k.includes('video')) walk(ld[k]);
      }

      // 方案 2: 全局变量扫描
      if (!result) {
        const globals = ['_ROUTER_DATA', 'RENDER_DATA', '__NEXT_DATA__', 'SSR_DATA'];
        globals.forEach(g => { if (!result && window[g]) walk(window[g]); });
      }

      // 方案 3: 脚本源码分析 (正则兜底)
      if (!result && targetId) {
        document.querySelectorAll('script').forEach(s => {
          if (result || s.textContent.length < 100) return;
          const content = s.textContent;
          if (content.includes(targetId)) {
            try {
              const jsonMatch = content.match(/\{[\s\S]*\}/);
              if (jsonMatch) walk(JSON.parse(jsonMatch[0]));
            } catch(e){}
            if (!result) {
              const vidRegex = /"(https?:\/\/[^"]+?(?:v-tos|aweme\/v1\/play)[^"]+?)"/g;
              const m = vidRegex.exec(content);
              if (m && !fallback) {
                const u = m[1].replace(/\\u002F/g, '/').replace(/\\u0026/g, '&').replace(/\\+$/, '');
                fallback = { url: u.replace('playwm', 'play'), title: document.title, cover: '', author: '' };
              }
            }
          }
        });
      }

      // 方案 4: API 接口拨号 (针对彻底异步的情况)
      if (!result && targetId && targetId.length > 10) {
        try {
          const api = `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${targetId}&device_platform=webapp&aid=6383`;
          const resp = await fetch(api, { credentials: 'include' });
          if (resp.ok) {
            const text = await resp.text();
            if (text.trim().startsWith('{')) {
              const json = JSON.parse(text);
              if (json?.aweme_detail) walk(json.aweme_detail);
            }
          }
        } catch(e) {}
      }

      return result || fallback;
    } catch (e) {
      return null;
    }
  })();
}

