'use strict';
/* ProxySwitch 設定ページ: プロファイル管理、PACプレビュー、死活チェック、入出力 */

var PS = window.ProxySwitch;

function $(id) { return document.getElementById(id); }

var editingId = null; /* 編集中プロファイルの id。新規は null */

async function loadState() {
  var r = await chrome.storage.local.get(['profiles', 'activeProfileId', 'health', 'settings']);
  return {
    profiles: Array.isArray(r.profiles) ? r.profiles : [],
    activeProfileId: r.activeProfileId || null,
    health: r.health || {},
    settings: Object.assign({ testUrl: PS.DEFAULT_TEST_URL }, r.settings || {})
  };
}

async function saveProfiles(profiles) {
  await chrome.storage.local.set({ profiles: profiles });
}

/* ============ 一覧 ============ */

async function renderList() {
  var state = await loadState();
  var list = $('profileList');
  list.innerHTML = '';
  $('noProfiles').hidden = state.profiles.length > 0;
  state.profiles.forEach(function (p) {
    var card = document.createElement('div');
    card.className = 'card' +
      (p.id === editingId ? ' selected' : '') +
      (p.id === state.activeProfileId ? ' active' : '');
    var name = document.createElement('span');
    name.className = 'name';
    name.textContent = p.name;
    card.appendChild(name);
    if (p.id === state.activeProfileId) {
      var badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '適用中';
      card.appendChild(badge);
    }
    var summary = document.createElement('div');
    summary.className = 'summary';
    summary.textContent = PS.profileSummary(p);
    card.appendChild(summary);
    card.addEventListener('click', function () { fillForm(p); });
    list.appendChild(card);
  });
  renderHealth(state);
}

function renderHealth(state) {
  var box = $('healthList');
  box.innerHTML = '';
  state.profiles.forEach(function (p) {
    var h = state.health[p.id];
    var row = document.createElement('div');
    row.className = 'health-row';
    var st = document.createElement('span');
    st.className = !h ? 'st-none' : (h.status === 'ok' ? 'st-ok' : 'st-ng');
    st.textContent = !h ? '未チェック' : (h.status === 'ok' ? 'OK' : 'NG');
    row.appendChild(st);
    row.appendChild(document.createTextNode(' ' + p.name));
    if (h) {
      var detail = document.createElement('div');
      detail.className = 'sub';
      detail.textContent = PS.healthLabel(h) + ' / ' + PS.formatDateTime(h.at) +
        ' / テスト先: ' + state.settings.testUrl;
      row.appendChild(detail);
    }
    box.appendChild(row);
  });
}

/* ============ フォーム ============ */

function currentType() { return $('fType').value; }

function syncFieldVisibility() {
  var t = currentType();
  $('fixedFields').hidden = !PS.isFixedType(t);
  $('pacUrlFields').hidden = t !== 'pac_url';
  $('pacScriptFields').hidden = t !== 'pac_script';
}

function fillForm(p) {
  editingId = p ? p.id : null;
  $('formTitle').textContent = p ? 'プロファイルの編集: ' + p.name : 'プロファイルの編集';
  $('fName').value = p ? p.name : '';
  $('fType').value = p ? p.type : 'http';
  $('fHost').value = p ? p.host : '';
  $('fPort').value = p ? p.port : 8080;
  $('fUsername').value = p ? p.username : '';
  $('fPassword').value = p ? p.password : '';
  $('fBypass').value = p ? PS.bypassListToText(p.bypass) : '';
  $('fPacUrl').value = p ? p.pacUrl : '';
  $('fPacScript').value = p ? p.pacScript : '';
  $('deleteBtn').disabled = !p;
  $('checkBtn').disabled = !p;
  showErrors([]);
  showFormMessage('');
  $('previewResult').hidden = true;
  syncFieldVisibility();
  renderList();
}

function readForm() {
  return {
    id: editingId || '',
    name: $('fName').value,
    type: currentType(),
    host: $('fHost').value,
    port: $('fPort').value === '' ? '' : Number($('fPort').value),
    username: $('fUsername').value,
    password: $('fPassword').value,
    bypass: $('fBypass').value,
    pacUrl: $('fPacUrl').value,
    pacScript: $('fPacScript').value
  };
}

function showErrors(errors) {
  var box = $('formErrors');
  box.hidden = errors.length === 0;
  box.textContent = errors.join('\n');
}

function showFormMessage(text) {
  var m = $('formMessage');
  m.textContent = text;
  m.hidden = !text;
}

async function saveFromForm() {
  var input = readForm();
  /* bypass はテキストで来るので配列へ */
  var bp = PS.parseBypassList(input.bypass);
  input.bypass = bp.entries;
  var v = PS.validateProfile(input);
  var errors = bp.errors.map(function (e) { return 'バイパス: ' + e; }).concat(v.errors);
  if (errors.length > 0) {
    showErrors(errors);
    return null;
  }
  var p = v.profile;
  var state = await loadState();
  var dup = state.profiles.find(function (x) { return x.name === p.name && x.id !== editingId; });
  if (dup) {
    showErrors(['同じ名前のプロファイルが既にあります: ' + p.name]);
    return null;
  }
  if (editingId) {
    p.id = editingId;
    state.profiles = state.profiles.map(function (x) { return x.id === editingId ? p : x; });
  } else {
    p.id = PS.makeId();
    state.profiles.push(p);
  }
  await saveProfiles(state.profiles);
  editingId = p.id;
  showErrors([]);
  showFormMessage('保存しました');
  await renderList();
  return p;
}

/* ============ PAC プレビュー (sandbox 経由) ============ */

