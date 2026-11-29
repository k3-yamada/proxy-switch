/**
 * ProxySwitch - 純粋ロジック (DOM/chrome API に依存しない)
 * ブラウザでは window.ProxySwitch、Node では module.exports として読み込める。
 * PAC の評価だけは Function コンストラクタを使うため、拡張ページの CSP では
 * 実行できない。ブラウザでは pac-sandbox.html (sandbox ページ) 経由で使う。
 */
(function (global) {
'use strict';

/* ============ 定数 ============ */

var TYPES = ['http', 'https', 'socks5', 'socks4', 'pac_url', 'pac_script', 'direct'];
var FIXED_TYPES = ['http', 'https', 'socks5', 'socks4'];
var TYPE_LABELS = {
  http: 'HTTP',
  https: 'HTTPS',
  socks5: 'SOCKS5',
  socks4: 'SOCKS4',
  pac_url: 'PAC (URL)',
  pac_script: 'PAC (スクリプト)',
  direct: '直接接続'
};
var SCHEME_MAP = { http: 'http', https: 'https', socks5: 'socks5', socks4: 'socks4' };
var DEFAULT_TEST_URL = 'https://example.com/';
var APP_TAG = 'ProxySwitch';
var EXPORT_VERSION = 1;

/* ============ ID・時刻 ============ */

function makeId(rng) {
  var r = typeof rng === 'function' ? rng : Math.random;
  var s = '';
  for (var i = 0; i < 12; i++) {
    s += 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(r() * 36)];
  }
  return 'p' + s;
}

function pad2(n) { return (n < 10 ? '0' : '') + n; }

function formatDateTime(ts) {
  if (!ts) return '';
  var d = new Date(ts);
  return d.getFullYear() + '/' + pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) +
    ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

/* ============ ホスト・ポートの正規化 ============ */

/**
 * ホスト入力を正規化する。スキーム、パス、ポート、角括弧を取り除き小文字化する。
 * 例: "HTTP://Proxy.Example.com:8080/path" -> "proxy.example.com"
 */
function normalizeHost(raw) {
  var h = String(raw == null ? '' : raw).trim().toLowerCase();
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  h = h.split('/')[0].split('?')[0].split('#')[0];
  if (h.charAt(0) === '[') {
    var close = h.indexOf(']');
    if (close > 0) return h.slice(1, close);
    return h.replace(/^\[|\]$/g, '');
  }
  var m = h.match(/^(.*):(\d+)$/);
  if (m && m[1].indexOf(':') === -1) h = m[1];
  return h;
}

function isValidHost(host) {
  if (!host) return false;
  if (/\s/.test(host)) return false;
  if (host.indexOf(':') !== -1) {
    /* IPv6 リテラル (角括弧なし) */
    return /^[0-9a-f:]+$/.test(host) && host.indexOf('::') !== -1 || /^[0-9a-f:]+$/.test(host);
  }
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host);
}

/** ポート入力を検証する。戻り値: { ok, port?, error? } */
function parsePort(raw) {
  if (raw == null || String(raw).trim() === '') {
    return { ok: false, error: 'ポートを入力してください' };
  }
  var s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    return { ok: false, error: 'ポートは数字で入力してください' };
  }
  var n = parseInt(s, 10);
  if (n < 1 || n > 65535) {
    return { ok: false, error: 'ポートは 1 から 65535 の範囲で入力してください' };
  }
  return { ok: true, port: n };
}

/* ============ バイパスリスト ============ */

function isValidIpv4(ip) {
  var parts = String(ip).split('.');
  if (parts.length !== 4) return false;
  return parts.every(function (p) {
    return /^\d{1,3}$/.test(p) && parseInt(p, 10) <= 255;
  });
}

