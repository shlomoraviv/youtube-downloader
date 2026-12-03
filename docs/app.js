/**
 * מוריד יוטיוב · רביב דיגיטל
 *
 * All traffic goes to one host — the Cloudflare Worker — so nothing is asked
 * from youtube.com, googlevideo.com or i.ytimg.com, which a kosher filter
 * blocks. The page itself is static and holds no data of its own: the last ten
 * links live in this browser's localStorage and nowhere else.
 */
(function () {
  "use strict";

  var API = "https://video-dl.master-bot.workers.dev";
  var HISTORY_KEY = "rd.history.v1";
  var CACHE_KEY = "rd.info.v1";
  var CACHE_TTL = 6 * 60 * 60 * 1000;
  var HISTORY_MAX = 10;
  var TIMEOUT = 100000;

  var $ = function (id) {
    return document.getElementById(id);
  };

  var form = $("form");
  var input = $("url");
  var clearBtn = $("clear");
  var submit = $("submit");
  var stage = $("stage");
  var skeleton = $("skeleton");
  var skNote = $("skNote");
  var result = $("result");
  var thumb = $("thumb");
  var thumbWrap = $("thumbWrap");
  var durationEl = $("duration");
  var titleEl = $("title");
  var authorEl = $("author");
  var metaLine = $("metaLine");
  var fromCache = $("fromCache");
  var statusEl = $("status");
  var errorCard = $("error");
  var errorTitle = $("errorTitle");
  var errorText = $("errorText");
  var errorDetailWrap = $("errorDetailWrap");
  var errorDetail = $("errorDetail");
  var retryBtn = $("retry");
  var errorClose = $("errorClose");
  var downloads = $("downloads");
  var historyBox = $("history");
  var historyList = $("historyList");
  var historyClear = $("historyClear");

  var current = null;
  var lastQuery = "";
  var pending = null;
  var stageTimers = [];

  /* ── עזרים ─────────────────────────────────────────────── */

  function parseId(raw) {
    var value = String(raw == null ? "" : raw).trim();
    if (/^[\w-]{11}$/.test(value)) return value;
    var patterns = [
      /[?&]v=([\w-]{11})/,
      /youtu\.be\/([\w-]{11})/,
      /\/shorts\/([\w-]{11})/,
      /\/embed\/([\w-]{11})/,
      /\/live\/([\w-]{11})/,
    ];
    for (var i = 0; i < patterns.length; i += 1) {
      var found = value.match(patterns[i]);
      if (found) return found[1];
    }
    return "";
  }

  function clock(total) {
    var s = Math.max(0, Math.round(Number(total) || 0));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    var pad = function (n) {
      return String(n).padStart(2, "0");
    };
    return h ? h + ":" + pad(m) + ":" + pad(sec) : m + ":" + pad(sec);
  }

  function bytes(size) {
    var n = Number(size) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    if (n >= 1024) return Math.round(n / 1024) + " KB";
    return n > 0 ? n + " B" : "";
  }

  function quality(file) {
    var label = String(file && file.label ? file.label : "");
    if (file && file.height) return file.height + "p";
    var audio = label.match(/AUDIO_QUALITY_(LOW|MEDIUM|HIGH)/i);
    if (audio) {
      var names = { LOW: "איכות נמוכה", MEDIUM: "איכות בינונית", HIGH: "איכות גבוהה" };
      return "M4A · " + names[audio[1].toUpperCase()];
    }
    return label || "—";
  }

  function sleep(ms) {
    return new Promise(function (done) {
      setTimeout(done, ms);
    });
  }

  function status(text) {
    statusEl.textContent = text || "";
  }

  function show(which) {
    skeleton.hidden = which !== "loading";
    result.hidden = which !== "result";
    errorCard.hidden = which !== "error";
    stage.setAttribute("aria-busy", which === "loading" ? "true" : "false");
  }

  function busy(on) {
    submit.disabled = on;
    submit.classList.toggle("busy", on);
    submit.querySelector(".go-label").textContent = on ? "בודק…" : "בדוק";
  }

  /* ── שגיאות ────────────────────────────────────────────── */

  function showError(title, text, detail) {
    errorTitle.textContent = title;
    errorText.textContent = text;
    var note = String(detail || "").trim();
    errorDetailWrap.hidden = !note;
    errorDetail.textContent = note;
    show("error");
    errorCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function networkError() {
    showError(
      "לא הצלחתי להגיע לשרת",
      "ייתכן שהחיבור נפל או שהסינון חוסם את כתובת השרת. נסו שוב בעוד רגע.",
      "הבקשה ל־video-dl.master-bot.workers.dev לא חזרה. אם זה חוזר, כדאי לבדוק שהכתובת הזו מורשית בסינון.",
    );
  }

  /* ── קריאה לשרת ────────────────────────────────────────── */

  function stageNote(text, after) {
    stageTimers.push(
      setTimeout(function () {
        skNote.textContent = text;
      }, after),
    );
  }

  function clearStages() {
    stageTimers.forEach(clearTimeout);
    stageTimers = [];
    skNote.textContent = "פותחים דפדפן בענן ומבקשים מיוטיוב את הסרטון…";
  }

  function readCache(id) {
    try {
      var all = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}") || {};
      var hit = all[id];
      if (hit && hit.data && Date.now() - hit.at < CACHE_TTL) return hit.data;
    } catch (err) {
      /* זיכרון פגום לא מפיל את הדף */
    }
    return null;
  }

  function writeCache(id, data) {
    try {
      var all = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}") || {};
      all[id] = { at: Date.now(), data: data };
      var keys = Object.keys(all);
      if (keys.length > 30) {
        keys
          .sort(function (a, b) {
            return all[a].at - all[b].at;
          })
          .slice(0, keys.length - 30)
          .forEach(function (key) {
            delete all[key];
          });
      }
      localStorage.setItem(CACHE_KEY, JSON.stringify(all));
    } catch (err) {
      /* מצב פרטי או מכסה מלאה — פשוט לא נשמור */
    }
  }

  async function ask(url) {
    var controller = new AbortController();
    pending = controller;
    var timer = setTimeout(function () {
      controller.abort();
    }, TIMEOUT);
    try {
      var answer = await fetch(API + url, {
        signal: controller.signal,
        cache: "no-store",
        mode: "cors",
      });
      var body = await answer.json().catch(function () {
        return null;
      });
      return { ok: answer.ok, status: answer.status, body: body };
    } finally {
      clearTimeout(timer);
      if (pending === controller) pending = null;
    }
  }

  async function fetchInfo(id) {
    var answer;
    try {
      answer = await ask("/api/info?v=" + encodeURIComponent(id));
    } catch (err) {
      if (err && err.name === "AbortError") {
        showError(
          "השרת לא הספיק לענות",
          "פתיחת דפדפן בענן יכולה להימשך זמן רב, במיוחד כשהרבה מבקשים. נסו שוב.",
          "הבקשה בוטלה אחרי 100 שניות.",
        );
      } else {
        networkError();
      }
      return null;
    }

    var body = answer.body;
    if (!body || typeof body !== "object") {
      showError(
        "תשובה לא צפויה מהשרת",
        "השרת החזיר משהו שאינו JSON. נסו שוב.",
        "HTTP " + answer.status,
      );
      return null;
    }

    if (!answer.ok || !body.ok) {
      var note = [body.error, body.detail].filter(Boolean).join(" · ");
      if (/429|rate limit|time limit|quota|limit reached/i.test(note)) {
        showError(
          "מכסת הדפדפן היומית בענן נגמרה",
          "השירות החינמי של Cloudflare מאפשר עשר דקות דפדפן ביום, והן נוצלו. הסרטון הזה ימתין למחר — או שווה לנסות שוב בעוד כמה דקות.",
          note,
        );
        return null;
      }
      var browserProblem = /browser|דפדפן/i.test(note);
      showError(
        browserProblem ? "יוטיוב לא מסרה את הסרטון" : body.error || "לא הצלחתי להביא את הסרטון",
        browserProblem
          ? "השרת ניסה לפתוח את הנגן בענן ולא קיבל את הקובץ. זה קורה כשהסרטון דורש אימות, כשהוא מוגבל לצפייה, או כשהדפדפן בענן תפוס."
          : "אפשר לנסות שוב, או לבדוק שהסרטון פתוח לצפייה ולא מוגבל.",
        note,
      );
      return null;
    }

    if (!body.files || !Object.keys(body.files).length) {
      showError(
        "לא נמצאו קבצים לסרטון הזה",
        "יוטיוב לא הציעה שום גרסה שאפשר להוריד. נסו סרטון אחר.",
        "התשובה הגיעה תקינה אבל בלי קבצים.",
      );
      return null;
    }

    return body;
  }

  /* ── תוצאה ─────────────────────────────────────────────── */

  function paintThumb(id, title) {
    var fallback = thumbWrap.querySelector(".thumb-fallback");
    if (fallback) fallback.remove();
    thumb.hidden = false;
    thumb.alt = "";
    thumb.onload = function () {
      thumb.hidden = false;
    };
    thumb.onerror = function () {
      thumb.hidden = true;
      if (thumbWrap.querySelector(".thumb-fallback")) return;
      var box = document.createElement("div");
      box.className = "thumb-fallback";
      box.setAttribute("aria-hidden", "true");
      box.innerHTML =
        '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3 15l4.5-4.5 4 4 3-3L21 16"/><circle cx="8.5" cy="9" r="1.2"/></svg>';
      thumbWrap.appendChild(box);
      if (title) thumb.alt = "";
    };
    thumb.src = API + "/api/thumb?v=" + encodeURIComponent(id);
  }

  function paintDownloads(data) {
    var plain = data.files.plain;
    var video = data.files.video;
    var audio = data.files.audio;
    var sameAsPlain =
      video && plain && Number(video.bytes) === Number(plain.bytes) && video.height === plain.height;

    var plan = {
      plain: !plain
        ? { off: "אין לסרטון הזה גרסה עם קול" }
        : { sub: "עם קול · " + quality(plain) + (bytes(plain.bytes) ? " · " + bytes(plain.bytes) : "") },
      video: !video
        ? { off: "לא נמצאה גרסת וידאו נפרדת" }
        : sameAsPlain
          ? { off: "הגרסה הזו זהה לקובץ עם הקול — בחרו למעלה" }
          : {
              sub:
                "בלי קול · " +
                quality(video) +
                (bytes(video.bytes) ? " · " + bytes(video.bytes) : "") +
                " · מחברים עם קובץ השמע",
            },
      audio: !audio
        ? { off: "לא נמצאה גרסת שמע" }
        : { sub: quality(audio) + (bytes(audio.bytes) ? " · " + bytes(audio.bytes) : "") + " · קול בלבד" },
    };

    ["plain", "video", "audio"].forEach(function (kind) {
      var button = downloads.querySelector('[data-kind="' + kind + '"]');
      var sub = downloads.querySelector('[data-sub="' + kind + '"]');
      var choice = plan[kind];
      button.classList.remove("busy");
      if (choice.off) {
        button.disabled = true;
        button.title = choice.off;
        button.setAttribute("aria-disabled", "true");
        sub.textContent = choice.off;
      } else {
        button.disabled = false;
        button.removeAttribute("aria-disabled");
        button.title = "הורדה: " + (data.files[kind].file || "");
        sub.textContent = choice.sub;
      }
    });
  }

  function renderResult(data, cached) {
    current = data;
    titleEl.textContent = data.title || "סרטון מיוטיוב";
    authorEl.textContent = data.author || "יוצר לא ידוע";
    durationEl.textContent = clock(data.seconds);
    durationEl.hidden = !data.seconds;
    var count = Object.keys(data.files || {}).length;
    metaLine.textContent =
      (data.seconds ? "אורך " + clock(data.seconds) + " · " : "") + count + " גרסאות זמינות";
    fromCache.hidden = !cached;
    paintThumb(data.id, data.title);
    paintDownloads(data);
    status("");
    show("result");
    titleEl.setAttribute("tabindex", "-1");
    titleEl.focus({ preventScroll: true });
    result.scrollIntoView({ behavior: "smooth", block: "nearest" });
    remember(data);
  }

  /* ── היסטוריה ──────────────────────────────────────────── */

  function readHistory() {
    try {
      var list = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch (err) {
      return [];
    }
  }

  function when(stamp) {
    var minutes = Math.floor((Date.now() - Number(stamp || 0)) / 60000);
    if (!Number.isFinite(minutes) || minutes < 1) return "עכשיו";
    if (minutes < 60) return "לפני " + minutes + " דק׳";
    var hours = Math.floor(minutes / 60);
    if (hours === 1) return "לפני שעה";
    if (hours < 24) return "לפני " + hours + " שעות";
    var days = Math.floor(hours / 24);
    return days === 1 ? "אתמול" : "לפני " + days + " ימים";
  }

  function remember(data) {
    var best = data.files.video || data.files.plain || data.files.audio || {};
    var list = readHistory().filter(function (item) {
      return item && item.id !== data.id;
    });
    list.unshift({
      id: data.id,
      title: data.title || "סרטון מיוטיוב",
      author: data.author || "",
      seconds: Number(data.seconds) || 0,
      quality: quality(best),
      at: Date.now(),
    });
    saveHistory(list.slice(0, HISTORY_MAX));
  }

  function saveHistory(list) {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
    } catch (err) {
      /* אין מקום — ההיסטוריה פשוט לא תישמר */
    }
    paintHistory();
  }

  function paintHistory() {
    var list = readHistory();
    historyBox.hidden = list.length === 0;
    historyList.textContent = "";
    list.forEach(function (item) {
      var row = document.createElement("li");
      var button = document.createElement("button");
      button.type = "button";
      button.className = "hist-item";
      button.title = "בדוק שוב את " + item.title;

      var icon = document.createElement("span");
      icon.className = "hist-play";
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg>';

      var body = document.createElement("span");
      body.className = "hist-body";
      var title = document.createElement("span");
      title.className = "hist-title";
      title.textContent = item.title;
      var meta = document.createElement("span");
      meta.className = "hist-meta";
      meta.textContent = [item.quality, when(item.at)].filter(Boolean).join(" · ");
      body.append(title, meta);
      button.append(icon, body);
      button.addEventListener("click", function () {
        input.value = "https://www.youtube.com/watch?v=" + item.id;
        syncClear();
        run(item.id);
      });
      row.appendChild(button);
      historyList.appendChild(row);
    });
  }

  /* ── הורדה ─────────────────────────────────────────────── */

  function startDownload(kind, button) {
    var file = current && current.files ? current.files[kind] : null;
    if (!file || !file.url) return;

    button.classList.add("busy");
    status("מכינים את הקובץ… השרת פותח דפדפן בענן, זה לוקח כמה שניות.");

    // הורדה דרך iframe מוסתר: הקובץ נשמר, והדף נשאר במקומו גם אם השרת מחזיר שגיאה.
    var frame = document.createElement("iframe");
    var name = "rd-dl-" + Date.now();
    frame.name = name;
    frame.hidden = true;
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:absolute;width:0;height:0;border:0;opacity:0";
    document.body.appendChild(frame);

    var anchor = document.createElement("a");
    anchor.href = file.url;
    anchor.target = name;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();

    setTimeout(function () {
      status("ההורדה בדרך אליכם. אם לא התחילה תוך כמה שניות — נסו שוב.");
      button.classList.remove("busy");
    }, 2200);

    setTimeout(function () {
      status("");
    }, 9000);

    setTimeout(function () {
      anchor.remove();
      frame.remove();
    }, 120000);
  }

  /* ── זרימה ─────────────────────────────────────────────── */

  async function run(raw) {
    var id = parseId(raw);
    lastQuery = id || String(raw || "");

    if (!id) {
      current = null;
      showError(
        "הקישור לא נראה כמו קישור ליוטיוב",
        "אפשר להדביק קישור מלא, קישור משותף או shorts — או רק המזהה בן 11 התווים.",
        "לא נמצא מזהה סרטון בקלט.",
      );
      return;
    }

    if (pending) pending.abort();
    var memory = readCache(id);
    if (memory) {
      busy(false);
      renderResult(memory, true);
      history.replaceState(null, "", "?v=" + id);
      return;
    }

    busy(true);
    status("");
    show("loading");
    skeleton.scrollIntoView({ behavior: "smooth", block: "nearest" });
    clearStages();
    stageNote("עוד רגע — יוטיוב מאטה פתיחת דפדפן חדש. זה עדיין בעבודה.", 9000);
    stageNote("כמעט שם. אפשר להמתין, או לנסות שוב בעוד חצי דקה.", 24000);

    var data = await fetchInfo(id);
    clearStages();
    busy(false);

    if (!data) {
      current = null;
      return;
    }

    writeCache(id, data);
    renderResult(data, false);
    history.replaceState(null, "", "?v=" + id);
  }

  function syncClear() {
    clearBtn.hidden = input.value.trim() === "";
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var value = input.value;
    if (!value.trim()) {
      input.focus();
      showError("צריך קישור קודם", "הדביקו קישור לסרטון יוטיוב בתיבה למעלה ואז לחצו על «בדוק».", "");
      return;
    }
    run(value);
  });

  input.addEventListener("input", syncClear);

  input.addEventListener("paste", function () {
    setTimeout(syncClear, 0);
  });

  clearBtn.addEventListener("click", function () {
    input.value = "";
    syncClear();
    input.focus();
  });

  retryBtn.addEventListener("click", function () {
    if (lastQuery) run(lastQuery);
    else input.focus();
  });

  errorClose.addEventListener("click", function () {
    errorCard.hidden = true;
    if (current) show("result");
  });

  downloads.addEventListener("click", function (event) {
    var button = event.target.closest(".dl");
    if (!button || button.disabled) return;
    startDownload(button.getAttribute("data-kind"), button);
  });

  historyClear.addEventListener("click", function () {
    saveHistory([]);
  });

  /* ── התחלה ─────────────────────────────────────────────── */

  syncClear();
  paintHistory();

  var shared = parseId(new URLSearchParams(location.search).get("v") || "");
  if (shared) {
    input.value = "https://www.youtube.com/watch?v=" + shared;
    syncClear();
    run(shared);
  }
})();
