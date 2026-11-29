'use strict';
/*
 * ProxySwitch PAC サンドボックス。
 * sandbox ページは拡張ページの CSP の対象外で eval が使えるため、
 * ここで FindProxyForURL を評価する。chrome API には触れない。
 * 親 (options ページ) から postMessage で { type:'pacResolve', seq, script, url }
 * を受け、{ type:'pacResult', seq, ok, result|error } を返す。
 */
window.addEventListener('message', function (ev) {
  var msg = ev.data;
  if (!msg || msg.type !== 'pacResolve') return;
  var res = window.ProxySwitch.resolvePacPreview(msg.script, msg.url);
  var out = { type: 'pacResult', seq: msg.seq, ok: res.ok };
  if (res.ok) out.result = res.result;
  else out.error = res.error;
  ev.source.postMessage(out, '*');
});
