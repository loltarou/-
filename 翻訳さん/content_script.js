(() => {
  const LOG = (...args) => console.log("[yt-ai-caption]", ...args);
  const WARN = (...args) => console.warn("[yt-ai-caption]", ...args);
  const ERR = (...args) => console.error("[yt-ai-caption]", ...args);

  LOG("content_script.js が読み込まれました (URL:", location.href, ")");

  const STATE = {
    enabled: false,
    videoId: null,
    cues: [],
    translatedById: new Map(),
    translatedUntilMs: 0,
    gameTitle: "",
    captionLang: "", // 横取りした字幕の言語コード(en/ko/zh等)
    config: null,
    observer: null,
    isRewriting: false,
  };

  // 字幕URLの lang パラメータから言語コードを取り出す
  function parseCaptionLang(url) {
    try {
      const u = new URL(url, location.href);
      return u.searchParams.get("lang") || "";
    } catch (e) {
      const m = /[?&]lang=([^&]+)/.exec(url || "");
      return m ? decodeURIComponent(m[1]) : "";
    }
  }

  function getVideoId() {
    const params = new URLSearchParams(location.search);
    return params.get("v");
  }

  function getVideoElement() {
    return document.querySelector("video.html5-main-video");
  }

  function getMoviePlayer() {
    return document.getElementById("movie_player");
  }

  // 説明欄の「ゲーム属性」チップからゲームタイトルを拾う。
  // YouTubeは新しいview-modelコンポーネント(ytVideoAttribute...)にゲーム情報を
  // 置くようになったため、まずそれを最優先で見る。見つからなければ旧構造も試す。
  function detectGameTitle() {
    // 新構造: <h1 class="ytVideoAttributeViewModelTitle">League of Legends</h1>
    const titleEl = document.querySelector(".ytVideoAttributeViewModelTitle");
    if (titleEl && titleEl.textContent.trim()) {
      return titleEl.textContent.trim();
    }
    // 新構造(フォールバック): <a aria-label="ゲーム名">
    const attrLink = document.querySelector(
      "yt-video-attribute-view-model a[aria-label]"
    );
    if (attrLink && attrLink.getAttribute("aria-label")?.trim()) {
      return attrLink.getAttribute("aria-label").trim();
    }
    // 旧構造
    const legacySelectors = [
      'ytd-rich-metadata-renderer a[href*="/results"]',
      'ytd-video-owner-renderer + * a[href*="/gaming"]',
    ];
    for (const sel of legacySelectors) {
      const el = document.querySelector(sel);
      if (el && el.textContent.trim()) {
        return el.textContent.trim();
      }
    }
    return "";
  }

  function injectButton() {
    const controls = document.querySelector(".ytp-right-controls");
    if (!controls) {
      WARN("injectButton: .ytp-right-controls が見つかりません");
      return;
    }
    if (document.getElementById("yt-ai-caption-btn")) {
      LOG("injectButton: ボタンは既に存在します（スキップ）");
      return;
    }

    const btn = document.createElement("button");
    btn.id = "yt-ai-caption-btn";
    btn.className = "ytp-button yt-ai-caption-btn";
    btn.title = "AI字幕翻訳 (OFF) ／ 右クリックで設定";

    // 自作の assets/icon.svg を表示する。
    // OFF/ONの色分けはCSSのfilter(グレースケール/光)で行う。
    const img = document.createElement("img");
    img.src = chrome.runtime.getURL("assets/icon.svg");
    img.alt = "AI字幕翻訳";
    btn.appendChild(img);

    btn.addEventListener("click", () => {
      LOG("★ボタンのクリックイベントを検知しました★");
      onToggleClicked();
    });
    // 右クリックで設定パネルを開く。ブラウザ標準メニューを抑制し、
    // YouTube側のカスタム右クリックメニューが出ないよう伝播も止める。
    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      toggleSettingsPanel();
    });
    controls.prepend(btn);
    LOG("injectButton: AI字幕翻訳ボタンを注入しました");
  }

  function setButtonActiveState(active) {
    const btn = document.getElementById("yt-ai-caption-btn");
    if (btn) {
      btn.classList.toggle("yt-ai-caption-btn--active", active);
      btn.title = `AI字幕翻訳 (${active ? "ON" : "OFF"}) ／ 右クリックで設定`;
    }
  }

  // ===== 設定 (chrome.storage.local) =====
  const SETTINGS_DEFAULTS = {
    manualGameTitle: "", // "" = 自動検出
    autoStart: false, // 動画を開いたら自動でON
    geminiApiKey: "", // "" = config.jsonの値を使用
    lookaheadSeconds: 60,
    useGlossary: true,
  };

  async function getSettings() {
    try {
      const s = await chrome.storage.local.get(Object.keys(SETTINGS_DEFAULTS));
      return { ...SETTINGS_DEFAULTS, ...s };
    } catch (e) {
      return { ...SETTINGS_DEFAULTS };
    }
  }

  async function setSetting(key, value) {
    try {
      await chrome.storage.local.set({ [key]: value });
    } catch (e) {
      WARN("設定の保存に失敗:", e?.message);
    }
  }

  // index.jsonからゲーム一覧(キー)を取得。ドロップダウン生成用。
  async function loadGameList() {
    try {
      const res = await fetch(chrome.runtime.getURL("glossaries/index.json"));
      const index = await res.json();
      const EXCLUDE = new Set(["_comment", "サンプルゲーム", "Sample Game"]);
      const seen = new Set();
      const list = [];
      for (const k of Object.keys(index)) {
        if (EXCLUDE.has(k)) continue;
        const lc = k.toLowerCase();
        if (seen.has(lc)) continue; // 大小文字違いの重複を除外
        seen.add(lc);
        list.push(k);
      }
      return list;
    } catch (e) {
      return [];
    }
  }

  // ===== 設定パネル =====
  let settingsPanelEl = null;

  async function toggleSettingsPanel() {
    if (settingsPanelEl) {
      closeSettingsPanel();
      return;
    }
    await openSettingsPanel();
  }

  function closeSettingsPanel() {
    settingsPanelEl?.remove();
    settingsPanelEl = null;
    document.removeEventListener("click", onOutsideClick, true);
    document.removeEventListener("keydown", onPanelKeydown, true);
  }

  function onOutsideClick(e) {
    if (
      settingsPanelEl &&
      !settingsPanelEl.contains(e.target) &&
      e.target.id !== "yt-ai-caption-btn" &&
      !e.target.closest?.("#yt-ai-caption-btn")
    ) {
      closeSettingsPanel();
    }
  }

  function onPanelKeydown(e) {
    if (e.key === "Escape") closeSettingsPanel();
  }

  async function openSettingsPanel() {
    const [settings, games] = await Promise.all([getSettings(), loadGameList()]);

    const panel = document.createElement("div");
    panel.id = "yt-ai-caption-settings";
    panel.className = "yt-ai-caption-settings";

    const gameOptions = ['<option value="">自動検出</option>']
      .concat(
        games.map(
          (g) =>
            `<option value="${g.replace(/"/g, "&quot;")}"${
              settings.manualGameTitle === g ? " selected" : ""
            }>${g}</option>`
        )
      )
      .join("");

    panel.innerHTML = `
      <div class="yac-title">AI字幕翻訳 設定</div>

      <label class="yac-row">
        <span>ゲーム</span>
        <select class="yac-input" data-key="manualGameTitle">${gameOptions}</select>
      </label>

      <label class="yac-row yac-check">
        <input type="checkbox" data-key="autoStart" ${settings.autoStart ? "checked" : ""}>
        <span>動画を開いたら自動でON</span>
      </label>

      <label class="yac-row">
        <span>Gemini APIキー</span>
        <input class="yac-input" type="password" data-key="geminiApiKey"
               value="${(settings.geminiApiKey || "").replace(/"/g, "&quot;")}"
               placeholder="空ならconfig.jsonの値を使用">
      </label>

      <label class="yac-row">
        <span>先読み秒数</span>
        <input class="yac-input yac-num" type="number" min="10" max="300" step="5"
               data-key="lookaheadSeconds" value="${settings.lookaheadSeconds}">
      </label>

      <label class="yac-row yac-check">
        <input type="checkbox" data-key="useGlossary" ${settings.useGlossary ? "checked" : ""}>
        <span>用語集を使う</span>
      </label>

      <div class="yac-note">変更は即保存され、次の翻訳から反映されます。</div>
    `;

    // 変更ハンドラ
    panel.querySelectorAll("[data-key]").forEach((el) => {
      const key = el.getAttribute("data-key");
      const evt = el.type === "checkbox" || el.tagName === "SELECT" ? "change" : "input";
      el.addEventListener(evt, () => {
        let value;
        if (el.type === "checkbox") value = el.checked;
        else if (el.type === "number") value = Number(el.value) || SETTINGS_DEFAULTS[key];
        else value = el.value;
        setSetting(key, value);
        // 開いている翻訳セッションにも一部即反映
        if (key === "manualGameTitle") STATE.gameTitle = value || STATE.gameTitle;
        if (key === "lookaheadSeconds" && STATE.config) STATE.config.lookaheadSeconds = value;
      });
    });
    // パネル内クリックで閉じないように
    panel.addEventListener("click", (e) => e.stopPropagation());

    const player = getMoviePlayer() || document.body;
    player.appendChild(panel);
    settingsPanelEl = panel;

    // 少し遅らせて外側クリック監視を開始(この右クリック自体で閉じないため)
    setTimeout(() => {
      document.addEventListener("click", onOutsideClick, true);
      document.addEventListener("keydown", onPanelKeydown, true);
    }, 0);
  }

  function getCaptionsButton() {
    return document.querySelector(".ytp-subtitles-button");
  }

  function isCaptionsOn() {
    const btn = getCaptionsButton();
    return btn?.getAttribute("aria-pressed") === "true";
  }

  // 実際のCCボタンをDOMクリックして字幕をON化する。
  // これによりYouTube本体が字幕データ(timedtext)を取りに行き、
  // interceptorがそのレスポンスを横取りできる。
  // (player.setOptionは隔離環境から呼べないため、DOMクリックで代替する)
  function enableAsrCaptions() {
    const btn = getCaptionsButton();
    if (!btn) {
      WARN("CCボタン(.ytp-subtitles-button)が見つかりません");
      return;
    }
    if (!isCaptionsOn()) {
      LOG("CCボタンをクリックして字幕をONにします");
      btn.click();
    } else {
      // 既にON: YouTubeが字幕取得済みかもしれない。OFF→ONで再取得を促す。
      LOG("字幕は既にON。OFF→ONで再取得を促します");
      btn.click();
      setTimeout(() => {
        if (!isCaptionsOn()) btn.click();
      }, 150);
    }
  }

  function restoreOriginalCaptionState() {
    // 翻訳OFF時は字幕もOFFに戻す(元々OFFだった前提)
    if (isCaptionsOn()) {
      const btn = getCaptionsButton();
      btn?.click();
    }
  }

  function injectInterceptor() {
    if (document.getElementById("yt-ai-caption-interceptor")) return;
    const script = document.createElement("script");
    script.id = "yt-ai-caption-interceptor";
    script.src = chrome.runtime.getURL("interceptor.js");
    document.documentElement.appendChild(script);
  }

  // 横取りした字幕データをパースしてcue配列にする。
  // json3(JSON)とsrv3/srv1(XML)の両方に対応する。
  function parseCaptions(raw) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      // json3形式
      const data = JSON.parse(trimmed);
      const cues = [];
      let idCounter = 0;
      for (const ev of data.events || []) {
        if (!ev.segs) continue;
        const text = ev.segs.map((s) => s.utf8 || "").join("").trim();
        if (!text) continue;
        cues.push({
          id: `c${idCounter++}`,
          startMs: ev.tStartMs,
          endMs: ev.tStartMs + (ev.dDurationMs || 0),
          text,
        });
      }
      return cues;
    }
    // XML形式(srv3: <p t=.. d=..>, srv1: <text start=.. dur=..>)
    const doc = new DOMParser().parseFromString(trimmed, "text/xml");
    const cues = [];
    let idCounter = 0;
    const pNodes = doc.querySelectorAll("p");
    if (pNodes.length > 0) {
      for (const p of pNodes) {
        const text = (p.textContent || "").trim();
        if (!text) continue;
        const startMs = Number(p.getAttribute("t") || 0);
        const durMs = Number(p.getAttribute("d") || 0);
        cues.push({ id: `c${idCounter++}`, startMs, endMs: startMs + durMs, text });
      }
      return cues;
    }
    for (const t of doc.querySelectorAll("text")) {
      const text = (t.textContent || "").trim();
      if (!text) continue;
      const startMs = Math.round(Number(t.getAttribute("start") || 0) * 1000);
      const durMs = Math.round(Number(t.getAttribute("dur") || 0) * 1000);
      cues.push({ id: `c${idCounter++}`, startMs, endMs: startMs + durMs, text });
    }
    return cues;
  }

  // 細切れのASR字幕を、文の区切り・間(ポーズ)・長さでまとめて
  // 「文単位」に近いcueに再構成する。訳文が自然になり、翻訳回数(トークン)も減る。
  function mergeCues(fine) {
    const MAX_CHARS = 140; // 1グループの最大文字数
    const MAX_COUNT = 12; // 1グループの最大断片数
    const GAP_MS = 1200; // これ以上の間があれば区切る
    const SENTENCE_END = /[.!?。！？…]["'”’)\]]?\s*$/;

    const merged = [];
    let cur = null;
    let idc = 0;
    const flush = () => {
      if (cur) {
        merged.push({
          id: `m${idc++}`,
          startMs: cur.startMs,
          endMs: cur.endMs,
          text: cur.text,
        });
        cur = null;
      }
    };

    for (const c of fine) {
      if (!cur) {
        cur = { startMs: c.startMs, endMs: c.endMs, text: c.text, count: 1 };
        continue;
      }
      const gap = c.startMs - cur.endMs;
      const wouldLen = cur.text.length + 1 + c.text.length;
      if (
        SENTENCE_END.test(cur.text) ||
        gap > GAP_MS ||
        wouldLen > MAX_CHARS ||
        cur.count >= MAX_COUNT
      ) {
        flush();
        cur = { startMs: c.startMs, endMs: c.endMs, text: c.text, count: 1 };
      } else {
        cur.text += " " + c.text;
        cur.endMs = c.endMs;
        cur.count += 1;
      }
    }
    flush();
    return merged;
  }

  function fetchCaptionCuesLocal() {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        window.removeEventListener("message", messageHandler);
        reject(
          new Error(
            "字幕データの横取りがタイムアウトしました(10秒)。字幕がONにできていないか、YouTubeが字幕を取得していない可能性があります"
          )
        );
      }, 10000);

      function messageHandler(event) {
        if (
          event.source !== window ||
          event.data?.type !== "YT_AI_CAPTION_INTERCEPTED"
        )
          return;

        window.removeEventListener("message", messageHandler);
        clearTimeout(timeout);
        const raw = event.data.data || "";
        STATE.captionLang = parseCaptionLang(event.data.url);
        LOG(
          `字幕データを横取りしました (経路: ${event.data.via}, 言語: ${STATE.captionLang || "不明"}, サイズ: ${raw.length})`
        );

        try {
          const fine = parseCaptions(raw);
          const cues = mergeCues(fine);
          LOG(
            `パース結果: 元${fine.length}件 → マージ後${cues.length}件`,
            cues.slice(0, 3).map((c) => c.text)
          );
          if (cues.length === 0) {
            reject(new Error("横取りした字幕データにセグメントがありませんでした"));
          } else {
            resolve(cues);
          }
        } catch (e) {
          reject(e);
        }
      }

      window.addEventListener("message", messageHandler);

      // (1) 既にYouTubeが字幕を取得済みなら、interceptorのキャッシュを再送してもらう
      window.postMessage({ type: "YT_AI_CAPTION_REQUEST_LATEST" }, "*");
      // (2) まだ取得していないなら、CCボタンをONにしてYouTubeに取得させる
      enableAsrCaptions();
    });
  }

  // 拡張機能がリロードされると、古いcontent_scriptのchrome.runtimeは無効になる
  // (chrome.runtime.id が undefined になる)。その状態で送信しようとすると
  // "Extension context invalidated" が出るため、事前に検知してクリーンに停止する。
  function isExtensionAlive() {
    try {
      return !!chrome.runtime?.id;
    } catch (e) {
      return false;
    }
  }

  function teardownForInvalidatedContext() {
    LOG("拡張機能がリロードされたため停止します。タブをF5で再読み込みしてください。");
    STATE.enabled = false;
    setButtonActiveState(false);
    STATE.observer?.disconnect();
    const video = getVideoElement();
    video?.removeEventListener("timeupdate", ensureTranslatedAhead);
    video?.removeEventListener("seeked", onSeeked);
  }

  function sendMessage(message) {
    return new Promise((resolve) => {
      if (!isExtensionAlive()) {
        resolve({ ok: false, error: "context-invalidated" });
        return;
      }
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response);
        });
      } catch (e) {
        resolve({ ok: false, error: e.message });
      }
    });
  }

  async function ensureTranslatedAhead() {
    const video = getVideoElement();
    if (!video || !STATE.enabled) return;

    // 拡張機能がリロードされていたら、これ以上動かさず後始末して抜ける
    if (!isExtensionAlive()) {
      teardownForInvalidatedContext();
      return;
    }

    const nowMs = video.currentTime * 1000;
    const lookaheadMs = (STATE.config?.lookaheadSeconds ?? 60) * 1000;
    const rebufferMs = (STATE.config?.rebufferThresholdSeconds ?? 20) * 1000;

    if (STATE.translatedUntilMs - nowMs > rebufferMs) return;

    const targetUntilMs = nowMs + lookaheadMs;
    const chunkCues = STATE.cues.filter(
      (c) =>
        c.startMs >= STATE.translatedUntilMs && c.startMs < targetUntilMs
    );
    if (chunkCues.length === 0) {
      STATE.translatedUntilMs = targetUntilMs;
      return;
    }

    STATE.translatedUntilMs = targetUntilMs;

    LOG(`翻訳リクエスト送信: ${chunkCues.length}件 (nowMs=${Math.round(nowMs)})`);
    const res = await sendMessage({
      type: "TRANSLATE_CHUNK",
      cues: chunkCues,
      gameTitle: STATE.gameTitle,
      lang: STATE.captionLang,
    });

    if (!res?.ok) {
      WARN("翻訳に失敗しました:", res?.error);
      return;
    }

    LOG(`翻訳成功: ${res.translated?.length ?? 0}件を受信`);
    for (const item of res.translated) {
      STATE.translatedById.set(item.id, item.translated);
    }
  }

  function onSeeked() {
    const video = getVideoElement();
    if (!video || !STATE.enabled) return;
    const nowMs = video.currentTime * 1000;
    if (nowMs < STATE.translatedUntilMs - (STATE.config?.lookaheadSeconds ?? 60) * 1000 || nowMs > STATE.translatedUntilMs) {
      STATE.translatedUntilMs = nowMs;
    }
    ensureTranslatedAhead();
  }

  function findCurrentTranslation(nowMs) {
    const cue = STATE.cues.find(
      (c) => c.startMs <= nowMs && nowMs < c.endMs
    );
    if (!cue) return null;
    return STATE.translatedById.get(cue.id) || null;
  }

  function rewriteCaptionDom() {
    if (!STATE.enabled || STATE.isRewriting) return;
    const container = document.querySelector(".ytp-caption-window-container");
    if (!container) return;

    const video = getVideoElement();
    if (!video) return;
    const translated = findCurrentTranslation(video.currentTime * 1000);
    if (!translated) return;

    const segments = container.querySelectorAll(".ytp-caption-segment");
    if (segments.length === 0) return;

    const combinedOriginal = Array.from(segments)
      .map((s) => s.textContent)
      .join(" ");
    if (combinedOriginal === translated) return;

    STATE.isRewriting = true;
    STATE.observer?.disconnect();

    segments[0].textContent = translated;
    for (let i = 1; i < segments.length; i++) {
      segments[i].textContent = "";
    }

    STATE.observer?.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    STATE.isRewriting = false;
  }

  function setupObserver() {
    const container = document.querySelector(".ytp-caption-window-container");
    if (!container) return;
    STATE.observer = new MutationObserver(() => {
      if (STATE.isRewriting) return;
      rewriteCaptionDom();
    });
    STATE.observer.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  async function onToggleClicked() {
    LOG("ボタンがクリックされました。現在のenabled=", STATE.enabled);
    STATE.enabled = !STATE.enabled;
    setButtonActiveState(STATE.enabled);

    if (!STATE.enabled) {
      LOG("OFFにしました。字幕を元に戻します");
      restoreOriginalCaptionState();
      STATE.observer?.disconnect();
      return;
    }

    try {
      LOG("[1/6] GET_CONFIG を background に問い合わせ中...");
      const configRes = await sendMessage({ type: "GET_CONFIG" });
      LOG("[1/6] GET_CONFIG の応答:", configRes);
      STATE.config = configRes?.config || {};

      // config.manualGameTitle が設定されていればそれを最優先(手動選択)。
      // 空なら自動検出(ゲームチップ)を使う。
      const manual = (STATE.config.manualGameTitle || "").trim();
      STATE.gameTitle = manual || detectGameTitle() || "";
      LOG(
        `[2/6] ゲームタイトル: ${JSON.stringify(STATE.gameTitle)} (${manual ? "手動指定" : "自動検出"})`
      );

      STATE.videoId = getVideoId();
      LOG("[3/6] videoId:", STATE.videoId);
      STATE.translatedById.clear();
      STATE.translatedUntilMs = 0;

      LOG("[4/6] 字幕データ(cues)を取得します（字幕ON→横取り）...");
      STATE.cues = await fetchCaptionCuesLocal();
      LOG(`[5/6] cues 取得成功: ${STATE.cues.length}件`, STATE.cues.slice(0, 3));

      if (STATE.cues.length === 0) {
        WARN("cuesが0件でした。字幕トラックはあるが中身が空の可能性があります");
      }

      setupObserver();
      LOG("[6/6] 先読み翻訳を開始します");
      await ensureTranslatedAhead();

      const video = getVideoElement();
      if (!video) {
        ERR("video要素が見つかりません。字幕書き換えができません");
      }
      video?.addEventListener("timeupdate", ensureTranslatedAhead);
      video?.addEventListener("seeked", onSeeked);
      LOG("有効化完了。字幕の書き換え待機中");
    } catch (e) {
      ERR("有効化処理でエラーが発生しました:", e?.message, e);
      STATE.enabled = false;
      setButtonActiveState(false);
    }
  }

  function resetStateForNewVideo() {
    STATE.enabled = false;
    STATE.cues = [];
    STATE.translatedById.clear();
    STATE.translatedUntilMs = 0;
    setButtonActiveState(false);
  }

  // ===== 自動でON =====
  let lastAutoStartedVideoId = null;
  let autoStartTimer = null;

  function scheduleAutoStart() {
    if (autoStartTimer) clearInterval(autoStartTimer);
    let attempts = 0;
    autoStartTimer = setInterval(async () => {
      attempts++;
      const settings = await getSettings();
      const vid = getVideoId();
      if (!settings.autoStart || !vid || STATE.enabled || lastAutoStartedVideoId === vid) {
        clearInterval(autoStartTimer);
        autoStartTimer = null;
        return;
      }
      // プレイヤー・字幕ボタンの準備が整うまで待つ(最大約10秒)
      const ready =
        document.querySelector(".ytp-right-controls") &&
        getVideoElement() &&
        getCaptionsButton();
      if (ready) {
        clearInterval(autoStartTimer);
        autoStartTimer = null;
        lastAutoStartedVideoId = vid;
        LOG("自動ONが有効なため、翻訳を自動開始します");
        onToggleClicked();
      } else if (attempts > 20) {
        clearInterval(autoStartTimer);
        autoStartTimer = null;
        LOG("自動ON: プレイヤーの準備待ちがタイムアウトしました");
      }
    }, 500);
  }

  document.addEventListener("yt-navigate-finish", () => {
    closeSettingsPanel();
    resetStateForNewVideo();
    injectButton();
    scheduleAutoStart();
  });

  injectInterceptor();

  const initInterval = setInterval(() => {
    if (document.querySelector(".ytp-right-controls")) {
      injectButton();
      clearInterval(initInterval);
      scheduleAutoStart();
    }
  }, 500);
})();