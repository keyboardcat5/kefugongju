// ==UserScript==
// @name         页面证据采集探针 v0.1
// @namespace    https://local.page-probe/
// @version      0.1.0
// @description  通用页面证据采集探针：采集 DOM、iframe、表格、控件和接口证据，辅助后续页面自动化脚本开发。
// @author       Page Probe
// @match        *://*/*
// @grant        GM_setClipboard
// @grant        GM_download
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const TargetWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  const Config = {
    appName: '页面证据采集探针 v0.1',
    logPrefix: '[页面探针]',
    panelId: 'page-probe-panel',
    maxBodyText: 3000,
    maxResponseText: 5000,
    maxHtmlSnippet: 1200,
    maxItems: 200,
    keywordMinLength: 2,
    keywordTopN: 50,
    keywordStopWords: new Set([
      'the',
      'and',
      'for',
      'with',
      'this',
      'that',
      'from',
      'http',
      'https',
      'www',
      'com',
      'true',
      'false',
      'null',
      'undefined',
      '页面',
      '按钮',
      '点击',
      '确定',
      '取消',
      '提交',
      '查询',
      '搜索',
      '全部',
      '没有',
      '更多',
      '操作',
      '查看',
      '保存',
    ]),
  };

  const State = {
    scans: [],
    networkRecords: [],
    logs: [],
    listening: false,
    requestSeq: 0,
    originalFetch: null,
    originalXHROpen: null,
    originalXHRSend: null,
    panelPosition: null,
  };

  const Utils = {
    now() {
      return new Date().toISOString();
    },

    log(message, data) {
      const entry = { timestamp: Utils.now(), level: 'info', message, data: data || null };
      State.logs.push(entry);
      console.log(Config.logPrefix, message, data || '');
      UI.updateStatus(message);
    },

    warn(message, error) {
      const entry = {
        timestamp: Utils.now(),
        level: 'warn',
        message,
        error: Utils.errorToPlain(error),
      };
      State.logs.push(entry);
      console.warn(Config.logPrefix, message, error);
      UI.updateStatus(`警告：${message}`);
    },

    errorToPlain(error) {
      if (!error) return null;
      return {
        name: error.name || '',
        message: error.message || String(error),
        stack: error.stack || '',
      };
    },

    safeText(value, limit) {
      const text = value == null ? '' : String(value);
      return typeof limit === 'number' ? text.slice(0, limit) : text;
    },

    normalizeText(value) {
      return Utils.safeText(value)
        .replace(/\s+/g, ' ')
        .trim();
    },

    uniqueId(prefix) {
      State.requestSeq += 1;
      return `${prefix}-${Date.now()}-${State.requestSeq}`;
    },

    getElementPath(element) {
      try {
        if (!element || !element.tagName) return '';
        const parts = [];
        let current = element;
        while (current && current.nodeType === 1 && parts.length < 8) {
          let part = current.tagName.toLowerCase();
          if (current.id) {
            part += `#${current.id}`;
            parts.unshift(part);
            break;
          }
          const className = Utils.normalizeText(current.className || '')
            .split(' ')
            .filter(Boolean)
            .slice(0, 3)
            .join('.');
          if (className) part += `.${className}`;
          const parent = current.parentElement;
          if (parent) {
            const sameTagSiblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
            if (sameTagSiblings.length > 1) {
              part += `:nth-of-type(${sameTagSiblings.indexOf(current) + 1})`;
            }
          }
          parts.unshift(part);
          current = parent;
        }
        return parts.join(' > ');
      } catch (error) {
        Utils.warn('生成元素路径失败', error);
        return '';
      }
    },

    detectResponseType(text, contentType) {
      const type = String(contentType || '').toLowerCase();
      const trimmed = Utils.safeText(text).trim();
      if (type.includes('application/json') || trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json';
      if (type.includes('text/html') || /<\/?[a-z][\s\S]*>/i.test(trimmed)) return 'html';
      return 'text';
    },

    summarizeJson(value, depth = 0) {
      if (depth > 3) return Array.isArray(value) ? '[Array]' : '[Object]';
      if (Array.isArray(value)) {
        return {
          type: 'array',
          length: value.length,
          sample: value.length ? Utils.summarizeJson(value[0], depth + 1) : null,
        };
      }
      if (value && typeof value === 'object') {
        const result = {};
        Object.keys(value)
          .slice(0, 80)
          .forEach((key) => {
            const item = value[key];
            if (Array.isArray(item)) {
              result[key] = { type: 'array', length: item.length };
            } else if (item && typeof item === 'object') {
              result[key] = {
                type: 'object',
                keys: Object.keys(item).slice(0, 30),
              };
            } else {
              result[key] = { type: typeof item, sample: Utils.safeText(item, 120) };
            }
          });
        return result;
      }
      return { type: typeof value, sample: Utils.safeText(value, 120) };
    },

    summarizeHtml(htmlText) {
      try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(Utils.safeText(htmlText), 'text/html');
        const text = Utils.normalizeText(doc.body ? doc.body.innerText : doc.documentElement.innerText);
        return {
          tableCount: doc.querySelectorAll('table').length,
          trCount: doc.querySelectorAll('tr').length,
          tdCount: doc.querySelectorAll('td').length,
          buttons: Array.from(doc.querySelectorAll('button, input[type="button"], input[type="submit"]'))
            .slice(0, 80)
            .map((el) => Utils.normalizeText(el.innerText || el.value || el.getAttribute('aria-label') || ''))
            .filter(Boolean),
          frequentKeywords: DomProbe.extractKeywords(text),
          textPreview: Utils.safeText(text, 1000),
        };
      } catch (error) {
        Utils.warn('HTML 响应摘要解析失败', error);
        return null;
      }
    },

    downloadText(filename, text, mimeType) {
      const blob = new Blob([text], { type: mimeType });
      const url = URL.createObjectURL(blob);
      try {
        if (typeof GM_download === 'function') {
          GM_download({ url, name: filename, saveAs: true });
          setTimeout(() => URL.revokeObjectURL(url), 5000);
          return;
        }
      } catch (error) {
        Utils.warn('GM_download 调用失败，回退为普通下载', error);
      }
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    },
  };

  const DomProbe = {
    scanPageStructure() {
      return DomProbe.runScan('page-structure', () => {
        const bodyText = document.body ? document.body.innerText : '';
        const frequentKeywords = DomProbe.extractKeywords(bodyText);
        return {
          location: {
            href: location.href,
            origin: location.origin,
            pathname: location.pathname,
            search: location.search,
            hash: location.hash,
          },
          title: document.title,
          readyState: document.readyState,
          iframes: DomProbe.scanIframes(false),
          tables: DomProbe.scanTables(false),
          controls: DomProbe.scanControls(false),
          frequentKeywords,
          keywordHtmlSnippets: DomProbe.findKeywordHtmlSnippets(frequentKeywords),
          bodyTextPreview: Utils.safeText(bodyText, Config.maxBodyText),
        };
      });
    },

    scanIframes(store = true) {
      const data = Array.from(document.querySelectorAll('iframe'))
        .slice(0, Config.maxItems)
        .map((iframe, index) => ({
          index,
          src: iframe.src || iframe.getAttribute('src') || '',
          name: iframe.name || '',
          id: iframe.id || '',
          title: iframe.title || '',
          width: iframe.getAttribute('width') || iframe.clientWidth,
          height: iframe.getAttribute('height') || iframe.clientHeight,
          path: Utils.getElementPath(iframe),
          accessible: DomProbe.isFrameAccessible(iframe),
        }));
      return store ? DomProbe.storeScan('iframes', data) : data;
    },

    isFrameAccessible(iframe) {
      try {
        return Boolean(iframe.contentDocument && iframe.contentDocument.documentElement);
      } catch (error) {
        return false;
      }
    },

    scanTables(store = true) {
      const data = Array.from(document.querySelectorAll('table'))
        .slice(0, Config.maxItems)
        .map((table, index) => {
          const rows = Array.from(table.querySelectorAll('tr'));
          const firstRows = rows.slice(0, 8).map((row) =>
            Array.from(row.querySelectorAll('th,td'))
              .slice(0, 12)
              .map((cell) => Utils.normalizeText(cell.innerText))
          );
          return {
            index,
            rowCount: rows.length,
            columnCount: rows.reduce((max, row) => Math.max(max, row.querySelectorAll('th,td').length), 0),
            headers: Array.from(table.querySelectorAll('th'))
              .slice(0, 40)
              .map((cell) => Utils.normalizeText(cell.innerText))
              .filter(Boolean),
            firstRows,
            path: Utils.getElementPath(table),
            htmlPreview: Utils.safeText(table.outerHTML, Config.maxHtmlSnippet),
          };
        });
      return store ? DomProbe.storeScan('tables', data) : data;
    },

    scanControls(store = true) {
      const buttons = Array.from(
        document.querySelectorAll('button, input[type="button"], input[type="submit"], input[type="reset"], [role="button"]')
      )
        .slice(0, Config.maxItems)
        .map((el, index) => ({
          index,
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || '',
          text: Utils.normalizeText(el.innerText || el.value || el.getAttribute('aria-label') || el.title || ''),
          disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
          id: el.id || '',
          name: el.getAttribute('name') || '',
          className: Utils.safeText(el.className, 200),
          path: Utils.getElementPath(el),
          htmlPreview: Utils.safeText(el.outerHTML, 700),
        }));

      const fields = Array.from(document.querySelectorAll('input, select, textarea'))
        .slice(0, Config.maxItems)
        .map((el, index) => ({
          index,
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || '',
          name: el.getAttribute('name') || '',
          id: el.id || '',
          placeholder: el.getAttribute('placeholder') || '',
          value: Utils.safeText(el.value, 300),
          checked: typeof el.checked === 'boolean' ? el.checked : undefined,
          disabled: Boolean(el.disabled),
          options: el.tagName.toLowerCase() === 'select'
            ? Array.from(el.options)
                .slice(0, 50)
                .map((option) => ({ text: Utils.normalizeText(option.text), value: option.value }))
            : undefined,
          path: Utils.getElementPath(el),
          htmlPreview: Utils.safeText(el.outerHTML, 700),
        }));

      const data = { buttons, fields };
      return store ? DomProbe.storeScan('controls', data) : data;
    },

    extractKeywords(text) {
      const normalized = Utils.safeText(text)
        .replace(/[^\p{L}\p{N}_\u4e00-\u9fa5]+/gu, ' ')
        .trim();
      const words = normalized.match(/[\u4e00-\u9fa5]{2,}|[A-Za-z][A-Za-z0-9_]{2,}|\d{2,}/g) || [];
      const counts = new Map();
      words.forEach((word) => {
        const key = word.toLowerCase();
        if (key.length < Config.keywordMinLength || Config.keywordStopWords.has(key)) return;
        counts.set(key, (counts.get(key) || 0) + 1);
      });
      return Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, Config.keywordTopN)
        .map(([word, count]) => ({ word, count }));
    },

    findKeywordHtmlSnippets(keywords) {
      try {
        if (!document.body) return [];
        const nodeFilter = TargetWindow.NodeFilter || window.NodeFilter;
        if (!nodeFilter) return [];
        const targets = keywords
          .map((item) => item.word)
          .filter((word) => word && word.length >= 2)
          .slice(0, 15);
        const snippets = [];
        const walker = document.createTreeWalker(document.body, nodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            const text = Utils.normalizeText(node.nodeValue || '');
            if (!text) return nodeFilter.FILTER_REJECT;
            return targets.some((word) => text.toLowerCase().includes(word.toLowerCase()))
              ? nodeFilter.FILTER_ACCEPT
              : nodeFilter.FILTER_REJECT;
          },
        });
        let node = walker.nextNode();
        while (node && snippets.length < 30) {
          const text = Utils.normalizeText(node.nodeValue || '');
          const matchedKeyword = targets.find((word) => text.toLowerCase().includes(word.toLowerCase()));
          const element = node.parentElement ? node.parentElement.closest('tr, li, form, section, article, div, td, span') : null;
          if (element) {
            snippets.push({
              keyword: matchedKeyword,
              text: Utils.safeText(text, 500),
              path: Utils.getElementPath(element),
              htmlPreview: Utils.safeText(element.outerHTML, Config.maxHtmlSnippet),
            });
          }
          node = walker.nextNode();
        }
        return snippets;
      } catch (error) {
        Utils.warn('采集关键文本附近 HTML 失败', error);
        return [];
      }
    },

    runScan(type, producer) {
      try {
        const data = producer();
        return DomProbe.storeScan(type, data);
      } catch (error) {
        Utils.warn(`${type} 扫描失败`, error);
        return null;
      }
    },

    storeScan(type, data) {
      const scan = {
        id: Utils.uniqueId('scan'),
        type,
        timestamp: Utils.now(),
        data,
      };
      State.scans.push(scan);
      Utils.log(`已完成扫描：${type}`);
      return data;
    },
  };

  const NetworkProbe = {
    start() {
      if (State.listening) {
        Utils.log('接口监听已经开启');
        return;
      }
      NetworkProbe.hookFetch();
      NetworkProbe.hookXHR();
      State.listening = true;
      Utils.log('已开启接口监听');
    },

    stop() {
      try {
        if (State.originalFetch) TargetWindow.fetch = State.originalFetch;
        if (State.originalXHROpen) TargetWindow.XMLHttpRequest.prototype.open = State.originalXHROpen;
        if (State.originalXHRSend) TargetWindow.XMLHttpRequest.prototype.send = State.originalXHRSend;
        State.listening = false;
        Utils.log('已停止接口监听');
      } catch (error) {
        Utils.warn('停止接口监听失败', error);
      }
    },

    hookFetch() {
      if (State.originalFetch || typeof TargetWindow.fetch !== 'function') return;
      State.originalFetch = TargetWindow.fetch;
      TargetWindow.fetch = async function pageProbeFetch(input, init) {
        const requestId = Utils.uniqueId('req');
        const requestInfo = NetworkProbe.parseFetchRequest(input, init);
        const startedAt = Date.now();
        try {
          const response = await State.originalFetch.apply(this, arguments);
          NetworkProbe.captureFetchResponse(requestId, requestInfo, response, startedAt);
          return response;
        } catch (error) {
          NetworkProbe.storeRecord({
            requestId,
            timestamp: Utils.now(),
            type: 'fetch',
            request: requestInfo,
            error: Utils.errorToPlain(error),
            durationMs: Date.now() - startedAt,
          });
          throw error;
        }
      };
    },

    parseFetchRequest(input, init) {
      let url = '';
      let method = 'GET';
      let body = '';
      try {
        if (typeof input === 'string') {
          url = input;
        } else if (input && input.url) {
          url = input.url;
          method = input.method || method;
        }
        if (init && init.method) method = init.method;
        if (init && init.body != null) body = NetworkProbe.serializeBody(init.body);
      } catch (error) {
        Utils.warn('解析 fetch 请求失败', error);
      }
      return { url, method, body };
    },

    async captureFetchResponse(requestId, requestInfo, response, startedAt) {
      try {
        const cloned = response.clone();
        const text = await cloned.text();
        const contentType = response.headers ? response.headers.get('content-type') : '';
        NetworkProbe.storeRecord({
          requestId,
          timestamp: Utils.now(),
          type: 'fetch',
          request: requestInfo,
          response: NetworkProbe.parseResponse(text, contentType, response.status),
          durationMs: Date.now() - startedAt,
        });
      } catch (error) {
        Utils.warn('记录 fetch 响应失败', error);
      }
    },

    hookXHR() {
      if (State.originalXHROpen || State.originalXHRSend) return;
      State.originalXHROpen = TargetWindow.XMLHttpRequest.prototype.open;
      State.originalXHRSend = TargetWindow.XMLHttpRequest.prototype.send;

      TargetWindow.XMLHttpRequest.prototype.open = function pageProbeOpen(method, url) {
        this.__pageProbe = {
          requestId: Utils.uniqueId('req'),
          method: method || 'GET',
          url: url || '',
          startedAt: 0,
          body: '',
        };
        return State.originalXHROpen.apply(this, arguments);
      };

      TargetWindow.XMLHttpRequest.prototype.send = function pageProbeSend(body) {
        const xhr = this;
        if (xhr.__pageProbe) {
          xhr.__pageProbe.startedAt = Date.now();
          xhr.__pageProbe.body = NetworkProbe.serializeBody(body);
          xhr.addEventListener('loadend', function () {
            NetworkProbe.captureXHR(xhr);
          });
        }
        return State.originalXHRSend.apply(this, arguments);
      };
    },

    captureXHR(xhr) {
      try {
        const meta = xhr.__pageProbe || {};
        let responseText = '';
        if (!xhr.responseType || xhr.responseType === 'text' || xhr.responseType === '') {
          responseText = xhr.responseText || '';
        } else if (typeof xhr.response === 'string') {
          responseText = xhr.response;
        } else {
          responseText = `[non-text responseType=${xhr.responseType}]`;
        }
        const contentType = xhr.getResponseHeader ? xhr.getResponseHeader('content-type') : '';
        NetworkProbe.storeRecord({
          requestId: meta.requestId || Utils.uniqueId('req'),
          timestamp: Utils.now(),
          type: 'xhr',
          request: {
            url: meta.url || xhr.responseURL || '',
            method: meta.method || 'GET',
            body: meta.body || '',
          },
          response: NetworkProbe.parseResponse(responseText, contentType, xhr.status),
          durationMs: meta.startedAt ? Date.now() - meta.startedAt : null,
        });
      } catch (error) {
        Utils.warn('记录 XHR 响应失败', error);
      }
    },

    parseResponse(text, contentType, status) {
      const responseText = Utils.safeText(text, Config.maxResponseText);
      const responseType = Utils.detectResponseType(text, contentType);
      const result = {
        status,
        contentType: contentType || '',
        responseType,
        responseText,
      };
      if (responseType === 'json') {
        try {
          result.jsonShape = Utils.summarizeJson(JSON.parse(text));
        } catch (error) {
          result.jsonParseError = Utils.errorToPlain(error);
        }
      }
      if (responseType === 'html') {
        result.htmlSummary = Utils.summarizeHtml(text);
      }
      return result;
    },

    serializeBody(body) {
      try {
        if (body == null) return '';
        if (typeof body === 'string') return Utils.safeText(body, 5000);
        if (body instanceof URLSearchParams) return Utils.safeText(body.toString(), 5000);
        if (body instanceof FormData) {
          const pairs = [];
          body.forEach((value, key) => {
            pairs.push([key, value instanceof File ? `[File name=${value.name} size=${value.size}]` : Utils.safeText(value, 500)]);
          });
          return JSON.stringify(pairs);
        }
        if (body instanceof Blob) return `[Blob type=${body.type} size=${body.size}]`;
        return Utils.safeText(JSON.stringify(body), 5000);
      } catch (error) {
        Utils.warn('序列化请求 body 失败', error);
        return '[unserializable body]';
      }
    },

    storeRecord(record) {
      State.networkRecords.push(record);
      Utils.log(`已记录接口：${record.requestId}`);
      UI.updateCounts();
    },
  };

  const ReportBuilder = {
    buildJson() {
      return {
        meta: {
          appName: Config.appName,
          generatedAt: Utils.now(),
          page: {
            href: location.href,
            title: document.title,
          },
          userAgent: navigator.userAgent,
        },
        scans: State.scans,
        networkRecords: State.networkRecords,
        logs: State.logs,
      };
    },

    buildMarkdown() {
      const evidence = ReportBuilder.buildJson();
      const lines = [];
      lines.push(`# ${Config.appName} 证据报告`);
      lines.push('');
      lines.push(`- 生成时间：${evidence.meta.generatedAt}`);
      lines.push(`- 页面地址：${evidence.meta.page.href}`);
      lines.push(`- 页面标题：${evidence.meta.page.title}`);
      lines.push(`- 扫描次数：${State.scans.length}`);
      lines.push(`- 接口记录数：${State.networkRecords.length}`);
      lines.push('');

      lines.push('## 扫描摘要');
      State.scans.forEach((scan) => {
        lines.push('');
        lines.push(`### ${scan.type}`);
        lines.push(`- scanId：${scan.id}`);
        lines.push(`- timestamp：${scan.timestamp}`);
        lines.push('');
        lines.push('```json');
        lines.push(JSON.stringify(scan.data, null, 2));
        lines.push('```');
      });

      lines.push('');
      lines.push('## 接口记录');
      State.networkRecords.forEach((record) => {
        lines.push('');
        lines.push(`### ${record.requestId}`);
        lines.push(`- timestamp：${record.timestamp}`);
        lines.push(`- type：${record.type}`);
        lines.push(`- method：${record.request && record.request.method}`);
        lines.push(`- url：${record.request && record.request.url}`);
        lines.push(`- status：${record.response && record.response.status}`);
        lines.push(`- durationMs：${record.durationMs}`);
        if (record.request && record.request.body) {
          lines.push('');
          lines.push('请求 body：');
          lines.push('```text');
          lines.push(record.request.body);
          lines.push('```');
        }
        if (record.response) {
          lines.push('');
          lines.push('响应摘要：');
          lines.push('```json');
          lines.push(
            JSON.stringify(
              {
                contentType: record.response.contentType,
                responseType: record.response.responseType,
                jsonShape: record.response.jsonShape,
                htmlSummary: record.response.htmlSummary,
                jsonParseError: record.response.jsonParseError,
              },
              null,
              2
            )
          );
          lines.push('```');
          lines.push('');
          lines.push('响应前 5000 字：');
          lines.push('```text');
          lines.push(record.response.responseText || '');
          lines.push('```');
        }
      });

      lines.push('');
      lines.push('## 原始证据 JSON');
      lines.push('```json');
      lines.push(JSON.stringify(evidence, null, 2));
      lines.push('```');
      return lines.join('\n');
    },
  };

  const UI = {
    init() {
      const ready = () => {
        try {
          UI.createPanel();
          UI.updateCounts();
          Utils.log('探针面板已加载');
        } catch (error) {
          Utils.warn('创建探针面板失败', error);
        }
      };

      if (document.body) {
        ready();
      } else {
        document.addEventListener('DOMContentLoaded', ready, { once: true });
      }
    },

    createPanel() {
      if (document.getElementById(Config.panelId)) return;

      const style = document.createElement('style');
      style.textContent = `
        #${Config.panelId} {
          position: fixed;
          left: 14px;
          bottom: 14px;
          width: 252px;
          z-index: 2147483647;
          background: #111827;
          color: #f9fafb;
          border: 1px solid rgba(255,255,255,0.18);
          border-radius: 8px;
          box-shadow: 0 12px 30px rgba(0,0,0,0.28);
          font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          overflow: hidden;
        }
        #${Config.panelId} * { box-sizing: border-box; }
        #${Config.panelId} .pp-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 8px 10px;
          background: #0f172a;
          cursor: move;
          user-select: none;
        }
        #${Config.panelId} .pp-title {
          font-weight: 700;
          color: #fff;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        #${Config.panelId} .pp-badge {
          color: #a7f3d0;
          font-size: 11px;
          white-space: nowrap;
        }
        #${Config.panelId} .pp-body {
          padding: 8px;
        }
        #${Config.panelId} .pp-grid {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 6px;
        }
        #${Config.panelId} button {
          min-height: 28px;
          border: 1px solid rgba(255,255,255,0.16);
          border-radius: 6px;
          background: #1f2937;
          color: #f9fafb;
          cursor: pointer;
          padding: 5px 6px;
          font-size: 12px;
          line-height: 1.2;
        }
        #${Config.panelId} button:hover { background: #374151; }
        #${Config.panelId} button.pp-danger { background: #3f1f29; }
        #${Config.panelId} button.pp-primary { background: #164e63; }
        #${Config.panelId} .pp-status {
          margin-top: 8px;
          padding: 6px;
          min-height: 28px;
          max-height: 58px;
          overflow: auto;
          background: rgba(255,255,255,0.06);
          border-radius: 6px;
          color: #d1d5db;
          word-break: break-word;
        }
        #${Config.panelId} .pp-counts {
          display: flex;
          justify-content: space-between;
          gap: 6px;
          margin-top: 7px;
          color: #9ca3af;
        }
      `;
      document.documentElement.appendChild(style);

      const panel = document.createElement('div');
      panel.id = Config.panelId;
      panel.innerHTML = `
        <div class="pp-head" data-drag-handle="1">
          <div class="pp-title">页面证据采集探针</div>
          <div class="pp-badge" data-pp-listening>未监听</div>
        </div>
        <div class="pp-body">
          <div class="pp-grid">
            <button type="button" data-action="scanPage">扫描页面结构</button>
            <button type="button" data-action="scanIframes">扫描 iframe</button>
            <button type="button" data-action="scanTables">扫描表格</button>
            <button type="button" data-action="scanControls">扫描按钮和输入框</button>
            <button type="button" class="pp-primary" data-action="startNetwork">开启接口监听</button>
            <button type="button" data-action="stopNetwork">停止接口监听</button>
            <button type="button" data-action="copyMarkdown">复制 Markdown 报告</button>
            <button type="button" data-action="downloadJson">下载 JSON 证据</button>
            <button type="button" class="pp-danger" data-action="clearLogs">清空日志</button>
          </div>
          <div class="pp-counts">
            <span data-pp-scan-count>扫描 0</span>
            <span data-pp-network-count>接口 0</span>
            <span data-pp-log-count>日志 0</span>
          </div>
          <div class="pp-status" data-pp-status>待操作</div>
        </div>
      `;
      document.body.appendChild(panel);
      UI.bindEvents(panel);
      UI.enableDrag(panel);
    },

    bindEvents(panel) {
      panel.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-action]');
        if (!button) return;
        const action = button.getAttribute('data-action');
        UI.handleAction(action);
      });
    },

    handleAction(action) {
      try {
        if (action === 'scanPage') DomProbe.scanPageStructure();
        if (action === 'scanIframes') DomProbe.scanIframes(true);
        if (action === 'scanTables') DomProbe.scanTables(true);
        if (action === 'scanControls') DomProbe.scanControls(true);
        if (action === 'startNetwork') NetworkProbe.start();
        if (action === 'stopNetwork') NetworkProbe.stop();
        if (action === 'copyMarkdown') UI.copyMarkdown();
        if (action === 'downloadJson') UI.downloadJson();
        if (action === 'clearLogs') UI.clearLogs();
        UI.updateCounts();
      } catch (error) {
        Utils.warn(`执行按钮动作失败：${action}`, error);
      }
    },

    enableDrag(panel) {
      const handle = panel.querySelector('[data-drag-handle]');
      let dragging = false;
      let offsetX = 0;
      let offsetY = 0;

      handle.addEventListener('mousedown', (event) => {
        dragging = true;
        const rect = panel.getBoundingClientRect();
        offsetX = event.clientX - rect.left;
        offsetY = event.clientY - rect.top;
        panel.style.left = `${rect.left}px`;
        panel.style.top = `${rect.top}px`;
        panel.style.bottom = 'auto';
        event.preventDefault();
      });

      document.addEventListener('mousemove', (event) => {
        if (!dragging) return;
        const nextLeft = Math.min(Math.max(0, event.clientX - offsetX), window.innerWidth - panel.offsetWidth);
        const nextTop = Math.min(Math.max(0, event.clientY - offsetY), window.innerHeight - panel.offsetHeight);
        panel.style.left = `${nextLeft}px`;
        panel.style.top = `${nextTop}px`;
      });

      document.addEventListener('mouseup', () => {
        dragging = false;
      });
    },

    copyMarkdown() {
      const markdown = ReportBuilder.buildMarkdown();
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(markdown, 'text');
      } else if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(markdown);
      } else {
        throw new Error('当前环境不支持剪贴板 API');
      }
      Utils.log('已复制 Markdown 报告');
    },

    downloadJson() {
      const text = JSON.stringify(ReportBuilder.buildJson(), null, 2);
      const host = location.hostname.replace(/[^\w.-]+/g, '_') || 'page';
      const filename = `page-probe-${host}-${Date.now()}.json`;
      Utils.downloadText(filename, text, 'application/json;charset=utf-8');
      Utils.log('已下载 JSON 证据');
    },

    clearLogs() {
      State.scans = [];
      State.networkRecords = [];
      State.logs = [];
      UI.updateStatus('已清空日志');
      UI.updateCounts();
      console.log(Config.logPrefix, '已清空日志');
    },

    updateStatus(message) {
      const panel = document.getElementById(Config.panelId);
      if (!panel) return;
      const el = panel.querySelector('[data-pp-status]');
      if (el) el.textContent = `${Utils.now()} ${message}`;
      UI.updateCounts();
    },

    updateCounts() {
      const panel = document.getElementById(Config.panelId);
      if (!panel) return;
      const scanCount = panel.querySelector('[data-pp-scan-count]');
      const networkCount = panel.querySelector('[data-pp-network-count]');
      const logCount = panel.querySelector('[data-pp-log-count]');
      const listening = panel.querySelector('[data-pp-listening]');
      if (scanCount) scanCount.textContent = `扫描 ${State.scans.length}`;
      if (networkCount) networkCount.textContent = `接口 ${State.networkRecords.length}`;
      if (logCount) logCount.textContent = `日志 ${State.logs.length}`;
      if (listening) {
        listening.textContent = State.listening ? '监听中' : '未监听';
        listening.style.color = State.listening ? '#a7f3d0' : '#fca5a5';
      }
    },
  };

  const App = {
    init() {
      UI.init();
    },
  };

  App.init();
})();
