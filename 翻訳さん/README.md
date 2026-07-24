# YouTube AI字幕翻訳（雛形）

YouTubeの自動生成字幕をGemini Flash-Liteで自然な日本語に翻訳して表示する拡張機能の叩き台です。
Webストア非公開・個人配布前提の構成になっています。

## セットアップ

1. `config.json` を開き、`geminiApiKey` に自分のGemini APIキーを設定する
   - `geminiModel` は現状 `gemini-flash-lite-latest` を仮置きしています。Google AI Studioで正式なモデルIDを確認して必要なら書き換えてください
2. Chromeで `chrome://extensions` を開き、右上の「デベロッパーモード」をON
3. 「パッケージ化されていない拡張機能を読み込む」からこのフォルダを選択
4. YouTubeの動画ページを開くと、プレイヤー右下のコントロールバーに丸いアイコンが追加されます

## ファイル構成

```
manifest.json        拡張機能の設定
background.js        字幕データ取得・Gemini API呼び出し(service worker)
content_script.js     プレイヤーへのボタン注入・字幕書き換えロジック
content_style.css     ボタンの見た目
config.json           APIキー・翻訳設定(直接編集→リロードで反映)
assets/icon.svg       プレイヤー内ボタンのアイコン(自作のものに差し替え可)
assets/icon.png       拡張機能一覧に表示されるアイコン
glossaries/index.json ゲームタイトル→用語集ファイルの対応表
glossaries/example.json  用語集のサンプル(LDR=ドミニク)
```

## 用語集の追加方法

1. `glossaries/example.json` をコピーして `glossaries/<好きな名前>.json` を作成
2. 中身を `{"原語": "訳語"}` の形式で埋める
3. `glossaries/index.json` に、検出/手動指定されるゲームタイトル文字列とファイル名の対応を追記
4. 拡張機能をリロード

## アイコンの差し替え方法

`assets/icon.svg` を自作のものに置き換えるだけでOKです（コード変更不要）。
拡張機能一覧用のアイコンは `assets/icon.png`（128x128推奨）を差し替えてください。

## 現状の制約・要検証ポイント（TODOコメントあり）

このコードはYouTubeの非公開の内部構造（プレイヤー内部API、DOM構造、ゲームタイトル表示箇所）に
依存している部分があり、実機で動かしながら調整が必要です。特に以下の3点は要確認・要調整です。

- `content_script.js` の `detectGameTitle()`: ゲームタイトルを拾うDOMセレクタは仮置きです。実際の動画ページのDOMを見て調整してください
- `content_script.js` の `enableAsrCaptions()`: `player.setOption` / `getOption` の引数仕様は非公開のため、実際の挙動を見ながら調整が必要です。うまく動かない場合は暫定的にCCボタンをクリックする実装に切り替えてください
- `content_script.js` の `fetchCaptionTrackUrl()`: `ytInitialPlayerResponse` の抽出は動画ページのHTML構造に依存しており、YouTube側の変更で壊れる可能性があります（`background.js`だとCookieが乗らず空レスポンスになることがあったため、あえてcontent_script側でfetchしています）

## 未実装（今後の拡張ポイント）

- ライブ配信への対応
- 元々の字幕ON/OFF状態の記憶・復元の細部
- 複数セグメントにまたがる長い字幕の折り返し表示の調整
