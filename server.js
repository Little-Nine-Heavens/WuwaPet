/**
 * WuwaPet 本地服务 · Node 版（替代 server.py，Electron 主进程内嵌启动）
 * 只依赖 Node 标准库。资源根目录：开发时=项目根，打包后=process.resourcesPath
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

/* 端口可变：默认 8777，被占用时自动向后找空闲端口（安装到别人机器上很重要） */
let PORT = Number(process.env.WUWAPET_PORT || 8777);
const PORT_MAX_TRIES = 12;
const DEV_ROOT = path.resolve(__dirname, '..');

function detectRoot() {
  if (process.resourcesPath) {
    const p = path.join(process.resourcesPath, 'official_ui', 'app');
    if (fs.existsSync(p)) return process.resourcesPath;
  }
  return DEV_ROOT;
}
const ROOT = detectRoot();
const APP = path.join(ROOT, 'official_ui', 'app');
const ASSETS = path.join(ROOT, 'assets');
const MOCK = path.join(APP, 'mock');
const DATA_DIR = process.env.WUWAPET_DATA || (() => {
  try { return require('electron').app.getPath('userData'); }
  catch (e) { return ROOT; }
})();
const CFG_PATH = path.join(DATA_DIR, 'pet_config.json');
const PRESETS_PATH = path.join(DATA_DIR, 'presets.json');
const LOG_PATH = path.join(DATA_DIR, 'hook_log.jsonl');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
};

function readJson(fp, fallback) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { return fallback; }
}
let _aliasMap = null;
function assetAlias() {
  if (!_aliasMap) _aliasMap = readJson(path.join(MOCK, 'asset_alias.json'), {});
  return _aliasMap;
}
function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch (e) {}
}

function readCfg() {
  return readJson(CFG_PATH, null) || readJson(CFG_PATH + '.bak', {}) ;
}
function writeCfg(cfg) {
  ensureDataDir();
  const data = JSON.stringify(cfg, null, 1);
  // Commit a complete flushed file; never truncate the live save in place.
  for (const target of [CFG_PATH, CFG_PATH + '.bak']) {
    const tmp = target + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, target);
  }
}

/* ---- 预设（官方契约：/api/frontend/presets 返回 {code:0,data:[...]}） ----
   字段：preset_id / character_asset_id / character_asset_name /
         accessory_asset_id / accessory_asset_name / emotes[] / 各 offset */
function defaultPresets() {
  // 官方新账号预设为空，由用户点「+」创建；这里只负责首次落盘
  return [];
}
function readPresets() {
  let p = readJson(PRESETS_PATH, null);
  if (!Array.isArray(p)) {
    p = defaultPresets();
    writePresets(p);
  }
  return p;
}
function writePresets(list) {
  try {
    ensureDataDir();
    fs.writeFileSync(PRESETS_PATH, JSON.stringify(list, null, 1));
  } catch (e) {}
}
function nextPresetId(list) {
  return list.reduce((mx, x) => Math.max(mx, Number(x.preset_id) || 0), 0) + 1;
}
function resolveAssetName(id, type) {
  const bags = readJson(path.join(MOCK, 'bags_list.json'), []);
  const it = bags.find((x) => Number(x.asset_id) === Number(id) && x.asset_type === type);
  return it ? it.asset_name : '';
}
function hookLog(kind, detail) {
  if (process.env.WUWAPET_DEBUG_IPC !== '1') return;
  try {
    ensureDataDir();
    fs.appendFileSync(LOG_PATH, JSON.stringify({ kind, detail }) + '\n');
  } catch (e) {}
}

