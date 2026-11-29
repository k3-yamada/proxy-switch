#!/bin/sh
# ProxySwitch ストア提出用 zip を作成する (tests と開発用ファイルを除く)
set -e
cd "$(dirname "$0")"
OUT="proxyswitch.zip"
rm -f "$OUT"
zip -r "$OUT" \
  manifest.json background.js lib.js \
  popup.html popup.css popup.js \
  options.html options.css options.js \
  pac-sandbox.html pac-sandbox.js icons \
  -x '*.DS_Store*'
echo "作成しました: $OUT"
unzip -l "$OUT"
