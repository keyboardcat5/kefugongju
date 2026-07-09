// ==UserScript==
// @name         页面证据采集探针 v0.3
// @namespace    https://local.page-probe/
// @version      0.3.0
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
    appName: '页面证据采集探针 v0.3',
    logPrefix: '[页面探针]',
    panelId: 'page-probe-panel',
    autoStartNetwork: true,
    maxBodyText: 3000,
    maxResponseText: 5000,
    maxHtmlSnippet: 1200,
    maxItems: 200,
    keywordMinLength: 2,
    keywordTopN: 50,
    tableSelectors: [
      'table',
      '.el-table',
      '.el-table__body-wrapper',
      '.el-table__row',
      '[role="table"]',
      '[role="grid"]',
      '.ant-table',
      '.layui-table',
    ],
    businessKeywords: [
      'app_act',
      'ajax=1',
      'do_search',
      'page_size',
      'search_',
      'refund/refund_list',
      'order/order_list',
      'kc_manage',
      'data.content',
      '此退单收到SKU',
      '已入库',
      'refund',
      'return_order',
      'sku',
    ],
    importantParamKeys: [
      'app_act',
      'ajax',
      'do_search',
      'page',
      'page_size',
      'search_return_order_sn',
      'search_refund_deal_code',
      'search_return_shipping_status',
      'search_refund_code',
      'search_add_time_start',
      'search_add_time_end',
    ],
    sensitiveKeys: [
      'csrf_token',
      'csrf_time',
      'token',
      'cookie',
      'session',
      'authorization',
      '手机号',
      '地址',
      '身份证',
      '用户姓名',
    ],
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
    hookedWindows: new WeakSet(),
    hookedWindowRecords: [],
    frameObserver: null,
    selectedTarget: null,
    selectedTargetEvidence: null,
    targetPickerActive: false,
    targetPickerDocuments: [],
    targetPickerHighlighted: null,
    targetPickerRestoreStyle: null,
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

    isProbeElement(el) {
      try {
        if (!el || el.nodeType !== 1) return false;
        return Boolean(
          el.closest(`#${Config.panelId}`) ||
            el.closest('[data-page-probe]') ||
            el.getAttribute('data-page-probe') != null
        );
      } catch (error) {
        return false;
      }
    },

    getCleanDocumentText(doc) {
      try {
        const sourceDoc = doc || document;
        if (!sourceDoc.body) return '';
        const clone = sourceDoc.body.cloneNode(true);
        clone.querySelectorAll(`#${Config.panelId}, [data-page-probe], script, style`).forEach((el) => el.remove());
        return clone.innerText || clone.textContent || '';
      } catch (error) {
        Utils.warn('提取干净页面文本失败', error);
        return '';
      }
    },

    normalizeFrameContext(context) {
      return Object.assign(
        {
          isTop: true,
          frameIndex: null,
          frameSrc: '',
          frameHref: '',
        },
        context || {}
      );
    },

    cssEscape(value) {
      const text = Utils.safeText(value);
      if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(text);
      return text.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
    },

    tryQueryCount(doc, selector) {
      try {
        return doc.querySelectorAll(selector).length;
      } catch (error) {
        return -1;
      }
    },

    getFrameContextForDocument(doc) {
      try {
        if (!doc || doc === document) {
          return {
            isTop: true,
            frameIndex: null,
            frameSrc: '',
            frameHref: location.href,
            frameTitle: document.title,
            accessible: true,
          };
        }
        const frames = Array.from(document.querySelectorAll('iframe'));
        for (let index = 0; index < frames.length; index += 1) {
          const iframe = frames[index];
          try {
            if (iframe.contentDocument === doc) {
              return {
                isTop: false,
                frameIndex: index,
                frameSrc: iframe.src || iframe.getAttribute('src') || '',
                frameHref: doc.defaultView && doc.defaultView.location ? doc.defaultView.location.href : '',
                frameTitle: doc.title || '',
                accessible: true,
              };
            }
          } catch (error) {
            Utils.warn(`读取 iframe 上下文失败：${index}`, error);
          }
        }
      } catch (error) {
        Utils.warn('获取 frame 上下文失败', error);
      }
      return {
        isTop: false,
        frameIndex: null,
        frameSrc: '',
        frameHref: '',
        frameTitle: '',
        accessible: false,
      };
    },

    stableClassNames(el) {
      return Utils.normalizeText(el && el.className ? el.className : '')
        .split(' ')
        .filter((name) => /^[a-zA-Z][a-zA-Z0-9_-]{2,}$/.test(name))
        .filter((name) => !/^(active|selected|hover|focus|disabled|current|open|show|hide|on|off)$/i.test(name))
        .slice(0, 4);
    },

    keywordsFromText(text) {
      return (Utils.normalizeText(text).match(/[\u4e00-\u9fa5]{2,}|[A-Za-z][A-Za-z0-9_]{2,}|\d{3,}/g) || [])
        .map((item) => item.toLowerCase())
        .filter((item, index, arr) => item.length >= 2 && arr.indexOf(item) === index)
        .slice(0, 20);
    },

    parseParamsFromUrl(url) {
      const result = {};
      try {
        const parsed = new URL(url, location.href);
        parsed.searchParams.forEach((value, key) => {
          result[key] = value;
        });
      } catch (error) {
        Utils.warn('解析 URL 参数失败', error);
      }
      return result;
    },

    parseBodyParams(body) {
      const text = Utils.safeText(body, 20000);
      if (!text) return {};
      try {
        const json = Utils.parseJsonSafely(text);
        if (json) {
          if (Array.isArray(json) && json.every((item) => Array.isArray(item) && item.length >= 2)) {
            const pairs = {};
            json.forEach((item) => {
              pairs[item[0]] = item[1];
            });
            return pairs;
          }
          return json;
        }
        const params = new URLSearchParams(text);
        const result = {};
        let count = 0;
        params.forEach((value, key) => {
          result[key] = value;
          count += 1;
        });
        return count ? result : {};
      } catch (error) {
        Utils.warn('解析请求 body 参数失败', error);
        return {};
      }
    },

    pickImportantParams(params) {
      if (!params || typeof params !== 'object') return {};
      const result = {};
      Config.importantParamKeys.forEach((key) => {
        const found = Utils.findObjectKey(params, key);
        if (found !== undefined) result[key] = found;
      });
      return result;
    },

    redact(value, parentKey = '') {
      const key = String(parentKey || '').toLowerCase();
      const isSensitiveKey = Config.sensitiveKeys.some((item) => key.includes(String(item).toLowerCase()));
      if (isSensitiveKey) return '[REDACTED]';
      if (Array.isArray(value)) return value.map((item) => Utils.redact(item, parentKey));
      if (value && typeof value === 'object') {
        const result = {};
        Object.keys(value).forEach((itemKey) => {
          result[itemKey] = Utils.redact(value[itemKey], itemKey);
        });
        return result;
      }
      return value;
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

    parseJsonSafely(text) {
      try {
        if (!text) return null;
        return JSON.parse(text);
      } catch (error) {
        return null;
      }
    },

    getQueryParam(url, name) {
      try {
        return new URL(url, location.href).searchParams.get(name) || '';
      } catch (error) {
        return '';
      }
    },

    findObjectKey(value, keyName, depth = 0) {
      if (!value || depth > 6) return undefined;
      if (Array.isArray(value)) {
        for (const item of value) {
          const found = Utils.findObjectKey(item, keyName, depth + 1);
          if (found !== undefined) return found;
        }
        return undefined;
      }
      if (typeof value === 'object') {
        if (Object.prototype.hasOwnProperty.call(value, keyName)) return value[keyName];
        for (const key of Object.keys(value)) {
          const found = Utils.findObjectKey(value[key], keyName, depth + 1);
          if (found !== undefined) return found;
        }
      }
      return undefined;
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
      return DomProbe.runScan('page-structure', () => DomProbe.scanDocument(document, {
        isTop: true,
        frameIndex: null,
        frameSrc: '',
        frameHref: location.href,
      }));
    },

    scanDocument(doc, context) {
      const sourceDoc = doc || document;
      const win = sourceDoc.defaultView || window;
      const frameContext = Utils.normalizeFrameContext(context || {
        isTop: sourceDoc === document,
        frameHref: win.location ? win.location.href : '',
      });
      const bodyText = Utils.getCleanDocumentText(sourceDoc);
      const frequentKeywords = DomProbe.extractKeywords(bodyText);
      return {
        context: frameContext,
        location: {
          href: win.location ? win.location.href : '',
          origin: win.location ? win.location.origin : '',
          pathname: win.location ? win.location.pathname : '',
          search: win.location ? win.location.search : '',
          hash: win.location ? win.location.hash : '',
        },
        title: sourceDoc.title,
        readyState: sourceDoc.readyState,
        iframes: frameContext.isTop ? DomProbe.scanIframes(false) : [],
        tables: DomProbe.scanTables(false, sourceDoc, frameContext),
        controls: DomProbe.scanControls(false, sourceDoc, frameContext),
        frequentKeywords,
        keywordHtmlSnippets: DomProbe.findKeywordHtmlSnippets(frequentKeywords, sourceDoc),
        bodyTextPreview: Utils.safeText(bodyText, Config.maxBodyText),
      };
    },

    scanIframes(store = true) {
      const data = DomProbe.getAccessibleFrames();
      return store ? DomProbe.storeScan('iframes', data) : data;
    },

    getAccessibleFrames() {
      return Array.from(document.querySelectorAll('iframe'))
        .slice(0, Config.maxItems)
        .map((iframe, index) => {
          const visible = DomProbe.isFrameVisible(iframe);
          let accessible = false;
          let documentTitle = '';
          let frameHref = '';
          try {
            const frameDoc = iframe.contentDocument;
            accessible = Boolean(frameDoc && frameDoc.documentElement);
            documentTitle = accessible ? frameDoc.title : '';
            frameHref = accessible && frameDoc.defaultView && frameDoc.defaultView.location ? frameDoc.defaultView.location.href : '';
          } catch (error) {
            accessible = false;
            Utils.warn(`iframe 不可访问：${index}`, error);
          }
          return {
            index,
            src: iframe.src || iframe.getAttribute('src') || '',
            id: iframe.id || '',
            name: iframe.name || '',
            width: iframe.offsetWidth,
            height: iframe.offsetHeight,
            visible,
            accessible,
            documentTitle,
            frameHref,
            path: Utils.getElementPath(iframe),
          };
        });
    },

    isFrameVisible(iframe) {
      try {
        const style = getComputedStyle(iframe);
        return iframe.offsetWidth > 0 && iframe.offsetHeight > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      } catch (error) {
        return false;
      }
    },

    isFrameAccessible(iframe) {
      try {
        return Boolean(iframe.contentDocument && iframe.contentDocument.documentElement);
      } catch (error) {
        return false;
      }
    },

    scanVisibleIframes() {
      return DomProbe.runScan('visible-iframes-documents', () => DomProbe.scanFrameDocuments(true));
    },

    scanAllAccessibleIframes() {
      return DomProbe.runScan('all-accessible-iframes-documents', () => DomProbe.scanFrameDocuments(false));
    },

    scanFrameDocuments(visibleOnly) {
      return DomProbe.getAccessibleFrames()
        .filter((frame) => frame.accessible && (!visibleOnly || frame.visible))
        .map((frame) => {
          const iframe = document.querySelectorAll('iframe')[frame.index];
          try {
            return DomProbe.scanDocument(iframe.contentDocument, {
              isTop: false,
              frameIndex: frame.index,
              frameSrc: frame.src,
              frameHref: frame.frameHref,
            });
          } catch (error) {
            Utils.warn(`扫描 iframe 文档失败：${frame.index}`, error);
            return { context: frame, error: Utils.errorToPlain(error) };
          }
        });
    },

    scanTables(store = true, doc = document, context) {
      const frameContext = Utils.normalizeFrameContext(context || { isTop: doc === document, frameHref: location.href });
      const seen = new Set();
      const tables = [];
      Config.tableSelectors.forEach((selector) => {
        Array.from(doc.querySelectorAll(selector)).forEach((table) => {
          if (Utils.isProbeElement(table) || seen.has(table)) return;
          seen.add(table);
          tables.push(table);
        });
      });
      const data = tables.slice(0, Config.maxItems).map((table, index) => DomProbe.describeTable(table, index, frameContext));
      return store ? DomProbe.storeScan('tables', data) : data;
    },

    describeTable(table, index, context) {
      const tag = table.tagName.toLowerCase();
      const cls = Utils.safeText(table.className, 300);
      const role = table.getAttribute('role') || '';
      const rowSelector = 'tr, .el-table__row, .ant-table-row, [role="row"], .layui-table tr';
      const cellSelector = 'th,td,[role="columnheader"],[role="gridcell"],[role="cell"],.cell,.ant-table-cell';
      let rows = Array.from(table.querySelectorAll(rowSelector)).filter((row) => !Utils.isProbeElement(row));
      if (!rows.length && table.matches('.el-table__row,[role="row"]')) rows = [table];
      const headers = Array.from(table.querySelectorAll('th,[role="columnheader"],.el-table__header-wrapper th,.ant-table-thead th'))
        .filter((cell) => !Utils.isProbeElement(cell))
        .slice(0, 60)
        .map((cell) => Utils.normalizeText(cell.innerText || cell.textContent))
        .filter(Boolean);
      const firstRows = rows.slice(0, 8).map((row) =>
        Array.from(row.querySelectorAll(cellSelector))
          .filter((cell) => !Utils.isProbeElement(cell))
          .slice(0, 16)
          .map((cell) => Utils.normalizeText(cell.innerText || cell.textContent))
          .filter(Boolean)
      );
      const columnCountEstimate = firstRows.reduce((max, row) => Math.max(max, row.length), headers.length);
      const tableType = tag === 'table' ? 'table' : role ? `role:${role}` : cls.split(' ').find(Boolean) || tag;
      return {
        index,
        tableType,
        rowCount: rows.length,
        columnCountEstimate,
        headers,
        firstRows,
        textPreview: Utils.safeText(Utils.normalizeText(table.innerText || table.textContent), 1200),
        htmlPreview: Utils.safeText(table.outerHTML, Config.maxHtmlSnippet),
        path: Utils.getElementPath(table),
        context,
      };
    },

    scanControls(store = true, doc = document, context) {
      const frameContext = Utils.normalizeFrameContext(context || { isTop: doc === document, frameHref: location.href });
      const buttons = Array.from(
        doc.querySelectorAll('button, input[type="button"], input[type="submit"], input[type="reset"], [role="button"]')
      )
        .filter((el) => !Utils.isProbeElement(el))
        .slice(0, Config.maxItems)
        .map((el, index) => ({
          index,
          context: frameContext,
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

      const fields = Array.from(doc.querySelectorAll('input, select, textarea'))
        .filter((el) => !Utils.isProbeElement(el))
        .slice(0, Config.maxItems)
        .map((el, index) => ({
          index,
          context: frameContext,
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

      const data = { context: frameContext, buttons, fields };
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

    findKeywordHtmlSnippets(keywords, doc = document) {
      try {
        if (!doc.body) return [];
        const nodeFilter = TargetWindow.NodeFilter || window.NodeFilter;
        if (!nodeFilter) return [];
        const targets = keywords
          .map((item) => item.word)
          .filter((word) => word && word.length >= 2)
          .slice(0, 15);
        const snippets = [];
        const walker = doc.createTreeWalker(doc.body, nodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            if (node.parentElement && Utils.isProbeElement(node.parentElement)) return nodeFilter.FILTER_REJECT;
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
      State.listening = true;
      NetworkProbe.hookWindow(TargetWindow, {
        isTop: true,
        frameIndex: null,
        frameSrc: '',
        frameHref: location.href,
      });
      NetworkProbe.hookAccessibleFrames();
      NetworkProbe.observeFrames();
      [500, 1500, 3000].forEach((delay) => {
        setTimeout(() => {
          if (State.listening) NetworkProbe.hookAccessibleFrames();
        }, delay);
      });
      Utils.log('已开启接口监听');
    },

    stop() {
      try {
        State.hookedWindowRecords.forEach((item) => {
          try {
            if (item.win && item.originalFetch) item.win.fetch = item.originalFetch;
            if (item.win && item.win.XMLHttpRequest && item.originalXHROpen) item.win.XMLHttpRequest.prototype.open = item.originalXHROpen;
            if (item.win && item.win.XMLHttpRequest && item.originalXHRSend) item.win.XMLHttpRequest.prototype.send = item.originalXHRSend;
          } catch (error) {
            Utils.warn('恢复窗口接口监听失败', error);
          }
        });
        if (State.frameObserver) {
          State.frameObserver.disconnect();
          State.frameObserver = null;
        }
        State.hookedWindows = new WeakSet();
        State.hookedWindowRecords = [];
        State.originalFetch = null;
        State.originalXHROpen = null;
        State.originalXHRSend = null;
        State.listening = false;
        Utils.log('已停止接口监听');
      } catch (error) {
        Utils.warn('停止接口监听失败', error);
      }
    },

    hookWindow(win, context) {
      try {
        if (!win || State.hookedWindows.has(win)) return;
        State.hookedWindows.add(win);
        const frameContext = Utils.normalizeFrameContext(context);
        const record = {
          win,
          context: frameContext,
          originalFetch: typeof win.fetch === 'function' ? win.fetch : null,
          originalXHROpen: win.XMLHttpRequest ? win.XMLHttpRequest.prototype.open : null,
          originalXHRSend: win.XMLHttpRequest ? win.XMLHttpRequest.prototype.send : null,
        };
        State.hookedWindowRecords.push(record);
        if (frameContext.isTop) {
          State.originalFetch = record.originalFetch;
          State.originalXHROpen = record.originalXHROpen;
          State.originalXHRSend = record.originalXHRSend;
        }
        NetworkProbe.hookFetch(win, record);
        NetworkProbe.hookXHR(win, record);
        Utils.log(`已 hook window：${frameContext.isTop ? 'top' : `iframe-${frameContext.frameIndex}`}`);
      } catch (error) {
        Utils.warn('hook window 失败', error);
      }
    },

    hookAccessibleFrames() {
      DomProbe.getAccessibleFrames().forEach((frame) => {
        if (!frame.accessible) return;
        try {
          const iframe = document.querySelectorAll('iframe')[frame.index];
          NetworkProbe.hookWindow(iframe.contentWindow, {
            isTop: false,
            frameIndex: frame.index,
            frameSrc: frame.src,
            frameHref: frame.frameHref,
          });
        } catch (error) {
          Utils.warn(`hook iframe 失败：${frame.index}`, error);
        }
      });
    },

    observeFrames() {
      try {
        if (State.frameObserver || !document.documentElement) return;
        State.frameObserver = new MutationObserver((mutations) => {
          mutations.forEach((mutation) => {
            mutation.addedNodes.forEach((node) => {
              if (node.nodeType !== 1) return;
              const frames = node.tagName && node.tagName.toLowerCase() === 'iframe'
                ? [node]
                : Array.from(node.querySelectorAll ? node.querySelectorAll('iframe') : []);
              frames.forEach((iframe) => {
                const tryHook = () => {
                  try {
                    const allFrames = Array.from(document.querySelectorAll('iframe'));
                    const frameIndex = allFrames.indexOf(iframe);
                    if (frameIndex < 0 || !DomProbe.isFrameAccessible(iframe)) return;
                    NetworkProbe.hookWindow(iframe.contentWindow, {
                      isTop: false,
                      frameIndex,
                      frameSrc: iframe.src || iframe.getAttribute('src') || '',
                      frameHref: iframe.contentWindow && iframe.contentWindow.location ? iframe.contentWindow.location.href : '',
                    });
                  } catch (error) {
                    Utils.warn('新增 iframe 不可访问，无法 hook', error);
                  }
                };
                iframe.addEventListener('load', tryHook);
                setTimeout(tryHook, 500);
              });
            });
          });
        });
        State.frameObserver.observe(document.documentElement, { childList: true, subtree: true });
      } catch (error) {
        Utils.warn('监听新增 iframe 失败', error);
      }
    },

    hookFetch(win, hookRecord) {
      if (!hookRecord.originalFetch || typeof win.fetch !== 'function') return;
      win.fetch = async function pageProbeFetch(input, init) {
        const requestId = Utils.uniqueId('req');
        const requestInfo = NetworkProbe.parseFetchRequest(input, init);
        const startedAt = Date.now();
        try {
          const response = await hookRecord.originalFetch.apply(this, arguments);
          NetworkProbe.captureFetchResponse(requestId, requestInfo, response, startedAt, hookRecord.context);
          return response;
        } catch (error) {
          NetworkProbe.storeRecord({
            requestId,
            timestamp: Utils.now(),
            type: 'fetch',
            frame: hookRecord.context,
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

    async captureFetchResponse(requestId, requestInfo, response, startedAt, context) {
      try {
        const cloned = response.clone();
        const text = await cloned.text();
        const contentType = response.headers ? response.headers.get('content-type') : '';
        NetworkProbe.storeRecord({
          requestId,
          timestamp: Utils.now(),
          type: 'fetch',
          frame: Utils.normalizeFrameContext(context),
          request: requestInfo,
          response: NetworkProbe.parseResponse(text, contentType, response.status),
          durationMs: Date.now() - startedAt,
        });
      } catch (error) {
        Utils.warn('记录 fetch 响应失败', error);
      }
    },

    hookXHR(win, hookRecord) {
      if (!win.XMLHttpRequest || !hookRecord.originalXHROpen || !hookRecord.originalXHRSend) return;

      win.XMLHttpRequest.prototype.open = function pageProbeOpen(method, url) {
        this.__pageProbe = {
          requestId: Utils.uniqueId('req'),
          frame: hookRecord.context,
          method: method || 'GET',
          url: url || '',
          startedAt: 0,
          body: '',
        };
        return hookRecord.originalXHROpen.apply(this, arguments);
      };

      win.XMLHttpRequest.prototype.send = function pageProbeSend(body) {
        const xhr = this;
        if (xhr.__pageProbe) {
          xhr.__pageProbe.startedAt = Date.now();
          xhr.__pageProbe.body = NetworkProbe.serializeBody(body);
          xhr.addEventListener('loadend', function () {
            NetworkProbe.captureXHR(xhr);
          });
        }
        return hookRecord.originalXHRSend.apply(this, arguments);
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
          frame: Utils.normalizeFrameContext(meta.frame),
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
      const networkSummary = ReportBuilder.buildNetworkSummary();
      return Utils.redact({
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
        selectedTargetEvidence: State.selectedTargetEvidence,
        networkSummary,
        networkRecords: State.networkRecords,
        logs: State.logs,
      });
    },

    buildNetworkSummary() {
      return State.networkRecords
        .map((record) => {
          const url = (record.request && record.request.url) || '';
          const apiName = Utils.getQueryParam(url, 'api');
          const bodyText = (record.request && record.request.body) || '';
          const responseText = (record.response && record.response.responseText) || '';
          const haystack = `${url}\n${bodyText}\n${responseText}`.toLowerCase();
          const matchedKeywords = Config.businessKeywords.filter((keyword) => haystack.includes(String(keyword).toLowerCase()));
          const parsedQuery = Utils.parseParamsFromUrl(url);
          const parsedBody = Utils.parseBodyParams(bodyText);
          const requestJson = Utils.parseJsonSafely(bodyText);
          const responseJson = Utils.parseJsonSafely(record.response && record.response.responseText);
          const code = responseJson && Object.prototype.hasOwnProperty.call(responseJson, 'code') ? responseJson.code : undefined;
          const msg = responseJson && Object.prototype.hasOwnProperty.call(responseJson, 'msg') ? responseJson.msg : '';
          const tabCode = Utils.findObjectKey(requestJson, 'tabCode');
          const isLikelyBusinessApi = Boolean(
            apiName ||
              matchedKeywords.length ||
              /\/api\b|sff\.jd\.com|api\.m\.jd\.com/i.test(url)
          );
          const isError = code !== undefined && String(code) !== '200' && String(code) !== '0';
          const hints = [];
          const reason = [];
          if (matchedKeywords.length) reason.push(`命中业务关键词：${matchedKeywords.join(', ')}`);
          if (apiName) reason.push(`URL api 参数：${apiName}`);
          if (String(code) === '601') hints.push('疑似频率/风控限制');
          if (String(code) === '452') hints.push('疑似必要业务参数缺失');
          if (apiName && /tab/i.test(apiName)) hints.push('页签初始化相关接口');
          if (apiName && /page|list|query/i.test(apiName)) hints.push('列表/查询相关接口');
          if (/refund|return_order|order_list|refund_list/i.test(url + bodyText)) hints.push('E3/订单/退货退款相关接口');
          if (tabCode !== undefined) hints.push(`请求包含 tabCode=${Utils.safeText(tabCode, 80)}`);
          if (apiName && tabCode === undefined && /page|list|query/i.test(apiName)) hints.push('列表类请求未发现 tabCode');
          return {
            requestId: record.requestId,
            timestamp: record.timestamp,
            type: record.type,
            method: record.request && record.request.method,
            url,
            frame: record.frame || { isTop: true, frameIndex: null, frameSrc: '', frameHref: '' },
            apiName,
            status: record.response && record.response.status,
            code,
            msg,
            tabCode,
            matchedKeywords,
            reason: reason.join('；') || (isError ? '响应业务 code 非成功' : ''),
            parsedQuery: Utils.pickImportantParams(parsedQuery),
            parsedBody: Utils.pickImportantParams(parsedBody),
            responseType: record.response && record.response.responseType,
            jsonShape: record.response && record.response.jsonShape,
            htmlSummary: record.response && record.response.htmlSummary,
            isLikelyBusinessApi,
            isError,
            hints,
          };
        })
        .filter((item) => item.isLikelyBusinessApi || item.isError || item.hints.length)
        .slice(-200);
    },

    buildAutoConclusion(evidence) {
      const frames = DomProbe.getAccessibleFrames();
      const visibleFrames = frames.filter((frame) => frame.visible);
      const businessApis = evidence.networkSummary.filter((item) => item.isLikelyBusinessApi);
      const tableScans = State.scans.flatMap((scan) => {
        if (scan.type === 'tables' && Array.isArray(scan.data)) return scan.data;
        if (scan.data && Array.isArray(scan.data.tables)) return scan.data.tables;
        if (Array.isArray(scan.data)) return scan.data.flatMap((item) => Array.isArray(item.tables) ? item.tables : []);
        return [];
      });
      const businessTables = tableScans.filter((table) => {
        const text = `${(table.headers || []).join(' ')} ${table.textPreview || ''}`.toLowerCase();
        return Config.businessKeywords.some((keyword) => text.includes(String(keyword).toLowerCase())) || table.rowCount > 0;
      });
      const hasDomScan = State.scans.some((scan) => /page-structure|documents|controls|tables/.test(scan.type));
      const conclusion = {
        currentPage: {
          href: location.href,
          title: document.title,
        },
        visibleIframes: visibleFrames,
        businessApiCount: businessApis.length,
        businessTableCount: businessTables.length,
        sufficiency: {
          iframe: frames.length ? (visibleFrames.some((frame) => frame.accessible) ? '充分：存在可访问可见 iframe' : '不足：存在 iframe 但当前不可访问或不可见') : '无 iframe：按顶层页面判断',
          dom: hasDomScan ? '已有 DOM 扫描证据' : '不足：尚未扫描 DOM',
          network: businessApis.length ? '已有疑似业务接口证据' : '不足：尚未识别疑似业务接口',
          table: businessTables.length ? '已有疑似业务表格证据' : '不足：尚未识别疑似业务表格',
        },
        nextSteps: [],
      };
      if (visibleFrames.length && !State.scans.some((scan) => scan.type === 'visible-iframes-documents')) conclusion.nextSteps.push('建议点击“扫描当前可见 iframe”。');
      if (!businessApis.length) conclusion.nextSteps.push('建议在页面内手动点击“查询”后再次导出报告。');
      if (!businessApis.some((item) => /search_|refund|return_order|order/i.test(JSON.stringify(item.parsedBody || {})))) conclusion.nextSteps.push('如页面支持，建议输入服务单号/退单号后再查一次。');
      if (businessApis.length && (businessTables.length || hasDomScan)) {
        conclusion.nextSteps.push('证据已接近可进入主脚本开发，但仍需确认目标字段含义。');
      } else {
        conclusion.nextSteps.push('暂不建议进入主脚本开发，先补齐 iframe、接口或表格证据。');
      }
      return conclusion;
    },

    buildMarkdown() {
      const evidence = ReportBuilder.buildJson();
      const conclusion = ReportBuilder.buildAutoConclusion(evidence);
      const lines = [];
      lines.push(`# ${Config.appName} 证据报告`);
      lines.push('');
      lines.push('## 自动结论区');
      lines.push('');
      lines.push(`- 当前页面：${conclusion.currentPage.title} / ${conclusion.currentPage.href}`);
      lines.push(`- 当前可见 iframe：${conclusion.visibleIframes.length}`);
      conclusion.visibleIframes.forEach((frame) => {
        lines.push(`  - iframe-${frame.index}：accessible=${frame.accessible} title=${frame.documentTitle || '(无)'} href=${frame.frameHref || frame.src || '(无)'}`);
      });
      lines.push(`- 疑似业务接口数量：${conclusion.businessApiCount}`);
      lines.push(`- 疑似业务表格数量：${conclusion.businessTableCount}`);
      lines.push(`- iframe 是否充分：${conclusion.sufficiency.iframe}`);
      lines.push(`- DOM 是否充分：${conclusion.sufficiency.dom}`);
      lines.push(`- 接口是否充分：${conclusion.sufficiency.network}`);
      lines.push(`- 表格是否充分：${conclusion.sufficiency.table}`);
      lines.push('- 下一步建议：');
      conclusion.nextSteps.forEach((item) => lines.push(`  - ${item}`));
      lines.push('');
      lines.push(`- 生成时间：${evidence.meta.generatedAt}`);
      lines.push(`- 页面地址：${evidence.meta.page.href}`);
      lines.push(`- 页面标题：${evidence.meta.page.title}`);
      lines.push(`- 扫描次数：${State.scans.length}`);
      lines.push(`- 接口记录数：${State.networkRecords.length}`);
      lines.push('');

      lines.push('## 关键接口摘要');
      if (!evidence.networkSummary.length) {
        lines.push('');
        lines.push('暂未识别到关键接口。');
      }
      evidence.networkSummary.forEach((item) => {
        lines.push('');
        lines.push(`### ${item.requestId}`);
        lines.push(`- api：${item.apiName || '(无)'}`);
        lines.push(`- method/status：${item.method || ''} / ${item.status || ''}`);
        lines.push(`- code/msg：${item.code !== undefined ? item.code : '(无)'} / ${item.msg || '(无)'}`);
        lines.push(`- frame：${item.frame && item.frame.isTop ? 'top' : `iframe-${item.frame && item.frame.frameIndex}`} / ${item.frame && item.frame.frameHref ? item.frame.frameHref : ''}`);
        lines.push(`- tabCode：${item.tabCode !== undefined ? item.tabCode : '(未发现)'}`);
        lines.push(`- matchedKeywords：${item.matchedKeywords && item.matchedKeywords.length ? item.matchedKeywords.join(', ') : '(无)'}`);
        lines.push(`- reason：${item.reason || '(无)'}`);
        lines.push(`- parsedQuery：${JSON.stringify(item.parsedQuery || {})}`);
        lines.push(`- parsedBody：${JSON.stringify(item.parsedBody || {})}`);
        lines.push(`- responseType：${item.responseType || '(无)'}`);
        if (item.hints.length) lines.push(`- 判断：${item.hints.join('；')}`);
        lines.push(`- url：${item.url}`);
      });
      lines.push('');

      lines.push('## 扫描摘要');
      evidence.scans.forEach((scan) => {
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
      evidence.networkRecords.forEach((record) => {
        lines.push('');
        lines.push(`### ${record.requestId}`);
        lines.push(`- timestamp：${record.timestamp}`);
        lines.push(`- type：${record.type}`);
        lines.push(`- method：${record.request && record.request.method}`);
        lines.push(`- url：${record.request && record.request.url}`);
        lines.push(`- frame：${record.frame && record.frame.isTop ? 'top' : `iframe-${record.frame && record.frame.frameIndex}`} / ${record.frame && record.frame.frameHref ? record.frame.frameHref : ''}`);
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

  const TargetPicker = {
    start() {
      try {
        if (State.targetPickerActive) {
          Utils.log('点选模式已经开启');
          return;
        }
        State.targetPickerActive = true;
        TargetPicker.bindDocument(document);
        DomProbe.getAccessibleFrames().forEach((frame) => {
          if (!frame.accessible) return;
          try {
            const iframe = document.querySelectorAll('iframe')[frame.index];
            TargetPicker.bindDocument(iframe.contentDocument);
          } catch (error) {
            Utils.warn(`点选模式绑定 iframe 失败：${frame.index}`, error);
          }
        });
        [500, 1500, 3000].forEach((delay) => {
          setTimeout(() => {
            if (!State.targetPickerActive) return;
            DomProbe.getAccessibleFrames().forEach((frame) => {
              if (!frame.accessible) return;
              try {
                const iframe = document.querySelectorAll('iframe')[frame.index];
                TargetPicker.bindDocument(iframe.contentDocument);
              } catch (error) {
                Utils.warn(`点选模式延迟绑定 iframe 失败：${frame.index}`, error);
              }
            });
          }, delay);
        });
        Utils.log('已开启点选模式，点击页面元素以捕获目标，Esc 退出');
      } catch (error) {
        Utils.warn('开启点选模式失败', error);
      }
    },

    stop() {
      try {
        State.targetPickerActive = false;
        TargetPicker.clearHighlight();
        State.targetPickerDocuments.forEach((doc) => TargetPicker.unbindDocument(doc));
        State.targetPickerDocuments = [];
        Utils.log('已关闭点选模式');
      } catch (error) {
        Utils.warn('关闭点选模式失败', error);
      }
    },

    bindDocument(doc) {
      if (!doc || State.targetPickerDocuments.includes(doc)) return;
      State.targetPickerDocuments.push(doc);
      doc.addEventListener('mousemove', TargetPicker.onMouseMove, true);
      doc.addEventListener('click', TargetPicker.onClick, true);
      doc.addEventListener('keydown', TargetPicker.onKeyDown, true);
    },

    unbindDocument(doc) {
      if (!doc) return;
      doc.removeEventListener('mousemove', TargetPicker.onMouseMove, true);
      doc.removeEventListener('click', TargetPicker.onClick, true);
      doc.removeEventListener('keydown', TargetPicker.onKeyDown, true);
    },

    onMouseMove(event) {
      if (!State.targetPickerActive) return;
      const el = event.target;
      if (!el || Utils.isProbeElement(el)) return;
      TargetPicker.highlight(el);
    },

    onClick(event) {
      if (!State.targetPickerActive) return;
      const el = event.target;
      if (!el || Utils.isProbeElement(el)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      TargetPicker.capture(el);
    },

    onKeyDown(event) {
      if (!State.targetPickerActive) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        TargetPicker.stop();
      }
    },

    highlight(el) {
      try {
        if (State.targetPickerHighlighted === el) return;
        TargetPicker.clearHighlight();
        State.targetPickerHighlighted = el;
        State.targetPickerRestoreStyle = {
          outline: el.style.outline,
          outlineOffset: el.style.outlineOffset,
          boxShadow: el.style.boxShadow,
        };
        el.style.outline = '2px solid #f59e0b';
        el.style.outlineOffset = '2px';
        el.style.boxShadow = '0 0 0 4px rgba(245, 158, 11, 0.22)';
      } catch (error) {
        Utils.warn('高亮目标元素失败', error);
      }
    },

    clearHighlight() {
      try {
        const el = State.targetPickerHighlighted;
        const restore = State.targetPickerRestoreStyle;
        if (el && restore) {
          el.style.outline = restore.outline;
          el.style.outlineOffset = restore.outlineOffset;
          el.style.boxShadow = restore.boxShadow;
        }
        State.targetPickerHighlighted = null;
        State.targetPickerRestoreStyle = null;
      } catch (error) {
        Utils.warn('清理目标高亮失败', error);
      }
    },

    capture(el) {
      try {
        const doc = el.ownerDocument || document;
        const frame = Utils.getFrameContextForDocument(doc);
        const evidence = TargetPicker.buildEvidence(el, frame);
        State.selectedTarget = el;
        State.selectedTargetEvidence = Utils.redact(evidence);
        TargetPicker.stop();
        UI.updateCounts();
        Utils.log('已捕获目标元素');
      } catch (error) {
        Utils.warn('捕获目标元素失败', error);
        TargetPicker.stop();
      }
    },

    clearTarget() {
      State.selectedTarget = null;
      State.selectedTargetEvidence = null;
      Utils.log('已清除目标');
      UI.updateCounts();
    },

    buildEvidence(el, frame) {
      const doc = el.ownerDocument || document;
      const container = TargetPicker.findNearestBusinessContainer(el);
      const nearby = TargetPicker.collectNearby(el, container.element || el);
      const target = TargetPicker.describeElement(el);
      return {
        capturedAt: Utils.now(),
        page: {
          href: location.href,
          title: document.title,
        },
        target,
        frame,
        selectorCandidates: TargetPicker.buildSelectorCandidates(el, doc),
        ancestorChain: TargetPicker.buildAncestorChain(el),
        nearestBusinessContainer: container.evidence,
        nearby,
        relatedNetwork: TargetPicker.collectRelatedNetwork(target, nearby, frame),
        insertPointSuggestion: TargetPicker.suggestInsertPoint(el, container.evidence),
      };
    },

    describeElement(el) {
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName ? el.tagName.toLowerCase() : '',
        id: el.id || '',
        className: Utils.safeText(el.className, 300),
        name: el.getAttribute('name') || '',
        type: el.getAttribute('type') || '',
        textPreview: Utils.safeText(Utils.normalizeText(el.innerText || el.textContent || ''), 500),
        valuePreview: Utils.safeText(el.value, 300),
        title: el.getAttribute('title') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        placeholder: el.getAttribute('placeholder') || '',
        href: el.href || el.getAttribute('href') || '',
        src: el.src || el.getAttribute('src') || '',
        htmlPreview: Utils.safeText(el.innerHTML || '', Config.maxHtmlSnippet),
        outerHTMLPreview: Utils.safeText(el.outerHTML || '', Config.maxHtmlSnippet),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          top: Math.round(rect.top),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          bottom: Math.round(rect.bottom),
        },
        path: Utils.getElementPath(el),
      };
    },

    buildSelectorCandidates(el, doc) {
      const candidates = [];
      const add = (selector, type, score, reason, customCount) => {
        if (!selector || candidates.some((item) => item.selector === selector)) return;
        const matchCount = typeof customCount === 'number' ? customCount : Utils.tryQueryCount(doc, selector);
        candidates.push({ selector, type, score, matchCount, reason });
      };
      const tag = el.tagName ? el.tagName.toLowerCase() : '*';
      if (el.id) add(`#${Utils.cssEscape(el.id)}`, 'id', 100, 'id 通常最稳定');
      Array.from(el.attributes || []).forEach((attr) => {
        if (/^data-/.test(attr.name) && attr.value) add(`${tag}[${attr.name}="${Utils.cssEscape(attr.value)}"]`, 'data-attribute', 92, `data 属性：${attr.name}`);
      });
      if (el.getAttribute('name')) add(`${tag}[name="${Utils.cssEscape(el.getAttribute('name'))}"]`, 'name', 86, 'name 属性可用于表单元素定位');
      if (el.getAttribute('aria-label')) add(`${tag}[aria-label="${Utils.cssEscape(el.getAttribute('aria-label'))}"]`, 'aria-label', 82, 'aria-label 文案较稳定');
      if (el.getAttribute('placeholder')) add(`${tag}[placeholder="${Utils.cssEscape(el.getAttribute('placeholder'))}"]`, 'placeholder', 78, 'placeholder 可用于输入框定位');
      ['href', 'src'].forEach((attr) => {
        const value = el.getAttribute(attr) || '';
        const fragment = value.split(/[?#]/)[0].split('/').filter(Boolean).slice(-2).join('/');
        if (fragment) add(`${tag}[${attr}*="${Utils.cssEscape(fragment)}"]`, `${attr}-fragment`, 72, `${attr} 关键片段`);
      });
      const stableClasses = Utils.stableClassNames(el);
      if (stableClasses.length) add(`${tag}.${stableClasses.map(Utils.cssEscape).join('.')}`, 'stable-class', 66, '稳定 class 组合');
      const text = Utils.normalizeText(el.innerText || el.textContent || '');
      if (text && text.length <= 80) {
        const count = Array.from(doc.querySelectorAll(tag)).filter((node) => Utils.normalizeText(node.innerText || node.textContent || '') === text).length;
        add(`${tag}:text("${text}")`, 'text-anchor', 58, '文本锚点，需在业务脚本中用文本过滤实现', count);
      }
      const parentSelector = TargetPicker.bestParentSelector(el.parentElement, doc);
      if (parentSelector) {
        const siblings = Array.from(el.parentElement ? el.parentElement.children : []);
        const sameTag = siblings.filter((node) => node.tagName === el.tagName);
        const nth = sameTag.indexOf(el) + 1;
        add(`${parentSelector} > ${tag}:nth-of-type(${nth})`, 'parent-child', 48, '父级稳定选择器 + 子级定位');
      }
      const nthPath = Utils.getElementPath(el);
      if (nthPath) add(nthPath, 'nth-of-type-fallback', 20, '低分兜底，结构变化时容易失效');
      return candidates.sort((a, b) => b.score - a.score || a.matchCount - b.matchCount).slice(0, 12);
    },

    bestParentSelector(parent, doc) {
      if (!parent || Utils.isProbeElement(parent) || parent === doc.body) return '';
      if (parent.id) return `#${Utils.cssEscape(parent.id)}`;
      const dataAttr = Array.from(parent.attributes || []).find((attr) => /^data-/.test(attr.name) && attr.value);
      if (dataAttr) return `${parent.tagName.toLowerCase()}[${dataAttr.name}="${Utils.cssEscape(dataAttr.value)}"]`;
      const classes = Utils.stableClassNames(parent);
      if (classes.length) return `${parent.tagName.toLowerCase()}.${classes.map(Utils.cssEscape).join('.')}`;
      return TargetPicker.bestParentSelector(parent.parentElement, doc);
    },

    buildAncestorChain(el) {
      const chain = [];
      let current = el;
      let level = 0;
      while (current && current.nodeType === 1 && level < 8) {
        const parent = current.parentElement;
        const sameTagSiblingCount = parent ? Array.from(parent.children).filter((child) => child.tagName === current.tagName).length : 1;
        chain.push({
          level,
          tag: current.tagName.toLowerCase(),
          id: current.id || '',
          className: Utils.safeText(current.className, 240),
          textPreview: Utils.safeText(Utils.normalizeText(current.innerText || current.textContent || ''), 300),
          path: Utils.getElementPath(current),
          htmlPreview: Utils.safeText(current.outerHTML || '', 900),
          childrenCount: current.children ? current.children.length : 0,
          sameTagSiblingCount,
        });
        current = current.parentElement;
        level += 1;
      }
      return chain;
    },

    findNearestBusinessContainer(el) {
      const selectors = [
        ['tr', 'table-row', 100, '最近 tr 行'],
        ['.el-table__row', 'element-ui-row', 96, 'ElementUI 表格行'],
        ['[role="row"]', 'role-row', 92, 'ARIA row'],
        ['li', 'list-item', 78, '列表项'],
        ['.card', 'card', 72, '卡片容器'],
        ['.item', 'item', 70, '通用 item 容器'],
        ['.order-item', 'order-item', 86, '订单项容器'],
        ['.refund-item', 'refund-item', 86, '退款项容器'],
        ['.after-sale-item', 'after-sale-item', 86, '售后项容器'],
      ];
      for (const item of selectors) {
        const found = el.closest(item[0]);
        if (found && !Utils.isProbeElement(found)) return TargetPicker.containerResult(found, item[1], item[2], item[3]);
      }
      let current = el.parentElement;
      let best = null;
      while (current && current !== el.ownerDocument.body) {
        if (!Utils.isProbeElement(current) && current.tagName && current.tagName.toLowerCase() === 'div') {
          const text = Utils.normalizeText(current.innerText || current.textContent || '');
          const score = Math.min(70, Math.floor(text.length / 20) + current.querySelectorAll('button,a,input,td,span').length);
          if (!best || score > best.score) best = { element: current, score };
        }
        current = current.parentElement;
      }
      if (best) return TargetPicker.containerResult(best.element, 'text-rich-div', best.score, '包含较多业务文本的 div');
      return TargetPicker.containerResult(el, 'self', 20, '未找到更明确业务容器，使用目标自身');
    },

    containerResult(container, guessType, rowLikeScore, reason) {
      return {
        element: container,
        evidence: {
          guessType,
          selector: TargetPicker.buildSelectorCandidates(container, container.ownerDocument || document)[0]?.selector || Utils.getElementPath(container),
          textPreview: Utils.safeText(Utils.normalizeText(container.innerText || container.textContent || ''), 1000),
          htmlPreview: Utils.safeText(container.outerHTML || '', Config.maxHtmlSnippet),
          rowLikeScore,
          reason,
        },
      };
    },

    collectNearby(el, scope) {
      const root = scope || el.parentElement || el;
      const buttons = Array.from(root.querySelectorAll('button, input[type="button"], input[type="submit"], [role="button"]'))
        .filter((node) => !Utils.isProbeElement(node))
        .slice(0, 30)
        .map((node) => ({ text: Utils.normalizeText(node.innerText || node.value || node.getAttribute('aria-label') || ''), path: Utils.getElementPath(node) }));
      const inputs = Array.from(root.querySelectorAll('input, select, textarea'))
        .filter((node) => !Utils.isProbeElement(node))
        .slice(0, 30)
        .map((node) => ({
          tag: node.tagName.toLowerCase(),
          name: node.getAttribute('name') || '',
          type: node.getAttribute('type') || '',
          placeholder: node.getAttribute('placeholder') || '',
          valuePreview: Utils.safeText(node.value, 120),
          path: Utils.getElementPath(node),
        }));
      const links = Array.from(root.querySelectorAll('a[href]'))
        .filter((node) => !Utils.isProbeElement(node))
        .slice(0, 30)
        .map((node) => ({ text: Utils.normalizeText(node.innerText || node.textContent || ''), href: node.href || node.getAttribute('href') || '', path: Utils.getElementPath(node) }));
      const seenTables = new Set();
      const tableNodes = [];
      Config.tableSelectors.forEach((selector) => {
        Array.from(root.querySelectorAll(selector)).forEach((node) => {
          if (Utils.isProbeElement(node) || seenTables.has(node)) return;
          seenTables.add(node);
          tableNodes.push(node);
        });
      });
      if (Config.tableSelectors.some((selector) => root.matches && root.matches(selector))) tableNodes.unshift(root);
      const nearbyTables = tableNodes
        .slice(0, 5)
        .map((node, index) => DomProbe.describeTable(node, index, Utils.getFrameContextForDocument(el.ownerDocument || document)));
      const nearbyTexts = Utils.safeText(Utils.normalizeText(root.innerText || root.textContent || ''), 1000);
      return { nearbyTexts, nearbyButtons: buttons, nearbyInputs: inputs, nearbyLinks: links, nearbyTables };
    },

    collectRelatedNetwork(target, nearby, frame) {
      const targetText = Utils.normalizeText(target.textPreview || target.valuePreview || target.ariaLabel || target.placeholder || '');
      const keywords = Utils.keywordsFromText(`${targetText} ${nearby.nearbyTexts || ''}`);
      return State.networkRecords.slice(-10).reverse().map((record) => {
        const text = `${record.request && record.request.url || ''}\n${record.request && record.request.body || ''}\n${record.response && record.response.responseText || ''}`;
        const lower = text.toLowerCase();
        const sameFrame = Boolean(record.frame && record.frame.isTop === frame.isTop && record.frame.frameIndex === frame.frameIndex);
        const containsTargetText = targetText ? lower.includes(targetText.toLowerCase()) : false;
        const matchedNearbyKeywords = keywords.filter((keyword) => lower.includes(keyword)).slice(0, 10);
        const isLikelyListQueryDetail = /list|page|query|search|detail|refund|return_order|order|do_search|page_size/i.test(text);
        return {
          requestId: record.requestId,
          timestamp: record.timestamp,
          method: record.request && record.request.method,
          url: record.request && record.request.url,
          status: record.response && record.response.status,
          frame: record.frame || { isTop: true, frameIndex: null, frameSrc: '', frameHref: '' },
          sameFrame,
          containsTargetText,
          matchedNearbyKeywords,
          isLikelyListQueryDetail,
          responseType: record.response && record.response.responseType,
        };
      });
    },

    suggestInsertPoint(el, containerEvidence) {
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const containerType = containerEvidence && containerEvidence.guessType;
      if (/table-row|row|order-item|refund-item|after-sale-item/.test(containerType || '')) {
        return { type: 'append-after-row', reason: '目标位于行级业务容器，适合在行尾或行后追加功能入口' };
      }
      if (/button|a/.test(tag)) return { type: 'insert-before-target', reason: '目标是可点击控件，新增功能可放在其前方形成同级操作' };
      if (containerEvidence && containerEvidence.selector) return { type: 'append-inside-container', reason: '已识别业务容器，可在容器内追加功能节点' };
      return { type: 'unknown', reason: '缺少稳定业务容器，暂不建议自动插入' };
    },

    buildMarkdown() {
      const evidence = State.selectedTargetEvidence;
      if (!evidence) throw new Error('尚未捕获目标元素');
      const lines = [];
      lines.push('# 目标证据包');
      lines.push('');
      lines.push('## 我点选的位置');
      lines.push(`- 捕获时间：${evidence.capturedAt}`);
      lines.push(`- 页面：${evidence.page.title} / ${evidence.page.href}`);
      lines.push(`- path：${evidence.target.path}`);
      lines.push(`- 文本：${evidence.target.textPreview || '(无)'}`);
      lines.push('');
      lines.push('## iframe 信息');
      lines.push('```json');
      lines.push(JSON.stringify(evidence.frame, null, 2));
      lines.push('```');
      lines.push('');
      lines.push('## 目标元素');
      lines.push('```json');
      lines.push(JSON.stringify(evidence.target, null, 2));
      lines.push('```');
      lines.push('');
      lines.push('## 推荐选择器');
      evidence.selectorCandidates.forEach((item) => {
        lines.push(`- \`${item.selector}\` | type=${item.type} | score=${item.score} | matchCount=${item.matchCount} | ${item.reason}`);
      });
      lines.push('');
      lines.push('## 父级容器链');
      lines.push('```json');
      lines.push(JSON.stringify(evidence.ancestorChain, null, 2));
      lines.push('```');
      lines.push('');
      lines.push('## 疑似业务容器');
      lines.push('```json');
      lines.push(JSON.stringify(evidence.nearestBusinessContainer, null, 2));
      lines.push('```');
      lines.push('');
      lines.push('## 附近文本/按钮/输入框');
      lines.push('```json');
      lines.push(JSON.stringify(evidence.nearby, null, 2));
      lines.push('```');
      lines.push('');
      lines.push('## 最近接口');
      lines.push('```json');
      lines.push(JSON.stringify(evidence.relatedNetwork, null, 2));
      lines.push('```');
      lines.push('');
      lines.push('## 插入点建议');
      lines.push('```json');
      lines.push(JSON.stringify(evidence.insertPointSuggestion, null, 2));
      lines.push('```');
      lines.push('');
      lines.push('## 给 AI 的开发提示');
      lines.push('请基于这个目标位置开发功能，不要猜 DOM。优先使用推荐选择器。如果推荐选择器不稳定，请基于父级业务容器和附近文本重新设计定位方式。');
      return lines.join('\n');
    },

    copyMarkdown() {
      const markdown = TargetPicker.buildMarkdown();
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(markdown, 'text');
      } else if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(markdown);
      } else {
        throw new Error('当前环境不支持剪贴板 API');
      }
      Utils.log('已复制目标证据包');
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
      style.setAttribute('data-page-probe', 'style');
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
      panel.setAttribute('data-page-probe', 'panel');
      panel.innerHTML = `
        <div class="pp-head" data-drag-handle="1">
          <div class="pp-title">页面证据采集探针</div>
          <div class="pp-badge" data-pp-listening>未监听</div>
        </div>
        <div class="pp-body">
          <div class="pp-grid">
            <button type="button" data-action="scanPage">扫描页面结构</button>
            <button type="button" data-action="scanIframes">扫描 iframe</button>
            <button type="button" data-action="scanVisibleIframes">扫描当前可见 iframe</button>
            <button type="button" data-action="scanAllAccessibleIframes">扫描所有可访问 iframe</button>
            <button type="button" data-action="scanTables">扫描表格</button>
            <button type="button" data-action="scanControls">扫描按钮和输入框</button>
            <button type="button" class="pp-primary" data-action="startTargetPicker">开启点选模式</button>
            <button type="button" data-action="stopTargetPicker">关闭点选模式</button>
            <button type="button" data-action="copyTargetEvidence">复制目标证据包</button>
            <button type="button" class="pp-danger" data-action="clearTarget">清除目标</button>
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
            <span data-pp-target-count>目标 0</span>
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
        if (action === 'scanVisibleIframes') DomProbe.scanVisibleIframes();
        if (action === 'scanAllAccessibleIframes') DomProbe.scanAllAccessibleIframes();
        if (action === 'scanTables') DomProbe.scanTables(true);
        if (action === 'scanControls') DomProbe.scanControls(true);
        if (action === 'startTargetPicker') TargetPicker.start();
        if (action === 'stopTargetPicker') TargetPicker.stop();
        if (action === 'copyTargetEvidence') TargetPicker.copyMarkdown();
        if (action === 'clearTarget') TargetPicker.clearTarget();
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
      const targetCount = panel.querySelector('[data-pp-target-count]');
      const listening = panel.querySelector('[data-pp-listening]');
      if (scanCount) scanCount.textContent = `扫描 ${State.scans.length}`;
      if (networkCount) networkCount.textContent = `接口 ${State.networkRecords.length}`;
      if (logCount) logCount.textContent = `日志 ${State.logs.length}`;
      if (targetCount) targetCount.textContent = `目标 ${State.selectedTargetEvidence ? 1 : 0}`;
      if (listening) {
        listening.textContent = State.listening ? '监听中' : '未监听';
        listening.style.color = State.listening ? '#a7f3d0' : '#fca5a5';
      }
    },
  };

  const App = {
    init() {
      if (Config.autoStartNetwork) {
        NetworkProbe.start();
      }
      UI.init();
    },
  };

  App.init();
})();

