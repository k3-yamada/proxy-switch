import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const PS = require('../lib.js');

let passed = 0;
const failed = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok -', name);
  } catch (e) {
    failed.push(name);
    console.log('NG -', name, '::', e.message.split('\n')[0]);
  }
}

/* ポートの端 */
test('port: 0 は範囲外', () => {
  assert.equal(PS.parsePort(0).ok, false);
  assert.equal(PS.validateProfile({ name: 'x', type: 'http', host: 'h.example.com', port: 0 }).ok, false);
});
test('port: 65536 は範囲外、65535 は可', () => {
  assert.equal(PS.parsePort(65536).ok, false);
  assert.equal(PS.parsePort(65535).ok, true);
});
test('port: 文字列・空白・小数・負数', () => {
  assert.equal(PS.parsePort('abc').ok, false);
  assert.equal(PS.parsePort('').ok, false);
  assert.equal(PS.parsePort(3.14).ok, false);
  assert.equal(PS.parsePort(-1).ok, false);
  assert.deepEqual(PS.parsePort(' 8080 '), { ok: true, port: 8080 });
});

/* ホストの端 */
test('host: スキームとパスとポート付きを正規化', () => {
  assert.equal(PS.normalizeHost('HTTP://Proxy.Example.com:8080/path'), 'proxy.example.com');
  assert.equal(PS.normalizeHost('proxy.example.com/'), 'proxy.example.com');
});
test('host: 空はプロファイル検証でエラー', () => {
  const v = PS.validateProfile({ name: 'x', type: 'http', host: '   ', port: 80 });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('ホスト')));
});
test('host: ワイルドカードや空白入りは不正', () => {
  assert.equal(PS.isValidHost('*.example.com'), false);
  assert.equal(PS.isValidHost('exa mple.com'), false);
  assert.equal(PS.isValidHost('foo_bar.com'), false);
  assert.equal(PS.isValidHost('192.168.1.1'), true);
  assert.equal(PS.isValidHost('localhost'), true);
});

/* 種別の混同 */
test('type: 未知の種別と大文字はエラー', () => {
  assert.equal(PS.validateProfile({ name: 'x', type: 'socks' }).ok, false);
  assert.equal(PS.validateProfile({ name: 'x', type: 'SOCKS5', host: 'h', port: 1 }).ok, false);
  assert.equal(PS.validateProfile({ name: 'x', type: 'socks5', host: 'h.example.com', port: 1080 }).ok, true);
});

/* 名前の長さ */
test('name: 50文字は可、51文字はエラー', () => {
  assert.equal(PS.validateProfile({ name: 'a'.repeat(50), type: 'direct' }).ok, true);
  assert.equal(PS.validateProfile({ name: 'a'.repeat(51), type: 'direct' }).ok, false);
});

/* 認証の組み合わせ */
test('auth: パスワードのみはエラー、ユーザー名のみは可', () => {
  assert.equal(PS.validateProfile({ name: 'x', type: 'http', host: 'h.example.com', port: 80, password: 'p' }).ok, false);
  assert.equal(PS.validateProfile({ name: 'x', type: 'http', host: 'h.example.com', port: 80, username: 'u' }).ok, true);
});

/* PAC の端 */
test('pac: 文法エラー (括弧の不一致) を検出', () => {
  const v = PS.validatePacScript('function FindProxyForURL(url, host) { return "DIRECT"; ');
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('文法エラー')));
});
test('pac: FindProxyForURL が無いとエラー', () => {
  const v = PS.validatePacScript('function Other(url, host) { return "DIRECT"; }');
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.includes('FindProxyForURL')));
});
test('pac: 空スクリプトはエラー', () => {
  assert.equal(PS.validatePacScript('').ok, false);
  assert.equal(PS.validatePacScript('   ').ok, false);
});
test('pac: 実行時例外はプレビューでエラーになる', () => {
  const r = PS.resolvePacPreview('function FindProxyForURL(url, host) { throw new Error("boom"); }', 'https://example.com/');
  assert.equal(r.ok, false);
  assert.ok(r.error.includes('実行時エラー'));
});
test('pac: 文字列以外を返すとエラー', () => {
  const r = PS.resolvePacPreview('function FindProxyForURL(url, host) { return 42; }', 'https://example.com/');
  assert.equal(r.ok, false);
});
test('pac: 不正なテスト URL はエラー', () => {
  const r = PS.resolvePacPreview('function FindProxyForURL(url, host) { return "DIRECT"; }', 'not a url');
  assert.equal(r.ok, false);
});
test('pac: dnsDomainIs / isPlainHostName / localHostOrDomainIs', () => {
  const pac = 'function FindProxyForURL(url, host) {' +
    ' if (localHostOrDomainIs(host, "www.example.com")) return "LOCAL";' +
    ' if (isPlainHostName(host)) return "PLAIN";' +
    ' if (dnsDomainIs(host, ".example.com")) return "DOMAIN";' +
    ' return "DIRECT"; }';
  assert.equal(PS.resolvePacPreview(pac, 'http://intranet/').result, 'PLAIN');
  assert.equal(PS.resolvePacPreview(pac, 'http://www/').result, 'LOCAL');
  assert.equal(PS.resolvePacPreview(pac, 'http://www.example.com/').result, 'LOCAL');
  assert.equal(PS.resolvePacPreview(pac, 'http://api.example.com/').result, 'DOMAIN');
  assert.equal(PS.resolvePacPreview(pac, 'http://other.org/').result, 'DIRECT');
});
test('pac: shExpMatch の ? とドットのエスケープ', () => {
  assert.equal(PS.shExpMatch('abc', 'a?c'), true);
  assert.equal(PS.shExpMatch('a.c', 'a.c'), true);
  assert.equal(PS.shExpMatch('axc', 'a.c'), false);
});
test('pac: isInNet の不正なマスクは false', () => {
  assert.equal(PS.isInNet('192.168.1.1', '192.168.0.0', 'bad'), false);
  assert.equal(PS.isInNet('192.168.1.1', '192.168.0.0', '255.255.0.0'), true);
  assert.equal(PS.isInNet('192.169.1.1', '192.168.0.0', '255.255.0.0'), false);
});

