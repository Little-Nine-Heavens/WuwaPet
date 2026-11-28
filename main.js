/**
 * WuwaPet · Electron 主进程
 * 复现官方 Tauri 窗口层：透明无边框置顶主窗 + 鼠标穿透命中区 +
 * 独立无边框面板窗 + 托盘 + 全局热键 + 真实跨窗口事件总线。
 * 前端仍是官方原版 Vue3 bundle（不改写 UI 代码）。
 */
'use strict';
const { app, BrowserWindow, screen, ipcMain, Tray, Menu, globalShortcut,
        shell, nativeImage, session } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

/* 全局未捕获异常与 Promise Rejection 兜底守卫，记录错误日志并防止桌面主进程闪退 */
function logUnhandledError(type, err) {
  const ts = new Date().toISOString();
  const stack = (err && err.stack) ? err.stack : (err && err.message ? err.message : String(err));
  console.error(`[${ts}] [${type}]`, stack);
  try {
    let dir;
    try { dir = app.getPath('userData'); }
    catch (_) { dir = path.join(app.getPath('appData'), 'WuwaPet'); }
    if (dir) {
      if (!fs.existsSync(dir)) try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
      fs.appendFileSync(path.join(dir, 'error.log'), `[${ts}] [${type}] ${stack}\n`, 'utf8');
    }
  } catch (_) {}
}

process.on('uncaughtException', (err) => {
  logUnhandledError('uncaughtException', err);
});

process.on('unhandledRejection', (reason) => {
  logUnhandledError('unhandledRejection', reason);
});

/* 统一数据目录为 %APPDATA%\WuwaPet（默认会取 package.json 的 name，
 * 打包后是 wuwapet-official，跟说明文档对不上）。必须在 require('./server') 之前设好，
 * 因为 server.js 在模块加载时就会解析 userData 路径。 */
app.setName('WuwaPet');

/* 启动渲染优化：桌宠主窗经常处于失焦/被游戏窗口遮挡的状态，
   Chromium 会默认降低这类窗口的渲染优先级（节流 rAF/定时器/合成），
   导致 SPA 挂载与首帧被拖慢（实测宠物 DOM 要 11s 才出现）。
   这两个开关关闭对应节流，让宠物尽快画出来。必须在 app ready 之前设置。 */
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
(function setupUserData() {
  try {
    const target = path.join(app.getPath('appData'), 'WuwaPet');
    // 保证目标数据目录始终安全递归创建，防止全新机器无旧目录时未建目录导致后续写入报 ENOENT
    try { fs.mkdirSync(target, { recursive: true }); } catch (e) {}
    const legacy = path.join(app.getPath('appData'), 'wuwapet-official');
    if (legacy !== target && fs.existsSync(legacy)) {
      ['pet_config.json', 'presets.json'].forEach((f) => {
        const s = path.join(legacy, f), d = path.join(target, f);
        if (fs.existsSync(s) && !fs.existsSync(d)) {
          try { fs.copyFileSync(s, d); } catch (e) {}
        }
      });
    }
    app.setPath('userData', target);
  } catch (e) { console.warn('[userdata]', e.message); }
})();

const server = require('./server');

const DEV_ROOT = path.resolve(__dirname, '..');
const RES_ROOT = (process.resourcesPath && fs.existsSync(
  path.join(process.resourcesPath, 'official_ui', 'app')))
  ? process.resourcesPath : DEV_ROOT;

/* 端口可能被占用后顺延，用函数实时取值，不能固化成常量 */
function urlBase() { return `http://127.0.0.1:${server.PORT}`; }
let mainWin = null;
let panelWin = null;
let tray = null;
let hitRegions = [];
let petVisible = true;
let unlistenSeq = 1;
let httpServer = null;
let lastPanelFrame = null;   // 主窗口最新状态帧，供晚打开的 panel 回放
let cachedPresets = server.readPresets();   // 统一从本地服务刷新，见 fetchPresets
let synthPanelSeq = 0;       // 主进程合成状态帧的独立 streamId 序号
let tabClickTimer = null;    // 页签补帧定时器

function readJson(fp, fallback) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { return fallback; }
}

/** 主进程生成权威面板状态帧（等价官方 Rust 侧 reducer 的输出） */
function buildPanelFrame(tab) {
  const mock = path.join(RES_ROOT, 'official_ui', 'app', 'mock');
  const bags = readJson(path.join(mock, 'bags_list.json'), []);
  const groups = readJson(path.join(mock, 'atlas_common.json'), {});
  const atlas = [];
  Object.values(groups).forEach((arr) => (arr || []).forEach((it) => atlas.push(it)));
  return {
    streamId: 'electron-synth-' + (++synthPanelSeq),
    revision: 1,
    activeTab: tab || 'bag',
    collapsed: false,
    selectedRoleId: 'role_1501_1001',
    selectedPartId: 'accessory_1000.png',
    selectedEmoteAssetIds: [],
    assetsCdnHost: `${urlBase()}/mock-assets`,
    assetsJsonTs: Date.now(),
    atlasList: atlas,
    bagList: bags,
    bagListLoading: false,
    atlasListLoading: false,
    userInfo: { nickname: '漂泊者', cuid: '1000000000001', player_type: 1,
                total_click_count: '0', total_click_consume: '0' },
    localClickCount: 0,
    bagNewAssetIds: [],
    presetList: cachedPresets,
    presetListLoading: false,
    roomMembers: [],
  };
}

/** 预设列表一律从本地服务读，避免主进程/独立服务各自读不同目录导致状态不一致 */
async function fetchPresets() {
  try {
    const r = await fetch(`${urlBase()}/mock-api/api/frontend/presets`,
      { signal: AbortSignal.timeout(2500) });
    const j = await r.json();
    if (j && Array.isArray(j.data)) return j.data;
  } catch (e) {}
  return server.readPresets();
}

/** 所有 cat-panel-state 帧统一补齐字段，避免组件读 undefined.slice */
function normalizeFrame(payload, presetList) {
  const base = buildPanelFrame(payload && payload.activeTab);
  base.presetList = Array.isArray(presetList) ? presetList : cachedPresets;
  if (!payload || typeof payload !== 'object') return base;
  const m = Object.assign({}, base, payload);
  ['presetList', 'bagList', 'atlasList', 'bagNewAssetIds',
   'selectedEmoteAssetIds', 'roomMembers', 'recentAssetIds'].forEach((k) => {
    if (!Array.isArray(m[k])) m[k] = [];
  });
  // 背包/图鉴一律用本地 mock 的全量清单：官方主窗口只带「已拥有」的少量资产，
  // 会把可浏览的 899 个资产压成 2 个，失去复刻版的展示意义。
  if (!m.bagList.length || m.bagList.length < base.bagList.length) m.bagList = base.bagList;
  if (!m.atlasList.length || m.atlasList.length < base.atlasList.length) m.atlasList = base.atlasList;
  // 预设列表：优先用主窗口帧里带的那份（它刚刷新过），其次显式传入，最后才用缓存。
  // 之前一律用 cachedPresets，会把主窗口刚推的新列表覆盖回旧值。
  if (Array.isArray(presetList)) m.presetList = presetList;
  else if (!Array.isArray(payload.presetList)) m.presetList = cachedPresets;
  if (typeof m.presetListLoading !== 'boolean') m.presetListLoading = false;
  if (!m.userInfo) m.userInfo = base.userInfo;
  return m;
}

/** 生成主进程合成的面板状态帧：使用独立 streamId，绝不覆盖主窗口状态流的 revision */
function buildSynthPanelFrame(patch, presetList) {
  return normalizeFrame(Object.assign({}, lastPanelFrame || {}, patch || {}, {
    streamId: 'electron-synth-' + (++synthPanelSeq),
    revision: 1,
  }), presetList);
}

/* ---------------- 窗口 ---------------- */
function createMainWindow() {
  try { gameMode = !!(server.readCfg().game_mode); } catch (e) {}
  const wa = screen.getPrimaryDisplay().workArea;
  mainWin = new BrowserWindow({
    x: wa.x, y: wa.y, width: wa.width, height: wa.height,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  mainWin.setAlwaysOnTop(true, 'screen-saver');
  mainWin.setIgnoreMouseEvents(true, { forward: true });
  mainWin.loadURL(`${urlBase()}/official/`);
  mainWin.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 1) console.log('[main-renderer]', msg.slice(0, 220));
  });
  // 官方 Rust 侧全局鼠标钩子 → 前端 mouse-move / mouse-button 事件。
  // Electron 没有全局钩子，用光标轮询 + 前端 DOM 按键事件桥接等价复现。
  startNativeMouseEvents();
  startHitTest();
  startGlobalMousePoll();
  /* 运行时守护：显示器热插拔 / DPI 变化 / 任何非拖动路径把窗口挪到所有屏幕之外时，
     自动拉回主屏（拖动本身已有 clamp，此处只兜底，拖动中不介入）。 */
  setInterval(() => {
    if (!mainWin || mainWin.isDestroyed() || !petVisible || dragActive || gameMode) return;
    try { rescueIfOffscreen(); } catch (e) {}
  }, 3000);
  mainWin.once('ready-to-show', () => {
    /* 立即显示：Chromium 对不可见窗口的合成优先级更低，而「等 DOM 报上来再 show」
       会形成恶性循环（不显示 → 渲染慢 → DOM 更晚 → 更晚显示，实测可达 20s）。
       透明窗在 domRegions 为空时 hitTest 判定 inside=false → 整窗穿透，
       所以提前 show 不会挡住桌面点击。 */
    try {
      const bootCfg = server.readCfg();
      gameMode = !!bootCfg.game_mode;
      applyGameMode();
    } catch (e) {}
    showMainWindowSoon();
  });
  mainWin.on('closed', () => { mainWin = null; });

  // 调试：导出原生窗口截图（验证透明/位置效果）
  if (process.env.WUWAPET_DEBUG_SHOT) {
    setTimeout(async () => {
      try {
        const img = await mainWin.webContents.capturePage();
        fs.writeFileSync(process.env.WUWAPET_DEBUG_SHOT, img.toPNG());
      } catch (e) {}
    }, 7000);
  }

  // 官方 set_main_hit_region 的 regions 决定哪些区域可点击
}

