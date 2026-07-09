// ==UserScript==
// @name         京东售后助手 DEV Loader
// @namespace    https://local.jd-after-sale-helper/
// @version      0.1.0
// @description  本地开发引导脚本：每次页面加载时从 127.0.0.1 拉取最新版京东售后助手业务模块。
// @author       JD After Sale Helper
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const PREFIX = '[京东售后助手-Loader]';
  const DEV_URL = `http://127.0.0.1:17890/jd-after-sale-assistant.modules.user.js?ts=${Date.now()}`;

  GM_xmlhttpRequest({
    method: 'GET',
    url: DEV_URL,
    timeout: 10000,
    onload(response) {
      if (response.status < 200 || response.status >= 300) {
        console.warn(PREFIX, '加载本地业务模块失败', response.status, response.responseText.slice(0, 300));
        return;
      }
      try {
        eval(`${response.responseText}\n//# sourceURL=jd-after-sale-assistant-dev.user.js`);
        console.log(PREFIX, '已加载本地业务模块', DEV_URL);
      } catch (error) {
        console.warn(PREFIX, '执行业务模块失败', error);
      }
    },
    onerror(error) {
      console.warn(PREFIX, '请求本地业务模块失败，请确认本地服务已启动', error);
    },
    ontimeout() {
      console.warn(PREFIX, '请求本地业务模块超时，请确认本地服务已启动');
    },
  });
})();
