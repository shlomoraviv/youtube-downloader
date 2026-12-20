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
  var pasteBtn = $("paste");
  var clearBtn = $("clear");
  var submit = $("submit");
  var stage = $("stage");
  var skeleton = $("skeleton");
  var skNote = $("skNote");
  var steps = $("steps");
  var result = $("result");
  var thumb = $("thumb");
  var thumbWrap = $("thumbWrap");
  var durationEl = $("duration");
  var titleEl = $("title");
  var authorEl = $("author");
  var metaChips = $("metaChips");
  var fromCache = $("fromCache");
  var quality = $("quality");
  var qualityList = $("qualityList");
  var downloads = $("downloads");
  var splitNote = $("splitNote");
  var splitNoteText = $("splitNoteText");
  var statusEl = $("status");
  var errorCard = $("error");
  var errorTitle = $("errorTitle");
  var errorText = $("errorText");
  var errorDetailWrap = $("errorDetailWrap");
  var errorDetail = $("errorDetail");
  var retryBtn = $("retry");
  var errorClose = $("errorClose");
  var forceDl = $("forceDl");
  var historyBox = $("history");
  var historyList = $("historyList");
  var historyClear = $("historyClear");

  var current = null;
  var chosenVideo = null;
  var lastQuery = "";
  var pending = null;
  var stepTimers = [];
  var readyFiles = {};
  var orderEpoch = 0;
  var lastRetry = null;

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

  function qualityOf(file) {
    if (!file) return "";
    if (file.height) return file.height + "p";
    var label = String(file.label || "");
    var audio = label.match(/AUDIO_QUALITY_(LOW|MEDIUM|HIGH)/i);
    if (audio) {
      var names = { LOW: "איכות נמוכה", MEDIUM: "איכות בינונית", HIGH: "איכות גבוהה" };
      return names[audio[1].toUpperCase()] || "שמע";
    }
    return file.container === "webm" ? "WebM" : label || "שמע";
  }

  function extOf(file) {
    if (!file) return "";
    if (file.container === "webm") return "WebM";
    return file.kind === "audio" ? "M4A" : "MP4";
  }

  /**
   * H.264 and AAC open in every player. AV1, VP9 and Opus do not — and the
   * players that do open them tend to show a made up length and stumble when
   * the bar is dragged. The name is spelled out only when it is not the safe
   * kind, so a normal download stays quiet.
   */
  function codecName(file) {
    var codec = String((file && file.codec) || "");
    if (codec === "av01") return "AV1";
    if (codec === "vp9" || codec === "vp8") return "VP9";
    if (codec === "opus") return "Opus";
    return "";
  }

  function playsEverywhere(file) {
    return !codecName(file);
  }

  function join(list) {
    return list.filter(Boolean).join(" · ");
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
    // The last result stays on screen: a failed download should not also take
    // away the other buttons, which are often the way out.
    skeleton.hidden = true;
    errorCard.hidden = false;
    result.hidden = !current;
    stage.setAttribute("aria-busy", "false");
    errorCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function networkError() {
    showError(
      "לא הצלחתי להגיע לשרת",
      "ייתכן שהחיבור נפל או שהסינון חוסם את כתובת השרת. נסו שוב בעוד רגע.",
      "הבקשה ל־video-dl.master-bot.workers.dev לא חזרה. אם זה חוזר, כדאי לבדוק שהכתובת הזו מורשית בסינון.",
    );
  }

  function failureText(note) {
    if (/429|rate limit|quota|limit reached/i.test(note)) {
      return {
        title: "מכסת הדפדפן היומית בענן נגמרה",
        text: "השירות החינמי של Cloudflare מאפשר עשר דקות דפדפן ביום, והן נוצלו. נסו שוב מחר — או בעוד כמה דקות.",
      };
    }
    return {
      title: "יוטיוב לא מסרה את הסרטון",
      text: "השרת פתח נגן בענן ולא קיבל את הקובץ. זה קורה כשהסרטון דורש אימות, כשהוא מוגבל לצפייה, או כשהוא נמחק.",
    };
  }

  /* ── קריאה לשרת ────────────────────────────────────────── */

  function clearStages() {
    stepTimers.forEach(clearTimeout);
    stepTimers = [];
    skNote.textContent = "זה לוקח בדרך כלל חמש עד עשר שניות.";
    [].forEach.call(steps.querySelectorAll(".step"), function (step, index) {
      step.classList.toggle("done", index === 0);
      step.classList.toggle("active", index === 1);
    });
  }

  function stageAt(which) {
    [].forEach.call(steps.querySelectorAll(".step"), function (step, index) {
      step.classList.toggle("done", index < which);
      step.classList.toggle("active", index === which);
    });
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

  function ask(url, options) {
    var controller = new AbortController();
    pending = controller;
    var wait = (options && options.timeout) || TIMEOUT;
    var timer = setTimeout(function () {
      controller.abort();
    }, wait);
    var settings = { signal: controller.signal, cache: "no-store", mode: "cors" };
    if (options && options.headers) settings.headers = options.headers;
    return fetch(API + url, settings).finally(function () {
      clearTimeout(timer);
      if (pending === controller) pending = null;
    });
  }

  function friendlyError(err) {
    var raw = String((err && err.message) || err || "");
    if (/failed to fetch|networkerror|load failed|network request failed/i.test(raw)) {
      return "החיבור לשרת נקטע. בדקו את הרשת ונסו שוב — הקובץ ממשיך להיבנות בענן.";
    }
    if (err && err.name === "AbortError") {
      return "השרת לא ענה בזמן. נסו שוב בעוד רגע.";
    }
    return raw;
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

    var body = await answer.json().catch(function () {
      return null;
    });
    if (!body || typeof body !== "object") {
      showError("תשובה לא צפויה מהשרת", "השרת החזיר משהו שאינו JSON. נסו שוב.", "HTTP " + answer.status);
      return null;
    }

    if (!answer.ok || !body.ok) {
      var note = [body.error, body.detail].filter(Boolean).join(" · ");
      var said = failureText(note);
      showError(said.title, said.text, note);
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

  function paintThumb(id) {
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
    };
    thumb.src = API + "/api/thumb?v=" + encodeURIComponent(id);
  }

  function chip(text) {
    var item = document.createElement("li");
    item.textContent = text;
    return item;
  }

  function paintMetaChips(data) {
    metaChips.textContent = "";
    if (data.seconds) metaChips.appendChild(chip("אורך " + clock(data.seconds)));
    var best = data.files.video || data.files.plain;
    if (best && best.height) metaChips.appendChild(chip("עד " + best.height + "p"));
    var count = Object.keys(data.files).length;
    metaChips.appendChild(chip(count + " קבצים"));
  }

  /** The sizes and labels of every picture-only quality, best first. */
  function videoOptions(data) {
    var raw = (data.options && data.options.video) || [];
    if (!raw.length && data.files.video) raw = [data.files.video];
    // Only the files that open in every player matter now: the cloud builds
    // the download as H.264 + AAC anyway, and AV1/VP9 would only confuse.
    var playable = raw.filter(function (file) {
      return playsEverywhere(file);
    });
    var list = playable.length ? playable : raw;
    return list.map(function (file) {
      var twin =
        data.files.video && file.itag === data.files.video.itag ? data.files.video.bytes : file.bytes;
      return {
        itag: file.itag,
        url: file.url,
        label: file.height ? file.height + "p" : file.label || "",
        height: file.height,
        codec: file.codec || "",
        bytes: Number(twin) || 0,
      };
    });
  }

  function paintQuality(data) {
    var list = videoOptions(data);
    qualityList.textContent = "";
    if (list.length < 2) {
      quality.hidden = true;
      chosenVideo = list[0] || null;
      return;
    }
    quality.hidden = false;
    var wanted = chosenVideo && list.some(function (item) {
      return item.itag === chosenVideo.itag;
    });
    if (!wanted) {
      // ברירת מחדל: האיכות הגבוהה שקטנה מ־480p — קבצים קטנים יורדים מהר.
      chosenVideo = null;
      for (var i = 0; i < list.length; i += 1) {
        if (list[i].height && list[i].height <= 480) {
          chosenVideo = list[i];
          break;
        }
      }
      if (!chosenVideo) chosenVideo = list[0];
    }

    list.forEach(function (option) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "qchip";
      button.setAttribute("role", "radio");
      button.setAttribute("aria-checked", option.itag === chosenVideo.itag ? "true" : "false");
      button.dataset.itag = String(option.itag);

      var label = document.createElement("b");
      label.textContent = option.label || String(option.itag);
      var size = document.createElement("small");
      size.textContent = join([bytes(option.bytes), codecName(option)]);
      if (!playsEverywhere(option)) {
        button.title = "קובץ " + codecName(option) + " — נגנים מסוימים לא יפתחו אותו";
      }
      button.append(label, size);

      button.addEventListener("click", function () {
        if (button.disabled) return;
        chosenVideo = option;
        [].forEach.call(qualityList.children, function (node) {
          node.setAttribute("aria-checked", node === button ? "true" : "false");
        });
        paintDownloads(current);
      });

      qualityList.appendChild(button);
    });
  }

  function orderHeight() {
    var height = chosenVideo && Number(chosenVideo.height);
    return height && height > 0 ? height : 480;
  }

  function fileKey(kind, height) {
    return kind === "audio" ? "audio" : "video-" + height;
  }

  function triggerDownload(url, name) {
    var anchor = document.createElement("a");
    anchor.href = url;
    if (name) anchor.download = name;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    setTimeout(function () {
      anchor.remove();
    }, 60000);
  }

  function paintDownloads(data) {
    var audio = data.files.audio;
    var video = chosenVideo || data.files.video;
    var height = orderHeight();
    var readyVideo = readyFiles[fileKey("video", height)];
    var readyAudio = readyFiles.audio;
    var estimate = (video ? Number(video.bytes) || 0 : 0) + (audio ? Number(audio.bytes) || 0 : 0);

    var plan = {
      plain: readyVideo
        ? { on: true, ready: true, sub: join(["✓ מוכן", bytes(readyVideo.bytes), "MP4", "לחצו להורדה"]) }
        : {
            on: true,
            sub: join([
              "עם קול",
              video ? qualityOf(video) : height + "p",
              estimate ? "≈ " + bytes(estimate) : "",
              "MP4",
              "נבנה בענן",
            ]),
          },
      audio: readyAudio
        ? { on: true, ready: true, sub: join(["✓ מוכן", bytes(readyAudio.bytes), "M4A", "לחצו להורדה"]) }
        : audio
          ? { on: true, sub: join(["קול בלבד", qualityOf(audio), bytes(audio.bytes), "M4A", "נבנה בענן"]) }
          : { on: false, sub: "לא נמצאה גרסת שמע" },
    };

    ["plain", "audio"].forEach(function (kind) {
      var button = downloads.querySelector('[data-kind="' + kind + '"]');
      var sub = downloads.querySelector('[data-sub="' + kind + '"]');
      var choice = plan[kind];
      button.classList.remove("busy");
      button.classList.toggle("ready", Boolean(choice.ready));
      if (!choice.on) {
        button.disabled = true;
        button.setAttribute("aria-disabled", "true");
      } else {
        button.disabled = false;
        button.removeAttribute("aria-disabled");
      }
      sub.textContent = choice.sub;
    });

    [].forEach.call(qualityList.querySelectorAll("button"), function (chip) {
      chip.disabled = false;
    });

    splitNote.hidden = true;
    downloads.querySelector('[data-kind="plain"]').classList.add("primary");
  }

  function renderResult(data, cached) {
    current = data;
    chosenVideo = null;
    lastRetry = null;
    forceDl.hidden = true;
    titleEl.textContent = data.title || "סרטון מיוטיוב";
    authorEl.textContent = data.author || "יוצר לא ידוע";
    durationEl.textContent = clock(data.seconds);
    durationEl.hidden = !data.seconds;
    fromCache.hidden = !cached;
    paintThumb(data.id);
    paintMetaChips(data);
    paintQuality(data);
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
      quality: qualityOf(best),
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

      var box = document.createElement("span");
      box.className = "hist-thumb";
      var picture = document.createElement("img");
      picture.alt = "";
      picture.loading = "lazy";
      picture.decoding = "async";
      picture.src = API + "/api/thumb?v=" + encodeURIComponent(item.id);
      box.appendChild(picture);

      var body = document.createElement("span");
      body.className = "hist-body";
      var title = document.createElement("span");
      title.className = "hist-title";
      title.textContent = item.title;
      var meta = document.createElement("span");
      meta.className = "hist-meta";
      meta.textContent = join([
        item.quality,
        item.seconds ? clock(item.seconds) : "",
        when(item.at),
      ]);
      body.append(title, meta);

      var go = document.createElement("span");
      go.className = "hist-go";
      go.setAttribute("aria-hidden", "true");
      go.innerHTML = '<svg viewBox="0 0 24 24"><path d="M14 6l-6 6 6 6"/></svg>';

      button.append(box, body, go);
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

  async function readBody(response) {
    var body = await response.json().catch(function () {
      return null;
    });
    if (!body || typeof body !== "object") throw new Error("HTTP " + response.status);
    return body;
  }

  function lockDownloads(active) {
    [].forEach.call(downloads.querySelectorAll(".dl"), function (node) {
      if (node !== active) node.disabled = Boolean(active);
    });
    [].forEach.call(qualityList.querySelectorAll("button"), function (chip) {
      chip.disabled = Boolean(active);
    });
  }

  function resetDownloads() {
    [].forEach.call(downloads.querySelectorAll(".dl"), function (node) {
      node.classList.remove("busy");
      node.disabled = false;
    });
    [].forEach.call(qualityList.querySelectorAll("button"), function (chip) {
      chip.disabled = false;
    });
  }

  function pollOrder(order) {
    return new Promise(function (resolve, reject) {
      var started = Date.now();
      var epoch = orderEpoch;
      var misses = 0;

      function again(delay) {
        if (epoch !== orderEpoch) return reject({ cancelled: true });
        if (Date.now() - started > 20 * 60 * 1000) {
          return reject(new Error("ההורדה התארכה מדי — נסו שוב מאוחר יותר."));
        }
        setTimeout(tick, delay);
      }

      function tick() {
        if (epoch !== orderEpoch) return reject({ cancelled: true });
        ask("/api/order-status?order=" + encodeURIComponent(order), { timeout: 25000 })
          .then(readBody)
          .then(function (body) {
            if (epoch !== orderEpoch) return reject({ cancelled: true });
            misses = 0;
            if (!body.ok) {
              return reject(new Error([body.error, body.detail].filter(Boolean).join(" · ")));
            }
            if (body.state === "done") return resolve(body);
            if (body.state === "failed") {
              return reject(new Error("הפעולה בענן נכשלה. אפשר לנסות שוב."));
            }
            var elapsed = Math.round((Date.now() - started) / 1000);
            status(
              body.state === "working"
                ? "מורידים ומאחדים את הקול והתמונה בענן… (" + elapsed + " שנ׳)"
                : "ההורדה ממתינה בתור בענן… (" + elapsed + " שנ׳)",
            );
            again(2500);
          })
          .catch(function (err) {
            if (err && err.cancelled) return reject(err);
            if (epoch !== orderEpoch) return reject({ cancelled: true });
            misses += 1;
            // A single dropped request behind a filter should not throw away
            // a cloud build that is already running.
            if (misses > 6) return reject(err);
            status("החיבור לשרת נקטע — מנסים שוב (" + misses + ")…");
            again(2000);
          });
      }
      tick();
    });
  }

  function downloadName(original) {
    var name = String(original || "");
    var ext = /\.m4a$/i.test(name) ? ".m4a" : /\.webm$/i.test(name) ? ".webm" : ".mp4";
    var base = current ? [current.title, current.author].filter(Boolean).join(" - ") : "";
    base = String(base || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim()
      .slice(0, 90);
    return (base || "youtube") + ext;
  }

  function namedUrl(url, name) {
    return url + (url.indexOf("?") >= 0 ? "&" : "?") + "name=" + encodeURIComponent(name);
  }

  function finishOrder(body, key) {
    var name = downloadName(body.name);
    var url = namedUrl(body.url, name);
    readyFiles[key] = {
      url: url,
      name: name,
      bytes: Number(body.bytes) || 0,
    };
    statusEl.textContent = "הקובץ מוכן — ההורדה מתחילה עכשיו. ";
    var link = document.createElement("a");
    link.href = url;
    link.className = "status-link";
    link.textContent = "אם היא לא התחילה, לחצו כאן";
    statusEl.appendChild(link);
    triggerDownload(url, name);
    lastRetry = null;
    if (current) paintDownloads(current);
    else resetDownloads();
  }

  /**
   * A download is built in the cloud: GitHub Actions fetches the picture and
   * the sound, joins them into one MP4 and uploads the result. The page polls
   * the Worker until the file is ready and then downloads it from GitHub.
   */
  async function startOrder(id, requestedKind, height, button) {
    if (!id) return;
    var kind = requestedKind === "audio" ? "audio" : "video";
    var key = fileKey(kind, height);
    if (readyFiles[key]) {
      triggerDownload(readyFiles[key].url, readyFiles[key].name);
      status("ההורדה בדרך אליכם.");
      return;
    }

    orderEpoch += 1;
    var epoch = orderEpoch;
    lastRetry = function () {
      startOrder(id, kind, height, button);
    };
    lockDownloads(button);
    button.classList.add("busy");
    status(
      kind === "audio"
        ? "מורידים את השמע בענן… זה לוקח בין דקה לארבע."
        : "מורידים את הווידאו והקול בענן ומאחדים אותם… זה לוקח בין דקה לארבע.",
    );

    try {
      var orderUrl =
        "/api/order?v=" +
        encodeURIComponent(id) +
        "&height=" +
        encodeURIComponent(height) +
        "&kind=" +
        encodeURIComponent(kind);
      var body = null;
      var lastError = null;
      // Dispatch is idempotent for the same order key, so asking again after a
      // dropped connection only waits on the same cloud build.
      for (var attempt = 0; attempt < 3 && !body; attempt += 1) {
        if (epoch !== orderEpoch) return;
        try {
          var answer = await ask(orderUrl, { timeout: 25000 });
          body = await readBody(answer);
        } catch (err) {
          if (err && (err.cancelled || err.name === "AbortError")) {
            // An aborted try is worth one more ask; a cancelled order is not.
            if (epoch !== orderEpoch) return;
          }
          lastError = err;
          if (attempt < 2) {
            await new Promise(function (done) {
              setTimeout(done, 1200 * (attempt + 1));
            });
          }
        }
      }
      if (!body) throw lastError || new Error("לא הצלחתי לפנות לשרת");
      if (!body.ok) throw new Error([body.error, body.detail].filter(Boolean).join(" · "));
      if (epoch !== orderEpoch) return;
      if (body.state === "done") {
        finishOrder(body, key);
        return;
      }
      status("ההורדה ממתינה בתור בענן…");
      var done = await pollOrder(body.order);
      if (epoch !== orderEpoch) return;
      finishOrder(done, key);
    } catch (err) {
      if (err && (err.cancelled || err.name === "AbortError")) return;
      if (epoch !== orderEpoch) return;
      button.classList.remove("busy");
      lockDownloads(null);
      if (current) paintDownloads(current);
      else {
        resetDownloads();
        forceDl.hidden = false;
      }
      lastRetry = function () {
        startOrder(id, kind, height, button);
      };
      showError(
        "ההורדה בענן לא הצליחה",
        "נסו שוב בעוד רגע או בחרו איכות אחרת — כל ניסיון פותח הורדה חדשה בענן.",
        friendlyError(err),
      );
    }
  }

  async function startDownload(kind, button) {
    if (!current) return;
    var height = kind === "audio" ? 0 : orderHeight();
    await startOrder(current.id, kind, height, button);
  }

  /* ── זרימה ─────────────────────────────────────────────── */

  async function run(raw) {
    var id = parseId(raw);
    lastQuery = id || String(raw || "");
    orderEpoch += 1;
    readyFiles = {};
    lastRetry = null;
    forceDl.hidden = true;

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
    stepTimers.push(
      setTimeout(function () {
        stageAt(1);
        skNote.textContent = "עוד רגע — יוטיוב מאטה פתיחת דפדפן חדש.";
      }, 9000),
    );
    stepTimers.push(
      setTimeout(function () {
        stageAt(2);
        skNote.textContent = "כמעט שם. אפשר להמתין, או לנסות שוב בעוד חצי דקה.";
      }, 24000),
    );

    var data = await fetchInfo(id);
    clearStages();
    busy(false);

    if (!data) {
      current = null;
      // זיהוי נכשל (למשל מכסת הדפדפן או חסימה רגעית) — אפשר להזמין הורדה
      // ישירות בענן, בלי הנתונים המקדימים.
      forceDl.hidden = false;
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

  input.addEventListener("keydown", function (event) {
    if (event.key !== "Escape") return;
    input.value = "";
    syncClear();
  });

  pasteBtn.addEventListener("click", async function () {
    try {
      var text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        input.value = text.trim();
        syncClear();
        run(input.value);
        return;
      }
    } catch (err) {
      /* הדפדפן לא מאפשר קריאה מהלוח — פשוט נשאיר את השדה */
    }
    input.focus();
    status("");
  });

  clearBtn.addEventListener("click", function () {
    input.value = "";
    syncClear();
    input.focus();
  });

  retryBtn.addEventListener("click", function () {
    errorCard.hidden = true;
    if (lastRetry) {
      var again = lastRetry;
      lastRetry = null;
      again();
    } else if (lastQuery) {
      run(lastQuery);
    } else {
      input.focus();
    }
  });

  forceDl.addEventListener("click", function () {
    var id = parseId(input.value) || parseId(lastQuery);
    if (!id) {
      input.focus();
      return;
    }
    errorCard.hidden = true;
    forceDl.hidden = true;
    // בלי נתוני הכותרת אפשר בכל זאת להציג את כרטיס ההורדה ולבנות את הקובץ.
    readyFiles = {};
    chosenVideo = null;
    current = {
      id: id,
      title: "סרטון מיוטיוב",
      author: "",
      seconds: 0,
      files: {},
      options: { plain: [], video: [], audio: [] },
    };
    renderResult(current, false);
    var button = downloads.querySelector('[data-kind="plain"]');
    startOrder(id, "video", 480, button);
  });

  errorClose.addEventListener("click", function () {
    errorCard.hidden = true;
    if (current) result.hidden = false;
  });

  downloads.addEventListener("click", function (event) {
    var button = event.target.closest(".dl");
    if (!button || button.disabled || button.classList.contains("busy")) return;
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
