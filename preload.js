/**
 * preload：把官方前端依赖的 Tauri v2 IPC 接口桥接到 Electron 主进程。
 * contextIsolation 开启，页面只看到 contextBridge 暴露的对象。
 */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

let cbSeq = 1;
const pending = new Map();        // handlerId -> cb（listen 之前暂存）
const listeners = new Map();      // event -> Map<handlerId, cb>
let forcedTab = null;             // panel 侧最后点击的页签
let atlasFlat = null;             // 图鉴目录（主窗口不推时补齐）
let lastStateFrame = null;        // 最近一帧完整 cat-panel-state
let lastTauriMouseButton = 0;     // 最近一次主进程/PS全局钩子分发 mouse-button 的时间戳
let synthTabSeq = 0;              // 本地乐观切换 tab 的独立流序号

const LABEL = (() => {
  try { return new URL(location.href).searchParams.get('label') || 'main'; }
  catch (e) { return 'main'; }
})();

/** 与主进程/pet_config.json 对齐游戏模式，避免 F4 在面板关闭时改动导致 localStorage 失真 */
function syncLocalStorageGameMode(enabled) {
  try {
    if (typeof localStorage === 'undefined' || !/^https?:/.test(location.protocol)) return;
    const raw = localStorage.getItem('wuwatappo-settings');
    if (!raw && !enabled) return;
    const obj = raw ? JSON.parse(raw) : {};
    if (obj && typeof obj === 'object' && !!obj.gameMode !== !!enabled) {
      obj.gameMode = !!enabled;
      localStorage.setItem('wuwatappo-settings', JSON.stringify(obj));
    }
  } catch (e) {}
}

try {
  const boot = ipcRenderer.sendSync('get-boot-cfg-sync');
  if (boot && typeof boot.game_mode === 'boolean') {
    syncLocalStorageGameMode(boot.game_mode);
  }
} catch (e) {}

if (LABEL === 'panel') {
  fetch('/mock-assets/app/atlas_common.json')
    .then((r) => r.json())
    .then((groups) => {
      const flat = [];
      Object.values(groups || {}).forEach((arr) => (arr || []).forEach((it) => flat.push(it)));
      atlasFlat = flat;
    }).catch(() => {});
}

/** 主窗口的状态帧在 panel 侧按本地 tab / 图鉴数据修正 */
function patchFrame(payload) {
  if (LABEL !== 'panel' || !payload || typeof payload !== 'object') return payload;
  const p = Object.assign({}, payload);
  if (forcedTab) p.activeTab = forcedTab;
  if ((!p.atlasList || p.atlasList.length === 0) && atlasFlat) p.atlasList = atlasFlat;
  return p;
}

ipcRenderer.on('tauri-event', (_evt, msg) => {
  if (!msg || !msg.event) return;
  if (msg.event === 'mouse-button') lastTauriMouseButton = Date.now();
  if (msg.event === 'cat-settings-game-mode' && msg.payload && typeof msg.payload.enabled === 'boolean') {
    syncLocalStorageGameMode(msg.payload.enabled);
  }
  if (process.env.WUWAPET_DEBUG_IPC) console.log('[preload-event]', LABEL, msg.event);
  if (msg.target && msg.target !== LABEL) return;
  /* 重新打开面板时清掉上次 tab-click 的强制锁，否则新推的 activeTab 帧
     会被旧 forcedTab 覆盖，看起来像「点了栏目没反应」。 */
  if (LABEL === 'panel' && msg.event === 'panel-open-tab') {
    /* 与新打开的页签对齐，而不是清空：清空后主窗口稍后推来的旧 tab 帧
       会重新把面板拉回上一个页签。 */
    forcedTab = (typeof msg.payload === 'string' && msg.payload) ? msg.payload : null;
  }
  const set = listeners.get(msg.event);
  if (!set) return;
  const payload = msg.event === 'cat-panel-state' ? patchFrame(msg.payload) : msg.payload;
  if (msg.event === 'cat-panel-state' && payload && typeof payload === 'object') {
    lastStateFrame = payload;
  }
  set.forEach((cb) => {
    try {
      cb({ event: msg.event, payload, id: Date.now(), target: msg.target || null });
    } catch (e) { console.error('[preload] listener', msg.event, e); }
  });
});