/** バイパスエントリ1件を検証する。戻り値: { ok, entry?, error? } */
function validateBypassEntry(raw) {
  var e = String(raw == null ? '' : raw).trim().toLowerCase();
  if (e === '') return { ok: false, error: '空のエントリです' };
  if (e === '<local>') return { ok: true, entry: '<local>' };
  var hostPart = e;
  /* CIDR 表記 */
  if (e.indexOf('/') !== -1) {
    var seg = e.split('/');
    if (seg.length !== 2 || !isValidIpv4(seg[0]) || !/^\d{1,2}$/.test(seg[1]) ||
        parseInt(seg[1], 10) > 32) {
      return { ok: false, error: 'CIDR 表記が不正です: ' + e };
    }
    return { ok: true, entry: e };
  }
  /* ポート付き */
  var pm = e.match(/^(.*):(\d+)$/);
  if (pm && pm[1].indexOf(':') === -1) {
    var pr = parsePort(pm[2]);
    if (!pr.ok) return { ok: false, error: 'ポートが不正です: ' + e };
    hostPart = pm[1];
  }
  /* ワイルドカード接頭辞 */
  var hp = hostPart;
  if (hp.slice(0, 2) === '*.') hp = hp.slice(2);
  else if (hp.charAt(0) === '*') hp = hp.slice(1);
  if (hp.indexOf('*') !== -1) {
    return { ok: false, error: 'ワイルドカードの位置が不正です: ' + e };
  }
  if (isValidIpv4(hp)) return { ok: true, entry: e };
  if (!isValidHost(hp)) {
    return { ok: false, error: 'ホスト名の形式が不正です: ' + e };
  }
  return { ok: true, entry: e };
}

/**
 * バイパスリストのテキスト (改行またはカンマ区切り) を解釈する。
 * 戻り値: { entries: [], errors: [] }
 */
function parseBypassList(text) {
  var entries = [];
  var errors = [];
  var seen = {};
  String(text == null ? '' : text).split(/[\n,;]+/).forEach(function (piece) {
    var t = piece.trim();
    if (t === '') return;
    var v = validateBypassEntry(t);
    if (!v.ok) { errors.push(v.error); return; }
    if (!seen[v.entry]) { seen[v.entry] = true; entries.push(v.entry); }
  });
  return { entries: entries, errors: errors };
}

function bypassListToText(entries) {
  return (entries || []).join('\n');
}

/* ============ プロファイル ============ */

function emptyProfile() {
  return {
    id: '', name: '', type: 'http', host: '', port: 8080,
    username: '', password: '', bypass: [], pacUrl: '', pacScript: ''
  };
}

function isFixedType(type) { return FIXED_TYPES.indexOf(type) !== -1; }

/**
 * プロファイルを検証し、正規化したコピーを返す。
 * 戻り値: { ok, errors: [], profile }
 */
function validateProfile(input) {
  var errors = [];
  var p = Object.assign(emptyProfile(), input || {});
  p.name = String(p.name == null ? '' : p.name).trim();
  if (p.name === '') errors.push('名前を入力してください');
  if (p.name.length > 50) errors.push('名前は50文字以内にしてください');
  if (TYPES.indexOf(p.type) === -1) {
    errors.push('種類が不正です');
    return { ok: false, errors: errors, profile: p };
  }
  p.username = String(p.username == null ? '' : p.username).trim();
  p.password = String(p.password == null ? '' : p.password);
  if (p.password !== '' && p.username === '') {
    errors.push('パスワードを使う場合はユーザー名も入力してください');
  }
  if (isFixedType(p.type)) {
    p.host = normalizeHost(p.host);
    if (p.host === '') errors.push('ホストを入力してください');
    else if (!isValidHost(p.host)) errors.push('ホストの形式が不正です: ' + p.host);
    var pr = parsePort(p.port);
    if (!pr.ok) errors.push(pr.error); else p.port = pr.port;
    var bp = Array.isArray(p.bypass) ? { entries: p.bypass.slice(), errors: [] }
      : parseBypassList(p.bypass);
    /* 配列で来た場合も各エントリを検証する */
    if (Array.isArray(p.bypass)) {
      bp.entries = [];
      p.bypass.forEach(function (e) {
        var v = validateBypassEntry(e);
        if (v.ok) { if (bp.entries.indexOf(v.entry) === -1) bp.entries.push(v.entry); }
        else bp.errors.push(v.error);
      });
    }
    bp.errors.forEach(function (e) { errors.push('バイパス: ' + e); });
    p.bypass = bp.entries;
  } else if (p.type === 'pac_url') {
    p.pacUrl = String(p.pacUrl == null ? '' : p.pacUrl).trim();
    var u = null;
    try { u = new URL(p.pacUrl); } catch (e) { /* 不正なURL */ }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) {
      errors.push('PAC の URL は http:// または https:// で始まる URL を入力してください');
    }
  } else if (p.type === 'pac_script') {
    p.pacScript = String(p.pacScript == null ? '' : p.pacScript);
    var pv = validatePacScript(p.pacScript);
    if (!pv.ok) pv.errors.forEach(function (e) { errors.push('PAC: ' + e); });
  }
  return { ok: errors.length === 0, errors: errors, profile: p };
}

