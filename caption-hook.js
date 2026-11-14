// ================================================================
// PureDown Pro - 字幕响应捕获钩子
// 在 document_start 注入 MAIN world，先于播放器发请求安装 hook，
// 把播放器自己请求到的字幕响应体缓存下来，插件直接取用，无需二次请求。
// ================================================================
(function () {
  'use strict';
  if (window.__puredownCaptionHook) return;
  window.__puredownCaptionHook = true;

  const TAG = '[PureDown/Sub][hook]';
  const MAX_CACHE = 12;
  const cache = [];
  window.__puredownCaptions = cache;

  const isCaptionUrl = (url) => typeof url === 'string' && url.indexOf('/api/timedtext') !== -1;

  function push(url, text) {
    try {
      if (!isCaptionUrl(url) || typeof text !== 'string' || !text.length) return;
      if (cache.some(item => item.url === url)) return;
      cache.push({ url, text, at: Date.now() });
      while (cache.length > MAX_CACHE) cache.shift();
      console.log(TAG, '已捕获字幕响应:', { length: text.length, head: text.slice(0, 80) });
    } catch (e) {}
  }

  // ── fetch ──────────────────────────────────────────────────────
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input, init) {
        const promise = origFetch.apply(this, arguments);
        try {
          const url = typeof input === 'string' ? input : (input && input.url);
          if (isCaptionUrl(url)) {
            promise.then(resp => {
              try {
                resp.clone().text().then(text => push(url, text)).catch(() => {});
              } catch (e) {}
            }).catch(() => {});
          }
        } catch (e) {}
        return promise;
      };
    }
  } catch (e) {
    console.warn(TAG, 'fetch hook 安装失败:', e && e.message);
  }

  // ── XMLHttpRequest ─────────────────────────────────────────────
  try {
    const XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;

      XHR.prototype.open = function (method, url) {
        try { this.__puredownUrl = url; } catch (e) {}
        return origOpen.apply(this, arguments);
      };

      XHR.prototype.send = function () {
        try {
          const url = this.__puredownUrl;
          if (isCaptionUrl(url)) {
            this.addEventListener('load', () => {
              try {
                const text = this.responseType === '' || this.responseType === 'text'
                  ? this.responseText
                  : '';
                push(url, text);
              } catch (e) {}
            });
          }
        } catch (e) {}
        return origSend.apply(this, arguments);
      };
    }
  } catch (e) {
    console.warn(TAG, 'XHR hook 安装失败:', e && e.message);
  }

  console.log(TAG, '字幕响应捕获已就绪');
})();
