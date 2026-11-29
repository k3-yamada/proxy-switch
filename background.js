/**
 * ProxySwitch - service worker
 * プロファイルの適用 (chrome.proxy)、プロキシ認証への応答 (webRequest)、
 * 死活チェック (適用してテストURLへ fetch) を担当する。
 */
'use strict';
importScripts('lib.js');

var PS = self.ProxySwitch;
var HEALTH_TIMEOUT_MS = 10000;

/* ============ 状態の読み書き ============ */

async function loadState() {
  var r = await chrome.storage.local.get(['profiles', 'activeProfileId', 'health', 'settings']);
  return {
    profiles: Array.isArray(r.profiles) ? r.profiles : [],
    activeProfileId: r.activeProfileId || null,
    health: r.health || {},
    settings: Object.assign({ testUrl: PS.DEFAULT_TEST_URL }, r.settings || {})
  };
}

function findProfile(state, id) {
  return state.profiles.find(function (p) { return p.id === id; }) || null;
}

/* ============ バッジ ============ */

async function updateBadge(state) {
  var p = state.activeProfileId ? findProfile(state, state.activeProfileId) : null;
  if (!p) {
    await chrome.action.setBadgeText({ text: '' });
    return;
  }
  var text = p.type === 'direct' ? '直' : p.name.slice(0, 2);
  await chrome.action.setBadgeText({ text: text });
  await chrome.action.setBadgeBackgroundColor({ color: p.type === 'direct' ? '#6b7280' : '#2563eb' });
}

/* ============ プロキシの適用 ============ */

async function applyProfile(id) {
  var state = await loadState();
  var p = findProfile(state, id);
  if (!p) throw new Error('プロファイルが見つかりません');
  var v = PS.validateProfile(p);
  if (!v.ok) throw new Error('プロファイルが不正です: ' + v.errors.join(' / '));
  await chrome.proxy.settings.set({
    value: PS.buildProxyConfig(v.profile),
    scope: 'regular'
  });
  await chrome.storage.local.set({ activeProfileId: id });
  state.activeProfileId = id;
  await updateBadge(state);
  return p;
}

async function clearProxy() {
  await chrome.proxy.settings.clear({ scope: 'regular' });
  await chrome.storage.local.set({ activeProfileId: null });
  var state = await loadState();
  await updateBadge(state);
}

/* ============ プロキシ認証への応答 ============ */

/*
 * 死活チェック中は、チェック対象のプロファイルを一時的に適用する。
 * その間の認証チャレンジにはチェック対象の認証情報で応答する必要がある
 * ため、対象プロファイルの id をここに保持する (SW の生存中のみ有効)。
 */
var tempAuthProfileId = null;

/*
 * 認証が必要なプロキシからのチャレンジに、適用中プロファイルの
 * 認証情報で応答する。対象は適用中プロファイルのホスト:ポートと
 * 一致するチャレンジのみ。それ以外はブラウザ既定の動作に任せる。
 */
if (chrome.webRequest && chrome.webRequest.onAuthRequired) {
  chrome.webRequest.onAuthRequired.addListener(
    function (details, callback) {
      (async function () {
        try {
          if (!details.isProxy) { callback({}); return; }
          var state = await loadState();
          var p = (tempAuthProfileId && findProfile(state, tempAuthProfileId)) ||
            (state.activeProfileId ? findProfile(state, state.activeProfileId) : null);
          if (!p || !p.username) { callback({}); return; }
          var ch = details.challenger || {};
          if (String(ch.host || '').toLowerCase() === String(p.host || '').toLowerCase() &&
              Number(ch.port) === Number(p.port)) {
            callback({ authCredentials: { username: p.username, password: p.password || '' } });
            return;
          }
          callback({});
        } catch (e) {
          callback({});
        }
      })();
    },
    { urls: ['<all_urls>'] },
    ['asyncBlocking']
  );
}

/* ============ 死活チェック ============ */

/*
 * 方式: 対象プロファイルを一時的に適用し、テストURLへ fetch して
 * 到達性と応答時間を測り、元のプロファイルを再適用して戻す。
 * プロキシを指定して直接 fetch する API がブラウザに無いための方式で、
 * チェック中はブラウザ全体のプロキシが一時的に切り替わる。
 * fetch は CORS の都合で mode: 'no-cors' を使い、応答の中身ではなく
 * 「到達できたか」だけを判定する (HTTPステータスは読めない)。
 */
async function runHealthCheck(profileId) {
  var state = await loadState();
  var target = findProfile(state, profileId);
  if (!target) throw new Error('プロファイルが見つかりません');
  var testUrl = state.settings.testUrl || PS.DEFAULT_TEST_URL;
  var started = Date.now();
  var result;
  tempAuthProfileId = profileId;
  try {
    await chrome.proxy.settings.set({
      value: PS.buildProxyConfig(PS.validateProfile(target).profile),
      scope: 'regular'
    });
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, HEALTH_TIMEOUT_MS);
    try {
      await fetch(testUrl, {
        method: 'GET', mode: 'no-cors', cache: 'no-store',
        redirect: 'follow', signal: ctrl.signal,
        credentials: 'omit'
      });
      result = { status: 'ok', ms: Date.now() - started, at: Date.now(), message: '' };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    var msg = (e && e.name === 'AbortError')
      ? 'タイムアウトしました (' + (HEALTH_TIMEOUT_MS / 1000) + '秒)'
      : '到達できませんでした: ' + (e && e.message ? e.message : String(e));
    result = { status: 'ng', ms: Date.now() - started, at: Date.now(), message: msg };
  } finally {
    /* 元の適用状態に戻す */
    try {
      var now = await loadState();
      var active = now.activeProfileId ? findProfile(now, now.activeProfileId) : null;
      if (active) {
        await chrome.proxy.settings.set({
          value: PS.buildProxyConfig(PS.validateProfile(active).profile),
          scope: 'regular'
        });
      } else {
        await chrome.proxy.settings.clear({ scope: 'regular' });
      }
    } catch (e) { /* 復元に失敗しても結果は返す */ }
    tempAuthProfileId = null;
  }
  var latest = await loadState();
  latest.health[profileId] = result;
  await chrome.storage.local.set({ health: latest.health });
  return result;
}

/* ============ メッセージ ============ */

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  (async function () {
    try {
      if (msg.type === 'applyProfile') {
        var p = await applyProfile(msg.id);
        sendResponse({ ok: true, name: p.name });
      } else if (msg.type === 'clearProxy') {
        await clearProxy();
        sendResponse({ ok: true });
      } else if (msg.type === 'healthCheck') {
        var r = await runHealthCheck(msg.id);
        sendResponse({ ok: true, result: r });
      } else if (msg.type === 'healthCheckAll') {
        var state = await loadState();
        var results = {};
        for (var prof of state.profiles) {
          results[prof.id] = await runHealthCheck(prof.id);
        }
        sendResponse({ ok: true, results: results });
      } else {
        sendResponse({ ok: false, error: '不明なメッセージです' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
    }
  })();
  return true;
});

/* ============ 起動時: 適用状態の再現とバッジ ============ */

(async function init() {
  var state = await loadState();
  if (state.activeProfileId) {
    var p = findProfile(state, state.activeProfileId);
    if (p) {
      try {
        await chrome.proxy.settings.set({
          value: PS.buildProxyConfig(PS.validateProfile(p).profile),
          scope: 'regular'
        });
      } catch (e) { /* プロファイルが壊れていたら何もしない */ }
    }
  }
  await updateBadge(state);
})();
