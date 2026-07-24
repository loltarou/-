// background.js
// content_scriptからのメッセージを受けて、
// 1) YouTubeの字幕データ取得
// 2) Gemini APIでの翻訳
// 3) 用語集ファイルの読み込み
// をまとめて担当するservice worker。
// CORS/CSPの制約を受けにくくするため、ネットワーク処理はここに集約している。

let cachedConfig = null;

async function loadConfig() {
  // 設定の優先順位: chrome.storage.local(設定パネルで保存) > config.json(初期値)
  const url = chrome.runtime.getURL("config.json");
  const res = await fetch(url);
  const fileConfig = await res.json();

  let stored = {};
  try {
    stored = await chrome.storage.local.get(null);
  } catch (e) {
    // storage未対応/失敗時はconfig.jsonのみ
  }

  const merged = { ...fileConfig };
  for (const [k, v] of Object.entries(stored)) {
    if (v === "" || v === undefined || v === null) continue; // 空はfileConfig優先
    merged[k] = v;
  }
  // パネル項目のデフォルト
  if (merged.useGlossary === undefined) merged.useGlossary = true;
  if (merged.autoStart === undefined) merged.autoStart = false;

  cachedConfig = merged;
  return cachedConfig;
}

// 設定パネルがstorageを書き換えたら、キャッシュを破棄して次回読み直す
chrome.storage.onChanged.addListener(() => {
  cachedConfig = null;
});

async function loadGlossaryIndex() {
  const url = chrome.runtime.getURL("glossaries/index.json");
  const res = await fetch(url);
  return res.json();
}

// 字幕の言語コードを正規化する ("en", "en-US" → "en" / "zh-Hans","zh-CN" → "zh")
function normalizeLang(lang) {
  if (!lang) return "";
  return String(lang).toLowerCase().split(/[-_]/)[0];
}

// index.jsonのエントリ(文字列 or 言語別オブジェクト)から、字幕言語に応じた
// 用語集ファイル名を決める。
function resolveGlossaryFile(entry, lang) {
  if (!entry) return null;
  if (typeof entry === "string") return entry; // 言語共通の1ファイル
  // オブジェクト: 言語別。該当言語→default→最初に見つかった値、の順で選ぶ
  const norm = normalizeLang(lang);
  if (norm && entry[norm]) return entry[norm];
  if (entry.default) return entry.default;
  const first = Object.values(entry).find((v) => typeof v === "string");
  return first || null;
}

async function loadGlossaryForGame(gameTitle, lang) {
  if (!gameTitle) return {};
  try {
    const index = await loadGlossaryIndex();
    const matchedKey = Object.keys(index).find(
      (key) => key !== "_comment" && gameTitle.includes(key)
    );
    if (!matchedKey) return {};
    const fileName = resolveGlossaryFile(index[matchedKey], lang);
    if (!fileName) return {};
    console.log(
      `[yt-ai-caption] 用語集を選択: game="${matchedKey}" lang="${lang || "?"}" → ${fileName}`
    );
    const fileUrl = chrome.runtime.getURL(`glossaries/${fileName}`);
    const res = await fetch(fileUrl);
    const glossary = await res.json();
    delete glossary._comment;
    return glossary;
  } catch (e) {
    console.warn("[yt-ai-caption] 用語集の読み込みに失敗しました", e);
    return {};
  }
}

// NOTE: 字幕データの取得(fetchCaptionTrackUrl / fetchCaptionCues)は
// 以前ここに実装していましたが、service worker(このファイル)からの
// fetchはYouTubeのCookie(セッション情報)が乗らず、空レスポンスが
// 返ってくることがあるためcontent_script.js側に移動しました。
// content_script.jsはYouTubeのタブ内で動くため、Cookie付きでfetchできます。

