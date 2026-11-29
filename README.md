# プロキシ切替 ProxySwitch

プロキシプロファイルの切替、PAC対応、死活チェックができる Chrome 拡張機能です。SwitchyOmega のようなプロファイル切替を、軽量な構成で提供します。

## 機能
- プロファイル管理: 名前、種類 (HTTP / HTTPS / SOCKS5 / SOCKS4 / PAC (URL) / PAC (スクリプト) / 直接接続)、ホスト、ポート、認証 (ユーザー名とパスワード)、バイパスリスト
- 切替: ポップアップから1クリックで適用。適用中のプロファイルはポップアップとアイコンバッジに表示
- バイパスリスト: ホスト名、`*.example.com` のようなワイルドカード、`192.168.0.0/16` のような CIDR、ポート付き、` <local> ` に対応
- PAC: スクリプトの簡易文法チェックと、テスト URL に対する解決結果のプレビュー (sandbox ページで FindProxyForURL を評価)
- 死活チェック: プロファイルを一時的に適用してテスト URL への到達性と応答時間を測定し、結果を保存
- 認証プロキシ: 認証が必要なプロキシには、プロファイルの認証情報で自動応答 (webRequest.onAuthRequired)
- 入出力: プロファイル一式を JSON でエクスポート / インポート (パスワードを含めるかどうか選択可)

## プライバシー
- プロファイルと認証情報は chrome.storage.local にのみ保存され、外部送信はしません
- 外部への通信は、死活チェックのテスト URL へのアクセスだけです
- 権限は proxy / storage / webRequest / webRequestAuthProvider と、ホスト権限 (*://*/*、プロキシ認証の応答と死活チェックのため) です

## 制限事項
- 死活チェック中は、ブラウザ全体のプロキシが一時的にチェック対象へ切り替わります (チェック後に元のプロファイルへ戻します)
- 死活チェックは到達可否の判定で、HTTP ステータスまでは見ません。プロキシがエラーページを返した場合は到達として扱います
- PAC プレビューの dnsResolve は IP リテラル以外を解決しないため、DNS に依存する判定は実際の結果と異なる場合があります
- 拡張ページと service worker の CSP では PAC の文法チェックができないため、保存時の PAC 検証は構造チェック (FindProxyForURL の有無) が中心です。文法の確認はプレビューで行えます
- シークレットウィンドウへの適用は対象外です

## 開発
- 純粋ロジックは `lib.js` (ブラウザでは `window.ProxySwitch`、Node では `module.exports`)
- 単体テスト: `node tests/lib.test.mjs` / `node tests/edge-lib.test.mjs`
- E2E (実 Chromium、ローカルの簡易プロキシとオリジンサーバーを使用): `node tests/e2e.mjs` / `node tests/edge-e2e.mjs`
- スクリーンショット生成: `node tests/screenshot.mjs`
- 提出用 zip: `./package.sh`
- アイコン再生成: `python3 icons/generate_icons.py`

## ご要望・不具合報告

- フォーム: https://www.azally.jp/feedback.html
- または、このリポジトリの Issue でも受け付けています。
