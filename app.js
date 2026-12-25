(() => {
  "use strict";

  const LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\s+([A-Z]+)\s+(.*)$/;
  const ALERT_HINT_RE = /(HTTP\s*[45]\d{2}|오류|실패|중단|초과|예외|Traceback|Exception|Error)/i;
  const ERROR_TAG_RE = /(HTTP\s*[45]\d{2}|UnicodeDecodeError|KeyError|ValueError|TimeoutError|EGW\d+|invalid literal for int\(\))/gi;
  const TOKEN_RE = /(\bHTTP\s*\d{3}\b|\b(?:DRY_RUN|EXECUTE|ACCEPTED|SUBMIT|SKIP|READY|ZERO_QUANTITY|UnicodeDecodeError|EGW\d+)\b|주문번호\s*\d+|(?<![가-힣A-Za-z0-9])(?:매수|매도)(?![가-힣A-Za-z0-9])|\b(?:BUY|SELL)\b|(?<![\dA-Za-z:])\d{4}[A-Z0-9]{2}(?![\dA-Za-z:]))/g;

  const state = {
    sourceType: "loading", // 'live' | 'manifest' | 'local' | 'empty'
    rootName: "",
    generatedAt: null,
    files: [], // Array of file descriptors
    fileCache: new Map(), // id -> parsed log object
    groupFilter: "all",
    fileSort: "recent",
    mode: "file", // 'overview' | 'file' | 'search'
    activeFileId: null,
    viewMode: "structured", // 'structured' | 'raw'
    levelFilter: "all", // 'all' | 'ERROR' | 'WARNING' | 'INFO' | 'HINT'
    dateFilter: "all",
    sortOrder: "desc", // 'desc' (최신순) | 'asc' (시간순)
    query: "",
    rawWrap: true,
    rawFont: "md", // 'sm' | 'md' | 'lg'
    globalQuery: "",
    globalLevel: "all",
    targetLine: null,
    isPreloadingAll: false,
    preloadDone: false,
  };

  const els = {};

  function cacheDom() {
    [
      "app", "sidebar", "sidebar-backdrop", "brand-btn", "sidebar-toggle",
      "sidebar-reopen-btn", "mobile-menu-btn", "mobile-search-btn", "mobile-title",
      "nav-overview", "nav-search", "open-folder-btn", "add-files-btn",
      "group-list", "file-sort", "file-list", "source-dot", "source-label",
      "refresh-btn", "content-scroll", "content-container", "drop-overlay",
      "toast", "folder-input", "files-input",
    ].forEach((id) => {
      const key = id.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      els[key] = document.getElementById(id);
    });
  }

  /* ---------------- Utilities ---------------- */

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatNumber(n) {
    return Number(n).toLocaleString("ko-KR");
  }

  function formatDateTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  }

  function decodeBytes(buffer) {
    const bytes = new Uint8Array(buffer);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return text.replace(/^\uFEFF/, "");
    } catch {
      try {
        return new TextDecoder("euc-kr").decode(bytes);
      } catch {
        return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
      }
    }
  }

  function inferGroup(pathStr) {
    const parts = pathStr.split("/").filter(Boolean);
    if (parts.length > 1) return parts[0];
    const name = parts[0] || pathStr;
    const stem = name.replace(/\.[^.]+$/, "");
    if (stem.includes("-")) return stem.split("-", 1)[0] || "기타";
    if (stem.includes("_")) return stem.split("_", 1)[0] || "기타";
    return "기타";
  }

  function normalizeLevel(raw) {
    const upper = (raw || "").toUpperCase();
    if (upper === "WARN") return "WARNING";
    if (upper === "CRITICAL" || upper === "FATAL") return "ERROR";
    if (upper === "INFO" || upper === "WARNING" || upper === "ERROR" || upper === "DEBUG") return upper;
    return upper || "INFO";
  }

  function showToast(msg) {
    if (!els.toast) return;
    els.toast.textContent = msg;
    els.toast.classList.add("show");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      els.toast.classList.remove("show");
    }, 2200);
  }

  async function copyText(text, successMsg = "클립보드에 복사했습니다.") {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      showToast(successMsg);
    } catch {
      showToast("복사에 실패했습니다.");
    }
  }

  function downloadFile(filename, content) {
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 500);
  }

  /* ---------------- Log Parsing ---------------- */

  function extractJsonPayload(message) {
    const idxBracket = message.indexOf("[{");
    const idxBrace = message.indexOf("{");
    let startIdx = -1;
    let isArray = false;

    if (idxBracket !== -1 && (idxBrace === -1 || idxBracket < idxBrace)) {
      startIdx = idxBracket;
      isArray = true;
    } else if (idxBrace !== -1 && message.length - idxBrace > 25) {
      startIdx = idxBrace;
      isArray = false;
    }

    if (startIdx === -1) return null;
    const prefix = message.slice(0, startIdx).trim().replace(/:\s*$/, "");
    const candidate = message.slice(startIdx).trim();
    const endChar = isArray ? "]" : "}";
    if (!candidate.endsWith(endChar)) return null;

    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") {
        return { prefix, data: parsed, rawJson: candidate };
      }
    } catch {
      return null;
    }
    return null;
  }

  function parseLogText(text) {
    const rawLines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    const entries = [];
    const rawMeta = []; // per raw line metadata for raw view
    const levelCounts = {};
    const dateSet = new Set();
    const errorTagCounts = new Map();
    let issueHintCount = 0;

    let current = null;

    for (let i = 0; i < rawLines.length; i += 1) {
      const lineNo = i + 1;
      const line = rawLines[i];
      const match = line.match(LOG_LINE_RE);

      if (match) {
        const [, date, time, rawLvl, msg] = match;
        const level = normalizeLevel(rawLvl);
        const isHint = level === "INFO" && ALERT_HINT_RE.test(msg);
        const payload = extractJsonPayload(msg);

        levelCounts[level] = (levelCounts[level] || 0) + 1;
        if (isHint) issueHintCount += 1;
        dateSet.add(date);

        if (level === "ERROR" || level === "WARNING" || isHint) {
          const tags = msg.match(ERROR_TAG_RE);
          if (tags) {
            tags.forEach((t) => {
              const norm = t.replace(/\s+/g, " ").toUpperCase();
              errorTagCounts.set(norm, (errorTagCounts.get(norm) || 0) + 1);
            });
          }
        }

        current = {
          id: `line-${lineNo}`,
          lineNo,
          endLineNo: lineNo,
          date,
          time,
          level,
          isHint,
          message: msg,
          payload,
          continuation: [],
          raw: line,
        };
        entries.push(current);
        rawMeta.push({ lineNo, text: line, level, isTrace: false });
      } else if (current && line.length > 0) {
        current.continuation.push(line);
        current.endLineNo = lineNo;
        rawMeta.push({ lineNo, text: line, level: current.level, isTrace: true });
      } else if (line.length > 0) {
        current = {
          id: `line-${lineNo}`,
          lineNo,
          endLineNo: lineNo,
          date: "기타",
          time: "",
          level: "INFO",
          isHint: ALERT_HINT_RE.test(line),
          message: line,
          payload: extractJsonPayload(line),
          continuation: [],
          raw: line,
        };
        levelCounts.INFO = (levelCounts.INFO || 0) + 1;
        if (current.isHint) issueHintCount += 1;
        entries.push(current);
        rawMeta.push({ lineNo, text: line, level: "INFO", isTrace: false });
      } else {
        rawMeta.push({ lineNo, text: "", level: "", isTrace: false });
      }
    }

    const dates = Array.from(dateSet).sort();
    const errorTags = Array.from(errorTagCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);

    const lastEntry = entries[entries.length - 1];

    return {
      rawText: text,
      lineCount: rawLines.length,
      entries,
      rawMeta,
      levelCounts,
      errorCount: levelCounts.ERROR || 0,
      warningCount: levelCounts.WARNING || 0,
      infoCount: levelCounts.INFO || 0,
      debugCount: levelCounts.DEBUG || 0,
      issueHintCount,
      dates,
      dateRange: {
        start: dates[0] || null,
        end: dates[dates.length - 1] || null,
      },
      errorTags,
      latestPreview: lastEntry ? lastEntry.message.slice(0, 140) : "",
    };
  }

  /* ---------------- Rich Message Formatting ---------------- */

  function highlightMatches(escapedText, query) {
    if (!query) return escapedText;
    const re = new RegExp(`(${escapeRegExp(query)})`, "gi");
    return escapedText.replace(re, '<mark class="match-hl">$1</mark>');
  }

  function formatInlineTokens(rawText, query) {
    const parts = rawText.split(TOKEN_RE);
    return parts
      .map((part) => {
        if (!part) return "";
        const escaped = escapeHtml(part);
        const withHl = query ? highlightMatches(escaped, query) : escaped;

        if (/^매수$|^BUY$/i.test(part)) {
          return `<span class="ref-pill pill-buy">${withHl}</span>`;
        }
        if (/^매도$|^SELL$/i.test(part)) {
          return `<span class="ref-pill pill-sell">${withHl}</span>`;
        }
        if (/^HTTP\s*[45]\d{2}$/i.test(part)) {
          return `<span class="ref-pill pill-hint">${withHl}</span>`;
        }
        if (/^(DRY_RUN|EXECUTE|ACCEPTED|SUBMIT|SKIP|READY|ZERO_QUANTITY|UnicodeDecodeError|EGW\d+|HTTP\s*\d{3})$/i.test(part)) {
          return `<code class="inline-code">${withHl}</code>`;
        }
        if (/^주문번호\s*\d+$/.test(part) || /^\d{4}[A-Z0-9]{2}$/.test(part)) {
          return `<code class="inline-code">${withHl}</code>`;
        }
        return withHl;
      })
      .join("");
  }

  function levelPillHtml(level, opts = {}) {
    const lvl = normalizeLevel(level);
    const cls = `level-${lvl.toLowerCase()}`;
    const label = opts.label || lvl;
    return `<span class="ref-pill ${cls}"><span class="ref-pill-dot"></span>${escapeHtml(label)}</span>`;
  }

  function renderPlanCardHtml(entry, query) {
    const { prefix, data, rawJson } = entry.payload;
    const isArray = Array.isArray(data);
    const isOrderPlan =
      isArray &&
      data.length > 0 &&
      typeof data[0] === "object" &&
      ("code" in data[0] || "name" in data[0]);

    const cardId = `payload-${entry.lineNo}`;
    let summaryHtml = "";
    let tableHtml = "";

    if (isOrderPlan) {
      const buys = data.filter((r) => r.side === "매수" && Number(r.quantity) > 0).length;
      const sells = data.filter((r) => r.side === "매도" && Number(r.quantity) > 0).length;
      const ready = data.filter((r) => r.status === "READY").length;
      const zero = data.filter((r) => r.status === "ZERO_QUANTITY").length;

      summaryHtml = `
        <span class="payload-summary">
          <span>${data.length}종목</span>
          ${sells ? `<span class="ref-pill pill-sell">매도 ${sells}</span>` : ""}
          ${buys ? `<span class="ref-pill pill-buy">매수 ${buys}</span>` : ""}
          <span>실행 대기 ${ready}${zero ? ` · 제외 ${zero}` : ""}</span>
        </span>
      `;

      const rows = data
        .map((row) => {
          const isZero = row.status === "ZERO_QUANTITY" || Number(row.quantity) === 0;
          const sidePill =
            row.side === "매수"
              ? '<span class="ref-pill pill-buy">매수</span>'
              : row.side === "매도"
              ? '<span class="ref-pill pill-sell">매도</span>'
              : escapeHtml(row.side || "-");
          const codeEsc = highlightMatches(escapeHtml(row.code || ""), query);
          const nameEsc = highlightMatches(escapeHtml(row.name || ""), query);
          return `
            <tr class="${isZero ? "is-zero" : ""}">
              <td><code class="inline-code">${codeEsc}</code></td>
              <td>${nameEsc}</td>
              <td>${sidePill}</td>
              <td class="num">${formatNumber(row.quantity ?? 0)}주</td>
              <td class="num">${formatNumber(row.current_price ?? 0)}원</td>
              <td class="num">${formatNumber(row.estimated_order_amount ?? 0)}원</td>
              <td><code class="inline-code">${escapeHtml(row.status || "-")}</code></td>
            </tr>
          `;
        })
        .join("");

      tableHtml = `
        <div class="payload-table-wrap">
          <table class="plan-table">
            <thead>
              <tr>
                <th>종목코드</th>
                <th>종목명</th>
                <th>구분</th>
                <th class="num">수량</th>
                <th class="num">현재가</th>
                <th class="num">예상금액</th>
                <th>상태</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      `;
    } else {
      const countLabel = isArray ? `${data.length}개 항목` : `${Object.keys(data).length}개 키`;
      summaryHtml = `<span class="payload-summary">JSON · ${countLabel}</span>`;
    }

    const prettyJson = escapeHtml(JSON.stringify(data, null, 2));
    const jsonWithHl = query ? highlightMatches(prettyJson, query) : prettyJson;
    const autoOpen = Boolean(query && rawJson.toLowerCase().includes(query.toLowerCase()));

    return `
      <div class="entry-message"><strong class="lead-label">${highlightMatches(escapeHtml(prefix || "구조화 데이터"), query)}</strong></div>
      <div class="payload-box ${autoOpen ? "open" : ""}" data-payload-id="${cardId}" data-view="${isOrderPlan ? "table" : "json"}">
        <div class="payload-header">
          <button type="button" class="payload-toggle" data-action="toggle-payload">
            <svg class="payload-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="9 18 15 12 9 6" />
            </svg>
            <span>${isOrderPlan ? "주문 계획 상세" : "JSON 데이터"}</span>
          </button>
          ${summaryHtml}
          ${
            isOrderPlan
              ? `<div class="payload-mode-btns segmented">
                  <button type="button" class="seg-btn active" data-action="payload-view" data-mode="table">표</button>
                  <button type="button" class="seg-btn" data-action="payload-view" data-mode="json">JSON</button>
                </div>`
              : ""
          }
        </div>
        <div class="payload-body">
          ${tableHtml}
          <pre class="json-pre" ${isOrderPlan ? 'style="display:none"' : ""}>${jsonWithHl}</pre>
        </div>
      </div>
    `;
  }

  /* ---------------- Data Loading ---------------- */

  async function loadInitialManifest() {
    state.sourceType = "loading";
    renderSourceStatus();

    try {
      const res = await fetch(`./logs-manifest.json?ts=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const manifest = await res.json();

      state.sourceType = manifest.source === "live" ? "live" : "manifest";
      state.rootName = manifest.rootName || "logs";
      state.generatedAt = manifest.generatedAt || null;
      state.files = (manifest.files || []).map((f) => ({
        ...f,
        id: f.path,
        localFile: null,
        url: encodeURI(`./${f.path}`),
      }));
      state.fileCache.clear();
      state.preloadDone = false;

      renderSourceStatus();
      renderSidebar();

      const hashParams = parseHash();
      if (hashParams.file && state.files.some((f) => f.id === hashParams.file)) {
        state.mode = "file";
        state.activeFileId = hashParams.file;
        state.targetLine = hashParams.line ? Number(hashParams.line) : null;
        await openFile(state.activeFileId, { scrollToLine: state.targetLine, updateHash: false });
      } else if (state.files.length > 0) {
        // Open the first file containing errors or the most recent file for immediate richness
        state.mode = "file";
        state.activeFileId = state.files[0].id;
        await openFile(state.activeFileId, { updateHash: false });
      } else {
        state.mode = "overview";
        renderContent();
      }

      // Warm cache in background for instant cross-file search and overview error digest
      preloadAllFiles();
    } catch {
      state.sourceType = "empty";
      state.files = [];
      renderSourceStatus();
      renderSidebar();
      renderContent();
    }
  }

  async function ensureFileParsed(fileId) {
    if (state.fileCache.has(fileId)) return state.fileCache.get(fileId);
    const descriptor = state.files.find((f) => f.id === fileId);
    if (!descriptor) throw new Error("파일을 찾을 수 없습니다.");

    let buffer;
    if (descriptor.localFile) {
      buffer = await descriptor.localFile.arrayBuffer();
    } else {
      const res = await fetch(`${descriptor.url}?ts=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      buffer = await res.arrayBuffer();
    }

    const text = decodeBytes(buffer);
    const parsed = parseLogText(text);
    state.fileCache.set(fileId, parsed);

    // Sync descriptor stats with actual parsed data
    descriptor.lineCount = parsed.lineCount;
    descriptor.levelCounts = parsed.levelCounts;
    descriptor.errorCount = parsed.errorCount;
    descriptor.warningCount = parsed.warningCount;
    descriptor.issueHintCount = parsed.issueHintCount;
    descriptor.dateRange = parsed.dateRange;
    descriptor.dates = parsed.dates;
    descriptor.latestPreview = parsed.latestPreview;

    return parsed;
  }

  async function preloadAllFiles() {
    if (state.isPreloadingAll) return;
    state.isPreloadingAll = true;
    try {
      await Promise.allSettled(state.files.map((f) => ensureFileParsed(f.id)));
      state.preloadDone = true;
      if (state.mode === "overview" || state.mode === "search") {
        renderContent();
      }
      renderSidebar();
    } finally {
      state.isPreloadingAll = false;
    }
  }

  async function ingestLocalFiles(fileList, replaceExisting = false, folderLabel = "") {
    const valid = Array.from(fileList).filter((f) => /\.(log|txt|out)$/i.test(f.name));
    if (valid.length === 0) {
      showToast("추가할 .log 또는 .txt 파일이 없습니다.");
      return;
    }

    if (replaceExisting) {
      state.files = [];
      state.fileCache.clear();
      state.groupFilter = "all";
      state.sourceType = "local";
      state.rootName = folderLabel || "로컬 폴더";
      state.preloadDone = false;
    } else if (state.sourceType === "empty") {
      state.sourceType = "local";
      state.rootName = folderLabel || "추가된 파일";
    }

    let firstAddedId = null;
    for (const file of valid) {
      const relPath = file.webkitRelativePath || file.name;
      const cleanPath = relPath.includes("/") ? relPath.split("/").slice(1).join("/") : relPath;
      const id = `local:${relPath}`;
      const existingIdx = state.files.findIndex((x) => x.id === id);

      const buffer = await file.arrayBuffer();
      const text = decodeBytes(buffer);
      const parsed = parseLogText(text);

      const descriptor = {
        id,
        name: file.name,
        stem: file.name.replace(/\.[^.]+$/, ""),
        path: cleanPath,
        group: inferGroup(cleanPath),
        size: file.size,
        lastModified: new Date(file.lastModified).toISOString(),
        lineCount: parsed.lineCount,
        levelCounts: parsed.levelCounts,
        errorCount: parsed.errorCount,
        warningCount: parsed.warningCount,
        issueHintCount: parsed.issueHintCount,
        dateRange: parsed.dateRange,
        dates: parsed.dates,
        latestPreview: parsed.latestPreview,
        localFile: file,
        url: null,
      };

      if (existingIdx >= 0) {
        state.files[existingIdx] = descriptor;
      } else {
        state.files.push(descriptor);
      }
      state.fileCache.set(id, parsed);
      if (!firstAddedId) firstAddedId = id;
    }

    state.preloadDone = true;
    renderSourceStatus();
    renderSidebar();

    if (firstAddedId) {
      state.mode = "file";
      state.activeFileId = firstAddedId;
      state.dateFilter = "all";
      state.levelFilter = "all";
      state.query = "";
      renderSidebar();
      renderContent();
    }
    showToast(`${valid.length}개의 로그 파일을 불러왔습니다.`);
  }

  async function pickLocalFolder() {
    if ("showDirectoryPicker" in window) {
      try {
        const dirHandle = await window.showDirectoryPicker({ mode: "read" });
        const collected = [];
        async function walk(handle, prefix = "") {
          for await (const [name, entry] of handle.entries()) {
            if (name.startsWith(".")) continue;
            if (entry.kind === "file" && /\.(log|txt|out)$/i.test(name)) {
              const file = await entry.getFile();
              Object.defineProperty(file, "webkitRelativePath", {
                value: `${dirHandle.name}/${prefix}${name}`,
                configurable: true,
              });
              collected.push(file);
            } else if (entry.kind === "directory" && !["node_modules", ".git", "dist"].includes(name)) {
              await walk(entry, `${prefix}${name}/`);
            }
          }
        }
        await walk(dirHandle);
        await ingestLocalFiles(collected, true, dirHandle.name);
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
    }
    els.folderInput.value = "";
    els.folderInput.click();
  }

  /* ---------------- Hash Routing ---------------- */

  function parseHash() {
    const raw = window.location.hash.replace(/^#/, "");
    const params = {};
    if (!raw) return params;
    raw.split("&").forEach((pair) => {
      const [k, v] = pair.split("=");
      if (k && v !== undefined) params[decodeURIComponent(k)] = decodeURIComponent(v);
    });
    return params;
  }

  function setHash(params) {
    const entries = Object.entries(params).filter(([, v]) => v !== null && v !== undefined && v !== "");
    const next = entries.length ? "#" + entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&") : "";
    if (window.location.hash !== next) {
      history.replaceState(null, "", next || window.location.pathname + window.location.search);
    }
  }

  /* ---------------- Sidebar Rendering ---------------- */

  function renderSourceStatus() {
    els.sourceDot.className = "source-dot";
    if (state.sourceType === "live") {
      els.sourceLabel.textContent = "실시간 폴더 연결됨";
    } else if (state.sourceType === "manifest") {
      els.sourceLabel.textContent = `배포 폴더 · ${state.files.length}개`;
    } else if (state.sourceType === "local") {
      els.sourceDot.classList.add("is-local");
      els.sourceLabel.textContent = `${state.rootName} · 로컬`;
    } else if (state.sourceType === "empty") {
      els.sourceDot.classList.add("is-empty");
      els.sourceLabel.textContent = "폴더를 열어주세요";
    } else {
      els.sourceLabel.textContent = "불러오는 중...";
    }
  }

  function getSortedFilteredFiles() {
    let list = state.files.slice();
    if (state.groupFilter !== "all") {
      list = list.filter((f) => f.group === state.groupFilter);
    }
    if (state.fileSort === "name") {
      list.sort((a, b) => a.name.localeCompare(b.name, "ko"));
    } else if (state.fileSort === "errors") {
      list.sort((a, b) => {
        const diff = (b.errorCount + b.issueHintCount) - (a.errorCount + a.issueHintCount);
        return diff !== 0 ? diff : b.warningCount - a.warningCount || a.name.localeCompare(b.name);
      });
    } else {
      list.sort((a, b) => String(b.lastModified).localeCompare(String(a.lastModified)) || a.name.localeCompare(b.name));
    }
    return list;
  }

  function renderSidebar() {
    els.navOverview.classList.toggle("active", state.mode === "overview");
    els.navSearch.classList.toggle("active", state.mode === "search");

    // Groups
    const groupCounts = new Map();
    state.files.forEach((f) => {
      groupCounts.set(f.group, (groupCounts.get(f.group) || 0) + 1);
    });
    const groups = Array.from(groupCounts.keys()).sort();

    if (groups.length > 0) {
      els.groupList.innerHTML = [
        `<button type="button" class="group-pill ${state.groupFilter === "all" ? "active" : ""}" data-group="all">전체 <span class="group-pill-count">${state.files.length}</span></button>`,
        ...groups.map(
          (g) =>
            `<button type="button" class="group-pill ${state.groupFilter === g ? "active" : ""}" data-group="${escapeHtml(g)}">${escapeHtml(g)} <span class="group-pill-count">${groupCounts.get(g)}</span></button>`
        ),
      ].join("");
    } else {
      els.groupList.innerHTML = "";
    }

    // Files
    const visible = getSortedFilteredFiles();
    if (visible.length === 0) {
      els.fileList.innerHTML = `<div class="sidebar-empty">표시할 로그 파일이 없습니다.</div>`;
      return;
    }

    els.fileList.innerHTML = visible
      .map((f) => {
        const active = state.mode === "file" && state.activeFileId === f.id;
        let badgeHtml = "";
        if (f.errorCount > 0) {
          badgeHtml = `<span class="file-item-badge has-error" title="오류 ${f.errorCount}건"><span class="file-item-dot"></span>${f.errorCount}</span>`;
        } else if (f.warningCount > 0 || f.issueHintCount > 0) {
          const cnt = f.warningCount + f.issueHintCount;
          badgeHtml = `<span class="file-item-badge has-warn" title="경고/주의 ${cnt}건"><span class="file-item-dot"></span>${cnt}</span>`;
        }
        return `
          <button type="button" class="file-item ${active ? "active" : ""}" data-file-id="${escapeHtml(f.id)}" title="${escapeHtml(f.path)} (${formatBytes(f.size)})">
            <span class="file-item-name">${escapeHtml(f.stem)}<span class="file-item-ext">.log</span></span>
            ${badgeHtml}
          </button>
        `;
      })
      .join("");
  }

  /* ---------------- Main Content Views ---------------- */

  async function openFile(fileId, opts = {}) {
    const descriptor = state.files.find((f) => f.id === fileId);
    if (!descriptor) return;

    state.mode = "file";
    state.activeFileId = fileId;
    if (!opts.keepFilters) {
      state.levelFilter = "all";
      state.dateFilter = "all";
      state.query = opts.query !== undefined ? opts.query : "";
    }
    state.targetLine = opts.scrollToLine || null;
    if (opts.viewMode) state.viewMode = opts.viewMode;

    els.mobileTitle.textContent = descriptor.name;
    closeMobileSidebar();
    renderSidebar();

    if (opts.updateHash !== false) {
      setHash({ file: fileId, line: state.targetLine });
    }

    if (!state.fileCache.has(fileId)) {
      els.contentContainer.innerHTML = `
        <div class="loading-state">
          <div class="spinner" aria-hidden="true"></div>
          <p><code class="inline-code">${escapeHtml(descriptor.name)}</code> 파일을 읽는 중입니다...</p>
        </div>
      `;
    }

    try {
      await ensureFileParsed(fileId);
      renderContent();
      if (state.targetLine) {
        scrollToTargetLine(state.targetLine);
      } else {
        els.contentScroll.scrollTop = 0;
      }
    } catch (err) {
      els.contentContainer.innerHTML = `
        <div class="empty-state">
          <h2>파일을 불러올 수 없습니다</h2>
          <p>${escapeHtml(err.message || String(err))}</p>
        </div>
      `;
    }
  }

  function scrollToTargetLine(lineNo) {
    requestAnimationFrame(() => {
      const target =
        els.contentContainer.querySelector(`[data-line-no="${lineNo}"]`) ||
        els.contentContainer.querySelector(`[data-end-line="${lineNo}"]`);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        target.classList.add("is-targeted");
        setTimeout(() => target.classList.remove("is-targeted"), 2000);
      }
    });
  }

  function getFilteredEntries(parsed) {
    const q = state.query.trim().toLowerCase();
    return parsed.entries.filter((entry) => {
      if (state.levelFilter === "HINT") {
        if (!entry.isHint) return false;
      } else if (state.levelFilter !== "all" && entry.level !== state.levelFilter) {
        return false;
      }
      if (state.dateFilter !== "all" && entry.date !== state.dateFilter) {
        return false;
      }
      if (q) {
        const hay = `${entry.date} ${entry.time} ${entry.level} ${entry.message} ${entry.continuation.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderFileView() {
    const descriptor = state.files.find((f) => f.id === state.activeFileId);
    const parsed = descriptor ? state.fileCache.get(descriptor.id) : null;
    if (!descriptor || !parsed) {
      renderEmptyView();
      return;
    }

    els.mobileTitle.textContent = descriptor.name;
    const q = state.query.trim();
    const filtered = getFilteredEntries(parsed);
    const dateRangeText =
      parsed.dateRange.start && parsed.dateRange.end
        ? parsed.dateRange.start === parsed.dateRange.end
          ? parsed.dateRange.start
          : `${parsed.dateRange.start} ~ ${parsed.dateRange.end}`
        : "날짜 정보 없음";

    const tagsHtml = parsed.errorTags
      .map(
        ([tag, count]) =>
          `<button type="button" class="ref-pill pill-hint clickable" data-action="quick-tag" data-tag="${escapeHtml(tag)}">${escapeHtml(tag)} · ${count}</button>`
      )
      .join(" ");

    const statusSummaryParts = [];
    if (parsed.errorCount > 0) statusSummaryParts.push(`${levelPillHtml("ERROR", { label: `ERROR ${parsed.errorCount}` })}`);
    if (parsed.warningCount > 0) statusSummaryParts.push(`${levelPillHtml("WARNING", { label: `WARNING ${parsed.warningCount}` })}`);
    if (parsed.issueHintCount > 0) {
      statusSummaryParts.push(`<span class="ref-pill pill-hint">주의 힌트 ${parsed.issueHintCount}</span>`);
    }
    statusSummaryParts.push(`${levelPillHtml("INFO", { label: `INFO ${parsed.infoCount}` })}`);

    const bodyHtml =
      state.viewMode === "raw"
        ? renderRawBodyHtml(parsed, q)
        : renderStructuredBodyHtml(filtered, q);

    els.contentContainer.innerHTML = `
      <div class="bubble-row">
        <div class="query-bubble" title="${escapeHtml(descriptor.path)}">
          <svg class="query-bubble-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
            <polyline points="14 3 14 8 19 8" />
          </svg>
          <span>${escapeHtml(descriptor.name)}</span>
          <span class="query-bubble-meta">${formatBytes(descriptor.size)} · ${formatNumber(parsed.lineCount)}줄</span>
        </div>
      </div>

      <section class="lead-block">
        <p>
          <span class="hl-phrase"><strong class="hl-phrase-strong">${escapeHtml(descriptor.group)}</strong> 그룹 · ${escapeHtml(dateRangeText)}</span>
          기간의 로그 파일입니다. 총 <strong>${formatNumber(parsed.entries.length)}건</strong>의 이벤트가 기록되어 있으며,
          최종 수정 시각은 <code class="inline-code">${escapeHtml(formatDateTime(descriptor.lastModified))}</code>입니다.
        </p>
        <p style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px;">
          ${statusSummaryParts.join("")}
          ${tagsHtml}
        </p>
      </section>

      <div class="toolbar">
        <div class="toolbar-row">
          <div class="filter-pills" role="tablist" aria-label="로그 레벨 필터">
            <button type="button" class="filter-pill ${state.levelFilter === "all" ? "active" : ""}" data-action="level-filter" data-level="all">
              전체 <span class="filter-pill-count">${parsed.entries.length}</span>
            </button>
            <button type="button" class="filter-pill filter-error ${state.levelFilter === "ERROR" ? "active" : ""}" data-action="level-filter" data-level="ERROR">
              ERROR <span class="filter-pill-count">${parsed.errorCount}</span>
            </button>
            <button type="button" class="filter-pill filter-warning ${state.levelFilter === "WARNING" ? "active" : ""}" data-action="level-filter" data-level="WARNING">
              WARNING <span class="filter-pill-count">${parsed.warningCount}</span>
            </button>
            <button type="button" class="filter-pill ${state.levelFilter === "INFO" ? "active" : ""}" data-action="level-filter" data-level="INFO">
              INFO <span class="filter-pill-count">${parsed.infoCount}</span>
            </button>
            ${
              parsed.issueHintCount > 0
                ? `<button type="button" class="filter-pill filter-warning ${state.levelFilter === "HINT" ? "active" : ""}" data-action="level-filter" data-level="HINT">
                    주의 <span class="filter-pill-count">${parsed.issueHintCount}</span>
                  </button>`
                : ""
            }
          </div>
          <div class="toolbar-spacer"></div>
          <div class="segmented" role="tablist" aria-label="보기 방식">
            <button type="button" class="seg-btn ${state.viewMode === "structured" ? "active" : ""}" data-action="view-mode" data-mode="structured">구조화</button>
            <button type="button" class="seg-btn ${state.viewMode === "raw" ? "active" : ""}" data-action="view-mode" data-mode="raw">원본</button>
          </div>
        </div>

        <div class="toolbar-row">
          <div class="search-pill">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="7" />
              <line x1="20" y1="20" x2="16.2" y2="16.2" />
            </svg>
            <input id="inline-search-input" type="search" value="${escapeHtml(state.query)}" placeholder="파일 내 검색 (예: 0100K0)" aria-label="현재 로그 파일 검색" />
            ${q ? `<button type="button" class="search-clear-btn" data-action="clear-inline-search" aria-label="검색어 지우기">×</button>` : ""}
          </div>

          ${
            parsed.dates.length > 1
              ? `<select id="date-filter-select" class="select-pill" aria-label="날짜 필터">
                  <option value="all" ${state.dateFilter === "all" ? "selected" : ""}>전체 날짜 (${parsed.dates.length}일)</option>
                  ${parsed.dates
                    .slice()
                    .reverse()
                    .map((d) => `<option value="${escapeHtml(d)}" ${state.dateFilter === d ? "selected" : ""}>${escapeHtml(d)}</option>`)
                    .join("")}
                </select>`
              : ""
          }

          ${
            state.viewMode === "structured"
              ? `<button type="button" class="action-btn" data-action="toggle-sort" title="시간 정렬 순서 변경">
                  ${state.sortOrder === "desc" ? "↓ 최신순" : "↑ 시간순"}
                </button>`
              : `<button type="button" class="action-btn ${state.rawWrap ? "active" : ""}" data-action="toggle-wrap">줄바꿈</button>
                 <select id="raw-font-select" class="select-pill" aria-label="글자 크기">
                   <option value="sm" ${state.rawFont === "sm" ? "selected" : ""}>작게</option>
                   <option value="md" ${state.rawFont === "md" ? "selected" : ""}>기본</option>
                   <option value="lg" ${state.rawFont === "lg" ? "selected" : ""}>크게</option>
                 </select>`
          }

          <div class="toolbar-spacer"></div>
          <button type="button" class="action-btn" data-action="copy-log">복사</button>
          <button type="button" class="action-btn" data-action="download-log">다운로드</button>
        </div>
      </div>

      <div id="log-body-region">${bodyHtml}</div>
    `;

    bindInlineControls();
  }

  function renderStructuredBodyHtml(filtered, query) {
    if (filtered.length === 0) {
      return `
        <div class="empty-state">
          <h2>조건에 맞는 로그가 없습니다</h2>
          <p>필터 조건이나 검색어를 조정해 보세요.</p>
          <button type="button" class="action-btn" data-action="reset-filters">필터 초기화</button>
        </div>
      `;
    }

    const ordered = state.sortOrder === "desc" ? filtered.slice().reverse() : filtered.slice();
    const groups = new Map();
    ordered.forEach((entry) => {
      if (!groups.has(entry.date)) groups.set(entry.date, []);
      groups.get(entry.date).push(entry);
    });

    return Array.from(groups.entries())
      .map(([date, entries]) => {
        const errCount = entries.filter((e) => e.level === "ERROR").length;
        const warnCount = entries.filter((e) => e.level === "WARNING" || e.isHint).length;

        const itemsHtml = entries
          .map((entry, idx) => {
            const cls = [
              "log-entry",
              entry.level === "ERROR" ? "is-error" : "",
              entry.level === "WARNING" ? "is-warning" : "",
              entry.isHint ? "is-hint" : "",
            ]
              .filter(Boolean)
              .join(" ");

            const msgHtml = entry.payload
              ? renderPlanCardHtml(entry, query)
              : `<div class="entry-message">${formatInlineTokens(entry.message, query)}</div>`;

            let traceHtml = "";
            if (entry.continuation.length > 0) {
              const autoOpen = Boolean(
                query && entry.continuation.join("\n").toLowerCase().includes(query.toLowerCase())
              );
              const traceBody = highlightMatches(escapeHtml(entry.continuation.join("\n")), query);
              traceHtml = `
                <div class="trace-box ${autoOpen ? "open" : ""}">
                  <button type="button" class="trace-toggle" data-action="toggle-trace">
                    ${entry.continuation.length}줄 상세 로그 / Traceback ${autoOpen ? "접기" : "보기"}
                  </button>
                  <pre class="trace-pre">${traceBody}</pre>
                </div>
              `;
            }

            return `
              <li class="${cls}" data-line-no="${entry.lineNo}" data-end-line="${entry.endLineNo}">
                <span class="entry-index" title="원본 ${entry.lineNo}번째 줄">${idx + 1}.</span>
                <div class="entry-body">
                  <div class="entry-meta">
                    ${entry.time ? `<code class="inline-code-time">${escapeHtml(entry.time)}</code>` : ""}
                    ${levelPillHtml(entry.level)}
                    ${entry.isHint ? `<span class="ref-pill pill-hint">주의</span>` : ""}
                    <button type="button" class="ref-pill clickable" style="background:transparent;color:var(--text-subtle);border-color:transparent;padding:0 4px;" data-action="copy-line-link" data-line="${entry.lineNo}" title="줄 번호 링크 복사">L${entry.lineNo}</button>
                  </div>
                  ${msgHtml}
                  ${traceHtml}
                </div>
              </li>
            `;
          })
          .join("");

        return `
          <section class="section-block">
            <h2 class="section-heading">
              <span>${escapeHtml(date)}</span>
              <span class="ref-pill level-info">${entries.length}건</span>
              ${errCount > 0 ? `<span class="ref-pill level-error"><span class="ref-pill-dot"></span>ERROR ${errCount}</span>` : ""}
              ${warnCount > 0 ? `<span class="ref-pill level-warning"><span class="ref-pill-dot"></span>주의 ${warnCount}</span>` : ""}
            </h2>
            <ol class="entry-list">${itemsHtml}</ol>
          </section>
        `;
      })
      .join("");
  }

  function renderRawBodyHtml(parsed, query) {
    const qLower = query.toLowerCase();
    const lines = parsed.rawMeta.filter((ln) => {
      if (state.levelFilter !== "all" && state.levelFilter !== "HINT" && ln.level !== state.levelFilter) {
        return false;
      }
      if (state.levelFilter === "HINT" && !ALERT_HINT_RE.test(ln.text)) {
        return false;
      }
      if (qLower && !ln.text.toLowerCase().includes(qLower)) {
        return false;
      }
      return true;
    });

    if (lines.length === 0) {
      return `
        <div class="empty-state">
          <h2>조건에 맞는 줄이 없습니다</h2>
          <button type="button" class="action-btn" data-action="reset-filters">필터 초기화</button>
        </div>
      `;
    }

    const linesHtml = lines
      .map((ln) => {
        const cls = [
          "raw-line",
          ln.level === "ERROR" ? "level-error" : "",
          ln.level === "WARNING" ? "level-warning" : "",
          ln.isTrace ? "is-trace" : "",
        ]
          .filter(Boolean)
          .join(" ");
        const textHtml = highlightMatches(escapeHtml(ln.text), query);
        return `<div class="${cls}" data-line-no="${ln.lineNo}"><button type="button" class="raw-ln" data-action="copy-line-link" data-line="${ln.lineNo}" title="L${ln.lineNo} 링크 복사">${ln.lineNo}</button><span class="raw-text">${textHtml || " "}</span></div>`;
      })
      .join("");

    return `
      <div class="raw-toolbar-note">
        <span>표시 중: <strong>${formatNumber(lines.length)}줄</strong> / 전체 ${formatNumber(parsed.lineCount)}줄</span>
        <span>줄 번호를 클릭하면 해당 위치 링크가 복사됩니다.</span>
      </div>
      <div class="raw-container font-${state.rawFont} ${state.rawWrap ? "wrap-on" : ""}">
        ${linesHtml}
      </div>
    `;
  }

  function renderOverviewView() {
    els.mobileTitle.textContent = "전체 요약";
    if (state.files.length === 0) {
      renderEmptyView();
      return;
    }

    let totalEntries = 0;
    let totalErrors = 0;
    let totalWarnings = 0;
    let totalHints = 0;
    let totalBytes = 0;

    state.files.forEach((f) => {
      totalBytes += f.size || 0;
      totalErrors += f.errorCount || 0;
      totalWarnings += f.warningCount || 0;
      totalHints += f.issueHintCount || 0;
      const p = state.fileCache.get(f.id);
      totalEntries += p ? p.entries.length : f.lineCount || 0;
    });

    // Collect recent notable issues from cached files
    const recentIssues = [];
    state.files.forEach((f) => {
      const p = state.fileCache.get(f.id);
      if (!p) return;
      p.entries.forEach((e) => {
        if (e.level === "ERROR" || e.level === "WARNING" || e.isHint) {
          recentIssues.push({ file: f, entry: e });
        }
      });
    });
    recentIssues.sort((a, b) =>
      `${b.entry.date} ${b.entry.time}`.localeCompare(`${a.entry.date} ${a.entry.time}`)
    );

    const issuesSectionHtml =
      recentIssues.length > 0
        ? `
          <section class="section-block">
            <h2 class="section-heading">최근 오류 및 주의 항목 <span class="ref-pill level-error">${recentIssues.length}건</span></h2>
            <p class="section-subtitle">항목을 클릭하면 해당 로그 파일의 정확한 위치로 바로 이동합니다.</p>
            <ol class="issue-list">
              ${recentIssues
                .slice(0, 12)
                .map(({ file, entry }) => {
                  const badge = entry.isHint
                    ? '<span class="ref-pill pill-hint">주의</span>'
                    : levelPillHtml(entry.level);
                  const snippet = entry.message.length > 110 ? entry.message.slice(0, 110) + "…" : entry.message;
                  return `
                    <li>
                      ${badge}
                      <code class="inline-code">${escapeHtml(entry.date)} ${escapeHtml(entry.time.slice(0, 8))}</code>
                      <button type="button" class="issue-link" data-action="jump-file" data-file-id="${escapeHtml(file.id)}" data-line="${entry.lineNo}">
                        ${escapeHtml(file.name)} (L${entry.lineNo})
                      </button>
                      — ${escapeHtml(snippet)}
                    </li>
                  `;
                })
                .join("")}
            </ol>
          </section>
        `
        : state.preloadDone
        ? `<section class="section-block"><h2 class="section-heading">최근 오류 및 주의 항목</h2><p class="section-subtitle">감지된 오류나 경고가 없습니다.</p></section>`
        : `<section class="section-block"><h2 class="section-heading">최근 오류 및 주의 항목</h2><p class="section-subtitle">파일 내용을 분석 중입니다...</p></section>`;

    // Group files
    const grouped = new Map();
    state.files.forEach((f) => {
      if (!grouped.has(f.group)) grouped.set(f.group, []);
      grouped.get(f.group).push(f);
    });

    const groupsHtml = Array.from(grouped.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(
        ([grp, list]) => `
          <section class="section-block">
            <h2 class="section-heading">${escapeHtml(grp)} <span class="ref-pill level-info">${list.length}개 파일</span></h2>
            <ul class="overview-file-list">
              ${list
                .sort((a, b) => a.name.localeCompare(b.name))
                .map(
                  (f) => `
                  <li>
                    <button type="button" class="overview-file-row" data-action="jump-file" data-file-id="${escapeHtml(f.id)}">
                      <span class="overview-file-title">${escapeHtml(f.name)}</span>
                      <code class="inline-code">${formatBytes(f.size)} · ${formatNumber(f.lineCount)}줄</code>
                      ${f.errorCount > 0 ? levelPillHtml("ERROR", { label: `ERROR ${f.errorCount}` }) : ""}
                      ${f.warningCount > 0 ? levelPillHtml("WARNING", { label: `WARNING ${f.warningCount}` }) : ""}
                      ${f.issueHintCount > 0 ? `<span class="ref-pill pill-hint">주의 ${f.issueHintCount}</span>` : ""}
                      <span class="overview-file-preview">${escapeHtml(f.latestPreview || "로그 내용 없음")}</span>
                    </button>
                  </li>
                `
                )
                .join("")}
            </ul>
          </section>
        `
      )
      .join("");

    els.contentContainer.innerHTML = `
      <div class="bubble-row">
        <div class="query-bubble">
          <span>${escapeHtml(state.rootName || "폴더")} 내 로그 파일 전체 요약</span>
        </div>
      </div>

      <section class="lead-block">
        <p>
          현재 폴더에는 총 <strong>${state.files.length}개</strong>의 로그 파일
          (<span class="hl-phrase">${formatBytes(totalBytes)} · 약 ${formatNumber(totalEntries)}건</span>)이 준비되어 있습니다.
          왼쪽 사이드바에서 파일을 선택하거나, 컴퓨터의 다른 폴더를 끌어다 놓아 바로 탐색할 수 있습니다.
        </p>
        <div class="overview-stats">
          ${totalErrors > 0 ? levelPillHtml("ERROR", { label: `ERROR ${totalErrors}` }) : ""}
          ${totalWarnings > 0 ? levelPillHtml("WARNING", { label: `WARNING ${totalWarnings}` }) : ""}
          ${totalHints > 0 ? `<span class="ref-pill pill-hint">주의 힌트 ${totalHints}</span>` : ""}
          <span class="ref-pill pill-blue">${grouped.size}개 그룹</span>
        </div>
      </section>

      ${issuesSectionHtml}
      ${groupsHtml}

      <div class="drop-hint-card">
        <span>다른 폴더의 <code class="inline-code">.log</code> 파일도 브라우저에서 바로 열어볼 수 있습니다. (서버로 전송되지 않습니다)</span>
        <button type="button" class="action-btn" data-action="open-folder">로컬 폴더 열기</button>
      </div>
    `;
  }

  function renderSearchView() {
    els.mobileTitle.textContent = "전체 로그 검색";
    const q = state.globalQuery.trim();
    const qLower = q.toLowerCase();

    let resultsHtml = "";
    if (!q && state.globalLevel === "all") {
      resultsHtml = `
        <div class="empty-state">
          <h2>모든 로그 파일에서 한 번에 검색하세요</h2>
          <p>종목코드, 주문번호, HTTP 상태코드, 오류 메시지 등을 입력하면 즉시 찾습니다.</p>
          <div class="empty-actions">
            ${["HTTP 429", "HTTP 500", "UnicodeDecodeError", "0100K0", "WARNING"]
              .map(
                (kw) =>
                  `<button type="button" class="filter-pill" data-action="global-chip" data-kw="${escapeHtml(kw)}">${escapeHtml(kw)}</button>`
              )
              .join("")}
          </div>
        </div>
      `;
    } else if (!state.preloadDone) {
      resultsHtml = `<div class="loading-state"><div class="spinner"></div><p>전체 로그 파일을 색인하는 중입니다...</p></div>`;
    } else {
      const groupedHits = [];
      let totalHits = 0;

      state.files.forEach((f) => {
        const parsed = state.fileCache.get(f.id);
        if (!parsed) return;
        const hits = parsed.entries.filter((e) => {
          if (state.globalLevel !== "all") {
            if (state.globalLevel === "HINT") {
              if (!e.isHint) return false;
            } else if (e.level !== state.globalLevel) {
              return false;
            }
          }
          if (qLower) {
            const hay = `${e.date} ${e.time} ${e.level} ${e.message} ${e.continuation.join(" ")}`.toLowerCase();
            return hay.includes(qLower);
          }
          return true;
        });

        if (hits.length > 0) {
          totalHits += hits.length;
          groupedHits.push({ file: f, hits: hits.slice().reverse() });
        }
      });

      if (totalHits === 0) {
        resultsHtml = `<div class="empty-state"><h2>검색 결과가 없습니다</h2><p><code class="inline-code">${escapeHtml(q)}</code>와 일치하는 항목을 찾지 못했습니다.</p></div>`;
      } else {
        resultsHtml = `
          <p style="font-size:14px;color:var(--text-muted);margin:0 0 12px;">
            총 <strong>${groupedHits.length}개 파일</strong>에서 <strong>${formatNumber(totalHits)}건</strong>을 찾았습니다.
          </p>
          ${groupedHits
            .map(
              ({ file, hits }) => `
              <div class="search-result-group">
                <h3 class="section-heading" style="font-size:16px;margin-bottom:8px;">
                  <span>${escapeHtml(file.name)}</span>
                  <span class="ref-pill level-info">${hits.length}건</span>
                </h3>
                ${hits
                  .slice(0, 30)
                  .map((e) => {
                    const msgPreview = e.message.length > 180 ? e.message.slice(0, 180) + "…" : e.message;
                    return `
                      <button type="button" class="search-result-hit" data-action="jump-file" data-file-id="${escapeHtml(file.id)}" data-line="${e.lineNo}" data-query="${escapeHtml(q)}">
                        ${levelPillHtml(e.level)}
                        <div class="search-hit-body">
                          <div style="margin-bottom:2px;">
                            <code class="inline-code-time">${escapeHtml(e.date)} ${escapeHtml(e.time)}</code>
                            <code class="inline-code">L${e.lineNo}</code>
                            ${e.isHint ? '<span class="ref-pill pill-hint">주의</span>' : ""}
                          </div>
                          <div>${highlightMatches(escapeHtml(msgPreview), q)}</div>
                        </div>
                      </button>
                    `;
                  })
                  .join("")}
                ${hits.length > 30 ? `<p style="font-size:12.5px;color:var(--text-muted);margin:6px 0 0;">이 파일의 나머지 ${hits.length - 30}건은 파일을 열어 확인하세요.</p>` : ""}
              </div>
            `
            )
            .join("")}
        `;
      }
    }

    els.contentContainer.innerHTML = `
      <div class="bubble-row">
        <div class="query-bubble">
          <span>${q ? escapeHtml(q) : "전체 로그 검색"}</span>
        </div>
      </div>

      <div class="global-search-box">
        <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="#5f6368" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="11" cy="11" r="7" />
          <line x1="20" y1="20" x2="16.2" y2="16.2" />
        </svg>
        <input id="global-search-input" type="search" value="${escapeHtml(state.globalQuery)}" placeholder="모든 .log 파일에서 키워드 검색..." aria-label="전체 로그 검색" />
        ${q ? `<button type="button" class="search-clear-btn" data-action="clear-global-search" aria-label="검색어 지우기">×</button>` : ""}
      </div>

      <div class="filter-pills" style="margin-bottom:20px;">
        ${[
          ["all", "전체"],
          ["ERROR", "ERROR"],
          ["WARNING", "WARNING"],
          ["HINT", "주의 힌트"],
          ["INFO", "INFO"],
        ]
          .map(
            ([lvl, label]) =>
              `<button type="button" class="filter-pill ${state.globalLevel === lvl ? "active" : ""} ${lvl === "ERROR" ? "filter-error" : lvl === "WARNING" || lvl === "HINT" ? "filter-warning" : ""}" data-action="global-level" data-level="${lvl}">${label}</button>`
          )
          .join("")}
      </div>

      <div id="global-search-results">${resultsHtml}</div>
    `;

    const input = document.getElementById("global-search-input");
    if (input) {
      input.addEventListener("input", (e) => {
        state.globalQuery = e.target.value;
        const pos = e.target.selectionStart;
        renderSearchView();
        const nextInput = document.getElementById("global-search-input");
        if (nextInput) {
          nextInput.focus();
          try {
            nextInput.setSelectionRange(pos, pos);
          } catch {}
        }
      });
    }
  }

  function renderEmptyView() {
    els.contentContainer.innerHTML = `
      <div class="empty-state" style="padding-top:88px;">
        <h2>표시할 로그 파일이 없습니다</h2>
        <p>
          배포 환경에서는 <code class="inline-code">python scripts/build_manifest.py</code>로 목록을 생성하거나,<br />
          아래 버튼으로 컴퓨터의 로그 폴더를 바로 열어볼 수 있습니다.
        </p>
        <div class="empty-actions">
          <button type="button" class="action-btn action-btn-primary" data-action="open-folder">로컬 폴더 열기</button>
          <button type="button" class="action-btn" data-action="add-files">로그 파일 추가</button>
        </div>
      </div>
    `;
  }

  function renderContent() {
    if (state.mode === "overview") {
      renderOverviewView();
    } else if (state.mode === "search") {
      renderSearchView();
    } else {
      renderFileView();
    }
  }

  /* ---------------- Event Wiring ---------------- */

  function bindInlineControls() {
    const inlineSearch = document.getElementById("inline-search-input");
    if (inlineSearch) {
      inlineSearch.addEventListener("input", (e) => {
        state.query = e.target.value;
        const parsed = state.fileCache.get(state.activeFileId);
        if (!parsed) return;
        const region = document.getElementById("log-body-region");
        if (region) {
          region.innerHTML =
            state.viewMode === "raw"
              ? renderRawBodyHtml(parsed, state.query.trim())
              : renderStructuredBodyHtml(getFilteredEntries(parsed), state.query.trim());
        }
        const clearBtn = els.contentContainer.querySelector('[data-action="clear-inline-search"]');
        if (state.query && !clearBtn) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "search-clear-btn";
          btn.dataset.action = "clear-inline-search";
          btn.setAttribute("aria-label", "검색어 지우기");
          btn.textContent = "×";
          inlineSearch.parentElement.appendChild(btn);
        } else if (!state.query && clearBtn) {
          clearBtn.remove();
        }
      });
    }

    const dateSelect = document.getElementById("date-filter-select");
    if (dateSelect) {
      dateSelect.addEventListener("change", (e) => {
        state.dateFilter = e.target.value;
        renderFileView();
      });
    }

    const fontSelect = document.getElementById("raw-font-select");
    if (fontSelect) {
      fontSelect.addEventListener("change", (e) => {
        state.rawFont = e.target.value;
        renderFileView();
      });
    }
  }

  function closeMobileSidebar() {
    els.app.classList.remove("mobile-sidebar-open");
  }

  function bindGlobalEvents() {
    // Sidebar controls
    els.sidebarToggle.addEventListener("click", () => {
      if (window.innerWidth <= 860) {
        closeMobileSidebar();
      } else {
        els.app.classList.toggle("sidebar-collapsed");
      }
    });
    els.sidebarReopenBtn.addEventListener("click", () => {
      els.app.classList.remove("sidebar-collapsed");
    });
    els.mobileMenuBtn.addEventListener("click", () => {
      els.app.classList.add("mobile-sidebar-open");
    });
    els.sidebarBackdrop.addEventListener("click", closeMobileSidebar);

    els.brandBtn.addEventListener("click", () => {
      state.mode = "overview";
      setHash({});
      closeMobileSidebar();
      renderSidebar();
      renderContent();
    });
    els.navOverview.addEventListener("click", () => {
      state.mode = "overview";
      setHash({});
      closeMobileSidebar();
      renderSidebar();
      renderContent();
    });
    els.navSearch.addEventListener("click", () => {
      state.mode = "search";
      closeMobileSidebar();
      renderSidebar();
      renderContent();
      preloadAllFiles();
      setTimeout(() => document.getElementById("global-search-input")?.focus(), 40);
    });
    els.mobileSearchBtn.addEventListener("click", () => {
      els.navSearch.click();
    });

    els.openFolderBtn.addEventListener("click", pickLocalFolder);
    els.addFilesBtn.addEventListener("click", () => {
      els.filesInput.value = "";
      els.filesInput.click();
    });
    els.folderInput.addEventListener("change", (e) => {
      if (e.target.files?.length) {
        const first = e.target.files[0];
        const folderName = first.webkitRelativePath ? first.webkitRelativePath.split("/")[0] : "로컬 폴더";
        ingestLocalFiles(e.target.files, true, folderName);
      }
    });
    els.filesInput.addEventListener("change", (e) => {
      if (e.target.files?.length) {
        ingestLocalFiles(e.target.files, false);
      }
    });

    els.fileSort.addEventListener("change", (e) => {
      state.fileSort = e.target.value;
      renderSidebar();
    });

    els.refreshBtn.addEventListener("click", () => {
      if (state.sourceType === "local") {
        showToast("로컬 폴더는 '로컬 폴더 열기'로 다시 불러올 수 있습니다.");
        return;
      }
      loadInitialManifest();
      showToast("로그 목록을 새로고침했습니다.");
    });

    // Group & File delegation in sidebar
    els.groupList.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-group]");
      if (!btn) return;
      state.groupFilter = btn.dataset.group;
      renderSidebar();
    });

    els.fileList.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-file-id]");
      if (!btn) return;
      openFile(btn.dataset.fileId);
    });

    // Main content delegation
    els.contentContainer.addEventListener("click", (e) => {
      const actionEl = e.target.closest("[data-action]");
      if (!actionEl) return;
      const action = actionEl.dataset.action;

      if (action === "level-filter") {
        state.levelFilter = actionEl.dataset.level;
        renderFileView();
      } else if (action === "view-mode") {
        state.viewMode = actionEl.dataset.mode;
        renderFileView();
      } else if (action === "toggle-sort") {
        state.sortOrder = state.sortOrder === "desc" ? "asc" : "desc";
        renderFileView();
      } else if (action === "toggle-wrap") {
        state.rawWrap = !state.rawWrap;
        renderFileView();
      } else if (action === "clear-inline-search") {
        state.query = "";
        renderFileView();
        document.getElementById("inline-search-input")?.focus();
      } else if (action === "reset-filters") {
        state.levelFilter = "all";
        state.dateFilter = "all";
        state.query = "";
        renderFileView();
      } else if (action === "quick-tag") {
        state.query = actionEl.dataset.tag || "";
        state.levelFilter = "all";
        renderFileView();
      } else if (action === "copy-log") {
        const parsed = state.fileCache.get(state.activeFileId);
        if (!parsed) return;
        const filtered = getFilteredEntries(parsed);
        const text =
          state.viewMode === "raw" && state.levelFilter === "all" && !state.query
            ? parsed.rawText
            : filtered.map((en) => [en.raw, ...en.continuation].join("\n")).join("\n");
        copyText(text, `${filtered.length}건의 로그를 복사했습니다.`);
      } else if (action === "download-log") {
        const desc = state.files.find((f) => f.id === state.activeFileId);
        const parsed = state.fileCache.get(state.activeFileId);
        if (desc && parsed) downloadFile(desc.name, parsed.rawText);
      } else if (action === "copy-line-link") {
        const line = actionEl.dataset.line;
        setHash({ file: state.activeFileId, line });
        copyText(window.location.href, `L${line} 링크를 복사했습니다.`);
      } else if (action === "toggle-payload") {
        actionEl.closest(".payload-box")?.classList.toggle("open");
      } else if (action === "payload-view") {
        const box = actionEl.closest(".payload-box");
        if (!box) return;
        const mode = actionEl.dataset.mode;
        box.classList.add("open");
        box.dataset.view = mode;
        box.querySelectorAll('[data-action="payload-view"]').forEach((b) =>
          b.classList.toggle("active", b.dataset.mode === mode)
        );
        const tbl = box.querySelector(".payload-table-wrap");
        const pre = box.querySelector(".json-pre");
        if (tbl) tbl.style.display = mode === "table" ? "" : "none";
        if (pre) pre.style.display = mode === "json" ? "" : "none";
      } else if (action === "toggle-trace") {
        const box = actionEl.closest(".trace-box");
        if (!box) return;
        const open = box.classList.toggle("open");
        const count = box.querySelector(".trace-pre")?.textContent.split("\n").length || 0;
        actionEl.textContent = `${count}줄 상세 로그 / Traceback ${open ? "접기" : "보기"}`;
      } else if (action === "jump-file") {
        openFile(actionEl.dataset.fileId, {
          scrollToLine: actionEl.dataset.line ? Number(actionEl.dataset.line) : null,
          query: actionEl.dataset.query || "",
        });
      } else if (action === "open-folder") {
        pickLocalFolder();
      } else if (action === "add-files") {
        els.filesInput.value = "";
        els.filesInput.click();
      } else if (action === "global-level") {
        state.globalLevel = actionEl.dataset.level;
        renderSearchView();
      } else if (action === "global-chip") {
        state.globalQuery = actionEl.dataset.kw || "";
        renderSearchView();
      } else if (action === "clear-global-search") {
        state.globalQuery = "";
        renderSearchView();
        document.getElementById("global-search-input")?.focus();
      }
    });

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        els.navSearch.click();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        els.sidebarToggle.click();
      } else if (e.key === "Escape") {
        closeMobileSidebar();
      }
    });

    // Drag & Drop anywhere on window
    let dragCounter = 0;
    window.addEventListener("dragenter", (e) => {
      if (!e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
      dragCounter += 1;
      els.dropOverlay.classList.add("active");
    });
    window.addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
    });
    window.addEventListener("dragleave", () => {
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) els.dropOverlay.classList.remove("active");
    });
    window.addEventListener("drop", async (e) => {
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      dragCounter = 0;
      els.dropOverlay.classList.remove("active");
      await ingestLocalFiles(e.dataTransfer.files, false);
    });
  }

  /* ---------------- Boot ---------------- */

  document.addEventListener("DOMContentLoaded", () => {
    cacheDom();
    bindGlobalEvents();
    loadInitialManifest();
  });
})();