/** プロファイルの一覧表示用サマリー */
function profileSummary(p) {
  if (!p) return '';
  if (p.type === 'direct') return '直接接続 (プロキシなし)';
  if (p.type === 'pac_url') return 'PAC: ' + p.pacUrl;
  if (p.type === 'pac_script') return 'PAC スクリプト (' + String(p.pacScript || '').length + ' 文字)';
  var s = TYPE_LABELS[p.type] + ' ' + p.host + ':' + p.port;
  if (p.username) s += ' (認証あり)';
  return s;
}

/* ============ chrome.proxy 設定の生成 ============ */

/** 検証済みプロファイルから chrome.proxy.settings の value を作る */
function buildProxyConfig(p) {
  if (p.type === 'direct') return { mode: 'direct' };
  if (p.type === 'pac_url') {
    return { mode: 'pac_script', pacScript: { url: p.pacUrl } };
  }
  if (p.type === 'pac_script') {
    return { mode: 'pac_script', pacScript: { data: p.pacScript } };
  }
  var rules = {
    singleProxy: {
      scheme: SCHEME_MAP[p.type],
      host: p.host,
      port: p.port
    }
  };
  if (p.bypass && p.bypass.length > 0) rules.bypassList = p.bypass.slice();
  return { mode: 'fixed_servers', rules: rules };
}

/* ============ PAC ============ */

/**
 * PAC スクリプトの簡易検証。FindProxyForURL の定義と文法を見る。
 * 戻り値: { ok, errors: [] }
 */
