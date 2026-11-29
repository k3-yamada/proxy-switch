/**
 * ProxySwitch E2E: 実 Chromium に拡張を読み込み、ローカルに立てた
 * 簡易 HTTP プロキシ (通常用と認証用) とオリジンサーバーで検証する。
 * - プロファイル適用 → プロキシ経由でテストページが開ける (プロキシ側の
 *   リクエスト記録で経由を確認)
 * - 直接接続への切替ではプロキシを通らない
 * - PAC スクリプトの適用と、設定ページでの解決プレビュー
 * - 死活チェックの OK / NG 判定と、チェック後の適用状態の復元
 * - 認証プロキシ: 正しい認証情報で開け、プロキシが Authorization を受ける
 *
 * テストページは test.example というホスト名で開く。127.0.0.1 宛ては
 * ブラウザがプロキシをバイパスしてしまうためで、直接接続時の解決は
 * Chromium の --host-resolver-rules で 127.0.0.1 に向け、プロキシ側でも
 * test.example を 127.0.0.1 のオリジンへ読み替える。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PORT = 9371;
const ORIGIN_PORT = 18080;
const PROXY_PORT = 18081;
const AUTH_PROXY_PORT = 18082;
const AUTH2_PROXY_PORT = 18083;
const AUTH_USER = 'e2euser';
const AUTH_PASS = 'e2epass';

/* ============ テスト用サーバー ============ */

const originStats = { hits: 0 };
const origin = http.createServer((req, res) => {
  originStats.hits++;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('<html><head><title>origin</title></head><body>PROXY-TARGET-OK ' + req.url + '</body></html>');
});

function makeProxy(port, auth, realm) {
  const stats = { hits: 0, lastAuth: null, lastUrl: null };
  const server = http.createServer((req, res) => {
    stats.hits++;
    stats.lastUrl = req.url;
    if (auth) {
      const got = req.headers['proxy-authorization'] || null;
      stats.lastAuth = got;
      const expect = 'Basic ' + Buffer.from(auth.user + ':' + auth.pass).toString('base64');
      if (got !== expect) {
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="' + (realm || 'e2e') + '"' });
        res.end('proxy auth required');
        return;
      }
    }
    let target;
    try { target = new URL(req.url); } catch {
      res.writeHead(400); res.end('bad request'); return;
    }
    const fwd = http.request({
      hostname: target.hostname === TEST_HOST ? '127.0.0.1' : target.hostname,
      port: target.port || 80,
      path: target.pathname + target.search, method: req.method,
      headers: { host: target.host }
    }, (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    });
    fwd.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('upstream error'); });
    req.pipe(fwd);
  });
  return { server, stats };
}
const proxy = makeProxy(PROXY_PORT, null);
const authProxy = makeProxy(AUTH_PROXY_PORT, { user: AUTH_USER, pass: AUTH_PASS }, 'e2e-a');
/* 誤パスワード検証用。realm とポートが違うので、Chrome の認証キャッシュが
   正しい認証情報を持っている1台目と混ざらない。 */
const auth2Proxy = makeProxy(AUTH2_PROXY_PORT, { user: AUTH_USER, pass: AUTH_PASS }, 'e2e-b');

const TEST_HOST = 'test.example';

/* ============ CDP ハーネス ============ */

function findChrome() {
  const candidates = [process.env.CHROME_BIN].filter(Boolean);
  const pwRoot = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwRoot)) {
    for (const d of fs.readdirSync(pwRoot).sort().reverse()) {
      if (/^chromium-\d+$/.test(d)) candidates.push(path.join(pwRoot, d, 'chrome-linux', 'chrome'));
    }
  }
  candidates.push('/opt/meta-chromium/chrome', 'google-chrome', 'chromium');
  for (const c of candidates) {
    if (c.includes('/') && fs.existsSync(c)) return c;
  }
  return 'chromium';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitJson(url, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch { /* 起動待ち */ }
    await sleep(200);
  }
  throw new Error('DevTools エンドポイントに接続できません: ' + url);
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error('ページ内評価エラー: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
    }
    return r.result.value;
  }
}

async function connect(url) {
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }).then((r) => r.json());
  const ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return { cdp, ws };
}