const SDK_STUB = `(function(){
  var handlers = {};
  function emit(name, data){
    (handlers[name]||[]).slice().forEach(function(cb){
      try { cb(data); } catch(e) { console.error('[KrSDK stub]', name, e); }
    });
  }
  window.__KUROJSSDKSTATE__ = { viewType: null };
  var MOCK_USER = {
    accessToken: 'mock-local-token', cuid: '1000000000001',
    puid: '1000000000001', userId: '1000000000001',
    userName: '漂泊者', expire_time: String(Date.now() + 365*24*3600*1000)
  };
  window.KrSDK = {
    core: {
      init: function(){ setTimeout(function(){ emit('onInitSccessful'); }, 30); return true; },
      getInitStatus: function(){ return true; },
      openLoginView: function(){
        window.__KUROJSSDKSTATE__.viewType = 'login';
        setTimeout(function(){
          emit('onLoginSuccessful', MOCK_USER);
          window.__KUROJSSDKSTATE__.viewType = null;
          emit('onCloseView');
        }, 120);
      },
      hide: function(){}, close: function(){}
    },
    event: {
      on: function(name, cb){
        (handlers[name] = handlers[name] || []).push(cb);
        if (name === 'onLoginSuccessful' && !window.__KR_MOCK_LOGGED__) {
          window.__KR_MOCK_LOGGED__ = true;
          setTimeout(function(){ emit('onLoginSuccessful', MOCK_USER); }, 400);
        }
      },
      off: function(name, cb){
        if (!handlers[name]) return;
        handlers[name] = handlers[name].filter(function(x){ return x !== cb; });
      }
    }
  };
  window.__KR_SDK_READY__ = true;
  window.dispatchEvent(new Event('kr-sdk-ready'));
})();`;

const DEFAULT_CHARACTER_ID = 1004;   // 对应 bags_list 首个角色
const DEFAULT_ACCESSORY_ID = 0;

const USER_INFO = {
  nickname: '漂泊者', cuid: '1000000000001', puid: '1000000000001',
  player_type: 1, total_click_count: '0', total_click_consume: '0',
  // 官方 create-preset 依赖 userInfo.character.id，缺了会直接拦掉创建
  character: {
    id: DEFAULT_CHARACTER_ID,
    name: '漂泊者（男）・经典系列',
    asset_id: DEFAULT_CHARACTER_ID,
  },
  accessory: null,
  emote: [],
  left_treasure_chest: null,
  right_treasure_chest: null,
};

/** 由本地配置推导「用户形象」。启动时 GET /user/me 走这里，重启后形象才不会丢。 */
function buildUserInfo(cfg) {
  cfg = cfg || {};
  const cid = Number(cfg.id) || DEFAULT_CHARACTER_ID;
  const aid = Number(cfg.accessory_id) || 0;
  const ems = Array.isArray(cfg.emote_slots) ? cfg.emote_slots : [];
  const charName = resolveAssetName(cid, 'character_skin') || USER_INFO.character.name;
  const accName = aid > 0 ? (resolveAssetName(aid, 'accessory') || `配件 #${aid}`) : '';
  const emoteList = ems.map((id) => ({
    id: Number(id), asset_id: Number(id),
    name: resolveAssetName(id, 'emote') || '',
  })).filter((e) => e.id > 0);
  return {
    ...USER_INFO,
    character: { id: cid, asset_id: cid, name: charName },
    accessory: aid > 0 ? { id: aid, asset_id: aid, name: accName } : null,
    emote: emoteList,
    // 官方 `buildAppearance(...)`（内部名 Kt）读的是**平铺字段**：
    //   character_asset_id / character_asset_name / accessory_asset_id /
    //   accessory_asset_name / emote_asset_ids
    // 只给嵌套结构的话，桌宠的配件图层拿不到名字，会 fallback 到内置
    // 的 accessory_1000.png（那张图在画布中央，叠上去正好盖在脸上）。
    character_asset_id: cid,
    character_asset_name: charName,
    accessory_asset_id: aid,
    accessory_asset_name: accName,
    emote_asset_ids: emoteList.map((e) => e.id),
  };
}

/** PUT /user/me/appearance 的返回体（官方 applyAppearanceFromApi 直接吃这个结构） */
function appearanceResponse(data, cfg) {
  const base = buildUserInfo(cfg);
  const cid = Number(data.character_asset_id) || base.character.id;
  const aid = Number(data.accessory_asset_id) || 0;
  const ids = Array.isArray(data.emote_asset_ids) ? data.emote_asset_ids : null;
  const out = {
    ...base,
    character: {
      id: cid, asset_id: cid,
      name: resolveAssetName(cid, 'character_skin') || base.character.name,
    },
  };
  if (aid > 0) {
    out.accessory = {
      id: aid, asset_id: aid,
      name: resolveAssetName(aid, 'accessory') || `配件 #${aid}`,
    };
  } else if ('accessory_asset_id' in data) {
    out.accessory = null;
  }
  if (ids) {
    out.emote = ids.map((id) => ({
      id: Number(id), asset_id: Number(id),
      name: resolveAssetName(id, 'emote') || '',
    })).filter((e) => e.id > 0);
  }
  // 平铺字段与嵌套结构保持同步（官方渲染链路读平铺，UI 读嵌套）
  out.character_asset_id = cid;
  out.character_asset_name = out.character.name;
  out.accessory_asset_id = aid;
  out.accessory_asset_name = out.accessory ? out.accessory.name : '';
  out.emote_asset_ids = out.emote.map((e) => e.id);
  return out;
}