function validatePacScript(script) {
  var errors = [];
  var s = String(script == null ? '' : script);
  if (s.trim() === '') {
    return { ok: false, errors: ['PAC スクリプトが空です'] };
  }
  if (!/function\s+FindProxyForURL\s*\(/.test(s)) {
    errors.push('FindProxyForURL の定義が見つかりません');
  }
  try {
    /* 文法チェックのみ (実行はしない) */
    new Function(s); // eslint-disable-line no-new-func
  } catch (e) {
    /*
     * 拡張ページや service worker の CSP では eval 自体が禁止され、
     * EvalError になる。その環境では文法チェックをスキップする
     * (文法の最終確認は sandbox 側のプレビューと、ブラウザが PAC を
     * 読み込む時点で行われる)。Node と sandbox では通常どおり検査する。
     */
    var isCspBlock = (typeof EvalError !== 'undefined' && e instanceof EvalError) ||
      /unsafe-eval|Refused to evaluate/i.test(e && e.message ? e.message : '');
    if (!isCspBlock) errors.push('文法エラー: ' + e.message);
  }
  return { ok: errors.length === 0, errors: errors };
}

function shExpMatch(str, shexp) {
  var re = '^' + String(shexp).split('').map(function (c) {
    if (c === '*') return '.*';
    if (c === '?') return '.';
    return c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }).join('') + '$';
  return new RegExp(re).test(String(str));
}

function ipv4ToInt(ip) {
  if (!isValidIpv4(ip)) return null;
  return String(ip).split('.').reduce(function (acc, p) {
    return ((acc << 8) | parseInt(p, 10)) >>> 0;
  }, 0);
}

function isInNet(ip, net, mask) {
  var a = ipv4ToInt(ip), b = ipv4ToInt(net), m = ipv4ToInt(mask);
  if (a === null || b === null || m === null) return false;
  return (a & m) === (b & m);
}

/**
 * PAC の標準ヘルパー関数群を作る。dnsResolve は引数で差し替え可能。
 * 既定の dnsResolve は IP リテラルだけを解決し、それ以外は null を返す
 * (プレビュー用の近似。実 DNS は引かない)。
 */
function makePacHelpers(overrides) {
  var helpers = {
    dnsResolve: function (host) {
      if (isValidIpv4(host)) return host;
      return null;
    },
    myIpAddress: function () { return '127.0.0.1'; },
    isPlainHostName: function (host) { return String(host).indexOf('.') === -1; },
    dnsDomainIs: function (host, domain) {
      host = String(host); domain = String(domain);
      return host.slice(-domain.length) === domain;
    },
    localHostOrDomainIs: function (host, hostdom) {
      /* PAC 仕様: host が hostdom そのもの、または hostdom の先頭ラベルと
         一致する非修飾名のときに true。例: ("www", "www.example.com") */
      host = String(host); hostdom = String(hostdom);
      if (host === hostdom) return true;
      return hostdom.length > host.length &&
        hostdom.slice(0, host.length) === host &&
        hostdom.charAt(host.length) === '.';
    },
    isResolvable: function (host) { return helpers.dnsResolve(host) !== null; },
    isInNet: function (host, net, mask) {
      var ip = isValidIpv4(host) ? host : helpers.dnsResolve(host);
      if (!ip) return false;
      return isInNet(ip, net, mask);
    },
    dnsDomainLevels: function (host) {
      return String(host).split('.').length - 1;
    },
    shExpMatch: shExpMatch,
    weekdayRange: function () { return true; },
    dateRange: function () { return true; },
    timeRange: function () { return true; },
    alert: function () {}
  };
  if (overrides) {
    Object.keys(overrides).forEach(function (k) { helpers[k] = overrides[k]; });
  }
  return helpers;
}

var PAC_HELPER_NAMES = [
  'dnsResolve', 'myIpAddress', 'isPlainHostName', 'dnsDomainIs',
  'localHostOrDomainIs', 'isResolvable', 'isInNet', 'dnsDomainLevels',
  'shExpMatch', 'weekdayRange', 'dateRange', 'timeRange', 'alert'
];

/**
 * FindProxyForURL を取り出す。CSP で eval が禁止された環境では例外になる。
 * 戻り値: function(url, host) -> string
 */
function createPacResolver(script, helpers) {
  var h = helpers || makePacHelpers();
  var factory = new Function( // eslint-disable-line no-new-func
    PAC_HELPER_NAMES.join(','),
    String(script) + '\n;return FindProxyForURL;'
  );
  var fn = factory.apply(null, PAC_HELPER_NAMES.map(function (n) { return h[n]; }));
  if (typeof fn !== 'function') {
    throw new Error('FindProxyForURL が関数として定義されていません');
  }
  return fn;
}

function extractHost(url) {
  try {
    return new URL(String(url)).hostname || '';
  } catch (e) {
    return '';
  }
}

/**
 * テストURLに対する PAC の解決結果をプレビューする。
 * 戻り値: { ok, result?, error? }
 */
function resolvePacPreview(script, url, helpers) {
  var v = validatePacScript(script);
  if (!v.ok) return { ok: false, error: v.errors.join(' / ') };
  var host = extractHost(url);
  if (!host) return { ok: false, error: 'テスト URL が不正です: ' + url };
  try {
    var fn = createPacResolver(script, helpers);
    var result = fn(String(url), host);
    if (typeof result !== 'string') {
      return { ok: false, error: 'FindProxyForURL が文字列を返しませんでした' };
    }
    return { ok: true, result: result };
  } catch (e) {
    return { ok: false, error: '実行時エラー: ' + e.message };
  }
}

/* ============ エクスポート / インポート ============ */

function exportProfiles(profiles, options) {
  var includePasswords = !!(options && options.includePasswords);
  var list = (profiles || []).map(function (p) {
    var c = Object.assign({}, p);
    delete c.id;
    if (!includePasswords) c.password = '';
    return c;
  });
  return JSON.stringify({
    app: APP_TAG, version: EXPORT_VERSION, exportedAt: new Date().toISOString(),
    profiles: list
  }, null, 2);
}

/**
 * インポート JSON を解釈する。
 * 戻り値: { ok, profiles: [], errors: [], warnings: [] }
 * 名前が既存と重なる場合は " (2)" のように連番を付ける。
 */
function parseImport(text, existingProfiles, rng) {
  var errors = [];
  var warnings = [];
  var data;
  try {
    data = JSON.parse(String(text == null ? '' : text));
  } catch (e) {
    return { ok: false, profiles: [], errors: ['JSON として読み取れません: ' + e.message], warnings: [] };
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.profiles)) {
    return { ok: false, profiles: [], errors: ['形式が不正です (profiles の配列がありません)'], warnings: [] };
  }
  if (data.app !== APP_TAG) {
    warnings.push('このファイルは ProxySwitch のエクスポートではない可能性があります (app: ' +
      String(data.app) + ')');
  }
  var usedNames = {};
  (existingProfiles || []).forEach(function (p) { usedNames[p.name] = true; });
  var out = [];
  data.profiles.forEach(function (raw, i) {
    var v = validateProfile(raw);
    if (!v.ok) {
      errors.push((i + 1) + ' 件目: ' + v.errors.join(' / '));
      return;
    }
    var p = v.profile;
    p.id = makeId(rng);
    if (usedNames[p.name]) {
      var base = p.name, n = 2;
      while (usedNames[base + ' (' + n + ')']) n++;
      p.name = base + ' (' + n + ')';
      warnings.push('名前が重なるため「' + p.name + '」に変えて取り込みました');
    }
    usedNames[p.name] = true;
    out.push(p);
  });
  return { ok: errors.length === 0, profiles: out, errors: errors, warnings: warnings };
}