async function waitFor(cdp, expr, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      if (await cdp.evaluate(expr)) return true;
    } catch { /* 遷移中 */ }
    await sleep(200);
  }
  return false;
}

/* ============ 本体 ============ */

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log('ok -', name);
  else { failures++; console.log('NG -', name, extra); }
}

const markerUrl = (tag) => `http://${TEST_HOST}:${ORIGIN_PORT}/marker?tag=${tag}`;

await new Promise((r) => origin.listen(ORIGIN_PORT, '127.0.0.1', r));
await new Promise((r) => proxy.server.listen(PROXY_PORT, '127.0.0.1', r));
await new Promise((r) => authProxy.server.listen(AUTH_PROXY_PORT, '127.0.0.1', r));
await new Promise((r) => auth2Proxy.server.listen(AUTH2_PROXY_PORT, '127.0.0.1', r));

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyswitch-e2e-'));
const chrome = spawn(findChrome(), [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profileDir}`,
  `--disable-extensions-except=${root}`,
  `--load-extension=${root}`,
  `--host-resolver-rules=MAP ${TEST_HOST} 127.0.0.1`,
  'about:blank',
], { stdio: 'ignore' });

try {
  await waitJson(`http://127.0.0.1:${PORT}/json/version`);

  let extId = null;
  for (let i = 0; i < 30 && !extId; i++) {
    const targets = await waitJson(`http://127.0.0.1:${PORT}/json/list`);
    const sw = targets.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
    if (sw) extId = sw.url.split('/')[2];
    else await sleep(200);
  }
  check('拡張機能が読み込まれ service worker が起動した', !!extId);

  const opt = await connect(`chrome-extension://${extId}/options.html`);
  await waitFor(opt.cdp, `!!window.ProxySwitch && document.readyState === 'complete'`);

  /* 1. フォームからプロファイルを作成 (DOM 駆動) */
  await opt.cdp.evaluate(`{
    document.getElementById('newBtn').click();
    document.getElementById('fName').value = 'E2Eプロキシ';
    document.getElementById('fType').value = 'http';
    document.getElementById('fType').dispatchEvent(new Event('change'));
    document.getElementById('fHost').value = '127.0.0.1';
    document.getElementById('fPort').value = '${PROXY_PORT}';
    document.getElementById('profileForm').requestSubmit();
  }`);
  const formSaved = await waitFor(opt.cdp,
    `document.getElementById('formMessage').textContent.includes('保存しました')`);
  check('設定ページのフォームからプロファイルを保存できた', formSaved);

  /* 2. 残りのプロファイルを storage 経由で用意 */
  const ids = await opt.cdp.evaluate(`(async () => {
    var PS = window.ProxySwitch;
    var mk = function (input) {
      var v = PS.validateProfile(input);
      if (!v.ok) throw new Error(v.errors.join('/'));
      var p = v.profile; p.id = PS.makeId(); return p;
    };
    var cur = await chrome.storage.local.get('profiles');
    var list = cur.profiles || [];
    var direct = mk({ name: 'E2E直接', type: 'direct' });
    var dead = mk({ name: 'E2E死活NG', type: 'http', host: '127.0.0.1', port: 59999 });
    var auth = mk({ name: 'E2E認証', type: 'http', host: '127.0.0.1', port: ${AUTH_PROXY_PORT},
                    username: '${AUTH_USER}', password: '${AUTH_PASS}' });
    var authBad = mk({ name: 'E2E認証NG', type: 'http', host: '127.0.0.1', port: ${AUTH2_PROXY_PORT},
                    username: '${AUTH_USER}', password: 'wrong-pass' });
    var pac = mk({ name: 'E2EPAC', type: 'pac_script',
      pacScript: 'function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:${PROXY_PORT}"; }' });
    var fixed = list.find(function (p) { return p.name === 'E2Eプロキシ'; });
    await chrome.storage.local.set({ profiles: list.concat([direct, dead, auth, authBad, pac]) });
    await chrome.storage.local.set({ settings: { testUrl: '${markerUrl('health')}' } });
    return { fixed: fixed.id, direct: direct.id, dead: dead.id, auth: auth.id, authBad: authBad.id, pac: pac.id };
  })()`);
  check('テスト用プロファイル一式を用意した', !!ids.fixed);

  /* 3. ポップアップから固定プロキシを適用 */
  const pop = await connect(`chrome-extension://${extId}/popup.html`);
  await waitFor(pop.cdp, `document.querySelectorAll('.profile').length >= 6`);
  await pop.cdp.evaluate(`[...document.querySelectorAll('.profile')]
    .find(b => b.textContent.includes('E2Eプロキシ')).click()`);
  const applied = await waitFor(pop.cdp,
    `document.getElementById('currentName').textContent === 'E2Eプロキシ'`);
  check('ポップアップからプロファイルを適用できた', applied);
  const mode1 = await pop.cdp.evaluate(`chrome.proxy.settings.get({}).then(s => s.value.mode)`);
  check('proxy 設定のモードが fixed_servers', mode1 === 'fixed_servers', String(mode1));

  /* 4. プロキシ経由でテストページが開ける */
  const page = await connect('about:blank');
  const proxyBefore = proxy.stats.hits;
  await page.cdp.send('Page.navigate', { url: markerUrl('fixed') });
  const viaProxy = await waitFor(page.cdp, `document.body && document.body.innerText.includes('PROXY-TARGET-OK')`);
  check('プロキシ経由でテストページが開けた', viaProxy);
  check('プロキシがリクエストを受けた', proxy.stats.hits > proxyBefore,
    `before=${proxyBefore} after=${proxy.stats.hits}`);

  /* 5. 直接接続ではプロキシを通らない */
  await pop.cdp.evaluate(`[...document.querySelectorAll('.profile')]
    .find(b => b.textContent.includes('E2E直接')).click()`);
  await waitFor(pop.cdp, `document.getElementById('currentName').textContent === 'E2E直接'`);
  const proxyBefore2 = proxy.stats.hits;
  await page.cdp.send('Page.navigate', { url: markerUrl('direct') });
  const directOk = await waitFor(page.cdp, `document.body && document.body.innerText.includes('PROXY-TARGET-OK')`);
  check('直接接続でテストページが開けた', directOk);
  check('直接接続ではプロキシを通らなかった', proxy.stats.hits === proxyBefore2,
    `before=${proxyBefore2} after=${proxy.stats.hits}`);

  /* 6. 死活チェック OK (固定プロキシ) と NG (デッドポート)、復元確認 */
  const proxyBeforeHc = proxy.stats.hits;
  const hcOk = await opt.cdp.evaluate(
    `chrome.runtime.sendMessage({ type: 'healthCheck', id: '${ids.fixed}' })`);
  check('死活チェック: 正常なプロキシは OK', !!(hcOk && hcOk.ok && hcOk.result.status === 'ok'),
    JSON.stringify(hcOk));
  check('死活チェック: テスト URL への fetch がプロキシを通った', proxy.stats.hits > proxyBeforeHc,
    `before=${proxyBeforeHc} after=${proxy.stats.hits}`);
  check('死活チェック: 応答時間が数値で返る', !!(hcOk && typeof hcOk.result.ms === 'number' && hcOk.result.ms >= 0));
  const hcNg = await opt.cdp.evaluate(
    `chrome.runtime.sendMessage({ type: 'healthCheck', id: '${ids.dead}' })`);
  check('死活チェック: デッドポートは NG', !!(hcNg && hcNg.ok && hcNg.result.status === 'ng'),
    JSON.stringify(hcNg));
  const modeAfter = await opt.cdp.evaluate(`chrome.proxy.settings.get({}).then(s => s.value.mode)`);
  check('死活チェック後に適用状態 (直接接続) が復元された', modeAfter === 'direct', String(modeAfter));

  /* 7. 認証プロキシ: 正しい認証情報で開け、Authorization が届く */
  await opt.cdp.evaluate(`chrome.runtime.sendMessage({ type: 'applyProfile', id: '${ids.auth}' })`);
  await page.cdp.send('Page.navigate', { url: markerUrl('auth') });
  const authOk = await waitFor(page.cdp, `document.body && document.body.innerText.includes('PROXY-TARGET-OK')`);
  check('認証プロキシ経由でテストページが開けた', authOk);
  const expectAuth = 'Basic ' + Buffer.from(AUTH_USER + ':' + AUTH_PASS).toString('base64');
  check('プロキシが正しい Proxy-Authorization を受けた', authProxy.stats.lastAuth === expectAuth,
    String(authProxy.stats.lastAuth));

  /* 8. 認証プロキシ: 誤ったパスワードでは開けない */
  await opt.cdp.evaluate(`chrome.runtime.sendMessage({ type: 'applyProfile', id: '${ids.authBad}' })`);
  await page.cdp.send('Page.navigate', { url: markerUrl('authbad') });
  await sleep(3000);
  const badText = await page.cdp.evaluate(`document.body ? document.body.innerText : ''`).catch(() => '');
  check('誤ったパスワードではテストページが開けない', !String(badText).includes('PROXY-TARGET-OK'));

  /* 9. PAC スクリプトの適用でプロキシ経由になる */
  await opt.cdp.evaluate(`chrome.runtime.sendMessage({ type: 'applyProfile', id: '${ids.pac}' })`);
  const pacMode = await opt.cdp.evaluate(`chrome.proxy.settings.get({}).then(s => s.value.mode)`);
  check('PAC 適用時のモードが pac_script', pacMode === 'pac_script', String(pacMode));
  const proxyBefore3 = proxy.stats.hits;
  await page.cdp.send('Page.navigate', { url: markerUrl('pac') });
  const pacOk = await waitFor(page.cdp, `document.body && document.body.innerText.includes('PROXY-TARGET-OK')`);
  check('PAC 経由でテストページが開けた', pacOk);
  check('PAC 経由でもプロキシがリクエストを受けた', proxy.stats.hits > proxyBefore3);

  /* 10. PAC 解決プレビュー (設定ページ、sandbox 経由) */
  await opt.cdp.evaluate(`{
    document.getElementById('newBtn').click();
    document.getElementById('fType').value = 'pac_script';
    document.getElementById('fType').dispatchEvent(new Event('change'));
    document.getElementById('fPacScript').value =
      'function FindProxyForURL(url, host) { if (shExpMatch(host, "*.example.com")) return "PROXY 127.0.0.1:${PROXY_PORT}"; return "DIRECT"; }';
    document.getElementById('previewUrl').value = 'https://www.example.com/path';
    document.getElementById('previewBtn').click();
  }`);
  const previewOk = await waitFor(opt.cdp,
    `document.getElementById('previewResult').textContent.includes('PROXY 127.0.0.1:${PROXY_PORT}')`);
  check('PAC プレビューが sandbox 経由で結果を返した', previewOk,
    await opt.cdp.evaluate(`document.getElementById('previewResult').textContent`));

  /* 11. エクスポート / インポート (UI 経由) */
  await opt.cdp.evaluate(`document.getElementById('exportBtn').click()`);
  const exported = await opt.cdp.evaluate(`document.getElementById('ioText').value`);
  let exportOk = false;
  try {
    const j = JSON.parse(exported);
    exportOk = j.app === 'ProxySwitch' && Array.isArray(j.profiles) && j.profiles.length >= 6 &&
      j.profiles.every((p) => p.password === '');
  } catch { /* JSON でない */ }
  check('エクスポート JSON (パスワード除外) が得られた', exportOk);
  await opt.cdp.evaluate(`{
    document.getElementById('ioText').value = JSON.stringify({
      app: 'ProxySwitch', version: 1,
      profiles: [{ name: 'E2E取込', type: 'socks5', host: 'socks.example.com', port: 1080 }]
    });
    document.getElementById('importBtn').click();
  }`);
  const imported = await waitFor(opt.cdp,
    `document.getElementById('ioMessage').textContent.includes('1 件を取り込みました')`);
  check('インポートでプロファイルが取り込めた', imported,
    await opt.cdp.evaluate(`document.getElementById('ioMessage').textContent`));

  pop.ws.close(); opt.ws.close(); page.ws.close();
} finally {
  chrome.kill('SIGKILL');
  fs.rmSync(profileDir, { recursive: true, force: true });
  origin.close(); proxy.server.close(); authProxy.server.close(); auth2Proxy.server.close();
}

console.log(failures === 0 ? '\nE2E: all passed' : `\nE2E: ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
