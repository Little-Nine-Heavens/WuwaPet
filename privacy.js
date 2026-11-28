"use strict";
function isAllowedRequest(url, port) {
  try {
    const u = new URL(url);
    if (["devtools:", "chrome-devtools:", "data:", "blob:"].includes(u.protocol)) return true;
    return u.protocol === "http:" && u.hostname === "127.0.0.1" && Number(u.port) === Number(port);
  } catch (_) { return false; }
}
function localAssetRedirect(url, port) {
  try {
    const u = new URL(url);
    let pathname = null;
    if (u.hostname === 'download-mc-wuwatappo.kurogames-global.com' && /^https?:$/.test(u.protocol)) pathname = '/mock-assets' + u.pathname;
    if (u.hostname === '127.0.0.1' && u.protocol === 'http:' && /^\/(mock-assets|official\/assets)\//.test(u.pathname)) pathname = u.pathname;
    if (!pathname) return null;
    const target = 'http://127.0.0.1:' + port + pathname + u.search;
    return target === url ? null : target;
  } catch (_) { return null; }
}
module.exports = {isAllowedRequest, localAssetRedirect};
