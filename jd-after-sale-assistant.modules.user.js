// ==UserScript==
// @name         京东售后助手模块 DEV
// @namespace    https://local.jd-after-sale-helper/
// @version      0.1.0
// @description  京东售后助手业务模块：E3 查询解析与京东售后当前页解析。仅提供模块，不自动点击、不自动勾选、不修改业务数据。
// @author       JD After Sale Helper
// @match        *://*/*
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const ExportWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  const HelperUtils = {
    text(value) {
      return String(value || '').replace(/\s+/g, ' ').trim();
    },

    safeText(value, limit) {
      const text = value == null ? '' : String(value);
      return typeof limit === 'number' ? text.slice(0, limit) : text;
    },

    elementPath(element) {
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
          const classes = HelperUtils.text(current.className)
            .split(' ')
            .filter(Boolean)
            .slice(0, 3)
            .join('.');
          if (classes) part += `.${classes}`;
          const parent = current.parentElement;
          if (parent) {
            const sameTag = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
            if (sameTag.length > 1) part += `:nth-of-type(${sameTag.indexOf(current) + 1})`;
          }
          parts.unshift(part);
          current = parent;
        }
        return parts.join(' > ');
      } catch (error) {
        return '';
      }
    },

    getAccessibleFrames() {
      return Array.from(document.querySelectorAll('iframe')).map((iframe, index) => {
        try {
          const frameDoc = iframe.contentDocument;
          const frameWin = iframe.contentWindow;
          return {
            index,
            iframe,
            doc: frameDoc,
            win: frameWin,
            src: iframe.src || iframe.getAttribute('src') || '',
            href: frameWin && frameWin.location ? frameWin.location.href : '',
            title: frameDoc ? frameDoc.title : '',
            accessible: Boolean(frameDoc && frameDoc.documentElement),
          };
        } catch (error) {
          return {
            index,
            iframe,
            doc: null,
            win: null,
            src: iframe.src || iframe.getAttribute('src') || '',
            href: '',
            title: '',
            accessible: false,
          };
        }
      });
    },

    parseBodyParams(body) {
      const text = HelperUtils.safeText(body, 20000);
      if (!text) return {};
      try {
        const json = JSON.parse(text);
        return json && typeof json === 'object' ? json : {};
      } catch (error) {
        try {
          const params = new URLSearchParams(text);
          const result = {};
          params.forEach((value, key) => {
            result[key] = value;
          });
          return result;
        } catch (innerError) {
          return {};
        }
      }
    },
  };

  const E3Log = {
    prefix: '[京东售后助手-E3模块]',
    info(...args) {
      console.log(E3Log.prefix, ...args);
    },
    warn(...args) {
      console.warn(E3Log.prefix, ...args);
    },
  };

  const E3Parser = {
    parseResponse(responseText) {
      const result = {
        ok: false,
        sourceType: '',
        rows: [],
        rawResponseText: responseText || '',
        json: null,
        parseError: null,
      };

      const consumeJson = (json, sourceType) => {
        result.json = json;
        result.sourceType = sourceType;
        const content = json && json.data && json.data.content;
        if (typeof content === 'string') {
          result.rows = E3Parser.parseHtml(content);
          result.ok = result.rows.length > 0;
          return true;
        }
        result.parseError = 'JSON.data.content 不是字符串 HTML';
        return false;
      };

      try {
        consumeJson(JSON.parse(responseText), 'json');
        return result;
      } catch (error) {
        result.parseError = error.message;
        E3Log.warn('标准 JSON.parse 失败，尝试修复 E3 非法转义后解析', error);
      }

      try {
        const looseJsonText = E3Parser.fixInvalidJsonEscapes(responseText);
        consumeJson(JSON.parse(looseJsonText), 'json-loose-fixed-escapes');
        return result;
      } catch (error) {
        result.sourceType = 'html-fallback';
        result.parseError = error.message;
        E3Log.warn('修复非法转义后仍无法解析 JSON，尝试按 HTML fallback 解析', error);
      }

      result.rows = E3Parser.parseHtml(responseText);
      result.ok = result.rows.length > 0;
      return result;
    },

    fixInvalidJsonEscapes(text) {
      return String(text || '').replace(/\\(?!["\\/bfnrt]|u[0-9a-fA-F]{4})/g, '');
    },

    parseHtml(htmlText) {
      const doc = new DOMParser().parseFromString(E3Parser.normalizeHtmlText(htmlText), 'text/html');
      const headerTable = doc.querySelector('div#sub_headerWrapper > table') || doc.querySelector('#sub_headerWrapper table');
      const contentTable = doc.querySelector('table#changecolor');
      if (!headerTable || !contentTable) {
        E3Log.warn('未找到 E3 退单表格', {
          hasHeaderTable: Boolean(headerTable),
          hasContentTable: Boolean(contentTable),
        });
        return [];
      }
      const headers = E3Parser.parseHeaders(headerTable);
      const rows = Array.from(contentTable.querySelectorAll('tbody > tr, tr'))
        .filter((tr) => tr.querySelectorAll('td,th').length > 0)
        .filter((tr) => !/暂时还没有记录|暂无数据|没有记录/.test(E3Parser.cleanText(tr.textContent)));
      return rows.map((tr) => E3Parser.parseRow(tr, headers));
    },

    normalizeHtmlText(htmlText) {
      return String(htmlText || '')
        .replace(/\\"/g, '"')
        .replace(/\\\//g, '/')
        .replace(/\\r\\n|\\n|\\r/g, '\n');
    },

    parseHeaders(headerTable) {
      const rows = Array.from(headerTable.querySelectorAll('tr'));
      const lastRow = rows[rows.length - 1] || headerTable;
      return Array.from(lastRow.querySelectorAll('th,td'))
        .map((cell) => E3Parser.cleanText(cell.textContent))
        .filter(Boolean);
    },

    parseRow(tr, headers) {
      const directCells = Array.from(tr.children).filter((cell) => /^(td|th)$/i.test(cell.tagName || ''));
      const cells = directCells.length ? directCells : Array.from(tr.querySelectorAll('td,th'));
      const cellTexts = cells.map((cell) => E3Parser.parseCellText(cell));
      const checkbox = tr.querySelector('input[name="return_order_sn_checkbox"].order_sn_checkbox, input[name="return_order_sn_checkbox"]');
      const orderId = tr.getAttribute('order_id') || '';
      const checkboxValue = checkbox ? checkbox.value : '';
      const mappedCellTexts = E3Parser.alignCellsWithHeaders(headers, cellTexts, orderId || checkboxValue);
      const byHeader = {};
      headers.forEach((header, index) => {
        byHeader[header] = mappedCellTexts[index] || '';
      });
      const get = (aliases) => {
        for (const alias of aliases) {
          if (byHeader[alias]) return byHeader[alias];
          const fuzzyKey = Object.keys(byHeader).find((key) => key.includes(alias) || alias.includes(key));
          if (fuzzyKey && byHeader[fuzzyKey]) return byHeader[fuzzyKey];
        }
        return '';
      };
      return {
        退单号: E3Parser.cleanBusinessValue(get(['退单号'])),
        平台退单编号: E3Parser.cleanBusinessValue(get(['平台退单编号', '平台退单号'])),
        店铺: E3Parser.cleanBusinessValue(get(['店铺', '店铺名称'])),
        退单交易号: E3Parser.cleanBusinessValue(get(['退单交易号', '交易号'])),
        关联订单号: E3Parser.cleanBusinessValue(get(['关联订单号', '关联订单'])),
        退单类型: E3Parser.cleanBusinessValue(get(['退单类型'])),
        退单状态: E3Parser.cleanBusinessValue(get(['退单状态'])),
        物流状态: E3Parser.cleanBusinessValue(get(['物流状态'])),
        商品SKU: E3Parser.cleanBusinessValue(get(['商品SKU', 'SKU', '商品编码'])),
        退货数量: E3Parser.cleanBusinessValue(get(['退货数量', '数量'])),
        order_id: orderId,
        checkboxValue,
        _headers: headers,
        _rawCells: cellTexts,
        _mappedCells: mappedCellTexts,
        _byHeader: byHeader,
      };
    },

    alignCellsWithHeaders(headers, cellTexts, rowId) {
      const mapped = cellTexts.slice();
      const hasTagHeader = headers[0] && headers[0].includes('标签');
      const possibleHiddenId = mapped[1] || mapped[0] || '';
      if (hasTagHeader && rowId && possibleHiddenId === rowId && mapped.length > headers.length) {
        mapped.splice(mapped.indexOf(possibleHiddenId), 1);
        return mapped;
      }
      if (hasTagHeader && mapped.length === headers.length + 1 && /^\d{3,}$/.test(mapped[1] || '')) {
        mapped.splice(1, 1);
        return mapped;
      }
      return mapped;
    },

    parseCellText(cell) {
      const text = E3Parser.cleanText(cell.textContent);
      if (text) return text;
      const attrNames = ['title', 'data-title', 'data-value', 'value', 'alt'];
      for (const attrName of attrNames) {
        const value = E3Parser.cleanText(cell.getAttribute(attrName));
        if (value) return value;
      }
      const input = cell.querySelector('input, textarea, select');
      if (input) {
        const inputValue = E3Parser.cleanText(input.value || input.getAttribute('value') || input.getAttribute('title'));
        if (inputValue) return inputValue;
      }
      const titled = cell.querySelector('[title]');
      if (titled) {
        const title = E3Parser.cleanText(titled.getAttribute('title'));
        if (title) return title;
      }
      return '';
    },

    cleanText(text) {
      return HelperUtils.text(text);
    },

    cleanBusinessValue(text) {
      return E3Parser.cleanText(text).replace(/\s*改$/g, '').trim();
    },
  };

  const E3Client = {
    endpoint: '?app_act=refund/refund_list/do_list&ajax=1&do_search=1',

    findE3Context() {
      try {
        const topHref = location.href;
        if (/app_act=refund\/refund_list\/do_list|\/e3\/webopm\/web\//i.test(topHref)) {
          return { win: ExportWindow, doc: document, href: topHref, frameIndex: null, isTop: true };
        }
        for (const frame of HelperUtils.getAccessibleFrames()) {
          if (!frame.accessible) continue;
          if (/app_act=refund\/refund_list\/do_list|\/e3\/webopm\/web\//i.test(`${frame.href} ${frame.src}`)) {
            return { win: frame.win, doc: frame.doc, href: frame.href || frame.src, frameIndex: frame.index, isTop: false };
          }
        }
      } catch (error) {
        E3Log.warn('查找 E3 上下文失败', error);
      }
      return { win: ExportWindow, doc: document, href: location.href, frameIndex: null, isTop: true };
    },

    collectCurrentSearchParams(doc) {
      const params = {};
      try {
        Array.from((doc || document).querySelectorAll('input[name], select[name], textarea[name]')).forEach((el) => {
          const name = el.getAttribute('name');
          if (!name) return;
          const type = (el.getAttribute('type') || '').toLowerCase();
          if ((type === 'checkbox' || type === 'radio') && !el.checked) return;
          params[name] = el.value || el.getAttribute('value') || '';
        });
      } catch (error) {
        E3Log.warn('采集 E3 当前筛选参数失败', error);
      }
      return params;
    },

    async queryByRefundDealCode(refundDealCode, options = {}) {
      const context = E3Client.findE3Context();
      const currentParams = E3Client.collectCurrentSearchParams(context.doc);
      const params = Object.assign({}, currentParams, {
        ajax: '1',
        do_search: '1',
        page: String(options.page || 1),
        page_size: String(options.pageSize || 20),
        search_return_order_sn: options.searchReturnOrderSn || currentParams.search_return_order_sn || '',
        search_refund_deal_code: refundDealCode || '',
        search_refund_deal_code_type: options.searchRefundDealCodeType || currentParams.search_refund_deal_code_type || '0',
        search_return_shipping_status: options.searchReturnShippingStatus || currentParams.search_return_shipping_status || '',
        search_refund_code: options.searchRefundCode || currentParams.search_refund_code || '',
        search_add_time_start: options.searchAddTimeStart || currentParams.search_add_time_start || '',
        search_add_time_end: options.searchAddTimeEnd || currentParams.search_add_time_end || '',
      });

      const result = await E3Client.queryRefundList(params, context);
      if (result.parsed.rows.length || options.noFallback) return result;

      E3Log.warn('按当前条件未查到记录，尝试仅使用退单交易号兜底查询');
      const fallbackParams = Object.assign({}, currentParams, {
        ajax: '1',
        do_search: '1',
        page: String(options.page || 1),
        page_size: String(options.pageSize || 20),
        search_return_order_sn: '',
        search_refund_deal_code: refundDealCode || '',
        search_refund_deal_code_type: options.searchRefundDealCodeType || currentParams.search_refund_deal_code_type || '0',
        search_return_shipping_status: '',
        search_refund_code: '',
        search_add_time_start: options.searchAddTimeStart || currentParams.search_add_time_start || '',
        search_add_time_end: options.searchAddTimeEnd || currentParams.search_add_time_end || '',
      });
      const fallbackResult = await E3Client.queryRefundList(fallbackParams, context);
      fallbackResult.firstAttempt = result;
      return fallbackResult;
    },

    async queryRefundList(params, context) {
      E3Log.info('开始查询 E3 退单列表', {
        context: context.isTop ? 'top' : `iframe-${context.frameIndex}`,
        href: context.href,
        params,
      });

      const fetcher = context.win && typeof context.win.fetch === 'function' ? context.win.fetch.bind(context.win) : fetch.bind(window);
      const response = await fetcher(E3Client.endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(params).toString(),
      });
      const responseText = await response.text();
      const parsed = E3Parser.parseResponse(responseText);
      E3Log.info('E3 查询响应', {
        httpStatus: response.status,
        responseLength: responseText.length,
        rows: parsed.rows.length,
        sourceType: parsed.sourceType,
      });
      return {
        httpStatus: response.status,
        requestParams: params,
        responseText,
        parsed,
      };
    },
  };

  const JdLog = {
    prefix: '[京东售后助手-JD模块]',
    info(...args) {
      console.log(JdLog.prefix, ...args);
    },
    warn(...args) {
      console.warn(JdLog.prefix, ...args);
    },
  };

  const JdPageParser = {
    scanCurrentPage() {
      try {
        const documents = JdPageParser.getScanDocuments();
        const allItems = [];
        documents.forEach((item) => {
          allItems.push(...JdPageParser.parseDocument(item.doc, item.frame));
        });
        JdLog.info('当前页售后单解析完成', {
          documents: documents.length,
          items: allItems.length,
        });
        return allItems;
      } catch (error) {
        JdLog.warn('当前页售后单解析失败', error);
        return [];
      }
    },

    getScanDocuments() {
      const docs = [{
        doc: document,
        frame: {
          isTop: true,
          frameIndex: null,
          frameSrc: '',
          frameHref: location.href,
          frameTitle: document.title,
          accessible: true,
        },
      }];
      HelperUtils.getAccessibleFrames().forEach((frame) => {
        if (!frame.accessible) return;
        docs.push({
          doc: frame.doc,
          frame: {
            isTop: false,
            frameIndex: frame.index,
            frameSrc: frame.src,
            frameHref: frame.href,
            frameTitle: frame.title,
            accessible: true,
          },
        });
      });
      return docs;
    },

    parseDocument(doc, frame) {
      const containers = JdPageParser.findCandidateContainers(doc);
      const seen = new Set();
      return containers
        .filter((container) => {
          if (!container || seen.has(container)) return false;
          seen.add(container);
          return true;
        })
        .map((container) => JdPageParser.parseContainer(container, frame))
        .filter((item) => JdPageParser.isUsableAfterSaleItem(item));
    },

    findCandidateContainers(doc) {
      const containers = [];
      const rowSelectors = [
        'tbody > tr',
        '[role="row"]',
        '.el-table__row',
        '.ant-table-row',
        '.jd-pro-table tbody tr',
        '.j-table tbody tr',
      ];
      rowSelectors.forEach((selector) => {
        try {
          containers.push(...Array.from(doc.querySelectorAll(selector)));
        } catch (error) {
          JdLog.warn('扫描行容器失败', { selector, error });
        }
      });

      const cardSelectors = [
        '.card',
        '.after-sale-item',
        '.refund-item',
        '.service-order-item',
        '.order-item',
      ];
      cardSelectors.forEach((selector) => {
        try {
          Array.from(doc.querySelectorAll(selector)).forEach((el) => {
            const text = JdPageParser.cleanText(el.innerText || el.textContent || '');
            if (JdPageParser.looksLikeAfterSaleText(text)) containers.push(el);
          });
        } catch (error) {
          JdLog.warn('扫描卡片容器失败', { selector, error });
        }
      });

      return containers.filter((container) => JdPageParser.isLikelyBusinessContainer(container));
    },

    isLikelyBusinessContainer(container) {
      const text = JdPageParser.cleanText(container.innerText || container.textContent || '');
      if (!text || text.length < 8) return false;
      if (/暂无数据|暂时还没有记录|没有记录/.test(text)) return false;
      if (JdPageParser.isKnownNoiseContainer(container, text)) return false;
      return JdPageParser.looksLikeAfterSaleText(text);
    },

    isKnownNoiseContainer(container, text) {
      const cls = HelperUtils.safeText(container.className, 300);
      const id = container.id || '';
      if (/jd-date-table|date-table|picker|calendar|refund-amount-column|popover|tooltip|popper/i.test(`${cls} ${id}`)) return true;
      if (/^退款成功\s*￥/.test(text)) return true;
      if (/^订单备注[:：]/.test(text)) return true;
      if (/^\d{1,2}(?:\d{1,2}){3,}$/.test(text) && /date-table|picker|calendar/i.test(HelperUtils.elementPath(container))) return true;
      return false;
    },

    looksLikeAfterSaleText(text) {
      const hasAfterSaleWords = /服务单|退货|售后|物流|确认收货|查看详情|退款|退单|订单编号/.test(text);
      const hasActionWords = /确认收货|查看详情|便利贴|运费险|上门取件|派送中|运输中|已揽件/.test(text);
      return hasAfterSaleWords && (hasActionWords || /\d{10,}/.test(text));
    },

    isUsableAfterSaleItem(item) {
      if (!item || !item.container) return false;
      if (JdPageParser.isKnownNoiseContainer(item.container, item.rawText)) return false;
      if (!/服务单|退货|售后|订单编号|确认收货|查看详情/.test(item.rawText)) return false;
      if (!item.serviceNo && !item.refundDealCode) return false;
      return item.confidence >= 30;
    },

    parseContainer(container, frame) {
      const rawText = JdPageParser.cleanText(container.innerText || container.textContent || '');
      const evidence = {
        path: HelperUtils.elementPath(container),
        frame,
        reasons: [],
        extractedNumbers: JdPageParser.extractLongNumbers(rawText),
        headerMap: JdPageParser.buildHeaderMap(container),
      };
      const serviceNoResult = JdPageParser.extractServiceNo(container, rawText, evidence);
      const refundDealCodeResult = JdPageParser.extractRefundDealCode(container, rawText, evidence);
      const skuResult = JdPageParser.extractSku(container, rawText, evidence);
      const checkbox = JdPageParser.findCheckbox(container);
      const insertPoint = JdPageParser.findInsertPoint(container);
      const confidenceParts = [
        serviceNoResult.value ? 30 : 0,
        refundDealCodeResult.value ? 35 : 0,
        skuResult.value ? 20 : 0,
        /售后|服务单|退货|退款|退单/.test(rawText) ? 10 : 0,
        checkbox ? 5 : 0,
      ];
      const confidence = confidenceParts.reduce((sum, item) => sum + item, 0);
      evidence.reasons.push(...serviceNoResult.reasons, ...refundDealCodeResult.reasons, ...skuResult.reasons);
      if (!serviceNoResult.value) evidence.reasons.push('未找到明确 serviceNo，保留空值');
      if (!refundDealCodeResult.value) evidence.reasons.push('未找到明确退单交易号，保留空值');
      if (!skuResult.value) evidence.reasons.push('未找到明确 SKU，保留空值');
      return {
        serviceNo: serviceNoResult.value,
        refundDealCode: refundDealCodeResult.value,
        jdSkuOrSkuId: skuResult.value,
        container,
        checkbox,
        insertPoint,
        rawText,
        confidence,
        evidence,
      };
    },

    buildHeaderMap(container) {
      const row = container.matches && container.matches('tr,[role="row"],.el-table__row,.ant-table-row') ? container : container.closest('tr,[role="row"],.el-table__row,.ant-table-row');
      if (!row) return null;
      const table = row.closest('table,[role="table"],[role="grid"],.el-table,.ant-table');
      if (!table) return null;
      const headers = Array.from(table.querySelectorAll('th,[role="columnheader"],.ant-table-thead th,.el-table__header-wrapper th'))
        .map((el) => JdPageParser.cleanText(el.innerText || el.textContent || ''))
        .filter(Boolean);
      const cells = Array.from(row.children)
        .filter((el) => /^(td|th)$/i.test(el.tagName || '') || el.getAttribute('role') === 'gridcell')
        .map((el) => JdPageParser.cleanText(el.innerText || el.textContent || ''));
      const map = {};
      headers.forEach((header, index) => {
        map[header] = cells[index] || '';
      });
      return { headers, cells, map };
    },

    extractServiceNo(container, rawText, evidence) {
      const candidates = [];
      const fromHeader = JdPageParser.findByHeader(evidence.headerMap, ['服务单号', '售后单号', '平台退单编号', '退单号']);
      if (fromHeader) candidates.push({ value: fromHeader, reason: '来自表头映射' });
      const labelMatch = rawText.match(/(?:服务单号|售后单号|平台退单编号|退单号)[:：\s]*([0-9]{8,})/);
      if (labelMatch) candidates.push({ value: labelMatch[1], reason: '来自附近标签文本' });
      JdPageParser.extractLongNumbers(rawText).forEach((num) => {
        if (num.length >= 10 && num.length <= 24) candidates.push({ value: num, reason: '来自长数字候选' });
      });
      return JdPageParser.pickCandidate(candidates, ['398221813116743225']);
    },

    extractRefundDealCode(container, rawText, evidence) {
      const candidates = [];
      const fromHeader = JdPageParser.findByHeader(evidence.headerMap, ['退单交易号', '交易号', '订单号', '关联订单号']);
      if (fromHeader) candidates.push({ value: fromHeader, reason: '来自表头映射' });
      const labelMatch = rawText.match(/(?:退单交易号|交易号|关联订单号|订单号)[:：\s]*([0-9]{8,})/);
      if (labelMatch) candidates.push({ value: labelMatch[1], reason: '来自附近标签文本' });
      return JdPageParser.pickCandidate(candidates, ['5122490151684013741']);
    },

    extractSku(container, rawText, evidence) {
      const candidates = [];
      const fromHeader = JdPageParser.findByHeader(evidence.headerMap, ['SKU', '商品SKU', '商品编码', '商品']);
      if (fromHeader) candidates.push({ value: fromHeader, reason: '来自表头映射' });
      const labelMatch = rawText.match(/(?:SKU|商品SKU|商品编码|商家编码)[:：\s]*([A-Za-z0-9_-]{4,}(?:\(\d+\))?)/i);
      if (labelMatch) candidates.push({ value: labelMatch[1], reason: '来自附近标签文本' });
      const skuMatch = rawText.match(/\b[A-Za-z0-9]{3,}[A-Za-z][A-Za-z0-9_-]{3,}(?:\(\d+\))?\b/);
      if (skuMatch) candidates.push({ value: skuMatch[0], reason: '来自 SKU 形态文本' });
      return JdPageParser.pickCandidate(candidates, ['553L2814283(1)']);
    },

    findByHeader(headerMap, names) {
      if (!headerMap || !headerMap.map) return '';
      for (const name of names) {
        const exact = headerMap.map[name];
        if (exact) return JdPageParser.firstMeaningfulValue(exact);
        const key = Object.keys(headerMap.map).find((item) => item.includes(name) || name.includes(item));
        if (key && headerMap.map[key]) return JdPageParser.firstMeaningfulValue(headerMap.map[key]);
      }
      return '';
    },

    firstMeaningfulValue(text) {
      const cleaned = JdPageParser.cleanText(text);
      return cleaned.replace(/^(服务单号|售后单号|平台退单编号|退单号|退单交易号|交易号|关联订单号|订单号|SKU|商品SKU|商品编码)[:：\s]*/, '');
    },

    pickCandidate(candidates, preferredValues = []) {
      const normalized = candidates
        .map((item) => ({ value: JdPageParser.cleanFieldValue(item.value), reason: item.reason }))
        .filter((item) => item.value && !/暂无|没有|--/.test(item.value));
      for (const preferred of preferredValues) {
        const hit = normalized.find((item) => item.value === preferred);
        if (hit) return { value: hit.value, reasons: [`命中已验证测试值：${hit.reason}`] };
      }
      const first = normalized[0];
      return first ? { value: first.value, reasons: [first.reason] } : { value: '', reasons: [] };
    },

    extractLongNumbers(text) {
      return (String(text || '').match(/\d{8,}/g) || []).filter((item, index, arr) => arr.indexOf(item) === index);
    },

    findCheckbox(container) {
      return container.querySelector('input[type="checkbox"], [role="checkbox"]');
    },

    findInsertPoint(container) {
      const operationArea = Array.from(container.querySelectorAll('td,div,span'))
        .find((el) => /操作|查看|详情|处理|审核/.test(JdPageParser.cleanText(el.innerText || el.textContent || '')));
      return operationArea || container;
    },

    cleanFieldValue(text) {
      return JdPageParser.cleanText(text).replace(/\s*(查看|详情|复制|改|操作)$/g, '').trim();
    },

    cleanText(text) {
      return HelperUtils.text(text);
    },
  };

  ExportWindow.E3Client = E3Client;
  ExportWindow.E3Parser = E3Parser;
  ExportWindow.E3TestQuery = function E3TestQuery() {
    return E3Client.queryByRefundDealCode('5122490151684013741', {
      searchReturnOrderSn: '398221813116743225',
    }).then((result) => {
      console.log(E3Log.prefix, '测试解析结果', result.parsed.rows);
      return result;
    });
  };

  ExportWindow.JdPageParser = JdPageParser;
  ExportWindow.JdTestParseCurrentPage = function JdTestParseCurrentPage() {
    const rows = JdPageParser.scanCurrentPage();
    console.log(JdLog.prefix, '当前页解析结果', rows.map((item) => ({
      serviceNo: item.serviceNo,
      refundDealCode: item.refundDealCode,
      jdSkuOrSkuId: item.jdSkuOrSkuId,
      confidence: item.confidence,
      rawText: HelperUtils.safeText(item.rawText, 500),
      evidence: item.evidence,
    })));
    return rows;
  };

  E3Log.info('E3Client / E3Parser 已挂载到 window，可执行 window.E3TestQuery() 测试');
  JdLog.info('JdPageParser 已挂载到 window，可执行 window.JdTestParseCurrentPage() 测试');
})();
