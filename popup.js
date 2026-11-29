'use strict';
/* ProxySwitch ポップアップ: プロファイルの一覧と1クリック切替 */

var PS = window.ProxySwitch;

function $(id) { return document.getElementById(id); }

function showMessage(text) {
  var m = $('message');
  m.textContent = text;
  m.hidden = !text;
}

async function loadState() {
  var r = await chrome.storage.local.get(['profiles', 'activeProfileId', 'health']);
  return {
    profiles: Array.isArray(r.profiles) ? r.profiles : [],
    activeProfileId: r.activeProfileId || null,
    health: r.health || {}
  };
}

async function render() {
  var state = await loadState();
  var list = $('list');
  list.innerHTML = '';
  $('emptyNote').hidden = state.profiles.length > 0;

  var active = state.profiles.find(function (p) { return p.id === state.activeProfileId; });
  var settings = await chrome.proxy.settings.get({});
  if (active) {
    $('currentName').textContent = active.name;
    $('currentDetail').textContent = PS.profileSummary(active) +
      ' / 適用モード: ' + settings.value.mode +
      (settings.levelOfControl ? ' (' + settings.levelOfControl + ')' : '');
  } else if (settings.value && settings.value.mode && settings.value.mode !== 'system') {
    $('currentName').textContent = '他の方法で設定されています';
    $('currentDetail').textContent = '適用モード: ' + settings.value.mode;
  } else {
    $('currentName').textContent = 'システム既定';
    $('currentDetail').textContent = 'ProxySwitch ではプロファイルが適用されていません';
  }

  state.profiles.forEach(function (p) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'profile' + (p.id === state.activeProfileId ? ' active' : '');
    var h = state.health[p.id];
    var dot = document.createElement('span');
    dot.className = 'dot' + (h ? (h.status === 'ok' ? ' ok' : ' ng') : '');
    dot.title = PS.healthLabel(h) + (h && h.at ? ' / ' + PS.formatDateTime(h.at) : '');
    var grow = document.createElement('span');
    grow.className = 'grow';
    var name = document.createElement('span');
    name.className = 'name';
    name.textContent = p.name;
    var summary = document.createElement('span');
    summary.className = 'summary';
    summary.textContent = PS.profileSummary(p);
    grow.appendChild(name);
    grow.appendChild(summary);
    btn.appendChild(dot);
    btn.appendChild(grow);
    btn.addEventListener('click', async function () {
      showMessage('');
      var res = await chrome.runtime.sendMessage({ type: 'applyProfile', id: p.id });
      if (res && res.ok) {
        await render();
      } else {
        showMessage('切替に失敗しました: ' + ((res && res.error) || '不明なエラー'));
      }
    });
    list.appendChild(btn);
  });
}

$('clearBtn').addEventListener('click', async function () {
  var res = await chrome.runtime.sendMessage({ type: 'clearProxy' });
  if (res && res.ok) await render();
  else showMessage('戻せませんでした: ' + ((res && res.error) || '不明なエラー'));
});

$('optionsBtn').addEventListener('click', function () {
  chrome.runtime.openOptionsPage();
});

render();
