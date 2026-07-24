[README.md](https://github.com/user-attachments/files/30337646/README.md)
# YouTube AI字幕翻訳「翻訳さん」

YouTubeの自動生成字幕を、Gemini（Flash-Lite）で自然な日本語に翻訳してその場で表示するChrome拡張機能です。
ゲーム実況向けに用語集（グロッサリ）機能を備え、英語だけでなく韓国語・中国語などの配信にも対応します。
Webストア非公開・個人利用/個人配布前提の構成です。

## できること

- YouTube動画の自動生成字幕（ASR）を日本語に翻訳して字幕欄に上書き表示
- 話者の言語を自動判定（英語・韓国語・中国語など）して日本語化
- ゲームごとの用語集で、固有名詞・アイテム名・スキル名・略語を適切な訳語に
- 細切れの字幕を文単位にまとめてから翻訳するので訳が自然（翻訳回数＝コストも節約）
- プレイヤー右下のボタンでON/OFF、右クリックで設定パネル

## 必要なもの

- Google AI Studio で取得できる **Gemini APIキー**（無料枠あり）
- Google Chrome（デベロッパーモードで読み込み）

## セットアップ

1. Chromeで `chrome://extensions` を開き、右上の「デベロッパーモード」をON
2. 「パッケージ化されていない拡張機能を読み込む」からこのフォルダを選択
3. YouTubeの動画ページを開くと、プレイヤー右下のコントロールバーに丸いアイコンが追加されます
4. **Gemini APIキーを設定**（下のどちらか）
   - 【推奨】アイコンを**右クリック**して設定パネルを開き、「Gemini APIキー」に貼り付ける
   - または `config.json` の `geminiApiKey` に直接書いてリロード

## 使い方

- **左クリック**：翻訳のON/OFF（OFF=グレー、ON=水色に点灯）
- **右クリック**：設定パネルを開く

### 設定パネルの項目

| 項目 | 説明 |
|---|---|
| ゲーム | `自動検出` か、一覧から手動で選択。用語集の選択に使われる |
| 動画を開いたら自動でON | ONにすると、動画を開くたびに自動で翻訳を開始 |
| Gemini APIキー | ここに入れると保存され、以後の翻訳に使われる（config.json編集不要） |
| 先読み秒数 | 何秒先まで先読み翻訳するか（既定60秒） |
| 用語集を使う | OFFにすると用語集なしで翻訳 |

設定は即保存され、拡張機能のリロード不要で反映されます（`chrome.storage` に保存。`config.json` は初期値として使われます）。

## 用語集（グロッサリ）

`glossaries/` 以下のJSONで、原語→日本語訳の対応を定義します。対応ゲームは `index.json` で管理します。

現在同梱：League of Legends（英/韓/中）、VALORANT、Apex Legends、Overwatch、Minecraft、原神、Fortnite

### ゲームを追加する

1. `glossaries/<好きな名前>.json` を作り、`{"原語": "訳語"}` の形式で用語を書く
2. `glossaries/index.json` に「ゲームタイトル文字列 → ファイル名」を追記
   - 値が**文字列**なら言語共通の1ファイル：
     ```json
     "VALORANT": "valo.json"
     ```
   - 値が**オブジェクト**なら字幕の言語ごとにファイルを切替（無い言語は `default`）：
     ```json
     "League of Legends": {
       "en": "LoL_EN.json",
       "ko": "LoL_KR.json",
       "zh": "LoL_CN.json",
       "default": "LoL_EN.json"
     }
     ```
   - キーはゲームチップ名に**部分一致**すればOK（例: `"原神"` は「原神」を含む動画にマッチ）
3. 拡張機能をリロード（用語集の中身を変えただけなら、動画のリロードでも反映）

ゲームの判定は「設定パネルの手動選択 → 動画のゲームチップ自動検出」の順。字幕の言語は字幕データから自動判定されます。

## アイコンの差し替え

- プレイヤー内ボタン：`assets/icon.svg` を差し替え（ON/OFFの色付けはCSS側で自動）
- 拡張機能一覧用：`assets/icon.png`（128x128のPNG）を差し替え

## 仕組み・技術メモ

- 字幕データは、拡張が自前で取得するのではなく、**YouTube自身が取得した字幕レスポンスを横取り**して使います（`interceptor.js` をページに注入し `api/timedtext` のfetch/XHRを監視）。これはYouTubeのトークン保護（poToken等）を正攻法で回避するための設計です。
- 翻訳と用語集の読み込みは `background.js`（service worker）、UIと字幕書き換えは `content_script.js` が担当します。

## 既知の制約・注意

- **APIキーの取り扱い**：`config.json` にキーを平文で書くと、そのまま配布した相手に渡ってしまいます。配布時はキーを空 `""` にし、各自で入れてもらってください。
- YouTube側で「字幕の自動翻訳」がONになっていると、元言語の字幕トラックが取得できず言語判定がずれることがあります。
- 韓国語・中国語の用語集は主要用語＋人気チャンピオン中心で、全網羅ではありません。
- YouTube内部のDOM構造やAPI仕様の変更で動かなくなる可能性があります。

## ファイル構成

```
manifest.json         拡張機能の設定
background.js         翻訳(Gemini API)・用語集読み込み(service worker)
content_script.js     ボタン/設定パネル注入・字幕書き換え
interceptor.js        YouTubeの字幕取得を横取り(ページ本体に注入)
content_style.css     ボタン・設定パネルの見た目
config.json           初期設定(APIキー等。設定パネルが優先)
assets/icon.svg       プレイヤー内ボタンのアイコン
assets/icon.png       拡張機能一覧用アイコン(128x128 PNG)
glossaries/index.json ゲームタイトル→用語集ファイルの対応表
glossaries/*.json     各ゲームの用語集
```