/* ============ 死活チェック結果 ============ */

function healthLabel(h) {
  if (!h) return '未チェック';
  if (h.status === 'ok') return 'OK (' + h.ms + ' ms)';
  return 'NG: ' + (h.message || '到達できませんでした');
}

var api = {
  TYPES: TYPES,
  FIXED_TYPES: FIXED_TYPES,
  TYPE_LABELS: TYPE_LABELS,
  SCHEME_MAP: SCHEME_MAP,
  DEFAULT_TEST_URL: DEFAULT_TEST_URL,
  APP_TAG: APP_TAG,
  makeId: makeId,
  formatDateTime: formatDateTime,
  normalizeHost: normalizeHost,
  isValidHost: isValidHost,
  parsePort: parsePort,
  isValidIpv4: isValidIpv4,
  validateBypassEntry: validateBypassEntry,
  parseBypassList: parseBypassList,
  bypassListToText: bypassListToText,
  emptyProfile: emptyProfile,
  isFixedType: isFixedType,
  validateProfile: validateProfile,
  profileSummary: profileSummary,
  buildProxyConfig: buildProxyConfig,
  validatePacScript: validatePacScript,
  makePacHelpers: makePacHelpers,
  createPacResolver: createPacResolver,
  extractHost: extractHost,
  resolvePacPreview: resolvePacPreview,
  shExpMatch: shExpMatch,
  isInNet: isInNet,
  exportProfiles: exportProfiles,
  parseImport: parseImport,
  healthLabel: healthLabel
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
global.ProxySwitch = api;

})(typeof self !== 'undefined' ? self : this);