function applyAppearance(data, res) {
  const cfg = readCfg();
  const toInt = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };
  if (data.character_asset_id) {
    const id = toInt(data.character_asset_id);
    if (id > 0) { cfg.id = id; hookLog('appearance-character', String(id)); }
  }
  if ('accessory_asset_id' in data) {
    const id = toInt(data.accessory_asset_id);
    if (id > 0) cfg.accessory_id = id; else delete cfg.accessory_id;
    hookLog('appearance-accessory', String(id));
  }
  if (Array.isArray(data.emote_asset_ids)) {
    const ids = data.emote_asset_ids.map(toInt).filter((x) => x > 0).slice(0, 5);
    cfg.emote_slots = ids;
    hookLog('appearance-emote', JSON.stringify(ids));
  }
  writeCfg(cfg);
  return json(res, 200, { code: 0, data: appearanceResponse(data, cfg) });
}

function applySetting(obj, res) {
  const ev = String(obj.event || '');
  let val = obj.payload;
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    for (const k of ['value', 'enabled', 'opacity', 'percent', 'scale', 'on', 'checked']) {
      if (k in val) { val = val[k]; break; }
    }
  }
  const cfg = readCfg();
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  if (ev.includes('opacity')) {
    const n = num(val); if (n !== null) cfg.pet_opacity = Math.max(20, Math.min(100, Math.round(n)));
  } else if (ev.includes('pet-scale')) {
    const n = num(val); if (n !== null) cfg.pet_scale = Math.max(50, Math.min(200, Math.round(n)));
  } else if (ev.includes('always-show-chest')) cfg.always_show_chest = !!val;
  else if (ev.includes('game-mode')) cfg.game_mode = !!val;
  else if (ev.includes('hover')) cfg.hover_translucent = !!val;
  else if (ev.includes('passthrough')) cfg.disable_drag = !!val;
  writeCfg(cfg);
  hookLog('official-setting', `${ev} = ${val}`);
  return json(res, 200, { ok: true });
}

function json(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function sendFile(res, fp, cache = 'no-cache') {
  let stat;
  try { stat = fs.statSync(fp); } catch (e) { return json(res, 404, { ok: false, path: fp }); }
  if (stat.isDirectory()) return json(res, 404, { ok: false, directory: true });
  const ext = path.extname(fp).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cache,
  });
  const stream = fs.createReadStream(fp);
  stream.on('error', (err) => {
    hookLog('file-stream-error', `${fp}: ${err ? err.message : err}`);
    if (!res.headersSent) {
      try { json(res, 500, { ok: false, error: 'read-error' }); } catch (_) {}
    } else {
      try { res.destroy(err); } catch (_) {}
    }
  });
  res.on('close', () => {
    stream.destroy();
  });
  stream.pipe(res);
}

function safeJoin(base, rel) {
  const p = path.normalize(path.join(base, rel));
  return p.startsWith(path.normalize(base)) ? p : null;
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { resolve({}); }
    });
  });
}