function openPanel(tab) {
  if (panelWin && !panelWin.isDestroyed()) {
    // 面板可能被前端 hide() 过；只 focus() 不会让它重新出现
    /* 重新打开面板一律恢复展开态。collapsed 残留会让左侧栏目变纯图标、
       点击不再发 tab-click（用户反馈「左侧栏目有时候点不动」的根因）。 */
    if (panelCollapsed) setPanelCollapsed(false);
    try { panelWin.setAlwaysOnTop(true, 'screen-saver', 2); } catch (e) {}
    if (!panelWin.isVisible()) panelWin.show();
    panelWin.moveTop();
    panelWin.focus();
    if (lastPanelFrame) {
      lastPanelFrame = buildSynthPanelFrame({
        collapsed: false,
        activeTab: tab || lastPanelFrame.activeTab || 'bag',
      });
      panelWin.webContents.send('tauri-event', {
        event: 'cat-panel-state', payload: lastPanelFrame, target: 'panel' });
    }
    panelWin.webContents.send('tauri-event', {
      event: 'cat-settings-game-mode', payload: { enabled: gameMode }, target: 'panel' });
    if (tab) broadcast('panel-open-tab', tab);
    return panelWin;
  }
  panelCollapsed = false;
  const wa = screen.getPrimaryDisplay().workArea;
  const w = 1180, h = 840;
  panelWin = new BrowserWindow({
    width: w, height: h,
    x: Math.round(wa.x + (wa.width - w) / 2),
    y: Math.round(wa.y + (wa.height - h) / 2),
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#F7E8D0',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  /* 关键：panel 必须在 mainWin（全屏 + alwaysOnTop 'screen-saver'）之上，
     否则面板区域的点击会被主窗截获（主窗靠 16ms 轮询切穿透，存在竞态 →
     「左侧栏目有时候点不动」）。relativeLevel=2 让 panel 层级压过 mainWin。 */
  panelWin.setAlwaysOnTop(true, 'screen-saver', 2);
  const q = tab ? `&tab=${tab}` : '';
  panelWin.loadURL(`${urlBase()}/official/?label=panel${q}#/panel`);
  panelWin.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 1) console.log('[panel-renderer]', msg.slice(0, 220));
  });
  panelWin.once('ready-to-show', async () => {
    panelWin.show();
    // 主进程推首帧：panel 的组件完全依赖 cat-panel-state 渲染
    cachedPresets = await fetchPresets();
    lastPanelFrame = buildSynthPanelFrame(
      lastPanelFrame
        ? { activeTab: tab || lastPanelFrame.activeTab || 'bag', collapsed: false }
        : buildPanelFrame(tab),
      cachedPresets
    );
    setTimeout(() => {
      if (!panelWin || panelWin.isDestroyed()) return;
      panelWin.webContents.send('tauri-event', {
        event: 'cat-panel-state', payload: lastPanelFrame, target: null });
      // 与主窗口握手：官方 tt() 只在「面板由主窗口打开」时才推帧，Electron 是主进程开窗，
      // 所以这里把 tab-click 动作回灌给主窗口，让它把「正确页签 + 当前已选形象」的真实帧推回来。
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('tauri-event', {
          event: 'cat-panel-action',
          payload: { type: 'tab-click', key: tab || 'bag' },
          target: null,
        });
      }
      // 只在开窗初始化时广播一次页签，避免延迟广播覆盖用户随后点击的页签
      broadcast('panel-open-tab', tab || 'bag');
      panelWin.webContents.send('tauri-event', {
        event: 'cat-settings-game-mode', payload: { enabled: gameMode }, target: 'panel' });
    }, 1200);
  });
  panelWin.on('closed', () => {
    panelWin = null; panelCollapsed = false;
    broadcast('cat-panel-window-closed');
  });
  return panelWin;
}

