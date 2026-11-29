/**
 * ProxySwitch ストア用スクリーンショット生成 (1280x800)
 * 実 Chromium に拡張を読み込み、サンプルのプロファイルと死活チェック結果を
 * 入れた設定ページを撮影して store-assets/screenshot-1.png に保存する。
 * サンプルのプロファイル名・ホストはすべて架空のものです。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PORT = 9375;

function findChrome() {
  const candidates = [process.env.CHROME_BIN].filter(Boolean);
  const pwRoot = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwRoot)) {
    for (const d of fs.readdirSync(pwRoot).sort().reverse()) {
      if (/^chromium-\d+$/.test(d)) candidates.push(path.join(pwRoot, d, 'chrome-linux', 'chrome'));
    }
  }
  candidates.push('/opt/meta-chromium/chrome', 'google-chrome', 'chromium');
  for (const c of candidates) if (c.includes('/') && fs.existsSync(c)) return c;
  return 'chromium';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitJson(url, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try { const res = await fetch(url); if (res.ok) return await res.json(); } catch { /* 起動待ち */ }
    await sleep(200);
  }
  throw new Error('接続できません: ' + url);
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
    if (r.exceptionDetails) throw new Error('評価エラー: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  }
}

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyswitch-shot-'));
const chrome = spawn(findChrome(), [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profileDir}`,
  `--disable-extensions-except=${root}`, `--load-extension=${root}`,
  '--window-size=1300,900', 'about:blank',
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
  if (!extId) throw new Error('拡張機能が見つかりません');

  const created = await fetch(
    `http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(`chrome-extension://${extId}/options.html`)}`,
    { method: 'PUT' }).then((r) => r.json());
  const ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  for (let i = 0; i < 25; i++) {
    if (await cdp.evaluate('document.readyState').catch(() => '') === 'complete') break;
    await sleep(200);
  }

  const now = Date.now();
  await cdp.evaluate(`(async function () {
    var PS = window.ProxySwitch;
    var mk = function (input) {
      var v = PS.validateProfile(input);
      var p = v.profile; p.id = PS.makeId(); return p;
    };
    var p1 = mk({ name: '社内プロキシ', type: 'http', host: 'proxy.example.co.jp', port: 8080,
                  username: 'yamada', bypass: ['*.internal.example.co.jp', '192.168.0.0/16', '<local>'] });
    var p2 = mk({ name: '検証環境 SOCKS5', type: 'socks5', host: 'socks.example.co.jp', port: 1080 });
    var p3 = mk({ name: '取引先 PAC', type: 'pac_url', pacUrl: 'https://pac.example.co.jp/proxy.pac' });
    var p4 = mk({ name: '直接接続', type: 'direct' });
    var health = {};
    health[p1.id] = { status: 'ok', ms: 212, at: ${now - 5 * 60000}, message: '' };
    health[p2.id] = { status: 'ok', ms: 486, at: ${now - 5 * 60000}, message: '' };
    health[p3.id] = { status: 'ng', ms: 10003, at: ${now - 5 * 60000}, message: 'タイムアウトしました (10秒)' };
    await chrome.storage.local.set({
      profiles: [p1, p2, p3, p4], activeProfileId: p1.id, health: health,
      settings: { testUrl: 'https://example.com/' }
    });
    location.reload();
  })()`);
  for (let i = 0; i < 30; i++) {
    const ready = await cdp.evaluate(
      `document.querySelectorAll('#profileList .card').length === 4 && document.getElementById('fName').value === '社内プロキシ'`
    ).catch(() => false);
    if (ready) break;
    await sleep(200);
  }
  await sleep(400);

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const out = path.join(root, 'store-assets', 'screenshot-1.png');
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('wrote', out);
  ws.close();
} finally {
  chrome.kill('SIGKILL');
  fs.rmSync(profileDir, { recursive: true, force: true });
}