async function handle(req, res) {
  const parsed = new URL(req.url, 'http://127.0.0.1');
  const p = parsed.pathname;
  const method = req.method || 'GET';

  // ---- 选项预检 ----
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  // ---- 基础 ----
  if (p === '/api/health') return json(res, 200, { ok: true });
  if (p === '/' || p === '/index.html') {
    res.writeHead(302, { Location: '/official/' });
    return res.end();
  }

  // ---- 页面Hook 日志 ----
  if (p === '/hook-log' && method === 'POST') {
    const body = await readBody(req);
    hookLog(String(body.type || '?'), JSON.stringify(body.data || null).slice(0, 600));
    return json(res, 200, { ok: true });
  }
  if (p === '/official-event' && method === 'POST') {
    return applySetting(await readBody(req), res);
  }
  if (p === '/mock-api/api/frontend/user/me/appearance' && method === 'PUT') {
    return applyAppearance(await readBody(req), res);
  }

  // ---- 官方 API 契约 ----
  if (p === '/mock-api/api/common/activity-config') {
    return json(res, 200, { code: 0, data: {
      assets_host: `http://127.0.0.1:${PORT}/mock-assets`,
      activity: [], maintenance: false } });
  }
  if (p === '/mock-api/api/frontend/user/me') {
    return json(res, 200, { code: 0, data: buildUserInfo(readCfg()) });
  }
  if (p === '/mock-api/api/frontend/user/renew-token') {
    return json(res, 200, { code: 0, data: {
      token: 'mock-local-token', expire_time: String(Date.now() + 365 * 24 * 3600 * 1000) } });
  }
  if (p === '/mock-api/api/frontend/presets') {
    if (method === 'GET') {
      // 官方 normalizePresetList 要求 data 是数组，不是 {presets:[]}
      return json(res, 200, { code: 0, data: readPresets() });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      const cid = Number(body.character_asset_id) || 0;
      if (cid <= 0) return json(res, 200, { code: 1, data: null, message: '请选择有效的角色形象' });
      const list = readPresets();
      if (list.length >= 5) return json(res, 200, { code: 2, data: null, message: '最多只能保存5个预设，请先删除一个预设' });
      const aid = Number(body.accessory_asset_id) || 0;
      const ids = Array.isArray(body.emote_asset_ids) ? body.emote_asset_ids : [];
      const item = {
        preset_id: nextPresetId(list),
        character_asset_id: cid,
        character_asset_name: resolveAssetName(cid, 'character_skin'),
        ...(aid > 0 ? {
          accessory_asset_id: aid,
          accessory_asset_name: resolveAssetName(aid, 'accessory'),
        } : {}),
        emotes: ids.map((id) => ({
          asset_id: Number(id), asset_name: resolveAssetName(id, 'emote'), x: 0, y: 0,
        })).filter((e) => e.asset_id > 0),
        character_offset_x: 0, character_offset_y: 0,
        character_my_offset_x: 0, character_my_offset_y: 0,
        accessory_offset_x: 0, accessory_offset_y: 0,
        accessory_my_offset_x: 0, accessory_my_offset_y: 0,
      };
      list.push(item);
      writePresets(list);
      hookLog('preset-create', JSON.stringify({ preset_id: item.preset_id, cid, aid }));
      return json(res, 200, { code: 0, data: item });
    }
    if (method === 'DELETE') {
      const body = await readBody(req);
      const pid = Number(body.preset_id || parsed.searchParams.get('preset_id')) || 0;
      const list = readPresets();
      const next = list.filter((x) => Number(x.preset_id) !== pid);
      writePresets(next);
      hookLog('preset-delete', String(pid));
      return json(res, 200, { code: 0, data: { ok: true } });
    }
  }
  if (p === '/mock-api/api/common/atlas') {
    return json(res, 200, { code: 0, data: readJson(path.join(MOCK, 'atlas_common.json'), {}) });
  }
  if (p.startsWith('/mock-api/zimple-api/') || p.startsWith('/mock-api/sdklog')) {
    return json(res, 200, { code: 0, ok: true, data: {} });
  }
  if (p.startsWith('/mock-sdk/')) {
    const body = Buffer.from(SDK_STUB);
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8',
      'Content-Length': body.length, 'Cache-Control': 'no-store' });
    return res.end(body);
  }
  if (p === '/mock-api/api/frontend/bags/list') {
    const items = readJson(path.join(MOCK, 'bags_list.json'), []);
    return json(res, 200, items);
  }
  if (p.startsWith('/mock-api/api/frontend/assets/synthesis') ||
      p.startsWith('/mock-api/api/frontend/redeems/use')) {
    return json(res, 200, { code: 0, data: { ok: true } });
  }
  if (p.startsWith('/mock-api/') || p.startsWith('/mock-external/')) {
    hookLog('mock-' + method, p.slice(0, 300));
    return json(res, 200, { code: 0, ok: true, data: {} });
  }

  // ---- 资产与词典 ----
  if (p === '/mock-assets/app/json-host/dict_host.json') {
    return sendFile(res, path.join(MOCK, 'dict_host.json'));
  }
  if (p === '/mock-assets/app/json-host/appearance_asset_host.json') {
    return json(res, 200, { url: '/mock-assets/app/appearance_asset.json' });
  }
  if (p === '/mock-assets/app/json-host/latest_host.json') {
    return json(res, 200, { url: '' });
  }
  if (p === '/mock-assets/app/appearance_asset.json') {
    return sendFile(res, path.join(ROOT, 'catalog.json'), 'no-store');
  }
  if (p === '/mock-assets/app/atlas_common.json') {
    return sendFile(res, path.join(MOCK, 'atlas_common.json'), 'no-store');
  }
  if (p.startsWith('/mock-assets/app/dict/')) {
    return sendFile(res, path.join(MOCK, 'dict', path.basename(p)), 'no-store');
  }
  if (p.startsWith('/mock-assets/')) {
    const rel = p.slice('/mock-assets/'.length);
    // 官方描述名（role_1407_1004.png）→ 本地 uuid 文件
    // 先查真实文件：内置资源（accessory_1000.png 等）本身已存在，
    // 若被别名表覆盖到不存在的 uuid 文件会产生破图边框。
    const raw = safeJoin(ASSETS, rel);
    if (raw && fs.existsSync(raw)) return sendFile(res, raw, 'public, max-age=86400');
    const alias = assetAlias();
    const mapped = alias[rel] || alias[decodeURIComponent(rel)] || rel;
    const fp = safeJoin(ASSETS, mapped);
    if (fp && fs.existsSync(fp)) return sendFile(res, fp, 'public, max-age=86400');
    // 若 *_atlas/<uuid>.png 缺失，回退到对应的基础目录（emote/character/accessory）
    const atlasFallback = {
      'emote_atlas/': 'emote/',
      'character_atlas/': 'character/',
      'accessory_atlas/': 'accessory/',
    };
    for (const [prefix, targetPrefix] of Object.entries(atlasFallback)) {
      for (const candidate of [rel, mapped]) {
        if (candidate && candidate.startsWith(prefix)) {
          const fb = safeJoin(ASSETS, targetPrefix + candidate.slice(prefix.length));
          if (fb && fs.existsSync(fb)) return sendFile(res, fb, 'public, max-age=86400');
        }
      }
    }
    hookLog('missing-asset', rel.slice(0, 300));
    return json(res, 404, { ok: false, mock: 'missing-asset' });
  }

  // ---- 静态页面 ----
  if (p === '/official' || p === '/official/') {
    return sendFile(res, path.join(APP, 'index.html'));
  }
  if (p.startsWith('/official/')) {
    const fp = safeJoin(APP, p.slice('/official/'.length));
    if (fp) return sendFile(res, fp);
  }
  if (p.startsWith('/assets/')) {
    const fp = safeJoin(ASSETS, p.slice('/assets/'.length));
    if (fp) return sendFile(res, fp, 'public, max-age=86400');
  }
  return json(res, 404, { ok: false, error: 'not-found', path: p });
}