function openAuxWindow(label, route) {
  const win = new BrowserWindow({
    width: 720, height: 560,
    frame: false, resizable: false,
    backgroundColor: '#F7E8D0',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  win.loadURL(`${urlBase()}/official/?label=${label}${route}`);
  win.once('ready-to-show', () => win.show());
  return win;
}

/* ---------------- 鼠标穿透命中区 ---------------- */
let dragActive = false;
let lastIgnore = true;
let windowPassthrough = false;
let domRegions = [];   // preload 上报的 DOM 真实矩形（驱动窗口形状 + 与官方 hitRegions 取并集）
let gameMode = false;  // 官方 game_mode：无箱可开时禁用一切交互（防误触）
let shapeSig = '';
let shapeLastAt = 0;
let lastHitInside = null;   // 穿透判定的上次结果（模块级，便于游戏模式切换时重置）
let gameModePrev = false;   // 上一次的 gameMode（仅 true→false 时做恢复动作）
let mainShown = false;
let panelCollapsed = false; // 面板折叠权威状态（主进程维护，不信任前端帧缓存）
let lastBridgedScale = null;    // 设置桥接值去重，阻断 cat-settings-* 回环
let lastBridgedOpacity = null;

/** 面板折叠：窗口尺寸 + 权威状态 + 缓存帧三者同步。
 *  前端点「收起」会同时 emit cat-panel-state(collapsed) 和 invoke
 *  set_panel_window_collapsed，任一路径进来都必须同步，否则会出现
 *  「窗口没缩、UI 却收起」或重开面板后永远收起的状态。 */
function setPanelCollapsed(collapsed) {
  panelCollapsed = !!collapsed;
  if (panelWin && !panelWin.isDestroyed()) {
    try {
      const want = panelCollapsed ? 96 : 840;
      /* setSize 在 frame:false + resizable:false 窗口上实测不生效（bounds 不变），
         改用 setBounds 显式设置整个矩形。 */
      const b = panelWin.getBounds();
      panelWin.setBounds({ x: b.x, y: b.y, width: 1180, height: want });
      if (process.env.WUWAPET_DEBUG_IPC) {
        console.log('[collapsed] want', want, 'got', JSON.stringify(panelWin.getBounds()));
      }
    } catch (e) {
      if (process.env.WUWAPET_DEBUG_IPC) console.log('[collapsed] setSize error', e.message);
    }
  }
  if (lastPanelFrame) {
    lastPanelFrame = buildSynthPanelFrame({ collapsed: panelCollapsed });
  }
}

/** 若窗口完全移出所有显示器（被拖丢/记忆了错误位置），拉回主屏右下角 */
function rescueIfOffscreen() {
  if (!mainWin || mainWin.isDestroyed()) return false;
  const b = mainWin.getBounds();
  const onScreen = screen.getAllDisplays().some((d) => {
    const w = d.workArea;
    return b.x < w.x + w.width && b.x + b.width > w.x &&
           b.y < w.y + w.height && b.y + b.height > w.y;
  });
  if (onScreen) return false;
  const wa = screen.getPrimaryDisplay().workArea;
  mainWin.setPosition(Math.round(wa.x + wa.width - b.width - 24),
                      Math.round(wa.y + wa.height - b.height - 24));
  console.log('[rescue] window was offscreen, moved back to primary work area');
  return true;
}

/** 桌宠真正画出来后再显示窗口（避免「启动后没出现」+ 透明窗挡桌面） */
function showMainWindowSoon() {
  if (mainShown || !mainWin || mainWin.isDestroyed()) return;
  mainShown = true;
  rescueIfOffscreen();   // 启动时若位置在屏幕外，先拉回可见区
  mainWin.show();
  /* Windows 上 SetWindowDisplayAffinity (setContentProtection) 在窗口尚未 show 前
     可能被 DWM 忽略；窗口显形后与下一帧各补一次，保证重启直入游戏模式时防截屏立即生效。 */
  if (gameMode) {
    applyGameMode();
    setTimeout(() => { if (gameMode) applyGameMode(); }, 80);
  }
}
let shapeBroken = false;
let swallowMouseCount = 0;
let swallowMouseCountTrue = 0;

/* ---- 窗口拖动（官方 Rust 全局钩子等价）----
   preload 在宠物本体 mousedown 时发 native-drag-state true，
   主进程记录光标锚点后 16ms 跟随光标移动窗口；mouseup 停止。 */
let dragAnchor = null;
let dragTimer = null;

function startWindowDrag() {
  if (!mainWin || mainWin.isDestroyed()) return;
  const c = screen.getCursorScreenPoint();
  const b = mainWin.getBounds();
  dragAnchor = { dx: c.x - b.x, dy: c.y - b.y };
  if (dragTimer) clearInterval(dragTimer);
  dragTimer = setInterval(() => {
    if (!mainWin || mainWin.isDestroyed() || !dragActive) { stopWindowDrag(); return; }
    const p = screen.getCursorScreenPoint();
    let nx = p.x - dragAnchor.dx, ny = p.y - dragAnchor.dy;
    /* 边界：保证宠物的命中区（窗口内坐标）不被拖出当前显示器工作区。
       否则可以把宠物拖到屏幕外，之后既看不见也拖不回来。 */
    const ref = (hitRegions && hitRegions[0]) || (domRegions && domRegions[0]);
    if (ref) {
      const wa = screen.getDisplayNearestPoint({ x: p.x, y: p.y }).workArea;
      const minX = wa.x - ref.left;
      const maxX = wa.x + wa.width - (ref.left + ref.width);
      const minY = wa.y - ref.top;
      const maxY = wa.y + wa.height - (ref.top + ref.height);
      nx = (maxX < minX) ? minX : Math.min(Math.max(nx, minX), maxX);
      ny = (maxY < minY) ? minY : Math.min(Math.max(ny, minY), maxY);
    }
    const cur = mainWin.getBounds();
    if (cur.x !== nx || cur.y !== ny) mainWin.setPosition(Math.round(nx), Math.round(ny));
  }, 8);
}

function stopWindowDrag() {
  if (dragTimer) { clearInterval(dragTimer); dragTimer = null; }
  dragAnchor = null;
  /* 拖到屏幕边缘 / 跨不同 DPI 显示器时，Windows 会把这个全屏透明窗的物理尺寸
     放大（实测 2268×1234 → 3738×2708），宠物 DOM 坐标随之跑到主屏之外，
     看起来就是「拖到右边宠物消失」。透明主窗的尺寸应始终等于所在显示器工作区，
     松手时校正回来；只在偏差明显时动，避免干扰正常 DPI 切换。 */
  if (mainWin && !mainWin.isDestroyed()) {
    try {
      const b = mainWin.getBounds();
      const wa = screen.getDisplayMatching(b).workArea;
      if (Math.abs(b.width - wa.width) > wa.width * 0.15 ||
          Math.abs(b.height - wa.height) > wa.height * 0.15) {
        mainWin.setBounds({ x: b.x, y: b.y, width: wa.width, height: wa.height });
        console.log('[drag] window size corrected to', wa.width, 'x', wa.height);
      }
    } catch (e) {}
  }
  // 拖拽结束后宠物已在窗口内新位置，形状立即跟上（不等节流）
  shapeLastAt = 0;
  updateWindowShape();
}

/* 输入时延参数（对标官方 WH_MOUSE_LL 事件驱动，Electron 用高频轮询逼近）
 *  - HIT_POLL_MS 8ms：光标进入命中区到解除穿透的窗口。官方钩子是 0 延迟，
 *    60ms 轮询会让「快速划过再点」漏点；8ms 已低于人类可感知阈值。
 *  - HIT_PAD 12px：命中区外扩做「预判」，光标接近宠物即解除穿透，
 *    即使轮询刚好错过一帧也不会吞掉这次点击。
 *  - 只在 inside 变化时调 setIgnoreMouseEvents，避免 125Hz 的无谓 IPC。 */
const HIT_POLL_MS = 8;
const HIT_PAD = 12;
let hitTickCount = 0, hitTickLast = 0, hitGapSum = 0, hitGapMax = 0;

/** 非矩形窗口（官方 SetWindowRgn 的等价实现）
 *  win.setShape 让窗口只在这些矩形内存在：区内全部可点（菜单/气泡/按钮都生效），
 *  区外由系统直接穿透，不需要轮询判定 → 点击零延迟。
 *  形状外扩 SHAPE_PAD，保留阴影/光效，避免裁剪视觉。
 *  只用 DOM 真实坐标（官方 regions 有 ~165px 系统错位，不能用于裁剪）。 */
const SHAPE_PAD = 80;   // 静态包络：覆盖工具条/气泡/情绪菜单的出现区域，动态 UI 无需等形状重建
function updateWindowShape() {
  if (shapeBroken || !mainWin || mainWin.isDestroyed()) return;
  const src = domRegions.length ? domRegions : [];
  if (!src.length) return;                 // 无数据不裁剪（空形状会让窗口不可见）
  const rects = src.map((r) => ({
    x: Math.max(0, Math.round(r.left - SHAPE_PAD)),
    y: Math.max(0, Math.round(r.top - SHAPE_PAD)),
    width: Math.max(1, Math.round(r.width + SHAPE_PAD * 2)),
    height: Math.max(1, Math.round(r.height + SHAPE_PAD * 2)),
  }));
  const sig = rects.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join('|');
  if (sig === shapeSig) return;
  const now = Date.now();
  if (now - shapeLastAt < 80) return;   // 轻节流：宠物 idle 微动不必每帧重塑
  shapeLastAt = now;
  shapeSig = sig;
  try {
    mainWin.setShape(rects);
  } catch (e) {
    shapeBroken = true;                    // 不支持则退回轮询穿透
    console.warn('[shape] setShape failed, fallback to polling:', e && e.message);
  }
}

/** 游戏模式：官方语义是「无箱可开时禁用一切交互，防误触」，并从截屏/录制中隐藏。
 *  关闭时必须完整恢复：
 *   - setContentProtection 加的是 DRM 保护（WDA_EXCLUDEFROMCAPTURE），解除后强制重绘一次，
 *     否则部分显卡驱动下窗口内容不会重新合成 → 看起来「桌宠消失」
 *   - 清 lastHitInside / lastIgnore，让 hitTest 立即按当前位置重算（否则短路在 ignore=true）
 *   - 窗口整体 opacity 复位为 1（桌宠透明度是 CSS opacity，不该叠加窗口级 alpha） */
function applyGameMode() {
  if (!mainWin || mainWin.isDestroyed()) return;
  try { mainWin.setContentProtection(!!gameMode); } catch (e) {}
  if (gameMode) {
    if (dragActive) {
      dragActive = false;
      stopWindowDrag();
    }
    gameModePrev = true;
    lastIgnore = true;
    lastHitInside = false;
    mainWin.setIgnoreMouseEvents(true, { forward: true });
  } else {
    /* 只有「从游戏模式切回来」才需要恢复动作。
       启动时 gameMode 本来就是 false，若也执行 invalidate/showInactive，
       会在 ready-to-show 阶段打断首次渲染 → 宠物十几秒出不来、拖动像失效。 */
    if (!gameModePrev) return;
    gameModePrev = false;
    lastIgnore = null;
    lastHitInside = null;          // 强制下一 tick 重算穿透
    try { mainWin.setOpacity(1); } catch (e) {}
    try {
      shapeSig = ''; shapeLastAt = 0;
      try { mainWin.setShape([]); } catch(e) {}
      rescueIfOffscreen();
      mainWin.webContents.invalidate();
      if (!mainWin.isVisible()) mainWin.showInactive();
    } catch (e) {}
  }
}

function startHitTest() {
  setInterval(() => {
    const now = Date.now();
    if (hitTickLast) { const g = now - hitTickLast; hitGapSum += g; hitGapMax = Math.max(hitGapMax, g); }
    hitTickLast = now; hitTickCount++;
    if (!mainWin || mainWin.isDestroyed() || !petVisible) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = mainWin.getBounds();
    const x = cursor.x - bounds.x, y = cursor.y - bounds.y;
    // 拖拽期间整个窗口都要接收鼠标，否则移出命中区后 mouseup 丢失、拖拽卡死
    const inAny = (list) => list.some((r) =>
      x >= r.left - HIT_PAD && x <= r.left + r.width + HIT_PAD &&
      y >= r.top - HIT_PAD && y <= r.top + r.height + HIT_PAD);
    // 面板打开时主窗整体穿透：面板是操作态，点击不该被桌宠截获
    const panelOnTop = !!(panelWin && !panelWin.isDestroyed() && panelWin.isVisible());
    const inside = !panelOnTop && (dragActive || (!gameMode && !windowPassthrough && (inAny(hitRegions) || inAny(domRegions))));
    if (inside === lastHitInside) return;
    lastHitInside = inside;
    lastIgnore = !inside;
    mainWin.setIgnoreMouseEvents(!inside, { forward: true });
  }, HIT_POLL_MS);
}

/** 全局鼠标钩子（官方 WH_MOUSE_LL 的替代实现）
 *  libuiohook（uiohook-napi）在 Electron 主进程 start 后不产生事件，弃用。
 *  改为常驻 PowerShell 子进程轮询 GetAsyncKeyState（系统级按键状态，全局）：
 *  检测左/右键按下沿与释放沿，屏幕物理像素坐标（与前端 Ht 公式匹配）。
 *  语义对齐官方：全局点击（点桌面/游戏里也算）→ 计数；交互（Rc）只认宠物区域。
 *  游戏模式下**仍然上报**（计数是输入统计，不该被禁），但坐标置为区域外（-1,-1），
 *  这样前端 press 分支的 incrementLocalClickCount 照常 +1，而 Rc 的命中判定失败
 *  → 不会触发宠物动作（防误触，等价官方的「禁用交互但不影响计数」）。
 *  延迟 ~15-30ms，仅影响极端快连计数。 */
let pollProc = null;
let pollBuf = '';
let mouseHookCount = 0;
let keyEventCount = 0;
let lastHookTime = 0;
const hookPressNative = { left: false, right: false };
let pollQuit = false;              // before-quit 后不再拉起 worker
let pollRestartTimer = null;
let pollRestarts = 0;              // 连续异常重启计数（稳定运行 60s 后清零）
let pollStartAt = 0;
let lastWorkerStat = '';           // 上次记录的 STAT 计数（变化才落日志）
let lastWorkerStatAt = 0;

function workerLog(msg) {
  try {
    const fp = path.join(app.getPath('userData'), 'worker_log.txt');
    let cur = '';
    try { cur = fs.readFileSync(fp, 'utf8'); } catch (e) {}
    if (cur.length > 256 * 1024) cur = cur.slice(-64 * 1024);
    fs.writeFileSync(fp, cur + `[${new Date().toISOString()}] ${msg}\n`);
  } catch (e) {}
}

function resolveMouseWorkerPath() {
  /* 优先原生 input_hook_worker.exe（WH_MOUSE_LL/WH_KEYBOARD_LL 钩子 + 轮询双源，
     等价官方 Rust 捕获路径）。PowerShell 版曾因 Add-Type 托管钩子回调触发
     0xC0000409 fail-fast 崩溃循环（3~167s 随机死亡），仅作 exe 缺失时的兜底。 */
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'app.asar.unpacked', 'input_hook_worker.exe'),
        path.join(process.resourcesPath, 'input_hook_worker.exe'),
        path.join(process.resourcesPath, 'app.asar.unpacked', 'mouse_poll_worker.ps1'),
        path.join(process.resourcesPath, 'mouse_poll_worker.ps1'),
      ]
    : [
        path.join(__dirname, 'input_hook_worker.exe'),
        path.join(__dirname, 'mouse_poll_worker.ps1'),
      ];
  for (const p of candidates) { if (fs.existsSync(p)) return p; }
  return candidates[candidates.length - 1];
}

