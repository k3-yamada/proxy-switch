/**
 * ProxySwitch edge E2E: 設定ページの検証エラー表示など、端の UI 挙動を
 * 実 Chromium で確認する。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PORT = 9373;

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

async function waitFor(cdp, expr, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      if (await cdp.evaluate(expr)) return true;
    } catch { /* 遷移中 */ }
    await sleep(200);
  }
  return false;
}

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log('ok -', name);
  else { failures++; console.log('NG -', name, extra); }
}

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxyswitch-edge-'));
const chrome = spawn(findChrome(), [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profileDir}`,
  `--disable-extensions-except=${root}`,
  `--load-extension=${root}`,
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
  check('拡張機能が読み込まれた', !!extId);

  const opt = await connect(`chrome-extension://${extId}/options.html`);
  await waitFor(opt.cdp, `!!window.ProxySwitch && document.readyState === 'complete'`);

  /* 1. ポート範囲外はエラー表示され保存されない */
  await opt.cdp.evaluate(`{
    document.getElementById('newBtn').click();
    document.getElementById('fName').value = 'ポート不正';
    document.getElementById('fHost').value = 'proxy.example.com';
    document.getElementById('fPort').value = '70000';
    document.getElementById('profileForm').requestSubmit();
  }`);
  const portErr = await waitFor(opt.cdp,
    `!document.getElementById('formErrors').hidden && document.getElementById('formErrors').textContent.includes('ポート')`);
  check('ポート範囲外でエラーが表示される', portErr);
  const count1 = await opt.cdp.evaluate(`chrome.storage.local.get('profiles').then(r => (r.profiles || []).length)`);
  check('不正なプロファイルは保存されていない', count1 === 0, String(count1));

  /* 2. 空ホストはエラー */
  await opt.cdp.evaluate(`{
    document.getElementById('fPort').value = '8080';
    document.getElementById('fHost').value = '';
    document.getElementById('profileForm').requestSubmit();
  }`);
  const hostErr = await waitFor(opt.cdp,
    `document.getElementById('formErrors').textContent.includes('ホストを入力')`);
  check('空ホストでエラーが表示される', hostErr);

  /* 3. バイパスの不正エントリはエラー */
  await opt.cdp.evaluate(`{
    document.getElementById('fHost').value = 'proxy.example.com';
    document.getElementById('fBypass').value = 'ok.example.com\\nbad host!';
    document.getElementById('profileForm').requestSubmit();
  }`);
  const bypassErr = await waitFor(opt.cdp,
    `document.getElementById('formErrors').textContent.includes('バイパス')`);
  check('バイパスの不正エントリでエラーが表示される', bypassErr);

  /* 4. 正常に保存 → 同名は二重登録できない */
  await opt.cdp.evaluate(`{
    document.getElementById('fBypass').value = '';
    document.getElementById('profileForm').requestSubmit();
  }`);
  const saved = await waitFor(opt.cdp,
    `document.getElementById('formMessage').textContent.includes('保存しました')`);
  check('正常な入力では保存できる', saved);
  await opt.cdp.evaluate(`{
    document.getElementById('newBtn').click();
    document.getElementById('fName').value = 'ポート不正';
    document.getElementById('fHost').value = 'other.example.com';
    document.getElementById('fPort').value = '8080';
    document.getElementById('profileForm').requestSubmit();
  }`);
  const dupErr = await waitFor(opt.cdp,
    `document.getElementById('formErrors').textContent.includes('同じ名前')`);
  check('同じ名前のプロファイルはエラーになる', dupErr);
  const count2 = await opt.cdp.evaluate(`chrome.storage.local.get('profiles').then(r => (r.profiles || []).length)`);
  check('同名の二重登録はされていない', count2 === 1, String(count2));

  /* 5. PAC の文法エラーはプレビューで表示される (sandbox) */
  await opt.cdp.evaluate(`{
    document.getElementById('newBtn').click();
    document.getElementById('fType').value = 'pac_script';
    document.getElementById('fType').dispatchEvent(new Event('change'));
    document.getElementById('fPacScript').value = 'function FindProxyForURL(url, host) { return "DIRECT"; ';
    document.getElementById('previewUrl').value = 'https://example.com/';
    document.getElementById('previewBtn').click();
  }`);
  const pacErr = await waitFor(opt.cdp,
    `document.getElementById('previewResult').textContent.includes('エラー')`);
  check('PAC 文法エラーがプレビューに表示される', pacErr,
    await opt.cdp.evaluate(`document.getElementById('previewResult').textContent`));

  /* 6. PAC に FindProxyForURL が無い場合は保存できない */
  await opt.cdp.evaluate(`{
    document.getElementById('fName').value = 'PAC不正';
    document.getElementById('fPacScript').value = 'var x = 1;';
    document.getElementById('profileForm').requestSubmit();
  }`);
  const pacSaveErr = await waitFor(opt.cdp,
    `document.getElementById('formErrors').textContent.includes('FindProxyForURL')`);
  check('FindProxyForURL が無い PAC は保存時にエラー', pacSaveErr);

  /* 7. 壊れた JSON のインポートはエラーメッセージが出る */
  await opt.cdp.evaluate(`{
    document.getElementById('ioText').value = '{broken json';
    document.getElementById('importBtn').click();
  }`);
  const impErr = await waitFor(opt.cdp,
    `document.getElementById('ioMessage').textContent.includes('エラー')`);
  check('壊れた JSON のインポートでエラーが表示される', impErr,
    await opt.cdp.evaluate(`document.getElementById('ioMessage').textContent`));
  const count3 = await opt.cdp.evaluate(`chrome.storage.local.get('profiles').then(r => (r.profiles || []).length)`);
  check('壊れたインポートで件数は変わらない', count3 === 1, String(count3));

  opt.ws.close();
} finally {
  chrome.kill('SIGKILL');
  fs.rmSync(profileDir, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nedge E2E: all passed' : `\nedge E2E: ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