function invoke(cmd, args) {
  args = args || {};
  if (process.env.WUWAPET_DEBUG_IPC) console.log('[invoke]', cmd);
  if (cmd === 'plugin:event|listen') {
    const entry = pending.get(args.handler);
    if (entry) {
      if (!listeners.has(args.event)) listeners.set(args.event, new Map());
      listeners.get(args.event).set(args.handler, entry.cb);
      pending.delete(args.handler);
    }
  } else if (cmd === 'plugin:event|unlisten') {
    for (const [, set] of listeners) set.delete(args.eventId);
  } else if (cmd === 'plugin:event|emit' && args.event === 'cat-panel-action' &&
             args.payload && args.payload.type === 'tab-click' && args.payload.key &&
             args.payload.key !== 'toggle') {
    forcedTab = args.payload.key;
    // 主窗口不重推状态帧时，panel 基于最近完整帧只改 activeTab；
    // 使用独立 streamId，避免污染主窗口状态流的 revision 导致后续换装/改表情帧被丢弃
    setTimeout(() => {
      const set = listeners.get('cat-panel-state');
      if (!set) return;
      const base = lastStateFrame || {};
      const frame = Object.assign({}, base, {
        activeTab: forcedTab,
        revision: 1,
        streamId: 'preload-tab-' + (++synthTabSeq),
      });
      lastStateFrame = frame;
      set.forEach((cb) => {
        try { cb({ event: 'cat-panel-state', payload: frame, id: Date.now(), target: null }); }
        catch (e) {}
      });
    }, 60);
  }
  return invokeSafe(cmd, args);
}

/* 官方前端偶尔会把 Vue 响应式对象（含函数/Proxy）当参数传下来，
 * 直接走 ipcRenderer 会抛 "An object could not be cloned." 并且调用静默失败。
 * 这里做一次降级：先原样发，失败再退化成 JSON 纯净副本。 */
async function invokeSafe(cmd, args) {
  try {
    return await ipcRenderer.invoke('tauri-invoke', cmd, args);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (!/could not be cloned/i.test(msg)) throw e;
    let safe = {};
    try { safe = JSON.parse(JSON.stringify(args || {})); } catch (_) { safe = {}; }
    console.warn('[preload] 参数不可序列化，已降级重发:', cmd);
    return ipcRenderer.invoke('tauri-invoke', cmd, safe);
  }
}

contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', {
  metadata: {
    currentWindow: { label: LABEL },
    currentWebview: { label: LABEL },
  },
  invoke,
  transformCallback: (cb, once) => {
    const id = cbSeq++;
    pending.set(id, { cb, once });
    return id;
  },
  unregisterCallback: (id) => pending.delete(id),
  convertFileSrc: (filePath) => filePath,
});

contextBridge.exposeInMainWorld('__TAURI_EVENT_PLUGIN_INTERNALS__', {
  registerListener: () => {},
  unregisterListener: () => {},
});

contextBridge.exposeInMainWorld('__ELECTRON__', true);
contextBridge.exposeInMainWorld('__WB_PERSIST_CLICK__', (count) => {
  const result = ipcRenderer.sendSync('persist-click-sync', count);
  if (!result || !result.ok) throw new Error(result && result.error || 'Click persistence failed');
});


/* ---- 原生鼠标事件桥接 ----
   官方 Rust 侧有全局鼠标钩子，向前端发 mouse-move / mouse-button 事件。
   Electron 主进程负责光标位置轮询（mouse-move），这里把 DOM 的按键
   事件转发给主进程广播（mouse-button），并同步拖拽状态以维持命中区。 */