function schedulePollRestart() {
  if (pollQuit || pollRestartTimer) return;
  /* 游戏反作弊/系统策略可能杀掉 worker：指数退避自动拉起。
     稳定运行过 60s 的实例退出后立即重启（pollRestarts 已清零 → 1s 延迟）。 */
  const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(pollRestarts, 5)));
  workerLog(`worker exited, restart #${pollRestarts + 1} in ${delay}ms`);
  pollRestartTimer = setTimeout(() => {
    pollRestartTimer = null;
    if (pollQuit) return;
    pollRestarts++;
    if (pollRestarts > 60) {
      workerLog('worker restart limit reached (60), giving up');
      return;
    }
    startGlobalMousePoll();
  }, delay);
}

function startGlobalMousePoll() {
  const workerPath = resolveMouseWorkerPath();
  if (!fs.existsSync(workerPath)) {
    console.warn('[mouse-hook] worker missing:', workerPath);
    workerLog('worker script missing: ' + workerPath);
    return;
  }
  try {
    pollStartAt = Date.now();
    const isExe = workerPath.toLowerCase().endsWith('.exe');
    pollProc = isExe
      ? spawn(workerPath, ['-ParentPid', process.pid.toString()], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('powershell',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', workerPath, '-ParentPid', process.pid.toString()],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    workerLog('worker spawn ' + (isExe ? 'exe' : 'ps1') + ' pid=' + (pollProc.pid || '?') + ' path=' + workerPath);
    pollProc.on('error', (err) => {
      console.warn('[mouse-hook] poll worker process error:', err && err.message);
      workerLog('worker spawn error: ' + (err && err.message));
      pollProc = null;
      schedulePollRestart();
    });
    if (pollProc.stderr) {
      pollProc.stderr.on('data', (d) => {
        const t = d.toString().trim();
        if (t) {
          // stderr 一律落日志（不再只留 debug 环境变量）：Add-Type 被策略拦截等
          // 启动失败必须可见，否则表现为「全局点击永远不计数」且无从排查。
          console.warn('[mouse_poll] worker stderr:', t);
          workerLog('worker stderr: ' + t.slice(0, 500));
        }
      });
    }
    pollProc.stdout.setEncoding('utf8');
    pollProc.stdout.on('data', (chunk) => {
      pollBuf += chunk.toString();
      let idx;
      while ((idx = pollBuf.indexOf('\n')) >= 0) {
        const line = pollBuf.slice(0, idx).trim();
        pollBuf = pollBuf.slice(idx + 1);
        if (!line) continue;
        if (line === 'READY') { workerLog('worker ready'); continue; }
        /* STAT cbMouse=.. cbKey=.. poll=.. —— 捕获源计数诊断。
           数值变化时落日志：游戏内点击排查时，看 cbMouse 是否随点击增长
           即可区分「worker 没收到输入」与「事件到了但计数没走」。 */
        const ms = line.match(/^STAT (.+)$/);
        if (ms) {
          if (ms[1] !== lastWorkerStat && Date.now() - lastWorkerStatAt > 10000) {
            lastWorkerStat = ms[1];
            lastWorkerStatAt = Date.now();
            workerLog('worker STAT ' + ms[1]);
          }
          continue;
        }
        /* 键盘边沿（官方 key-press / key-release 事件；payload 为键名字符串，
           前端 bc/_c 用同一名称做按下/释放配对去重并计数） */
        const mk = line.match(/^(KEYPRESS|KEYRELEASE) (.+)$/);
        if (mk) {
          if (['F4','F8','F9'].includes(mk[2])) continue;
          keyEventCount++;
          lastHookTime = Date.now();
          if (mainWin && !mainWin.isDestroyed()) {
            mainWin.webContents.send('tauri-event', {
              event: mk[1] === 'KEYPRESS' ? 'key-press' : 'key-release',
              payload: mk[2],
              target: null,
            });
          }
          continue;
        }
        const m = line.match(/^(PRESS|RELEASE) (left|right) (-?\d+) (-?\d+)$/);
        if (!m) continue;
        mouseHookCount++;
        lastHookTime = Date.now();
        /* 拖动兜底：窗口跟随光标移动后，DOM 的 mouseup 可能落在穿透区而丢失，
           preload 的 native-drag-state(false) 收不到 → 拖动卡死、窗口一直跟着鼠标。
           全局钩子的物理左键释放是可靠信号，用它强制结束拖动。 */
        if (m[1] === 'RELEASE' && m[2] === 'left' && dragActive) {
          dragActive = false;
          stopWindowDrag();
        }
        if (!mainWin || mainWin.isDestroyed()) continue;
        /* 游戏模式或主窗当前正直接接收 Chromium 原生鼠标事件（lastIgnore === false）时，
           仍上报全局鼠标事件以维持点击计数与拍手动画（Vr/Sl），但把坐标置为 (-99999,-99999)：
           游戏模式下防误触；原生交互模式下防 Rc 与 Chromium 原生 mousedown/click 重复触发
           eh()（菜单闪关）或 I.click()（表情一次释放两次）。按下与释放配对保持一致。 */
        let nativeActive = false;
        if (m[1] === 'PRESS') {
          nativeActive = (lastIgnore === false || dragActive);
          hookPressNative[m[2]] = nativeActive;
        } else {
          nativeActive = !!hookPressNative[m[2]];
          hookPressNative[m[2]] = false;
        }
        // -99999 保证 Ht() 换算结果远离任何命中区（-1 在窗口位于负坐标时可能仍落在宠物内）
        const px = (gameMode || nativeActive) ? -99999 : +m[3];
        const py = (gameMode || nativeActive) ? -99999 : +m[4];
        mainWin.webContents.send('tauri-event', {
          event: 'mouse-button',
          payload: { button: m[2], action: m[1] === 'PRESS' ? 'press' : 'release',
                     x: px, y: py, memberId: null },
          target: null,
        });
      }
    });
    pollProc.on('exit', (code) => {
      const ran = Date.now() - pollStartAt;
      if (ran > 60000) pollRestarts = 0;   // 稳定运行过，重启延迟从 1s 起
      workerLog('worker exit code=' + code + ' ran=' + ran + 'ms');
      pollProc = null;
      if (!pollQuit) schedulePollRestart();
    });
    console.log('[mouse-hook] poll worker started');
  } catch (e) {
    console.warn('[mouse-hook] spawn failed:', e && e.message);
    workerLog('worker spawn failed: ' + (e && e.message));
    schedulePollRestart();
  }
}

app.on('before-quit', () => {
  pollQuit = true;
  if (pollRestartTimer) { clearTimeout(pollRestartTimer); pollRestartTimer = null; }
  if (pollProc) { try { pollProc.kill(); } catch (e) {} pollProc = null; }
});

/** 官方 Rust 侧全局鼠标钩子 → 前端 `mouse-move` / `mouse-button` 事件。
 *  Electron 无全局钩子，用主进程光标轮询 + 渲染进程 DOM 按键事件桥接等价复现。 */
function startNativeMouseEvents() {
  setInterval(() => {
    if (!mainWin || mainWin.isDestroyed()) return;
    const c = screen.getCursorScreenPoint();
    const b = mainWin.getBounds();
    // 官方 Rust 发的是**屏幕物理坐标**：前端 Ht() 用 (x - innerPosition)/scaleFactor
    // 换算成窗口内 CSS 像素。传窗口内坐标会让命中测试整体错位（点击无反应）。
    const sf = (screen.getDisplayMatching(b) || screen.getPrimaryDisplay()).scaleFactor || 1;
    mainWin.webContents.send('tauri-event', {
      event: 'mouse-move',
      payload: { x: Math.round(c.x * sf), y: Math.round(c.y * sf),
                 memberId: null, button: 'left' },
      target: null,
    });
  }, 16);
}

ipcMain.on('native-mouse-button', (_e, payload) => {
  if (!mainWin || mainWin.isDestroyed()) return;
  // 若 OS 级全局鼠标钩子最近活跃分发，跳过渲染进程 DOM 兜底以防重复计数
  if (Date.now() - lastHookTime < 350) return;
  mainWin.webContents.send('tauri-event', {
    event: 'mouse-button', payload, target: null,
  });
});
ipcMain.on('native-dom-regions', (_e, regions) => {
  domRegions = Array.isArray(regions) ? regions : [];
  updateWindowShape();
  if (domRegions.length) showMainWindowSoon();
});
ipcMain.on('native-drag-state', (_e, active) => {
  dragActive = !!active;
  if (dragActive) startWindowDrag(); else stopWindowDrag();
});

/* ---------------- 事件总线（真实多窗口） ---------------- */
function broadcast(event, payload, target, excludeId) {
  const msg = { event, payload, target: target || null };
  BrowserWindow.getAllWindows().forEach((w) => {
    if (!w.isDestroyed() && w.webContents &&
        !(excludeId && w.webContents.id === excludeId)) {
      try { w.webContents.send('tauri-event', msg); } catch (e) {}
    }
  });
}

/* ---------------- IPC：官方 Tauri 命令 ---------------- */
function PH(o) { return { Physical: o }; }

/* 点击计数持久化（官方 load/save_key_press_count 语义）：
 *  官方前端 ln()=hydrateLocalClickCountFromDisk 在启动时无条件
 *  setLocalClickCount(await load_key_press_count())——旧实现恒返回 0，
 *  任何一次水合/重启都会把内存计数清零。这里把计数落到 pet_config.json：
 *  load 返回磁盘值，save 记录 {count, environment}，environment 不匹配时视为 0。
 *  cumulative 记录 {count, cuid, environment}（ve() 会校验 environment 后才信任）。 */
function readClickCache() {
  const c = server.readCfg();
  return (c && c.clickCache && typeof c.clickCache === 'object') ? c.clickCache : {};
}
function writeClickCache(patch) {
  const c = server.readCfg();
  const cur = (c.clickCache && typeof c.clickCache === 'object') ? c.clickCache : {};
  c.clickCache = Object.assign({}, cur, patch);
  server.writeCfg(c);
  return c.clickCache;
}
function loadKeyPressCount(args) {
  const env = String((args && args.environment) || '');
  const kp = readClickCache().keyPress;
  if (!kp || typeof kp !== 'object') return 0;
  if (env && kp.environment !== undefined && String(kp.environment) !== env) return 0;
  const n = Math.floor(Number(kp.count));
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function loadCumulativeClick(args) {
  const env = String((args && args.environment) || '');
  const cu = readClickCache().cumulative;
  if (!cu || typeof cu !== 'object') return { count: 0, cuid: '', environment: env };
  const storedEnv = String(cu.environment !== undefined ? cu.environment : env);
  if (env && storedEnv && storedEnv !== env) return { count: 0, cuid: '', environment: env };
  const n = Math.floor(Number(cu.count));
  return { count: Number.isFinite(n) && n > 0 ? n : 0,
           cuid: String(cu.cuid || ''), environment: env || storedEnv };
}

function displayInfo(d) {
  const sf=d.scaleFactor||1;
  const pos=r=>({x:Math.round(r.x*sf),y:Math.round(r.y*sf)});
  const size=r=>({width:Math.round(r.width*sf),height:Math.round(r.height*sf)});
  return {name:String(d.id),position:pos(d.bounds),size:size(d.bounds),scaleFactor:sf,
    workArea:{position:pos(d.workArea),size:size(d.workArea)}};
}
function monitor() {
  const d = screen.getPrimaryDisplay();
  const wa = d.workArea;
  return [{
    name: '',
    size: PH({ width: d.bounds.width, height: d.bounds.height }),
    position: PH({ x: d.bounds.x, y: d.bounds.y }),
    workArea: {
      position: PH({ x: wa.x, y: wa.y }),
      size: PH({ width: wa.width, height: wa.height }),
    },
    scaleFactor: d.scaleFactor || 1,
  }];
}

function handleInvoke(cmd, args, evt) {
  args = args || {};
  const sender = evt && evt.sender;
  switch (cmd) {
    case 'plugin:app|name': return 'Wuwa Tappo';
    // 官方设置页会读它显示「当前版本」。之前写死 1.0.0，导致 2.1.x 的包里
    // 仍显示 v1.0.0，用户会以为装错了版本。改为直接取 package.json 的 version。
    case 'plugin:app|version': {
      try { return require('./package.json').version || '0.0.0'; } catch (e) { return '0.0.0'; }
    }
    case 'plugin:app|identifier': return 'com.kurogames.wuwatappo';
    case 'plugin:app|tauri_version': return '2.0.0';

    /* 事件 */
    case 'plugin:event|listen': {
      /* 必须返回 preload 注册监听器时用的 handler id。
         以前这里用独立自增的 unlistenSeq，两套小整数会碰撞，前端 unlisten
         时 preload 会误删别的事件（尤其是 cat-panel-state）的监听器，
         表现为「左侧栏目有时候点不动」。 */
      const id = (args && args.handler !== undefined) ? args.handler : unlistenSeq++;
      if (args.event === 'cat-panel-state' && lastPanelFrame && sender) {
        // panel 晚注册时立即回放主窗口最新一帧
        setTimeout(() => {
          try { sender.send('tauri-event', { event: 'cat-panel-state',
                                            payload: lastPanelFrame, target: null }); }
          catch (e) {}
        }, 80);
      }
      return id;
    }
    case 'plugin:event|unlisten': return null;
    case 'plugin:event|emit':
      if (args.event === 'cat-panel-state') {
        const fp = args.payload || {};
        /* 折叠状态只认 set_panel_window_collapsed 命令。主窗口前端推的帧里
           collapsed 恒为 true（官方 Rust 侧另有语义），照单全收会让面板一加载
           就被锁进收起态 → 左侧栏目变纯图标、点击不再发 tab-click。 */
        lastPanelFrame = normalizeFrame(Object.assign({}, fp, { collapsed: panelCollapsed }));
        broadcast(args.event, lastPanelFrame);
      } else {
        /* cat-settings-* 不回发给发送方：前端收到自己发出的事件会再 emit 一次，
           形成每秒数百次的无限回环（实测日志 30 万条、CPU 持续占用，
           也是「透明效果一直触发」的根因）。 */
        if (/^cat-settings-/.test(String(args.event || ''))) {
          broadcast(args.event, args.payload, undefined, sender ? sender.id : null);
        } else {
          broadcast(args.event, args.payload);
        }
        /* 页签切换由主进程直接推权威帧。官方 Rust 侧由主窗口回推状态帧，
           Electron 里主窗口可能还没注册监听/被节流，导致点击后 UI 不动
           （用户反馈「左侧栏目有时候点不动」）。这里补一帧并在 120ms 后
           再补一帧，覆盖主窗口稍后到达的旧 tab 帧。 */
        const actionPayload = args.payload || {};
        if (process.env.WUWAPET_DEBUG_IPC && args.event === 'cat-panel-action') {
          console.log('[panel-action]', JSON.stringify(actionPayload).slice(0, 200));
        }
        /* 「收起/展开」是 tab-click(toggle)，不调用 set_panel_window_collapsed。
           主窗口持续推的状态帧里 collapsed 恒为 true（官方另有语义），不能拿它
           当折叠依据，否则面板一加载就被锁进收起态。这里把 toggle 动作当开关，
           由主进程维护权威状态并同步窗口尺寸。 */
        if (args.event === 'cat-panel-action' && actionPayload.type === 'tab-click' &&
            actionPayload.key === 'toggle') {
          setPanelCollapsed(!panelCollapsed);
          lastPanelFrame = buildSynthPanelFrame({ collapsed: panelCollapsed });
          if (panelWin && !panelWin.isDestroyed()) {
            panelWin.webContents.send('tauri-event', {
              event: 'cat-panel-state', payload: lastPanelFrame, target: 'panel' });
          }
        }
        if (args.event === 'cat-panel-action' &&
            actionPayload.type === 'tab-click' && actionPayload.key &&
            actionPayload.key !== 'toggle') {
          if (tabClickTimer) { clearTimeout(tabClickTimer); tabClickTimer = null; }
          const pushFrame = () => {
            lastPanelFrame = buildSynthPanelFrame({
              activeTab: actionPayload.key,
              collapsed: panelCollapsed,
            });
            if (panelWin && !panelWin.isDestroyed()) {
              panelWin.webContents.send('tauri-event', {
                event: 'cat-panel-state', payload: lastPanelFrame, target: 'panel' });
            }
          };
          pushFrame();
          tabClickTimer = setTimeout(() => { tabClickTimer = null; pushFrame(); }, 120);
        }
        // ---- 官方 Rust 端的设置桥接（Electron 等价复现）----
        // 面板设置页发的是 `cat-settings-*`，主窗口前端并不监听它们（那是给 Rust 的）。
        // 主窗口真正监听的是托盘用的 `tray-set-*`，且 payload 是裸数字。
        // 少了这段桥接，设置页的「透明度 / 大小」滑杆对桌宠完全无效。
        const sp = args.payload || {};
        if (args.event === 'cat-settings-pet-scale') {
          const v = Number(sp.petScale);
          /* 值去重：前端可能因为 tray-set-* 回声反复 emit 同一个值 */
          if (Number.isFinite(v) && v !== lastBridgedScale) {
            lastBridgedScale = v; broadcast('tray-set-pet-scale', v);
          }
        } else if (args.event === 'cat-settings-opacity') {
          const v = Number(sp.opacityPercent);
          if (Number.isFinite(v) && v !== lastBridgedOpacity) {
            lastBridgedOpacity = v; broadcast('tray-set-window-opacity', v);
          }
        } else if (args.event === 'cat-settings-game-mode') {
          /* 设置页开关只发事件、不调用 set_game_mode；主进程必须同步，
             否则开关看起来勾上了，桌宠却仍可交互、也不从截屏中隐藏。
             F4 / set_game_mode 自己广播的事件回来时 enabled 相同，守卫会挡住回环。 */
          const raw = sp.enabled !== undefined ? sp.enabled
                    : (sp.value !== undefined ? sp.value : (sp.payload && sp.payload.enabled));
          const enabled = !!raw;
          if (enabled !== gameMode) {
            gameMode = enabled;
            applyGameMode();
            const c = server.readCfg(); c.game_mode = enabled; server.writeCfg(c);
          }
        }
        // 官方 tt() 只在主窗口判定「面板已打开」时推帧；Electron 由主进程开窗口，
        // 主窗口无此状态，所以由主进程补推。
        // 注意：只有「列表本身变了」的动作才需要补推（新建/删除预设）。
        // 换装/应用预设时面板本地状态已是新的，用 lastPanelFrame 回推反而会把选中态退回去。
        const action = args.event === 'cat-panel-action' && args.payload
          ? String(args.payload.type || '') : '';
        if (['create-preset', 'delete-preset'].includes(action)) {
          setTimeout(async () => {
            cachedPresets = await fetchPresets();
            const fresh = buildSynthPanelFrame({ presetList: cachedPresets });
            lastPanelFrame = fresh;
            if (panelWin && !panelWin.isDestroyed()) {
              panelWin.webContents.send('tauri-event', {
                event: 'cat-panel-state', payload: fresh, target: 'panel' });
            }
          }, 350);
        }
      }
      return null;
    case 'plugin:event|emit_to': broadcast(args.event, args.payload, args.target); return null;

    /* 多窗口：真实 Electron 窗口 */
    case 'open_panel_window':
      /* 页签广播统一由 openPanel 处理（重开立即广播、新建随首帧广播一次）。
         以前这里额外延迟 1500ms 再广播一次，会覆盖用户在这 1.5 秒内点击的
         页签，表现为「打开面板后马上点别的栏目没反应」。 */
      openPanel((args.payload && args.payload.tab) || null);
      return null;
    case 'close_panel_window':
      if (panelWin && !panelWin.isDestroyed()) panelWin.close();
      return null;
    case 'raise_panel_window_above_pets':
      if (panelWin && !panelWin.isDestroyed()) panelWin.moveTop();
      return null;
    case 'open_about_window': openAuxWindow('about', '#/about'); return null;
    case 'open_login_window': openAuxWindow('login', '#/login'); return null;
    case 'open_update_window': openAuxWindow('update', '#/update'); return null;
    case 'open_oss_notice_window': openAuxWindow('oss', '#/oss-notice'); return null;

    /* 窗口显隐：官方前端隐藏/唤起桌宠走这两个命令，主进程的 petVisible 要同步 */
    case 'plugin:window|hide': {
      const w = sender ? BrowserWindow.fromWebContents(sender) : null;
      if (w && !w.isDestroyed()) {
        w.hide();
        if (w === mainWin) petVisible = false;
      }
      return null;
    }
    case 'plugin:window|show': {
      const w = sender ? BrowserWindow.fromWebContents(sender) : null;
      if (w && !w.isDestroyed()) {
        w.show();
        if (w === mainWin) petVisible = true;
      }
      return null;
    }

    /* 窗口查询（按调用方 webContents 解析所属窗口，并转成 Physical 物理像素以匹配 Ht()） */
    case 'plugin:window|scale_factor': {
      const w = (sender ? BrowserWindow.fromWebContents(sender) : null) || mainWin;
      if (w && !w.isDestroyed()) {
        return (screen.getDisplayMatching(w.getBounds()) || screen.getPrimaryDisplay()).scaleFactor || 1;
      }
      return screen.getPrimaryDisplay().scaleFactor || 1;
    }
    case 'plugin:window|inner_size':
    case 'plugin:window|outer_size': {
      const w = (sender ? BrowserWindow.fromWebContents(sender) : null) || BrowserWindow.getFocusedWindow() || mainWin;
      if (!w || w.isDestroyed()) return PH({ width: 1280, height: 900 });
      const b = w.getBounds();
      const sf = (screen.getDisplayMatching(b) || screen.getPrimaryDisplay()).scaleFactor || 1;
      return PH({ width: Math.round(b.width * sf), height: Math.round(b.height * sf) });
    }
    case 'plugin:window|inner_position':
    case 'plugin:window|outer_position': {
      const w = (sender ? BrowserWindow.fromWebContents(sender) : null) || BrowserWindow.getFocusedWindow() || mainWin;
      if (!w || w.isDestroyed()) return PH({ x: 0, y: 0 });
      const b = w.getBounds();
      const sf = (screen.getDisplayMatching(b) || screen.getPrimaryDisplay()).scaleFactor || 1;
      return PH({ x: Math.round(b.x * sf), y: Math.round(b.y * sf) });
    }
    case 'plugin:window|available_monitors': return screen.getAllDisplays().map(displayInfo);
    case 'plugin:window|current_monitor': return displayInfo(screen.getDisplayMatching(mainWin.getBounds()));
    case 'plugin:window|primary_monitor': return displayInfo(screen.getPrimaryDisplay());
    case 'plugin:window|monitor_from_point': return displayInfo(screen.getDisplayNearestPoint({x:Math.round(args.x),y:Math.round(args.y)}));
    case 'switch_local_display': cycleDisplay(); return true;
    case 'plugin:window|get_all_windows': return ['main', ...(panelWin && !panelWin.isDestroyed() ? ['panel'] : [])];
    case 'plugin:window|is_visible': return petVisible;
    case 'plugin:window|is_fullscreen': return false;
    case 'plugin:window|is_maximized': return false;
    case 'plugin:window|is_decorated': return false;
    case 'plugin:window|is_resizable': return false;
    case 'plugin:window|title': return 'Wuwa Tappo';
    case 'plugin:webview|get_all_webviews': return [];
    case 'plugin:webview|webview_size': return handleInvoke('plugin:window|inner_size', {}, evt);
    case 'plugin:webview|webview_position': return handleInvoke('plugin:window|inner_position', {}, evt);

    /* 桌面几何 */
    case 'get_main_desktop_safe_area': {
      const wa = screen.getPrimaryDisplay().workArea;
      const d = screen.getPrimaryDisplay().bounds;
      return { insets: { left: wa.x - d.x, top: wa.y - d.y,
                         right: (d.x + d.width) - (wa.x + wa.width),
                         bottom: (d.y + d.height) - (wa.y + wa.height) },
               autoHideEdge: null, foregroundFullscreen: false };
    }
    case 'get_main_taskbar_insets': return handleInvoke('get_main_desktop_safe_area', {}).insets;
    case 'get_boot_diagnostics': return {};

    /* 命中区域：官方前端（index-Bnvk7pUn.js CAT-PASSTHROUGH）主动同步。
       regions 元素 {memberId,left,top,width,height}（窗口内 DIP）；
       windowPassthrough=true 时整窗穿透（宠物隐藏等场景）。 */
    case 'set_main_hit_region': {
      const payload = args.payload || {};
      hitRegions = Array.isArray(payload.regions) ? payload.regions : [];
      windowPassthrough = !!payload.windowPassthrough;
      return null;
    }
    /* 右键桌宠：官方 Rust 侧弹原生上下文菜单，Electron 用 Menu.popup 等价复现。
       缺 case 会打 UNIMPLEMENTED，右键也毫无反馈。 */
    case 'popup_main_dock_context_menu': {
      try {
        Menu.buildFromTemplate([
          { label: '背包', click: () => openPanel('bag') },
          { label: '图鉴', click: () => openPanel('atlas') },
          { label: '设置', click: () => openPanel('setting') },
          { type: 'separator' },
          { label: petVisible ? '隐藏桌宠 (F9)' : '显示桌宠 (F9)', click: () => togglePet() },
          { label: '切换屏幕 (F8)', click: () => cycleDisplay() },
          { type: 'separator' },
          { label: '退出', click: () => app.quit() },
        ]).popup({ window: mainWin || undefined });
      } catch (e) {}
      return null;
    }
    /* 诊断：验收脚本读命中/拖动状态 */
    case 'debug_hit_state':
      return {
        dragActive, petVisible, lastIgnore, windowPassthrough,
        hitRegionCount: hitRegions.length, domRegions, gameMode, shapeSig, shapeBroken, mouseHookCount,
        keyEventCount,
        workerAlive: !!pollProc, workerPid: pollProc ? pollProc.pid : null, workerRestarts: pollRestarts,
        workerLastEventAgo: lastHookTime ? Date.now() - lastHookTime : null,
        visible: mainWin ? mainWin.isVisible() : null,
        panelCollapsed,
        panelBounds: (panelWin && !panelWin.isDestroyed()) ? panelWin.getBounds() : null,
        swallowMouseCount, swallowMouseCountTrue,
        hitPoll: { ticks: hitTickCount, avgGap: hitTickCount > 1 ? +(hitGapSum / (hitTickCount - 1)).toFixed(1) : 0, maxGap: hitGapMax },
        hitRegions,
        cursor: screen.getCursorScreenPoint(),
        bounds: mainWin && !mainWin.isDestroyed() ? mainWin.getBounds() : null,
      };
    /* 诊断：模拟一次全局点击（与 PS worker 走完全相同的分发路径）
       用于在不依赖 OS 注入的环境下验证计数/交互链路 */
    case 'debug_simulate_click': {
      if (mainWin && !mainWin.isDestroyed()) {
        const px = gameMode ? -99999 : 100;
        const py = gameMode ? -99999 : 100;
        ['press', 'release'].forEach((action) => {
          mainWin.webContents.send('tauri-event', {
            event: 'mouse-button',
            payload: { button: 'left', action, x: px, y: py, memberId: null },
            target: null,
          });
        });
      }
      return null;
    }
    /* 设置面板「切换屏幕」按钮（等价 F8） */
    /* 同步当前所在显示器的命中/穿透状态（不能切屏！切屏仅由 F8 / 托盘负责） */
    case 'sync_main_window_to_current_monitor':
      if (mainWin && !mainWin.isDestroyed()) {
        rescueIfOffscreen();
        lastIgnore = null;
        lastHitInside = null;
      }
      return null;
    /* 游戏模式开关（F4 / 设置面板 / 验收脚本共用） */
    case 'debug_set_game_mode':
    case 'set_game_mode': {
      gameMode = !!(args && (args.enabled !== undefined ? args.enabled : args.payload && args.payload.enabled));
      applyGameMode();
      const c = server.readCfg(); c.game_mode = gameMode; server.writeCfg(c);
      broadcast('cat-settings-game-mode', { enabled: gameMode });
      return gameMode;
    }
    /* 诊断：形状复位（万一裁剪异常，恢复成覆盖窗口的整块形状） */
    case 'debug_reset_shape':
      if (mainWin && !mainWin.isDestroyed()) {
        const b = mainWin.getBounds();
        try { mainWin.setShape([{ x: 0, y: 0, width: b.width, height: b.height }]); shapeSig = ''; } catch (e) {}
      }
      return null;
    /* 诊断：验收脚本把窗口归位，避免注入测试跨屏 */
    case 'debug_move_window':
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.setPosition(args.payload ? args.payload.x : 100, args.payload ? args.payload.y : 100);
      }
      return null;
    case 'set_panel_window_collapsed': {
      if (process.env.WUWAPET_DEBUG_IPC) console.log('[collapsed-cmd]', JSON.stringify(args).slice(0, 200));
      /* 官方前端两种参数形态都出现过：裸 {collapsed} 与 {payload:{collapsed}} */
      const cp = (args && args.payload && typeof args.payload === 'object') ? args.payload : args;
      const collapsed = !!(cp && cp.collapsed);
      setPanelCollapsed(collapsed);
      if (panelWin && !panelWin.isDestroyed() && lastPanelFrame) {
        panelWin.webContents.send('tauri-event', {
          event: 'cat-panel-state', payload: lastPanelFrame, target: 'panel' });
      }
      return null;
    }

    /* 状态
       is_force_update_locked 必须为 false：前端 Me()=isForceUpdateLocked()
       为 true 时会禁掉所有点击交互（mouse-button 的 press 分支被 !Me() 短路，
       Rc 首行 return）——这是「点宠物没反应」的根因。 */
    case 'is_force_update_locked': return false;
    /* is_devtools_hotkeys_build 必须为 false：为 true 时前端 bc() 把全局
       key-press 的 F5 当 devtools 热键 → window.location.reload() 重载桌宠
       （全局键盘事件接入后，在游戏里按 F5 会把桌宠重启并把计数水合清零）。
       官方正式包该值为 false。 */
    case 'is_devtools_hotkeys_build': return false;
    case 'is_internal_testing_build':
    case 'is_elevated_autostart_enabled':
    case 'is_installed_app_running': return true;
    case 'plugin:autostart|is_enabled': return loginItemEnabled();
    case 'plugin:autostart|enable': setLoginItem(true); return null;
    case 'plugin:autostart|disable': setLoginItem(false); return null;
    /* 点击计数存取：必须真实落盘（见 readClickCache 注释）。
       load_cumulative 以对象返回 {count, cuid, environment}，environment
       必须与前端 CLICK_CACHE_ENVIRONMENT 一致，否则 ve() 拒绝并按 0 处理。 */
    case 'load_key_press_count': return loadKeyPressCount(args);
    case 'load_cumulative_click_count': return loadCumulativeClick(args);
    case 'save_key_press_count': {
      const n = Math.floor(Number(args && args.count));
      if (Number.isFinite(n) && n >= 0) {
        const environment = String(args.environment || '');
        const count = args.force ? n : Math.max(n, loadKeyPressCount({environment}));
        writeClickCache({ keyPress: { count, environment } });
      }
      return null;
    }
    case 'save_cumulative_click_count': {
      const n = Math.floor(Number(args && args.count));
      if (Number.isFinite(n) && n >= 0) {
        writeClickCache({ cumulative: {
          count: n,
          cuid: String((args && args.cuid) || ''),
          environment: String((args && args.environment) || ''),
        } });
      }
      return null;
    }
    case 'get_maintenance_notice_payload': return null;
    /* 维护公告 / 更新快照：前端初始化与「检查更新」都会调用，缺 case 会打
       UNIMPLEMENTED 并让更新态初始化走异常分支。本地复刻版没有服务端，
       返回「无公告 / 无更新快照」即可。 */
    case 'has_maintenance_notice': return false;
    case 'get_app_update_detail': return null;
    /* 前端 Tauri SDK 用带前缀的名字（前面已有 case），测试/兼容层可能用裸名 */
    case 'get_all_windows': return [];
    case 'get_all_webviews': return [];
    /* KuroData 埋点初始化会真实调用这个命令；缺 case 时每轮都打 UNIMPLEMENTED。
       只用于埋点公共属性，返回平台信息即可（不采集任何隐私数据）。 */
    case 'get_track_os_info':
      return { os: 'Windows', osVersion: require('os').release(), arch: process.arch };
    case 'get_silent_nsis_status':
    case 'get_silent_nsis_uninstall_status': return { status: 'idle' };

    case 'plugin:opener|open_url':
      if (args.url) shell.openExternal(args.url).catch(() => {});
      return null;

    /* 写操作：记录，不产生副作用 */
    case 'plugin:window|set_focusable':
    case 'plugin:window|set_title':
    case 'plugin:window|set_always_on_top':
    case 'sync_native_menu':
    case 'write_app_log':
    case 'show_toast_overlay':
    case 'set_elevated_autostart':
    case 'ensure_main_taskbar_icon':
    case 'set_main_force_cursor_ignore':
    case 'set_main_window_fullscreen_shell':
    case 'set_overlay_cursor':
    case 'set_native_input_cursor':
    case 'apply_main_window_position':
    case 'open_or_exit':
    case 'plugin:process|restart':
      return null;

    /* 前端命中宠物/按钮后会调用它（An(true)）—— 作为点击链路探针计数 */
    case 'set_main_swallow_mouse':
      swallowMouseCount++;
      if (args && args.enabled) swallowMouseCountTrue++;
      return null;

    case 'plugin:path|resolve_directory': return app.getPath('userData');
    case 'plugin:resources|close': return null;

    default:
      // 未知命令不报错（保持前端可用），但打印出来便于审计缺口
      if (process.env.WUWAPET_DEBUG_IPC) console.warn('[ipc] UNIMPLEMENTED:', cmd);
      return null;
  }
}

ipcMain.on('persist-click-sync', (e, count) => {
  try {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid click count');
    const previous = readClickCache().keyPress || {};
    writeClickCache({keyPress:{count, environment:previous.environment || 'cn-cn-prod'}});
    e.returnValue = {ok:true};
  } catch (error) { logUnhandledError('click-persist', error); e.returnValue = {ok:false,error:String(error.message)}; }
});

ipcMain.on('get-boot-cfg-sync', (e) => {
  try { e.returnValue = { game_mode: !!server.readCfg().game_mode }; }
  catch (err) { e.returnValue = { game_mode: !!gameMode }; }
});

ipcMain.handle('tauri-invoke', (e, cmd, args) => {
  try { return handleInvoke(cmd, args, e); }
  catch (err) { console.error('[invoke]', cmd, err); return null; }
});

/* ---------------- 托盘 / 热键 ---------------- */
function createTray() {
  try {
    const iconPath = path.join(RES_ROOT, 'official_ui', 'app', 'app-icon.png');
    if (!fs.existsSync(iconPath)) return;
    const icon = nativeImage.createFromPath(iconPath).resize({ width: 20, height: 20 });
    tray = new Tray(icon);
    tray.setToolTip('Wuwa Tappo');
    const menu = Menu.buildFromTemplate([
      { label: '背包', click: () => openPanel('bag') },
      { label: '图鉴', click: () => openPanel('atlas') },
      { label: '设置', click: () => openPanel('setting') },
      { type: 'separator' },
      { label: '隐藏/显示桌宠 (F9)', click: togglePet },
      { label: '使用说明', click: () => {
          const fp = path.join(RES_ROOT, 'official_ui', 'app', '使用说明.txt');
          if (fs.existsSync(fp)) shell.openPath(fp);
          else shell.openPath(path.join(RES_ROOT, '使用说明.txt'));
        } },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => openPanel('bag'));
    /* 首次运行给一次托盘提示，告诉新用户入口在哪 */
    try {
      const marker = path.join(app.getPath('userData'), '.welcomed');
      if (!fs.existsSync(marker)) {
        tray.displayBalloon({
          title: 'WuwaPet 已启动',
          content: '左键托盘图标打开背包，F9 隐藏桌宠，右键查看更多菜单。',
        });
        fs.writeFileSync(marker, String(Date.now()));
      }
    } catch (e) {}
  } catch (e) { console.warn('[tray]', e.message); }
}

/* ---------------- 开机自启（真实写注册表，不是摆设） ---------------- */
function loginItemEnabled() {
  /* 一律以应用配置为准。打包版以前读系统登录项，安装程序/旧版本残留的
     登录项会返回 true，前端进入设置页就用它把 localStorage 的 launchAtLogin
     悄悄改成 true（用户明明关了自启），造成配置被单方面覆盖。 */
  try { return !!server.readCfg().autostart; } catch (e) { return false; }
}

function setLoginItem(on) {
  const cfg = server.readCfg();
  cfg.autostart = !!on;
  server.writeCfg(cfg);
  if (!app.isPackaged) return;                                // 开发态只记配置
  try {
    app.setLoginItemSettings({
      openAtLogin: !!on,
      path: process.execPath,
      args: [],
    });
  } catch (e) { console.warn('[autostart]', e.message); }
}

function togglePet() {
  petVisible = !petVisible;
  /* 显示时若窗口已完全移出所有显示器（此前被拖丢），自动拉回主屏右下角 */
  if (petVisible) rescueIfOffscreen();
  if (mainWin && !mainWin.isDestroyed()) {
    if (petVisible) mainWin.show(); else mainWin.hide();
  }
  // 官方 `listenSettingsPassthrough` 读的是 payload.enabled
  broadcast('cat-settings-passthrough', { enabled: !petVisible });
}

/* 显示兜底：show:false 窗口的 ready-to-show 在部分场景不触发，
   这里无条件 1.5s 兜底显示（domRegions 首报会提前触发，此为保险） */
/** 切到下一台显示器（官方「显示屏幕 / F8 快捷键切换」）
 *  窗口移到目标屏 workArea 的右下角，并广播 monitor-switched 让前端重算位置与缩放。
 *  注意：前端收到 monitor-switched 后只重算/重绘，不会 relocate 回原屏。 */
function cycleDisplay() {
  if (!mainWin || mainWin.isDestroyed()) return;
  const displays = screen.getAllDisplays();
  if (displays.length < 2) return;
  const cur = screen.getDisplayMatching(mainWin.getBounds());
  let idx = displays.findIndex((d) => d.id === cur.id);
  if (idx < 0) idx = 0;
  const next = displays[(idx + 1) % displays.length];
  if (dragActive) { dragActive = false; stopWindowDrag(); }
  // Recreate the protected rendering surface and lay out the actual pet on the new viewport.
  mainWin.setContentProtection(false);
  mainWin.setBounds({...next.workArea});
  domRegions = []; hitRegions = []; shapeSig = ''; shapeLastAt = 0;
  try { mainWin.setShape([]); } catch(e) {}
  lastIgnore = null; lastHitInside = null;
  mainWin.setAlwaysOnTop(true, 'screen-saver');
  if (petVisible) mainWin.showInactive();
  mainWin.webContents.invalidate();
  mainWin.webContents.executeJavaScript(`
    window.dispatchEvent(new Event('cat-main-window-bounds-changed'));
    window.dispatchEvent(new CustomEvent('cat-main-window-layout', {detail:{reason:'corner-applied'}}));
  `).catch(e => logUnhandledError('display-layout', e));
  setTimeout(() => {
    if (!mainWin || mainWin.isDestroyed()) return;
    applyGameMode();
    mainWin.webContents.invalidate();
  }, 150);

}

function registerShortcuts() {
  globalShortcut.register('F9', togglePet);
  globalShortcut.register('F8', cycleDisplay);
  globalShortcut.register('F4', () => {
    const cfg = server.readCfg();
    cfg.game_mode = !cfg.game_mode;
    server.writeCfg(cfg);
    gameMode = !!cfg.game_mode;
    applyGameMode();
    broadcast('cat-settings-game-mode', { enabled: cfg.game_mode });
  });
}

/* ---------------- 启动 ---------------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // 热启动：程序已在运行再双击图标 → 先把隐藏的桌宠叫回来，再打开背包面板
  app.on('second-instance', () => {
    console.log('[hot-start] 检测到二次启动：petVisible=', petVisible);
    if (!petVisible) togglePet();
    openPanel('bag');
    if (mainWin && !mainWin.isDestroyed() && petVisible) mainWin.showInactive();
  });

  app.whenReady().then(async () => {
    try {
      httpServer = await server.start();
    } catch (e) {
      console.error('[server] 启动失败', e);
      // 端口已占用说明已有实例在服务，继续用之
    }
    // The standalone app only talks to its own loopback service, including websocket/beacon requests.
    const {isAllowedRequest, localAssetRedirect} = require('./privacy');
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const redirectURL = localAssetRedirect(details.url, server.PORT);
      callback(redirectURL ? {redirectURL} : {cancel: !isAllowedRequest(details.url, server.PORT)});
    });
    createMainWindow();
    createTray();
    registerShortcuts();
  setTimeout(() => showMainWindowSoon(), 1500);

    if (process.env.WUWAPET_DEBUG_PANEL) {
      setTimeout(async () => {
        const p = openPanel('bag');
        setTimeout(async () => {
          try {
            const img = await p.webContents.capturePage();
            fs.writeFileSync(process.env.WUWAPET_DEBUG_PANEL, img.toPNG());
          } catch (e) {}
        }, 7000);
      }, 3000);
    }
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (httpServer) { try { httpServer.close(); } catch (e) {} }
  });
  app.on('window-all-closed', (e) => e.preventDefault()); // 托盘常驻
}
