// ==UserScript==
// @name         7TV Emotes for Twitch (Safari)
// @namespace    https://7tv.app
// @version      6.3.0
// @description  7TV emotes for Twitch – background preload, instant picker, chat injection, hover tooltips
// @author       Custom
// @match        https://www.twitch.tv/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // ─── CDN ──────────────────────────────────────────────────────────────────
  const cdn       = (id, size = '2x') => `https://cdn.7tv.app/emote/${id}/${size}.webp`;
  // The 7TV CDN exposes a static (first-frame) variant for animated emotes via
  // the `{size}_static.webp` filename (documented in the API's host.files array
  // as the `static_name` field, e.g. "1x_static.webp"). Static emotes have no
  // such variant — their .webp is already a still image.
  const cdnStatic = (id, animated, size = '2x') =>
    animated ? `https://cdn.7tv.app/emote/${id}/${size}_static.webp` : cdn(id, size);

  // ─── State ────────────────────────────────────────────────────────────────
  let emoteMap       = new Map();  // name → { id, animated, category }
  let allEmotes      = [];
  let filteredEmotes = [];
  let currentChannel = null;
  let chatObserver   = null;
  let pickerOpen     = false;
  let activeTab      = 'All';
  let uiReady        = false;
  let loadingPhase   = 'idle';     // 'idle' | 'loading' | 'done'

  // ─── Image preload cache ──────────────────────────────────────────────────
  // Keep Image objects alive in a Map (url → img) so GC can't evict them
  // while inflight. Settled images stay in the map as a loaded-flag.
  const preloadCache = new Map();   // url → Image
  let preloadQueue   = [];
  let preloadRunning = false;

  // Conservative batch size: stay within Safari's ~6 per-host HTTP/2 limit.
  // For animated emotes we preload the static .png (first frame) — that's
  // what the grid shows at rest. The animated .webp is fetched on hover.
  // Each batch waits for all requests to settle before the next fires.
  const PRELOAD_BATCH = 5;    // concurrent requests per tick
  const PRELOAD_DELAY = 300;  // ms pause between batches

  function preloadEmotes(emotes) {
    const channel = emotes.filter(e => e.category === 'Channel');
    const global  = emotes.filter(e => e.category !== 'Channel');
    // Only queue URLs not already cached/inflight
    const toQueue = [...channel, ...global].filter(e => {
      const url = cdnStatic(e.id, e.animated);
      return !preloadCache.has(url);
    });
    preloadQueue = toQueue;
    if (!preloadRunning) drainPreloadQueue();
  }

  function drainPreloadQueue() {
    if (!preloadQueue.length) { preloadRunning = false; return; }
    preloadRunning = true;

    const batch   = preloadQueue.splice(0, PRELOAD_BATCH);
    let settled   = 0;
    const total   = batch.length;

    function onSettle() {
      settled++;
      if (settled === total) setTimeout(drainPreloadQueue, PRELOAD_DELAY);
    }

    for (const e of batch) {
      // Grid shows static frame at rest; preload that URL
      const url = cdnStatic(e.id, e.animated);
      if (preloadCache.has(url)) { onSettle(); continue; }
      const img  = new Image();
      preloadCache.set(url, img);
      img.onload  = onSettle;
      img.onerror = () => { preloadCache.delete(url); onSettle(); };
      img.src     = url;
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────
  function getChannel() {
    const parts   = location.pathname.split('/').filter(Boolean);
    const ignored = new Set(['directory','following','subscriptions','inventory',
                             'payments','settings','downloads','jobs','p','u','search']);
    return (parts.length && !ignored.has(parts[0])) ? parts[0].toLowerCase() : null;
  }

  // ─── 7TV REST API ─────────────────────────────────────────────────────────
  async function getTwitchID(channel) {
    const res = await fetch('https://gql.twitch.tv/gql', {
      method : 'POST',
      headers: {
        'Client-Id'   : 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify([{
        operationName: 'ChannelRoot_AboutPanel',
        variables    : { channelLogin: channel, skipSchedule: true },
        extensions   : { persistedQuery: { version: 1,
          sha256Hash: '6089531acef6c09ece01b440c41978f4c8dc60cb4fa0124c9a9d3f896709b6c6' }}
      }])
    });
    const json = await res.json();
    const id   = json[0]?.data?.user?.id;
    if (!id) throw new Error('No Twitch user id for ' + channel);
    return id;
  }

  function ingestEmotes(emotes, category) {
    for (const e of emotes) {
      const name = e.name;
      const id   = e.data?.id;
      if (!name || !id) continue;
      emoteMap.set(name, { id, animated: !!e.data?.animated, category });
    }
  }

  // ── Two-phase fetch: channel first (priority), then global ─────────────────
  // Why channel first? It's a much smaller set and more likely to be searched.
  // Global is ~600+ emotes and can preload lazily behind channel.
  async function loadEmotes(channel) {
    emoteMap      = new Map();
    allEmotes     = [];
    loadingPhase  = 'loading';
    preloadCache.clear();
    preloadQueue  = [];
    preloadRunning = false;
    updateLoadingIndicator();

    // Phase 1 — channel emotes
    if (channel) {
      try {
        const tid = await getTwitchID(channel);
        const r   = await fetch(`https://7tv.io/v3/users/twitch/${tid}`);
        if (r.ok) ingestEmotes((await r.json()).emote_set?.emotes || [], 'Channel');
      } catch (e) { console.warn('[7TV] channel fetch failed', e); }
    }

    rebuildAndRender();

    // Phase 2 — global emotes
    try {
      const r = await fetch('https://7tv.io/v3/emote-sets/global');
      if (r.ok) ingestEmotes((await r.json()).emotes || [], 'Global');
    } catch (e) { console.warn('[7TV] global fetch failed', e); }

    loadingPhase = 'done';
    rebuildAndRender();
    // Preload static frames for all emotes after both phases complete
    preloadEmotes(allEmotes);
    updateLoadingIndicator();
    console.log(`[7TV] ${allEmotes.length} emotes ready for #${channel}`);
  }

  function rebuildAndRender() {
    allEmotes = [...emoteMap.entries()]
      .map(([name, d]) => ({ name, ...d }))
      .sort((a, b) => a.category === b.category
        ? a.name.localeCompare(b.name)
        : a.category === 'Channel' ? -1 : 1);
    applyFilter();
  }

  // ─── Loading indicator in picker header ───────────────────────────────────
  function updateLoadingIndicator() {
    const el = document.getElementById('stv-loading');
    if (!el) return;
    if (loadingPhase === 'loading') {
      el.style.display = 'flex';
    } else {
      el.style.display = 'none';
    }
  }

  // ─── Chat injection ───────────────────────────────────────────────────────
  function processMessage(node) {
    if (node.dataset.stv) return;
    node.dataset.stv = '1';
    node.querySelectorAll('.text-fragment').forEach(frag => {
      [...frag.childNodes].forEach(cn => {
        if (cn.nodeType !== 3 || !cn.textContent.trim()) return;
        const words = cn.textContent.split(/(\s+)/);
        if (!words.some(w => emoteMap.has(w))) return;
        const df = document.createDocumentFragment();
        for (const w of words) {
          const e = emoteMap.get(w);
          if (e) {
            const wrap = document.createElement('span');
            wrap.className    = 'stv-chat-emote';
            wrap.dataset.name = w;
            wrap.dataset.cat  = e.category;
            wrap.dataset.id   = e.id;
            const img         = document.createElement('img');
            img.src           = cdn(e.id);  // already cached → instant
            img.alt           = w;
            img.style.cssText = 'display:inline-block;vertical-align:middle;height:28px;width:auto;margin:0 1px';
            wrap.appendChild(img);
            df.appendChild(wrap);
          } else {
            df.appendChild(document.createTextNode(w));
          }
        }
        cn.parentNode.replaceChild(df, cn);
      });
    });
  }

  function startChatObserver() {
    chatObserver?.disconnect();
    chatObserver = null;
    const root = document.querySelector('[data-a-target="chat-scroller"]')
               || document.querySelector('.chat-scrollable-area__message-container');
    if (!root) { setTimeout(startChatObserver, 1500); return; }
    lastChatRoot = root;
    root.querySelectorAll('[data-a-target="chat-line-message"]').forEach(processMessage);
    chatObserver = new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches?.('[data-a-target="chat-line-message"]')) processMessage(n);
        else n.querySelectorAll?.('[data-a-target="chat-line-message"]').forEach(processMessage);
      }
    });
    chatObserver.observe(root, { childList: true, subtree: true });
  }

  // ─── Insert emote into Twitch's React textarea ────────────────────────────
  function insertEmote(name) {
    const ta = document.querySelector('textarea[data-a-target="chat-input"]')
             || document.querySelector('div[data-a-target="chat-input"][contenteditable]');
    if (!ta) { console.warn('[7TV] chat input not found'); return; }

    if (ta.tagName === 'TEXTAREA') {
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      const s      = ta.selectionStart ?? ta.value.length;
      const e      = ta.selectionEnd   ?? ta.value.length;
      const before = ta.value.slice(0, s);
      const after  = ta.value.slice(e);
      const space  = (before.length && !before.endsWith(' ')) ? ' ' : '';
      const next   = before + space + name + ' ' + after;
      if (nativeSetter) nativeSetter.call(ta, next); else ta.value = next;
      ta.dispatchEvent(new InputEvent('input',  { bubbles: true, inputType: 'insertText', data: name }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      const cur = before.length + space.length + name.length + 1;
      requestAnimationFrame(() => { ta.focus(); ta.setSelectionRange(cur, cur); });
    } else {
      ta.focus();
      const space = ta.textContent.length && !ta.textContent.endsWith(' ') ? ' ' : '';
      document.execCommand('insertText', false, space + name + ' ');
    }
  }

  // ─── Virtual scroll ───────────────────────────────────────────────────────
  const COLS     = 7;
  const ROW_H    = 44;
  const CAT_H    = 26;
  const VIS_H    = 320;
  const OVERSCAN = ROW_H * 4;

  let rows          = [];
  let totalH        = 0;
  let scrollEl      = null;
  let innerEl       = null;
  let visibleEl     = null;
  let searchEl      = null;
  let panelEl       = null;
  let chatTipEl     = null;
  let pickerTipEl   = null;
  let renderedNodes = new Map();  // key → dom node

  function buildRows() {
    rows   = [];
    totalH = 0;
    const q = (searchEl?.value || '').trim();

    if (activeTab === 'All' && !q) {
      let lastCat = null;
      let buf     = [];
      const flush = () => {
        if (!buf.length) return;
        rows.push({ type: 'row', emotes: buf.slice(), top: totalH });
        totalH += ROW_H;
        buf.length = 0;
      };
      for (const e of filteredEmotes) {
        if (e.category !== lastCat) {
          flush();
          rows.push({ type: 'cat', label: e.category, top: totalH });
          totalH  += CAT_H;
          lastCat  = e.category;
        }
        buf.push(e);
        if (buf.length === COLS) flush();
      }
      flush();
    } else {
      let buf = [];
      for (const e of filteredEmotes) {
        buf.push(e);
        if (buf.length === COLS) {
          rows.push({ type: 'row', emotes: buf.slice(), top: totalH });
          totalH += ROW_H;
          buf.length = 0;
        }
      }
      if (buf.length) {
        rows.push({ type: 'row', emotes: buf.slice(), top: totalH });
        totalH += ROW_H;
      }
    }
  }

  function renderVisible() {
    if (!scrollEl || !innerEl || !visibleEl) return;
    innerEl.style.height = totalH + 'px';

    const top      = scrollEl.scrollTop;
    const winStart = top - OVERSCAN;
    const winEnd   = top + VIS_H + OVERSCAN;

    // Which rows are in the overscan window?
    const want = new Map();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const h   = row.type === 'cat' ? CAT_H : ROW_H;
      if (row.top + h > winStart && row.top < winEnd) {
        want.set(row.type === 'cat' ? `c:${row.label}` : `r:${i}`, row);
      }
    }

    // Remove nodes outside window
    for (const [key, node] of renderedNodes) {
      if (!want.has(key)) { node.remove(); renderedNodes.delete(key); }
    }

    // Add / update nodes inside window
    for (const [key, row] of want) {
      let node = renderedNodes.get(key);

      if (row.type === 'cat') {
        if (!node) {
          node = document.createElement('div');
          node.className = 'stv-cat';
          visibleEl.appendChild(node);
          renderedNodes.set(key, node);
        }
        node.style.top    = row.top + 'px';
        node.style.height = CAT_H   + 'px';
        if (node.textContent !== row.label) node.textContent = row.label;

      } else {
        if (!node) {
          node = document.createElement('div');
          node.className = 'stv-row';
          visibleEl.appendChild(node);
          renderedNodes.set(key, node);
        }
        node.style.top    = row.top + 'px';
        node.style.height = ROW_H   + 'px';

        // Sync cell count
        while (node.childElementCount < row.emotes.length) {
          const cell = document.createElement('div');
          cell.className = 'stv-cell';
          const img = document.createElement('img');
          img.alt   = '';
          cell.appendChild(img);
          node.appendChild(cell);
        }
        while (node.childElementCount > row.emotes.length) {
          node.removeChild(node.lastChild);
        }

        // Patch only changed cells
        for (let c = 0; c < row.emotes.length; c++) {
          const e    = row.emotes[c];
          const cell = node.children[c];
          if (cell.dataset.id !== e.id) {
            cell.dataset.name     = e.name;
            cell.dataset.id       = e.id;
            cell.dataset.cat      = e.category;
            cell.dataset.animated = e.animated ? '1' : '';
            const img = cell.firstElementChild;
            img.alt   = e.name;
            // Show static frame by default — animated WebP only plays on hover
            img.src   = cdnStatic(e.id, e.animated);
          }
        }
      }
    }

    const emptyEl = document.getElementById('stv-empty');
    if (emptyEl) emptyEl.style.display = filteredEmotes.length ? 'none' : 'block';
  }

  function applyFilter() {
    if (!uiReady) return;
    const q = (searchEl?.value || '').trim().toLowerCase();
    filteredEmotes = allEmotes.filter(e =>
      (activeTab === 'All' || e.category === activeTab) &&
      (!q || e.name.toLowerCase().includes(q))
    );
    buildRows();
    renderedNodes.clear();
    if (visibleEl) visibleEl.innerHTML = '';
    if (scrollEl)  scrollEl.scrollTop  = 0;
    renderVisible();
  }

  // ─── Tooltip helpers ──────────────────────────────────────────────────────
  function showTooltip(tipEl, anchor, name, id, cat) {
    if (!tipEl || !id) return;
    ensureOverlayParent(tipEl);
    tipEl.querySelector('img').src               = cdn(id, '3x');
    tipEl.querySelector('.tip-name').textContent = name;
    tipEl.querySelector('.tip-cat').textContent  = cat;
    tipEl.style.display = 'flex';
    requestAnimationFrame(() => {
      const r  = anchor.getBoundingClientRect();
      const tw = tipEl.offsetWidth  || 120;
      const th = tipEl.offsetHeight || 100;
      let x = r.left + r.width  / 2 - tw / 2;
      let y = r.top  - th - 8;
      if (y < 4) y = r.bottom + 8;
      if (x < 4) x = 4;
      if (x + tw > window.innerWidth - 4) x = window.innerWidth - tw - 4;
      tipEl.style.left = x + 'px';
      tipEl.style.top  = y + 'px';
    });
  }

  function hideTooltip(tipEl) { if (tipEl) tipEl.style.display = 'none'; }

  // ─── Overlay root ─────────────────────────────────────────────────────────
  // In theatre/fullscreen mode, `position:fixed` anchors to the fullscreen
  // element, not the viewport, so tooltips and the panel must be children of
  // whichever element currently owns the fullscreen context.
  function overlayRoot() {
    return document.fullscreenElement || document.webkitFullscreenElement || document.body;
  }

  function ensureOverlayParent(el) {
    const root = overlayRoot();
    if (el.parentElement !== root) root.appendChild(el);
  }

  // ─── Build UI ─────────────────────────────────────────────────────────────
  function buildUI() {
    if (document.getElementById('stv-panel')) return;

    const style = document.createElement('style');
    style.textContent = `
      #stv-btn {
        display:inline-flex;align-items:center;justify-content:center;
        width:30px;height:30px;border-radius:6px;border:none;
        background:transparent;cursor:pointer;color:#adadb8;
        flex-shrink:0;transition:color .15s,background .15s;
        margin-left:4px;padding:0;
      }
      #stv-btn:hover,#stv-btn.on { color:#bf94ff;background:rgba(191,148,255,.1); }

      #stv-panel {
        position:fixed;width:340px;background:#18181b;
        border:1px solid #3a3a3d;border-radius:10px;
        box-shadow:0 8px 32px rgba(0,0,0,.65);
        display:flex;flex-direction:column;z-index:9999;overflow:hidden;
        font-family:Inter,Roobert,sans-serif;font-size:13px;
        opacity:0;transform:translateY(8px);pointer-events:none;
        transition:opacity .14s,transform .14s;
      }
      #stv-panel.open { opacity:1;transform:translateY(0);pointer-events:all; }

      #stv-head { padding:10px 10px 0; display:flex;flex-direction:column;gap:0; }
      #stv-search {
        width:100%;box-sizing:border-box;padding:7px 10px;
        background:#0e0e10;border:1px solid #3a3a3d;border-radius:6px;
        color:#efeff1;font-size:13px;outline:none;margin-bottom:8px;
      }
      #stv-search::placeholder { color:#5a5a72; }
      #stv-search:focus { border-color:#bf94ff; }

      /* Loading bar */
      #stv-loading {
        display:none;align-items:center;gap:7px;
        padding:0 2px 8px;font-size:11px;color:#5a5a72;
      }
      #stv-loading-bar {
        flex:1;height:2px;background:#2a2a2d;border-radius:2px;overflow:hidden;
      }
      #stv-loading-bar::after {
        content:'';display:block;height:100%;width:40%;background:#bf94ff;
        border-radius:2px;
        animation:stv-slide 1s linear infinite;
      }
      @keyframes stv-slide {
        0%   { transform:translateX(-100%); }
        100% { transform:translateX(350%); }
      }

      #stv-tabs {
        display:flex;gap:4px;padding:0 10px 8px;
        border-bottom:1px solid #3a3a3d;
      }
      .stv-tab {
        padding:4px 12px;border-radius:5px;border:none;
        background:transparent;color:#adadb8;cursor:pointer;
        font-size:12px;font-weight:600;transition:background .12s,color .12s;
      }
      .stv-tab:hover { background:#2a2a2d;color:#efeff1; }
      .stv-tab.on    { background:rgba(191,148,255,.15);color:#bf94ff; }

      #stv-scroll {
        height:${VIS_H}px;overflow-y:scroll;overflow-x:hidden;
        position:relative;flex-shrink:0;
        scrollbar-width:thin;scrollbar-color:#3a3a3d transparent;
      }
      #stv-scroll::-webkit-scrollbar       { width:5px; }
      #stv-scroll::-webkit-scrollbar-thumb { background:#3a3a3d;border-radius:3px; }

      #stv-inner   { position:relative;width:100%; }
      #stv-visible { position:absolute;top:0;left:0;right:0; }

      .stv-cat {
        position:absolute;left:0;right:0;box-sizing:border-box;
        font-size:10px;font-weight:700;text-transform:uppercase;
        letter-spacing:.08em;color:#5a5a72;
        display:flex;align-items:flex-end;padding:0 10px 4px;
        pointer-events:none;
      }
      .stv-row {
        position:absolute;left:0;right:0;box-sizing:border-box;
        display:flex;align-items:center;padding:0 6px;gap:2px;
      }
      .stv-cell {
        width:40px;height:40px;flex-shrink:0;
        display:flex;align-items:center;justify-content:center;
        border-radius:5px;cursor:pointer;transition:background .1s;
      }
      .stv-cell:hover { background:#2a2a2d; }
      .stv-cell img {
        max-width:32px;max-height:32px;object-fit:contain;display:block;
        /* no lazy — images are pre-cached, force eager decode */
        image-rendering:auto;
      }

      #stv-empty {
        position:absolute;left:0;right:0;top:0;
        padding:40px 0;color:#5a5a72;font-size:13px;
        text-align:center;display:none;
      }

      .stv-tip {
        position:fixed;background:#0e0e10;border:1px solid #3a3a3d;
        border-radius:8px;padding:8px 12px;
        pointer-events:none;z-index:10001;display:none;
        flex-direction:column;align-items:center;gap:4px;
        box-shadow:0 4px 16px rgba(0,0,0,.55);
      }
      .stv-tip img       { width:56px;height:56px;object-fit:contain; }
      .stv-tip .tip-name { font-size:12px;color:#efeff1;font-family:Inter,Roobert,sans-serif;white-space:nowrap; }
      .stv-tip .tip-cat  { font-size:10px;color:#bf94ff;font-weight:700;font-family:Inter,Roobert,sans-serif; }

      .stv-chat-emote { display:inline-block;vertical-align:middle;cursor:default; }
    `;
    document.head.appendChild(style);

    // Tooltips
    pickerTipEl = document.createElement('div');
    pickerTipEl.id = 'stv-picker-tip'; pickerTipEl.className = 'stv-tip';
    pickerTipEl.innerHTML = '<img src="" alt=""><span class="tip-cat"></span><span class="tip-name"></span>';
    document.body.appendChild(pickerTipEl);

    chatTipEl = document.createElement('div');
    chatTipEl.id = 'stv-chat-tip'; chatTipEl.className = 'stv-tip';
    chatTipEl.innerHTML = '<img src="" alt=""><span class="tip-cat"></span><span class="tip-name"></span>';
    document.body.appendChild(chatTipEl);

    // Panel
    panelEl = document.createElement('div');
    panelEl.id = 'stv-panel';
    panelEl.innerHTML = `
      <div id="stv-head">
        <input id="stv-search" type="text" placeholder="Search 7TV emotes…"
               autocomplete="off" spellcheck="false">
        <div id="stv-loading">
          <div id="stv-loading-bar"></div>
          <span>Loading…</span>
        </div>
      </div>
      <div id="stv-tabs">
        <button class="stv-tab on" data-cat="All">All</button>
        <button class="stv-tab" data-cat="Channel">Channel</button>
        <button class="stv-tab" data-cat="Global">Global</button>
      </div>
      <div id="stv-scroll">
        <div id="stv-inner">
          <div id="stv-visible"></div>
          <div id="stv-empty">No emotes found</div>
        </div>
      </div>
    `;
    document.body.appendChild(panelEl);

    scrollEl  = document.getElementById('stv-scroll');
    innerEl   = document.getElementById('stv-inner');
    visibleEl = document.getElementById('stv-visible');
    searchEl  = document.getElementById('stv-search');

    // Scroll: synchronous render, no RAF — no blank frames during scroll
    scrollEl.addEventListener('scroll', renderVisible, { passive: true });

    panelEl.querySelectorAll('.stv-tab').forEach(btn => btn.addEventListener('click', () => {
      panelEl.querySelectorAll('.stv-tab').forEach(b => b.classList.remove('on'));
      btn.classList.add('on');
      activeTab = btn.dataset.cat;
      applyFilter();
    }));

    searchEl.addEventListener('input', applyFilter);

    visibleEl.addEventListener('click', ev => {
      const cell = ev.target.closest('.stv-cell');
      if (cell) insertEmote(cell.dataset.name);
    });
    visibleEl.addEventListener('mouseover', ev => {
      const cell = ev.target.closest('.stv-cell');
      if (!cell) return;
      // Swap to animated WebP on hover (only for animated emotes — no-op for static)
      if (cell.dataset.animated) {
        const img = cell.firstElementChild;
        const animUrl = cdn(cell.dataset.id);
        if (img.src !== animUrl) img.src = animUrl;
      }
      showTooltip(pickerTipEl, cell, cell.dataset.name, cell.dataset.id, cell.dataset.cat);
    });
    visibleEl.addEventListener('mouseout', ev => {
      const cell = ev.target.closest('.stv-cell');
      // Swap back to static PNG when leaving the cell
      if (cell?.dataset.animated) {
        const next = ev.relatedTarget?.closest?.('.stv-cell');
        if (next !== cell) {
          const img = cell.firstElementChild;
          img.src = cdnStatic(cell.dataset.id, true);
        }
      }
      if (!ev.relatedTarget?.closest?.('.stv-cell')) hideTooltip(pickerTipEl);
    });

    document.addEventListener('mousedown', ev => {
      const btn = document.getElementById('stv-btn');
      if (pickerOpen && !panelEl.contains(ev.target) && !btn?.contains(ev.target))
        closePicker();
    }, true);

    document.addEventListener('mouseover', ev => {
      const wrap = ev.target.closest?.('.stv-chat-emote');
      if (wrap) showTooltip(chatTipEl, wrap, wrap.dataset.name, wrap.dataset.id, wrap.dataset.cat);
    });
    document.addEventListener('mouseout', ev => {
      const wrap = ev.target.closest?.('.stv-chat-emote');
      if (wrap && !ev.relatedTarget?.closest?.('.stv-chat-emote')) hideTooltip(chatTipEl);
    });

    uiReady = true;
    console.log('[7TV] UI ready');
  }

  // ─── Panel open / close ───────────────────────────────────────────────────
  function positionPanel() {
    const btn = document.getElementById('stv-btn');
    if (!btn || !panelEl) return;
    ensureOverlayParent(panelEl);
    const r  = btn.getBoundingClientRect();
    const pw = 340, ph = 440;
    let x = r.right - pw;
    let y = r.top   - ph - 8;
    if (x < 4) x = 4;
    if (y < 4) y = r.bottom + 8;
    panelEl.style.left = x + 'px';
    panelEl.style.top  = y + 'px';
  }

  function openPicker() {
    pickerOpen = true;
    positionPanel();
    panelEl.classList.add('open');
    document.getElementById('stv-btn')?.classList.add('on');
    renderVisible();
    setTimeout(() => { searchEl?.focus(); searchEl?.select(); }, 60);
  }

  function closePicker() {
    pickerOpen = false;
    panelEl?.classList.remove('open');
    document.getElementById('stv-btn')?.classList.remove('on');
    hideTooltip(pickerTipEl);
  }

  // ─── Inject picker button ─────────────────────────────────────────────────
  function injectButton() {
    if (document.getElementById('stv-btn')) return;
    const sendBtn = document.querySelector('[data-a-target="chat-send-button"]')
                 || document.querySelector('[data-test-selector="chat-send-button"]');
    if (!sendBtn) return;

    const btn = document.createElement('button');
    btn.id    = 'stv-btn';
    btn.title = '7TV Emote Picker';
    btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 60 72" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="0" y="0" width="60" height="12" rx="4" fill="currentColor"/>
      <path d="M4 12 L56 12 L36 72 L24 72 Z" fill="currentColor"/>
      <rect x="10" y="34" width="40" height="8" rx="3" fill="#18181b"/>
    </svg>`;
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      pickerOpen ? closePicker() : openPicker();
    });
    sendBtn.parentNode.insertBefore(btn, sendBtn.nextSibling);
    console.log('[7TV] Button injected');
  }

  // ─── Resilient DOM watcher ────────────────────────────────────────────────
  // Twitch rebuilds the entire chat subtree when toggling theatre/side-chat
  // mode. We watch for three things:
  //   1. Send button appearing   → inject our button
  //   2. Chat scroller appearing → re-wire the chat MutationObserver
  //   3. Fullscreen change       → re-parent overlay elements
  let lastChatRoot = null;

  function recheckChatDOM() {
    // Button
    if (!document.getElementById('stv-btn') &&
        document.querySelector('[data-a-target="chat-send-button"]'))
      injectButton();

    // Chat scroller — if it changed, re-observe
    const root = document.querySelector('[data-a-target="chat-scroller"]')
              || document.querySelector('.chat-scrollable-area__message-container');
    if (root && root !== lastChatRoot) {
      lastChatRoot = root;
      startChatObserver();
    }
  }

  new MutationObserver(recheckChatDOM)
    .observe(document.body, { childList: true, subtree: true });

  // When entering/leaving fullscreen the overlay root changes
  document.addEventListener('fullscreenchange',       onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);
  function onFullscreenChange() {
    if (panelEl)    ensureOverlayParent(panelEl);
    if (pickerTipEl) ensureOverlayParent(pickerTipEl);
    if (chatTipEl)   ensureOverlayParent(chatTipEl);
    // Re-position panel if it was open
    if (pickerOpen) positionPanel();
  }

  // ─── SPA navigation ───────────────────────────────────────────────────────
  async function onNav() {
    const ch = getChannel();
    if (!ch || ch === currentChannel) return;
    currentChannel = ch;
    closePicker();
    document.getElementById('stv-btn')?.remove();
    // Start loading immediately on navigation — not when picker opens
    loadEmotes(ch);         // intentionally not awaited — runs in background
    startChatObserver();    // wire chat up in parallel
    injectButton();
  }

  let lastHref = '';
  setInterval(() => {
    if (location.href !== lastHref) { lastHref = location.href; onNav(); }
  }, 800);

  // ─── Boot ─────────────────────────────────────────────────────────────────
  buildUI();
  onNav();

})();