/* バイパスの端 */
test('bypass: ワイルドカードの位置', () => {
  assert.equal(PS.validateBypassEntry('*.example.com').ok, true);
  assert.equal(PS.validateBypassEntry('example.*.com').ok, false);
  assert.equal(PS.validateBypassEntry('exam*ple.com').ok, false);
});
test('bypass: CIDR の端', () => {
  assert.equal(PS.validateBypassEntry('192.168.0.0/16').ok, true);
  assert.equal(PS.validateBypassEntry('10.0.0.0/8').ok, true);
  assert.equal(PS.validateBypassEntry('192.168.0.0/33').ok, false);
  assert.equal(PS.validateBypassEntry('999.1.1.0/24').ok, false);
  assert.equal(PS.validateBypassEntry('192.168.0.0/').ok, false);
});
test('bypass: ポート付きと大文字の <LOCAL>', () => {
  assert.equal(PS.validateBypassEntry('example.com:8080').ok, true);
  assert.equal(PS.validateBypassEntry('example.com:99999').ok, false);
  assert.deepEqual(PS.validateBypassEntry('<LOCAL>'), { ok: true, entry: '<local>' });
});
test('bypass: セミコロン区切りも解釈する', () => {
  const r = PS.parseBypassList('a.example.com;b.example.com');
  assert.deepEqual(r.entries, ['a.example.com', 'b.example.com']);
  assert.deepEqual(r.errors, []);
});
test('bypass: 不正なエントリはエラーに残り、正しいものは入る', () => {
  const r = PS.parseBypassList('good.example.com\nbad host!\n192.168.0.0/16');
  assert.deepEqual(r.entries, ['good.example.com', '192.168.0.0/16']);
  assert.equal(r.errors.length, 1);
});

/* PAC URL の端 */
test('pac_url: スキームなしと ftp はエラー、http は可', () => {
  assert.equal(PS.validateProfile({ name: 'x', type: 'pac_url', pacUrl: 'example.com/a.pac' }).ok, false);
  assert.equal(PS.validateProfile({ name: 'x', type: 'pac_url', pacUrl: 'ftp://example.com/a.pac' }).ok, false);
  assert.equal(PS.validateProfile({ name: 'x', type: 'pac_url', pacUrl: 'http://example.com/a.pac' }).ok, true);
});

/* インポートの端 */
test('import: 一部が不正でも正しい分は取り込み、エラーが残る', () => {
  const text = JSON.stringify({ app: 'ProxySwitch', version: 1, profiles: [
    { name: 'ok1', type: 'direct' },
    { name: '', type: 'direct' },
    { name: 'ok2', type: 'socks5', host: 's.example.com', port: 1080 }
  ] });
  const r = PS.parseImport(text, [], () => 0.5);
  assert.equal(r.profiles.length, 2);
  assert.equal(r.errors.length, 1);
  assert.equal(r.ok, false);
});
test('import: 名前の重複は連番を付ける', () => {
  const text = JSON.stringify({ app: 'ProxySwitch', version: 1, profiles: [
    { name: '社内', type: 'direct' },
    { name: '社内', type: 'direct' }
  ] });
  const r = PS.parseImport(text, [{ name: '社内' }], () => 0.5);
  assert.deepEqual(r.profiles.map((p) => p.name), ['社内 (2)', '社内 (3)']);
  assert.equal(r.warnings.length, 2);
});
test('import: profiles が配列でない、要素が文字列、はエラーになっても落ちない', () => {
  assert.equal(PS.parseImport('{"app":"ProxySwitch","profiles":{}}', []).ok, false);
  const r = PS.parseImport('{"app":"ProxySwitch","profiles":["x",null]}', []);
  assert.equal(r.profiles.length, 0);
  assert.equal(r.errors.length, 2);
});
test('import: 他アプリの JSON は警告付きで取り込む', () => {
  const r = PS.parseImport('{"app":"Other","profiles":[{"name":"a","type":"direct"}]}', [], () => 0.5);
  assert.equal(r.profiles.length, 1);
  assert.equal(r.warnings.length, 1);
});
test('import: 認証パスワードの往復 (含める場合)', () => {
  const profiles = [PS.validateProfile({
    name: 'A', type: 'http', host: 'p.example.com', port: 8080, username: 'u', password: 'pw'
  }).profile];
  const text = PS.exportProfiles(profiles, { includePasswords: true });
  const r = PS.parseImport(text, [], () => 0.5);
  assert.equal(r.profiles[0].password, 'pw');
  assert.equal(r.profiles[0].username, 'u');
});

console.log('\nedge-lib: ' + passed + ' passed, ' + failed.length + ' failed.');
if (failed.length) { console.log('failed:', failed.join(' | ')); process.exit(1); }
