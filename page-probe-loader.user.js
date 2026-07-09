// ==UserScript==
// @name         页面证据采集探针 DEV Loader
// @namespace    https://local.page-probe/
// @version      0.1.0
// @description  本地开发引导脚本：每次页面加载时从 127.0.0.1 拉取最新版页面探针主脚本。
// @author       Page Probe
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        GM_download
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const PREFIX = '[页面探针-Loader]';
  const DEV_URL = `http://127.0.0.1:17890/page-probe.user.js?ts=${Date.now()}`;

  GM_xmlhttpRequest({
    method: 'GET',
    url: DEV_URL,
    timeout: 10000,
    onload(response) {
      if (response.status < 200 || response.status >= 300) {
        console.warn(PREFIX, '加载本地主脚本失败', response.status, response.responseText.slice(0, 300));
        return;
      }
      try {
        eval(`${response.responseText}\n//# sourceURL=page-probe-dev.user.js`);
        console.log(PREFIX, '已加载本地主脚本', DEV_URL);
      } catch (error) {
        console.warn(PREFIX, '执行本地主脚本失败', error);
      }
    },
    onerror(error) {
      console.warn(PREFIX, '请求本地主脚本失败，请确认本地服务已启动', error);
    },
    ontimeout() {
      console.warn(PREFIX, '请求本地主脚本超时，请确认本地服务已启动');
    },
  });
})();