var pacRequestSeq = 0;
var pacResolvers = {}; /* seq -> { resolve, timer } */

window.addEventListener('message', function (ev) {
  if (!ev.data || ev.data.type !== 'pacResult') return;
  var entry = pacResolvers[ev.data.seq];
  if (!entry) return;
  delete pacResolvers[ev.data.seq];
  clearTimeout(entry.timer);
  entry.resolve(ev.data);
});

function pacPreviewViaSandbox(script, url) {
  return new Promise(function (resolve) {
    var seq = ++pacRequestSeq;
    var timer = setTimeout(function () {
      if (pacResolvers[seq]) {
        delete pacResolvers[seq];
        resolve({ ok: false, error: 'プレビューの応答がタイムアウトしました' });
      }
    }, 3000);
    pacResolvers[seq] = { resolve: resolve, timer: timer };
    $('pacSandbox').contentWindow.postMessage(
      { type: 'pacResolve', seq: seq, script: script, url: url }, '*');
  });
}

/* ============ イベント ============ */

$('fType').addEventListener('change', syncFieldVisibility);
$('newBtn').addEventListener('click', function () { fillForm(null); });

$('profileForm').addEventListener('submit', async function (ev) {
  ev.preventDefault();
  await saveFromForm();
});

$('applyBtn').addEventListener('click', async function () {
  var p = await saveFromForm();
  if (!p) return;
  var res = await chrome.runtime.sendMessage({ type: 'applyProfile', id: p.id });
  if (res && res.ok) {
    showFormMessage('保存して適用しました');
    await renderList();
  } else {
    showErrors(['適用に失敗しました: ' + ((res && res.error) || '不明なエラー')]);
  }
});

$('deleteBtn').addEventListener('click', async function () {
  if (!editingId) return;
  var state = await loadState();
  var target = state.profiles.find(function (x) { return x.id === editingId; });
  if (!target) return;
  if (!window.confirm('プロファイル「' + target.name + '」を削除しますか？')) return;
  if (state.activeProfileId === editingId) {
    await chrome.runtime.sendMessage({ type: 'clearProxy' });
  }
  state.profiles = state.profiles.filter(function (x) { return x.id !== editingId; });
  await saveProfiles(state.profiles);
  delete state.health[editingId];
  await chrome.storage.local.set({ health: state.health });
  fillForm(null);
  showFormMessage('削除しました');
});

$('previewBtn').addEventListener('click', async function () {
  var script = $('fPacScript').value;
  var url = $('previewUrl').value.trim() || 'https://example.com/';
  var box = $('previewResult');
  box.hidden = false;
  box.textContent = '実行中…';
  var res = await pacPreviewViaSandbox(script, url);
  box.textContent = res.ok ? (url + '  →  ' + res.result) : 'エラー: ' + res.error;
});

$('testUrl').addEventListener('change', async function () {
  var state = await loadState();
  var url = $('testUrl').value.trim() || PS.DEFAULT_TEST_URL;
  state.settings.testUrl = url;
  await chrome.storage.local.set({ settings: state.settings });
  $('testUrl').value = url;
  await renderList();
});

$('checkBtn').addEventListener('click', async function () {
  if (!editingId) return;
  showFormMessage('チェック中… (プロキシが一時的に切り替わります)');
  var res = await chrome.runtime.sendMessage({ type: 'healthCheck', id: editingId });
  if (res && res.ok) {
    showFormMessage('チェック結果: ' + PS.healthLabel(res.result));
  } else {
    showErrors(['チェックに失敗しました: ' + ((res && res.error) || '不明なエラー')]);
  }
  await renderList();
});

$('checkAllBtn').addEventListener('click', async function () {
  $('checkAllBtn').disabled = true;
  try {
    var res = await chrome.runtime.sendMessage({ type: 'healthCheckAll' });
    if (!(res && res.ok)) {
      window.alert('チェックに失敗しました: ' + ((res && res.error) || '不明なエラー'));
    }
  } finally {
    $('checkAllBtn').disabled = false;
    await renderList();
  }
});

/* ============ 入出力 ============ */

function showIoMessage(text) {
  var m = $('ioMessage');
  m.textContent = text;
  m.hidden = !text;
}

$('exportBtn').addEventListener('click', async function () {
  var state = await loadState();
  $('ioText').value = PS.exportProfiles(state.profiles, {
    includePasswords: $('includePasswords').checked
  });
  showIoMessage(state.profiles.length + ' 件をエクスポートしました' +
    ($('includePasswords').checked ? '' : ' (パスワードは含めていません)'));
});

$('importBtn').addEventListener('click', async function () {
  var text = $('ioText').value;
  if (!text.trim()) {
    showIoMessage('インポートする JSON を貼り付けてください');
    return;
  }
  var state = await loadState();
  var res = PS.parseImport(text, state.profiles);
  var msgs = [];
  if (res.profiles.length > 0) {
    await saveProfiles(state.profiles.concat(res.profiles));
    msgs.push(res.profiles.length + ' 件を取り込みました');
  }
  res.warnings.forEach(function (w) { msgs.push('注意: ' + w); });
  res.errors.forEach(function (e) { msgs.push('エラー: ' + e); });
  if (res.profiles.length === 0 && res.errors.length === 0) {
    msgs.push('取り込めるプロファイルがありませんでした');
  }
  showIoMessage(msgs.join('\n'));
  $('ioMessage').style.whiteSpace = 'pre-line';
  await renderList();
});

/* ============ 初期化 ============ */

(async function init() {
  var state = await loadState();
  $('testUrl').value = state.settings.testUrl;
  fillForm(state.profiles[0] || null);
  await renderList();
})();
