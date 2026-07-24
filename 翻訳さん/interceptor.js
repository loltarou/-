// interceptor.js
// ページ本体(main world)に注入され、YouTube自身が発行する字幕データ取得リクエスト
// (api/timedtext&fmt=json3) のレスポンスを横取りする。
// YouTube自身のリクエストには正しいpoTokenが付いているため中身が返ってくる。
// 取得したJSONは postMessage で content_script.js に渡す。
(function () {
  function isCaptionUrl(url) {
    return typeof url === "string" && url.includes("api/timedtext");
  }

  let latest = null; // {text, url} 直近に横取りした字幕(既に取得済みのケース対策)

  function post(text, url, via) {
    try {
      if (!text) return;
      latest = { text, url };
      window.postMessage(
        { type: "YT_AI_CAPTION_INTERCEPTED", data: text, url, via },
        "*"
      );
    } catch (e) {}
  }

  // content_scriptからの「直近の字幕をくれ」要求に応える(ボタンを押す前に
  // YouTubeが既に字幕を取得済みだった場合でも拾えるようにする)
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.type === "YT_AI_CAPTION_REQUEST_LATEST" && latest) {
      window.postMessage(
        {
          type: "YT_AI_CAPTION_INTERCEPTED",
          data: latest.text,
          url: latest.url,
          via: "cache",
        },
        "*"
      );
    }
  });

  // --- XMLHttpRequest フック ---
  const origOpen = window.XMLHttpRequest.prototype.open;
  window.XMLHttpRequest.prototype.open = function (method, url) {
    if (isCaptionUrl(url)) {
      this.addEventListener("load", function () {
        post(this.responseText, url, "xhr");
      });
    }
    return origOpen.apply(this, arguments);
  };

  // --- fetch フック ---
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    let url = "";
    try {
      url = typeof input === "string" ? input : input?.url || "";
    } catch (e) {}
    const p = origFetch.apply(this, arguments);
    if (isCaptionUrl(url)) {
      p.then((res) => {
        try {
          res
            .clone()
            .text()
            .then((t) => post(t, url, "fetch"))
            .catch(() => {});
        } catch (e) {}
      }).catch(() => {});
    }
    return p;
  };

  window.postMessage({ type: "YT_AI_CAPTION_INTERCEPTOR_READY" }, "*");
})();
