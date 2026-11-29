import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PS = require('../lib.js');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok -', name);
}

/* プロファイル検証の基本 */
test('validate: 正常な HTTP プロファイル', () => {
  const v = PS.validateProfile({ name: '社内', type: 'http', host: 'proxy.example.com', port: 8080 });
  assert.equal(v.ok, true);
  assert.equal(v.profile.host, 'proxy.example.com');
  assert.equal(v.profile.port, 8080);
});

test('validate: 名前が空だとエラー', () => {
  const v = PS.validateProfile({ name: '  ', type: 'http', host: 'h.example.com', port: 80 });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('名前')));
});

test('validate: 直接接続はホスト不要', () => {
  const v = PS.validateProfile({ name: '直接', type: 'direct' });
  assert.equal(v.ok, true);
});

/* proxy 設定オブジェクトの生成 */
test('config: HTTP は fixed_servers + singleProxy', () => {
  const c = PS.buildProxyConfig({ type: 'http', host: 'p.example.com', port: 8080, bypass: [] });
  assert.equal(c.mode, 'fixed_servers');
  assert.deepEqual(c.rules.singleProxy, { scheme: 'http', host: 'p.example.com', port: 8080 });
  assert.equal(c.rules.bypassList, undefined);
});

test('config: バイパスがあれば bypassList が付く', () => {
  const c = PS.buildProxyConfig({ type: 'https', host: 'p.example.com', port: 8443, bypass: ['*.example.com'] });
  assert.deepEqual(c.rules.bypassList, ['*.example.com']);
  assert.equal(c.rules.singleProxy.scheme, 'https');
});

test('config: SOCKS5 と SOCKS4 のスキームが区別される', () => {
  assert.equal(PS.buildProxyConfig({ type: 'socks5', host: 'h', port: 1080 }).rules.singleProxy.scheme, 'socks5');
  assert.equal(PS.buildProxyConfig({ type: 'socks4', host: 'h', port: 1080 }).rules.singleProxy.scheme, 'socks4');
});

test('config: 直接接続は mode direct', () => {
  assert.deepEqual(PS.buildProxyConfig({ type: 'direct' }), { mode: 'direct' });
});

test('config: PAC URL と PAC スクリプト', () => {
  assert.deepEqual(
    PS.buildProxyConfig({ type: 'pac_url', pacUrl: 'https://e.com/a.pac' }),
    { mode: 'pac_script', pacScript: { url: 'https://e.com/a.pac' } });
  const c = PS.buildProxyConfig({ type: 'pac_script', pacScript: 'function FindProxyForURL(u,h){return "DIRECT";}' });
  assert.equal(c.mode, 'pac_script');
  assert.ok(c.pacScript.data.includes('FindProxyForURL'));
});

/* バイパスリスト */
test('bypass: 改行とカンマ区切り、重複除去', () => {
  const r = PS.parseBypassList('example.com\n*.example.com, example.com\n');
  assert.deepEqual(r.entries, ['example.com', '*.example.com']);
  assert.deepEqual(r.errors, []);
});

test('bypass: <local> と CIDR が通る', () => {
  const r = PS.parseBypassList('<local>\n192.168.0.0/16');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.entries, ['<local>', '192.168.0.0/16']);
});

/* PAC */
const PAC = 'function FindProxyForURL(url, host) {' +
  ' if (shExpMatch(host, "*.example.com")) return "PROXY 127.0.0.1:8080";' +
  ' return "DIRECT"; }';

test('pac: 検証が通る', () => {
  assert.equal(PS.validatePacScript(PAC).ok, true);
});

test('pac: プレビューで PROXY が返る', () => {
  const r = PS.resolvePacPreview(PAC, 'https://www.example.com/a');
  assert.deepEqual(r, { ok: true, result: 'PROXY 127.0.0.1:8080' });
});

test('pac: プレビューで DIRECT が返る', () => {
  const r = PS.resolvePacPreview(PAC, 'https://other.org/');
  assert.deepEqual(r, { ok: true, result: 'DIRECT' });
});

test('pac: isInNet と dnsResolve (IPリテラル)', () => {
  const pac = 'function FindProxyForURL(url, host) {' +
    ' if (isInNet(host, "192.168.0.0", "255.255.0.0")) return "DIRECT";' +
    ' return "PROXY 10.0.0.1:3128"; }';
  assert.equal(PS.resolvePacPreview(pac, 'http://192.168.1.5/').result, 'DIRECT');
  assert.equal(PS.resolvePacPreview(pac, 'http://8.8.8.8/').result, 'PROXY 10.0.0.1:3128');
});

/* エクスポート / インポート */
test('io: ラウンドトリップ (パスワード除外)', () => {
  const profiles = [PS.validateProfile({
    name: 'A', type: 'http', host: 'p.example.com', port: 8080,
    username: 'user1', password: 'secret'
  }).profile];
  const text = PS.exportProfiles(profiles, { includePasswords: false });
  const parsed = JSON.parse(text);
  assert.equal(parsed.app, 'ProxySwitch');
  assert.equal(parsed.profiles[0].password, '');
  const imp = PS.parseImport(text, [], () => 0.5);
  assert.equal(imp.ok, true);
  assert.equal(imp.profiles.length, 1);
  assert.equal(imp.profiles[0].name, 'A');
  assert.ok(imp.profiles[0].id.length > 0);
});

test('io: パスワード込みエクスポートでは残る', () => {
  const profiles = [PS.validateProfile({
    name: 'A', type: 'http', host: 'p.example.com', port: 8080,
    username: 'user1', password: 'secret'
  }).profile];
  const parsed = JSON.parse(PS.exportProfiles(profiles, { includePasswords: true }));
  assert.equal(parsed.profiles[0].password, 'secret');
});

test('io: 壊れた JSON はエラー', () => {
  const imp = PS.parseImport('{not json', []);
  assert.equal(imp.ok, false);
  assert.ok(imp.errors.length > 0);
  assert.equal(imp.profiles.length, 0);
});

/* サマリー */
test('summary: 種類ごとに表示が変わる', () => {
  assert.ok(PS.profileSummary({ type: 'direct' }).includes('直接'));
  assert.ok(PS.profileSummary({ type: 'socks5', host: 'h', port: 1080, username: '' }).includes('SOCKS5'));
  assert.ok(PS.profileSummary({ type: 'http', host: 'h', port: 80, username: 'u' }).includes('認証あり'));
});

console.log('\nAll ' + passed + ' tests passed.');