// Gemini APIに翻訳を依頼する。
// 必ずID付きJSON配列のみを返すよう指示し、パースの堅牢性を確保する。
async function translateCuesWithGemini({ cues, gameTitle, glossary }) {
  const config = cachedConfig || (await loadConfig());

  if (!config.geminiApiKey || config.geminiApiKey.startsWith("ここに")) {
    throw new Error("Gemini APIキーがconfig.jsonに設定されていません");
  }

  const targetLang = config.targetLanguage === "ja" ? "日本語" : config.targetLanguage;

  const glossaryText =
    glossary && Object.keys(glossary).length > 0
      ? `このゲームの用語集です（「英語での呼称=推奨する${targetLang}訳」の形式）。字幕が何語（英語・韓国語・中国語など）であっても、対応するゲーム内の概念・アイテム・キャラクター・用語・略語が出てきたら、必ずこの${targetLang}訳を使ってください:\n${Object.entries(
          glossary
        )
          .map(([k, v]) => `${k}=${v}`)
          .join("\n")}`
      : "";

  const gameContext = gameTitle
    ? `この動画は「${gameTitle}」というゲームの実況です。アイテム名・スキル名・キャラ名・固有名詞は公式の${targetLang}訳がある場合はそれを優先し、機械翻訳的な直訳は避けてください。`
    : "";

  const systemInstruction = [
    `あなたはYouTubeの自動生成字幕を自然な${targetLang}に翻訳するプロの翻訳者です。元の字幕は話者が実際に話している言語（英語・韓国語・中国語・スペイン語など様々）の音声認識結果で、誤字や区切りの不自然さを含みます。原文の言語は自動で判定し、意味を汲んで自然な${targetLang}にしてください。`,
    gameContext,
    glossaryText,
    "出力は必ず次の形式のJSON配列のみとし、それ以外の文章（説明、前置き、コードブロック記号）は一切含めないでください。",
    '例: [{"id":"c1","translated":"自然な訳文"},{"id":"c2","translated":"..."}]',
  ]
    .filter(Boolean)
    .join("\n");

  const model = config.geminiModel || "gemini-flash-lite-latest";

  // 一度に大量に投げると出力が途中で切れてJSONが壊れるため、小さめのバッチに分割する
  const BATCH_SIZE = 25;
  const results = [];
  for (let i = 0; i < cues.length; i += BATCH_SIZE) {
    const batch = cues.slice(i, i + BATCH_SIZE);
    const part = await translateBatch({
      cues: batch,
      systemInstruction,
      model,
      apiKey: config.geminiApiKey,
    });
    results.push(...part);
  }
  return results; // [{id, translated}, ...]
}

// 1バッチ分をGemini APIで翻訳する。
// responseSchemaで出力形式を固定し、必ず有効なJSON配列が返るようにする。
async function translateBatch({ cues, systemInstruction, model, apiKey }) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const userContent = JSON.stringify(
    cues.map((c) => ({ id: c.id, text: c.text }))
  );

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text: userContent }] }],
      generationConfig: {
        temperature: 0.3,
        response_mime_type: "application/json",
        maxOutputTokens: 8192,
        responseSchema: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              id: { type: "STRING" },
              translated: { type: "STRING" },
            },
            required: ["id", "translated"],
          },
        },
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini APIエラー: ${res.status} ${errText}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    const finishReason = data?.candidates?.[0]?.finishReason;
    throw new Error(
      `Gemini APIのレスポンスが空でした (finishReason: ${finishReason})`
    );
  }

  try {
    return JSON.parse(rawText);
  } catch (e) {
    const cleaned = rawText.replace(/```json|```/g, "").trim();
    return JSON.parse(cleaned);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message.type === "TRANSLATE_CHUNK") {
        const config = await loadConfig();
        const glossary =
          config.useGlossary === false
            ? {}
            : await loadGlossaryForGame(message.gameTitle, message.lang);
        const translated = await translateCuesWithGemini({
          cues: message.cues,
          gameTitle: message.gameTitle,
          glossary,
        });
        sendResponse({ ok: true, translated });
      } else if (message.type === "GET_CONFIG") {
        const config = await loadConfig();
        sendResponse({ ok: true, config });
      } else {
        sendResponse({ ok: false, error: "unknown message type" });
      }
    } catch (e) {
      console.error("[yt-ai-caption]", e);
      sendResponse({ ok: false, error: e.message });
    }
  })();
  return true; // 非同期でsendResponseを呼ぶために必要
});
