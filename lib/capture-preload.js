/**
 * 隐藏窗口的预加载脚本：TikTok 主页自己请求作品列表时，复制一份响应文字放在 window.__zcTtCapture 里供插件读取。
 * 不改请求、不改响应，也不往网页里放别的东西。
 */

'use strict';

const { contextBridge } = require('electron');

/* eslint-disable no-undef */
function install(PATTERNS, MAX) {
  if (window.__zcTtCapture) return;
  const store = [];
  Object.defineProperty(window, '__zcTtCapture', { value: store, enumerable: false });
  const wanted = (url) => {
    const s = String(url || '');
    for (const p of PATTERNS) if (s.indexOf(p) >= 0) return true;
    return false;
  };
  const keep = (url, text) => {
    if (typeof text !== 'string' || !text || !wanted(url)) return;
    store.push({ url: String(url), text });
    if (store.length > MAX) store.splice(0, store.length - MAX);
  };
  const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (proto) {
    const open = proto.open;
    const send = proto.send;
    proto.open = function (method, url) {
      this.__zcTtUrl = url;
      return open.apply(this, arguments);
    };
    proto.send = function () {
      this.addEventListener('load', function () {
        try {
          let text = '';
          if (this.responseType === '' || this.responseType === 'text') text = this.responseText;
          else if (this.responseType === 'json') text = JSON.stringify(this.response);
          keep(this.responseURL || this.__zcTtUrl, text);
        } catch (e) { /* ignore */ }
      });
      return send.apply(this, arguments);
    };
  }
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : String((input && input.url) || '');
        if (wanted(url)) {
          p.then((res) => res.clone().text().then((text) => keep(res.url || url, text))).catch(() => {});
        }
      } catch (e) { /* ignore */ }
      return p;
    };
  }
}
/* eslint-enable no-undef */

try {
  contextBridge.executeInMainWorld({ func: install, args: [['/api/post/item_list', '/api/creator/item_list'], 40] });
} catch (e) { /* 执行不了时只用页面上的作品卡片 */ }