if (LABEL === 'main') {
  const HIT_SELECTOR = '.pet-dock, .emotion-menu, .emotion-menu-host, .emotion-dot-slot, .emotion-dot, .local-emotion-bubble-layer, .chest-reward-popup-layer, .pet-info';

  let isDragging = false;
  let dragMoved = false;
  let dragStartX = 0;
  let dragStartY = 0;

  document.addEventListener('mousedown', (e) => {
    const t = e.target;
    if (e.button === 0 && t && t.closest && t.closest('.pet-dock-content')
        && !t.closest('button')) {
      ipcRenderer.send('native-drag-state', true);
      isDragging = true;
      dragMoved = false;
      dragStartX = e.screenX;
      dragStartY = e.screenY;
    }
  }, true);

  window.addEventListener('mousemove', (e) => {
    if (isDragging) {
      if (Math.hypot(e.screenX - dragStartX, e.screenY - dragStartY) > 5) {
        dragMoved = true;
      }
    }
  }, true);

  window.addEventListener('mouseup', () => {
    if (isDragging) {
      ipcRenderer.send('native-drag-state', false);
      isDragging = false;
    }
  }, true);

  window.addEventListener('blur', () => {
    if (isDragging) {
      ipcRenderer.send('native-drag-state', false);
      isDragging = false;
      dragMoved = false;
    }
  });

  // DOM 点击兜底：当 PowerShell 全局钩子未启动或被系统拦截时，转发 DOM 点击为 native-mouse-button。
  // 由于此时 Chromium 已直接触发了原生 DOM click/mouseup，坐标置为 (-99999,-99999) 仅同步点击计数与拍手，
  // 避免前端 Rc 再次调 I.click()/eh() 导致一次点击释放两次或菜单闪关。
  document.addEventListener('click', (e) => {
    if (dragMoved) { dragMoved = false; return; }
    // 若主进程/PS 全局钩子最近已分发物理鼠标事件，跳过 DOM 兜底防重复计数
    if (Date.now() - lastTauriMouseButton < 350) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (!t.closest(HIT_SELECTOR) && !t.closest('.pet-dock') && !t.closest('button')) return;

    const roomCat = t.closest('[data-room-cat-id]');
    const memberId = roomCat ? (Number(roomCat.dataset.roomCatId) || null) : null;
    const btn = e.button === 2 ? 'right' : 'left';

    ipcRenderer.send('native-mouse-button', {
      button: btn, action: 'press', x: -99999, y: -99999, memberId,
    });
    ipcRenderer.send('native-mouse-button', {
      button: btn, action: 'release', x: -99999, y: -99999, memberId,
    });
  }, true);

  // 右键菜单点击兜底
  document.addEventListener('contextmenu', (e) => {
    if (Date.now() - lastTauriMouseButton < 350) return;
    const t = e.target;
    if (!t || !t.closest || !t.closest('.pet-dock')) return;
    ipcRenderer.send('native-mouse-button', {
      button: 'right', action: 'press', x: -99999, y: -99999, memberId: null,
    });
    ipcRenderer.send('native-mouse-button', {
      button: 'right', action: 'release', x: -99999, y: -99999, memberId: null,
    });
  }, true);

  /* ---- DOM 命中区上报（驱动窗口形状 + 与官方 region 取并集）----
     官方 `set_main_hit_region` 的 regions 与真实 DOM 有系统性错位（实测 ~165px），
     只按官方值判定会把「明明在宠物上」的点击吞掉。这里上报 DOM 真实 rect：
       · 主进程用它设 win.setShape（非矩形窗口）→ 区域内全部可点、区域外 OS 级穿透
       · 同时与官方 regions 取并集做轮询兜底判定
     选择器覆盖宠物本体、工具条、情绪菜单、气泡、宝箱奖励等所有可交互可见层。 */
  const hasVisibleContent = (el) => {
    // 常驻但内容为空的层（display:block + 0 子元素）不应进入形状，否则多出无内容的「可点空洞」
    return el.querySelector('img, button, canvas, svg') !== null || (el.textContent || '').trim().length > 0;
  };
  let lastSig2 = '';
  let lastSend2 = 0;
  const collectDomRegions = () => {
    const out = [];
    document.querySelectorAll(HIT_SELECTOR).forEach((el) => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return;
      if (el.matches('.emotion-dot-slot, .emotion-dot') && cs.pointerEvents === 'none') return;
      if (!hasVisibleContent(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return;
      out.push({ left: Math.round(r.left), top: Math.round(r.top),
                 width: Math.round(r.width), height: Math.round(r.height) });
    });
    return out;
  };
  const tickDomRegions = () => {
    try {
      const now = Date.now();
      const regions = collectDomRegions();
      const sig = regions.map((r) => `${r.left},${r.top},${r.width},${r.height}`).join('|');
      if (sig !== lastSig2 && now - lastSend2 > 80) {
        lastSig2 = sig; lastSend2 = now;
        ipcRenderer.send('native-dom-regions', regions);
      }
    } catch (e) { /* 单帧失败不影响后续 */ }
  };
  setInterval(tickDomRegions, 80);
  // DOM ready 后立刻补发一次（避免启动后第一击落空）
  setTimeout(tickDomRegions, 60);
  setTimeout(tickDomRegions, 400);
}