function createServer() {
  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      hookLog('server-error', String(e && e.stack || e).slice(0, 400));
      try { json(res, 500, { ok: false, error: 'internal' }); } catch (_) {}
    });
  });
}

function listenOnce(port) {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', (e) => { try { srv.close(); } catch (_) {} reject(e); });
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

/** 依次尝试 PORT、PORT+1 …，成功后就地更新模块级 PORT（对外通过 getter 暴露） */
async function start() {
  const base = PORT;
  let lastErr = null;
  for (let i = 0; i < PORT_MAX_TRIES; i++) {
    const p = base + i;
    try {
      const srv = await listenOnce(p);
      PORT = p;
      return srv;
    } catch (e) {
      lastErr = e;
      if (e && e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e;
    }
  }
  throw lastErr || new Error('no free port');
}

module.exports = { start, ROOT, APP, ASSETS,
                   readCfg, writeCfg, readPresets, writePresets, resolveAssetName };
/* PORT 用 getter：start() 里可能会改（端口占用自动顺延） */
Object.defineProperty(module.exports, 'PORT', { get: () => PORT, enumerable: true });

if (require.main === module) {
  start().then(() => console.log(`WuwaPet server → http://127.0.0.1:${PORT}`))
         .catch((e) => { console.error(e); process.exit(1); });
}
