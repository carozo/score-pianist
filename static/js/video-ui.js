// "Video & YouTube" panel: find an existing piano-only video, or make one and upload it.
import { renderAsWritten, RENDER_VERSION } from "./render.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function api(url, method = "GET", body) {
  const isForm = body instanceof FormData;
  const r = await fetch(url, { method, body: isForm ? body : body ? JSON.stringify(body) : undefined,
    headers: body && !isForm ? { "Content-Type": "application/json" } : {} });
  if (!r.ok) throw new Error((await r.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300));
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
}

async function waitTask(id, onUpdate) {
  for (;;) {
    await new Promise((r) => setTimeout(r, 800));
    const t = await api(`api/tasks/${id}`);
    onUpdate(t);
    if (t.status !== "running") return t;
  }
}

export function initVideoUI(ctx) {
  // ctx: { getId(), getScore(), getRoles(), getTempoScale(), onMetaChanged() }
  let meta = null, yt = null;

  const setProgress = (f, text) => {
    $("vidProgress").hidden = f == null;
    if (f != null) $("vidProgress").value = f;
    $("vidStatus").textContent = text || "";
  };

  async function refresh() {
    const id = ctx.getId();
    $("videoSection").classList.toggle("disabled", !id);
    $("vidHint").hidden = !!id;
    $("vidBody").hidden = !id;
    if (!id) return;
    meta = await api(`api/scores/${id}`);
    $("vidTitle").value = meta.title || "";
    $("vidWithVoice").checked = !!meta.video?.withVoice;
    $("vidComposer").value = meta.composer || "";
    const hasOriginal = (meta.sources || []).some((n) => !/\.(musicxml|xml|mxl)$/i.test(n));
    $("btnMakeVideo").disabled = !hasOriginal;
    $("btnMakeVideo").title = hasOriginal ? "" : "This score has no original PDF/photos to show in the video";
    showVideo();
    await refreshYT();
  }

  const isStale = () => !!meta?.video && (meta.video.renderVersion || 0) < RENDER_VERSION;
  function showVideo() {
    const has = !!meta?.video;
    $("vidStale").hidden = !isStale();
    $("vidPreview").hidden = !has;
    if (has) {
      const v = $("vidPlayer");
      const src = `api/scores/${meta.id}/video?v=${Math.round(meta.video.created)}`;
      if (!v.src.endsWith(src)) v.src = src;
      $("vidDownload").href = src;
      $("vidDownload").download = `${meta.title} - piano accompaniment.mp4`.replace(/[\\/:*?"<>|]+/g, "");
      $("vidInfo").textContent = (meta.video.withVoice ? "with melody · " : "piano only · ") + `${Math.floor(meta.video.seconds / 60)}:${String(Math.round(meta.video.seconds % 60)).padStart(2, "0")} · ${(meta.video.bytes / 1e6).toFixed(0)} MB · made ${new Date(meta.video.created * 1000).toLocaleString()}`;
    }
    $("ytUploaded").innerHTML = meta?.youtube
      ? `✓ On YouTube (${esc(meta.youtube.privacy)}): <a href="${esc(meta.youtube.url)}" target="_blank">${esc(meta.youtube.url)}</a>` : "";
    $("btnUpload").disabled = !has || !yt?.connected;
    if (!$("ytTitle").value || $("ytTitle").dataset.auto === "1" || $("ytTitle").dataset.melody !== String(hasMelody())) {
      $("ytTitle").dataset.melody = String(hasMelody());
      $("ytTitle").value = defaultYtTitle(); $("ytTitle").dataset.auto = "1";
    }
  }

  const hasMelody = () => !!meta?.video?.withVoice;
  const defaultYtTitle = () => {
    const t = $("vidTitle").value.trim(), c = $("vidComposer").value.trim();
    return `${t}${c ? " – " + c.split(" ").slice(-1)[0] : ""} | ${hasMelody() ? "Piano accompaniment + melody guide, with score" : "Piano accompaniment (karaoke) with score"}`;
  };
  const defaultDescription = () => {
    const t = $("vidTitle").value.trim(), c = $("vidComposer").value.trim();
    return `Piano accompaniment for “${t}”${c ? " by " + c : ""}, played as written, with the score and lyrics so you can sing along.` +
      (hasMelody() ? " A soft choir sings the melody to help you learn it." : "") + `\n\n` +
      `Base de piano / accompagnamento per pianoforte / Klavierbegleitung.\n\nMade with Score Pianist.`;
  };

  async function refreshYT() {
    try { yt = await api("api/youtube/status"); } catch { yt = null; }
    const box = $("ytState");
    if (!yt) { box.innerHTML = "Couldn't reach the server."; return; }
    if (!yt.libs) box.innerHTML = `To use YouTube, run <code>pip install -r requirements.txt</code> and restart the app.`;
    else if (!yt.configured) {
      box.innerHTML = `YouTube isn't set up yet (one time only). <a href="#" id="ytHowto">How to connect your channel</a>`;
      $("ytSetup").hidden = false;
    }
    else if (yt.connecting) box.innerHTML = `Finish signing in in the browser tab that opened…`;
    else if (!yt.connected) box.innerHTML = `<button id="btnYtConnect" class="ghost">Connect YouTube</button> ${yt.error ? `<span class="muted small">${esc(yt.error)}</span>` : ""}`;
    else box.innerHTML = `Connected to YouTube${yt.channel ? ` as <b>${esc(yt.channel)}</b>` : ""}. <a href="#" id="ytDisconnect">Disconnect</a>`;
    if (yt.configured) $("ytSetup").hidden = true;
    $("ytDisconnect")?.addEventListener("click", async (e) => {
      e.preventDefault();
      if (!confirm("Disconnect this app from your YouTube channel?")) return;
      await api("api/youtube/disconnect", "POST"); await refreshYT(); showVideo();
    });
    $("btnYtConnect")?.addEventListener("click", async () => {
      try { await api("api/youtube/connect", "POST"); } catch (e) { return alert(e.message); }
      for (let i = 0; i < 150; i++) { await new Promise((r) => setTimeout(r, 2000)); await refreshYT(); if (!yt?.connecting) break; }
    });
    $("ytHowto")?.addEventListener("click", (e) => { e.preventDefault(); $("ytSetup").hidden = !$("ytSetup").hidden; });
    $("btnUpload").disabled = !meta?.video || !yt.connected;
  }

  // ---------- one-time setup: pick the downloaded OAuth client JSON
  $("ytSecretFile").addEventListener("change", async () => {
    const f = $("ytSecretFile").files[0]; if (!f) return;
    const fd = new FormData(); fd.append("file", f);
    try { await api("api/youtube/secret", "POST", fd); } catch (e) { return alert(e.message); }
    $("ytSecretFile").value = "";
    await refreshYT();
  });

  // ---------- title / composer
  let saveT;
  for (const el of [$("vidTitle"), $("vidComposer")]) {
    el.addEventListener("input", () => {
      if ($("ytTitle").dataset.auto === "1") $("ytTitle").value = defaultYtTitle();
      clearTimeout(saveT);
      saveT = setTimeout(async () => {
        await api(`api/scores/${ctx.getId()}`, "PATCH", { title: $("vidTitle").value.trim(), composer: $("vidComposer").value.trim() });
        ctx.onMetaChanged?.();
      }, 600);
    });
  }
  $("ytTitle").addEventListener("input", () => ($("ytTitle").dataset.auto = "0"));

  // ---------- find existing videos
  $("btnFindVideo").onclick = async () => {
    const q = `${$("vidTitle").value} ${$("vidComposer").value} piano accompaniment`.trim();
    const box = $("ytResults");
    if (!yt?.connected) {
      window.open(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, "_blank");
      box.innerHTML = `<span class="muted small">Opened a YouTube search in a new tab. Connect YouTube to see results here.</span>`;
      return;
    }
    box.innerHTML = `<span class="muted small">Searching…</span>`;
    try {
      const items = await api(`api/youtube/search?q=${encodeURIComponent(q)}`);
      box.innerHTML = items.length ? items.map((v) => `
        <a class="yt-item" href="${esc(v.url)}" target="_blank"><img src="${esc(v.thumb)}" alt="" />
          <span><b>${esc(v.title)}</b><br><span class="muted small">${esc(v.channel)}</span></span></a>`).join("")
        + `<p class="muted small">None of these is just the piano? Make your own below.</p>`
        : `<span class="muted small">Nothing found. Make your own video below.</span>`;
    } catch (e) { box.innerHTML = `<span class="muted small">Search failed: ${esc(e.message)}</span>`; }
  };

  // ---------- make the video
  $("btnMakeVideo").onclick = () => makeVideo();
  async function makeVideo() {
    const id = ctx.getId(), score = ctx.getScore(), roles = ctx.getRoles();
    const pianoParts = score.parts.filter((p) => roles[p.id] === "piano");
    const voiceParts = score.parts.filter((p) => roles[p.id] === "voice");
    if (!pianoParts.length) return alert("Mark at least one part as “Piano plays”.");
    $("btnMakeVideo").disabled = true;
    try {
      setProgress(0.01, "Recording the piano as written…");
      const { wav, wavWithVoice, measureSecs, musicSecs } = await renderAsWritten(score, {
        pianoParts, voiceParts, tempoScale: ctx.getTempoScale(), onProgress: (f, t) => setProgress(f * 0.3, t),
      });
      setProgress(0.3, "Sending the recording to the video maker…");
      const fd = new FormData();
      fd.append("audio", wav, "piano.wav");
      if (wavWithVoice) fd.append("editorAudio", wavWithVoice, "piano-and-voice.wav");
      fd.append("measureSecs", JSON.stringify(measureSecs));
      fd.append("musicSecs", String(musicSecs));
      fd.append("title", $("vidTitle").value.trim());
      fd.append("composer", $("vidComposer").value.trim());
      fd.append("withVoice", $("vidWithVoice").checked ? "1" : "0");
      fd.append("renderVersion", String(RENDER_VERSION));
      const { task } = await api(`api/scores/${id}/video`, "POST", fd);
      const t = await waitTask(task, (t) => setProgress(0.32 + 0.68 * t.progress, t.log.at(-1) || "Working…"));
      if (t.status === "error") throw new Error(t.error);
      setProgress(null, "✓ Video ready.");
      meta = await api(`api/scores/${id}`);
      showVideo();
    } catch (e) {
      setProgress(null, "");
      alert("Couldn't make the video: " + e.message);
    } finally { $("btnMakeVideo").disabled = false; }
  }
  const staleAsk = () => confirm("This video's recording was made with an older version of the app (before the steady-tempo fix and the choir).\n\n" +
    "Record it again now? Your crops are kept; bar and page-turn timings start fresh, because the music's timing has changed.");

  // ---------- upload
  $("btnUpload").onclick = async () => {
    const privacy = $("ytPrivacy").value, title = $("ytTitle").value.trim();
    if (!confirm(`Upload “${title}” to your YouTube channel${yt?.channel ? ` (${yt.channel})` : ""} as ${privacy.toUpperCase()}?`)) return;
    $("btnUpload").disabled = true;
    try {
      const { task } = await api(`api/scores/${ctx.getId()}/youtube`, "POST", { title, privacy, description: defaultDescription() });
      const t = await waitTask(task, (t) => setProgress(t.progress, `Uploading… ${Math.round(t.progress * 100)}%`));
      if (t.status === "error") throw new Error(t.error);
      setProgress(null, "✓ Uploaded.");
      meta = await api(`api/scores/${ctx.getId()}`);
      showVideo();
    } catch (e) {
      setProgress(null, "");
      alert("Upload failed: " + e.message);
    } finally { $("btnUpload").disabled = false; }
  };

  // ---------- timing editor (bars + page turns), with a live cursor preview
  let sync = null;
  const fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
  const parseT = (v) => { const m = String(v).trim().match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/); return m ? (+(m[1] || 0)) * 60 + +m[2] : NaN; };
  const audio = $("syncAudio");
  const thumb = (i) => `api/scores/${meta.id}/video/view/${i}.jpg?v=${Math.round(meta.video?.created || 0)}`;

  // page turns follow the bars unless you set them yourself
  const autoViewTimes = () => {
    const t = sync.views.map(() => null);
    sync.bars.forEach((b, k) => { if (t[b.view] == null) t[b.view] = k === 0 ? 0 : Math.max(sync.barTimes[k - 1], sync.barTimes[k] - 0.3); });
    let last = 0; return t.map((x) => (last = Math.max(last, x ?? last)));
  };
  const viewTimes = () => (sync.customViews ? sync.viewTimes : autoViewTimes());
  const barAt = (t) => { let k = 0; sync.barTimes.forEach((x, i) => { if (t >= x) k = i; }); return k; };
  const viewAt = (t) => { let v = 0; viewTimes().forEach((x, i) => { if (t >= x) v = i; }); return v; };

  function drawPreview(t) {
    if (!sync) return;
    const v = viewAt(t), k = sync.cur = sync.tapIdx != null ? Math.max(0, sync.tapIdx - 1) : barAt(t);
    const img = $("syncView"), src = thumb(v);
    if (!img.src.endsWith(src)) img.src = src;
    const b = sync.bars[k], box = $("syncBox");
    box.hidden = !b || b.view !== v;
    if (b) {
      const [x0, y0, x1, y1] = b.rect;
      Object.assign(box.style, { left: x0 * 100 + "%", top: y0 * 100 + "%", width: (x1 - x0) * 100 + "%", height: (y1 - y0) * 100 + "%" });
    }
    $("barLabel").textContent = `Bar ${k + 1} of ${sync.bars.length} · ${fmt(sync.barTimes[k])}`;
    document.querySelectorAll("#syncList li").forEach((li) => li.classList.toggle("now", +li.dataset.i === v));
  }
  const tick = () => { if (!sync || $("syncModal").hidden) return; drawPreview(audio.currentTime); requestAnimationFrame(tick); };

  function renderPages() {
    const vt = viewTimes();
    $("syncList").innerHTML = sync.views.map((v, i) => `
      <li data-i="${i}"><span class="num">${i + 1}</span>${sync.cropEdited[i] ? `<canvas class="crop-prev" width="256" height="144" data-prev="${i}"></canvas>` : `<img src="${thumb(i)}" alt="" />`}
        <span>Page ${v.page}, ${esc(v.half)}${sync.cropEdited[i] ? '<br><span class="muted small">new crop: re-make to see it in the video</span>' : ""}</span>
        <button data-crop title="Change what part of the page this view shows">✂ Crop</button>
        <span class="t">${i === 0 ? '<span class="muted small">from the start</span>' : `<button data-d="-0.5">−0.5</button><input value="${fmt(vt[i])}" /><button data-d="0.5">+0.5</button>`}</span></li>`).join("");
    $("syncNote").textContent = sync.dirty ? "Not saved yet" : sync.customBars || sync.customViews || sync.customCrops ? "Using your settings" : "Automatic settings";
    document.querySelectorAll("canvas[data-prev]").forEach((c) => drawCropPreview(c, +c.dataset.prev));
  }
  const markDirty = () => { sync.dirty = true; renderPages(); drawPreview(audio.currentTime); };

  // moving one bar keeps the rest in order; tapping moves the bars after it along with it
  const setBar = (k, t, carry = true) => {
    const d = t - sync.barTimes[k];
    sync.barTimes[k] = Math.max(0, t);
    if (carry) for (let i = k + 1; i < sync.barTimes.length; i++) sync.barTimes[i] += d;
    for (let i = 1; i < sync.barTimes.length; i++) sync.barTimes[i] = Math.max(sync.barTimes[i], sync.barTimes[i - 1] + 0.05);
    for (let i = k - 1; i >= 0; i--) sync.barTimes[i] = Math.min(sync.barTimes[i], sync.barTimes[i + 1] - 0.05);
  };

  $("btnSync").onclick = async () => {
    if (isStale()) { if (staleAsk()) makeVideo(); return; }
    const r = await api(`api/scores/${meta.id}/video/views`);
    sync = { views: r.views, bars: r.bars, barTimes: [...r.barTimes], autoBarTimes: r.autoBarTimes, viewTimes: [...r.times],
      autoViewTimesSaved: r.auto, customViews: r.custom, customBars: r.customBars, musicSecs: r.music_secs, dirty: false, tapIdx: null,
      crops: (r.crops || []).map((c) => ({ ...c })), autoCrops: r.autoCrops || [], customCrops: !!r.customCrops,
      pageSizes: r.pageSizes || [], cropEdited: {} };
    audio.src = `api/scores/${meta.id}/video/audio?voice=1&v=${Math.round(meta.video?.created || 0)}`;
    if (!r.hasVoiceAudio) $("syncNote").textContent = "Tip: make the video again to hear the vocal line here too.";
    renderPages();
    $("syncModal").hidden = false;
    drawPreview(0);
    requestAnimationFrame(tick);
  };

  const seekBar = (k) => { k = Math.max(0, Math.min(sync.bars.length - 1, k)); audio.currentTime = sync.barTimes[k] + 0.01; drawPreview(audio.currentTime); };
  $("barPrev").onclick = () => seekBar(barAt(audio.currentTime) - 1);
  $("barNext").onclick = () => seekBar(barAt(audio.currentTime) + 1);
  $("barPlay").onclick = () => { const k = barAt(audio.currentTime); audio.currentTime = Math.max(0, sync.barTimes[k] - 2.5); audio.play(); };
  document.querySelectorAll("[data-nudge]").forEach((b) => (b.onclick = () => {
    const k = barAt(audio.currentTime + 0.001);
    setBar(k, sync.barTimes[k] + +b.dataset.nudge, true);
    sync.customBars = true;
    audio.currentTime = sync.barTimes[k] + 0.01;
    markDirty();
  }));

  // tap along on the downbeats
  const startTap = () => {
    const k = barAt(audio.currentTime);
    sync.tapIdx = k; // the next Space marks the start of bar k
    $("tapBadge").hidden = false;
    audio.currentTime = Math.max(0, sync.barTimes[k] - 3);
    audio.play();
  };
  const tapNow = () => {
    if (sync.tapIdx == null || sync.tapIdx >= sync.barTimes.length) return stopTap();
    setBar(sync.tapIdx, Math.round(audio.currentTime * 100) / 100, true);
    sync.customBars = true;
    sync.tapIdx++;
    markDirty();
  };
  const stopTap = () => { if (!sync) return; sync.tapIdx = null; $("tapBadge").hidden = true; audio.pause(); markDirty(); };
  $("btnTapBars").onclick = () => (sync.tapIdx == null ? startTap() : stopTap());
  $("syncModal").addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.target.tagName === "INPUT") return;
    if (e.code === "Space") { e.preventDefault(); if (sync?.tapIdx != null) tapNow(); else if (audio.paused) audio.play(); else audio.pause(); }
    if (e.key === "Escape") { if (!$("cropTool").hidden) { $("cropTool").hidden = true; crop = null; } else if (sync?.tapIdx != null) stopTap(); else closeSync(); }
    if (e.key === "ArrowLeft" && sync?.tapIdx == null) seekBar(barAt(audio.currentTime) - 1);
    if (e.key === "ArrowRight" && sync?.tapIdx == null) seekBar(barAt(audio.currentTime) + 1);
  });

  // page turns set by hand
  $("syncList").addEventListener("click", (e) => {
    const li = e.target.closest("li"); if (!li) return;
    if (e.target.hasAttribute("data-crop")) return openCrop(+li.dataset.i);
    if (!e.target.dataset.d) return;
    const i = +li.dataset.i;
    if (!sync.customViews) { sync.viewTimes = autoViewTimes(); sync.customViews = true; }
    sync.viewTimes[i] = Math.max(0, sync.viewTimes[i] + +e.target.dataset.d);
    markDirty();
  });
  $("syncList").addEventListener("change", (e) => {
    const li = e.target.closest("li"); if (!li || e.target.tagName !== "INPUT") return;
    const t = parseT(e.target.value);
    if (!isNaN(t)) { if (!sync.customViews) { sync.viewTimes = autoViewTimes(); sync.customViews = true; } sync.viewTimes[+li.dataset.i] = t; }
    markDirty();
  });

  $("btnShiftMinus").onclick = () => { sync.barTimes = sync.barTimes.map((t, i) => (i ? Math.max(0.05 * i, t - 0.5) : t)); if (sync.customViews) sync.viewTimes = sync.viewTimes.map((t, i) => (i ? Math.max(0, t - 0.5) : t)); sync.customBars = true; markDirty(); };
  $("btnShiftPlus").onclick = () => { sync.barTimes = sync.barTimes.map((t, i) => (i ? t + 0.5 : t)); if (sync.customViews) sync.viewTimes = sync.viewTimes.map((t, i) => (i ? t + 0.5 : t)); sync.customBars = true; markDirty(); };
  $("btnSyncReset").onclick = () => {
    sync.barTimes = [...sync.autoBarTimes]; sync.customBars = false; sync.customViews = false;
    if (sync.customCrops || Object.keys(sync.cropEdited).length) { sync.crops = sync.autoCrops.map((c) => ({ ...c })); sync.customCrops = false; sync.cropEdited = {}; sync.cropsReset = true; }
    markDirty();
  };

  // ---------- crop tool
  const pageImgs = {};
  const pageImg = (p) => pageImgs[p] ||= Object.assign(new Image(), { src: `api/scores/${meta.id}/video/page/${p}.jpg?v=${Math.round(meta.video?.created || 0)}` });
  function drawCropPreview(canvas, i) {
    const v = sync.views[i], c = sync.crops[i], [pw] = sync.pageSizes[v.pageIndex] || [1];
    const img = pageImg(v.pageIndex);
    const draw = () => {
      const k = img.naturalWidth / pw, g = canvas.getContext("2d");
      g.fillStyle = "#f4efe6"; g.fillRect(0, 0, canvas.width, canvas.height);
      const sw = (c.x1 - c.x0) * k, sh = (c.y1 - c.y0) * k, sc = Math.min(canvas.width / sw, canvas.height / sh);
      g.drawImage(img, c.x0 * k, c.y0 * k, sw, sh, (canvas.width - sw * sc) / 2, (canvas.height - sh * sc) / 2, sw * sc, sh * sc);
    };
    img.complete && img.naturalWidth ? draw() : img.addEventListener("load", draw, { once: true });
  }
  let crop = null; // {i, rect (page px), pw, ph}
  function openCrop(i) {
    const v = sync.views[i], [pw, ph] = sync.pageSizes[v.pageIndex];
    crop = { i, rect: { ...sync.crops[i] }, pw, ph };
    $("cropTitle").textContent = `Crop: page ${v.page}, ${v.half}`;
    $("cropImg").src = pageImg(v.pageIndex).src;
    $("cropTool").hidden = false;
    const place = () => placeCrop();
    $("cropImg").complete ? place() : $("cropImg").addEventListener("load", place, { once: true });
  }
  function placeCrop() {
    const s = $("cropImg").clientWidth / crop.pw, r = crop.rect;
    Object.assign($("cropRect").style, { left: r.x0 * s + "px", top: r.y0 * s + "px", width: (r.x1 - r.x0) * s + "px", height: (r.y1 - r.y0) * s + "px" });
  }
  let drag = null;
  $("cropRect").addEventListener("pointerdown", (e) => {
    e.preventDefault();
    drag = { h: e.target.dataset.h || "move", x: e.clientX, y: e.clientY, r: { ...crop.rect }, s: $("cropImg").clientWidth / crop.pw };
    $("cropRect").setPointerCapture(e.pointerId);
  });
  $("cropRect").addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = (e.clientX - drag.x) / drag.s, dy = (e.clientY - drag.y) / drag.s, r = { ...drag.r }, h = drag.h, min = 80;
    if (h === "move") {
      const w = r.x1 - r.x0, hh = r.y1 - r.y0;
      r.x0 = Math.max(0, Math.min(crop.pw - w, r.x0 + dx)); r.x1 = r.x0 + w;
      r.y0 = Math.max(0, Math.min(crop.ph - hh, r.y0 + dy)); r.y1 = r.y0 + hh;
    } else {
      if (h.includes("w")) r.x0 = Math.max(0, Math.min(r.x1 - min, r.x0 + dx));
      if (h.includes("e")) r.x1 = Math.min(crop.pw, Math.max(r.x0 + min, r.x1 + dx));
      if (h.includes("n")) r.y0 = Math.max(0, Math.min(r.y1 - min, r.y0 + dy));
      if (h.includes("s")) r.y1 = Math.min(crop.ph, Math.max(r.y0 + min, r.y1 + dy));
    }
    crop.rect = r; placeCrop();
  });
  $("cropRect").addEventListener("pointerup", () => (drag = null));
  window.addEventListener("resize", () => crop && !$("cropTool").hidden && placeCrop());
  $("cropFullWidth").onclick = () => { crop.rect.x0 = 0; crop.rect.x1 = crop.pw; placeCrop(); };
  $("cropReset").onclick = () => { crop.rect = { ...sync.autoCrops[crop.i] }; placeCrop(); };
  $("cropCancel").onclick = () => { $("cropTool").hidden = true; crop = null; };
  $("cropApply").onclick = () => {
    const r = crop.rect;
    sync.crops[crop.i] = { x0: Math.round(r.x0), y0: Math.round(r.y0), x1: Math.round(r.x1), y1: Math.round(r.y1) };
    sync.cropEdited[crop.i] = true; sync.customCrops = true;
    $("cropTool").hidden = true; crop = null;
    markDirty();
  };

  const closeSync = () => { audio.pause(); if (sync) sync.tapIdx = null; $("tapBadge").hidden = true; $("syncModal").hidden = true; };
  $("btnSyncCancel").onclick = closeSync;
  $("btnSyncSave").onclick = async () => {
    if (isStale()) { closeSync(); if (staleAsk()) makeVideo(); return; }
    const body = {
      barTimes: sync.customBars ? sync.barTimes : null,
      viewTimes: sync.customViews ? sync.viewTimes : null,
      crops: sync.customCrops ? sync.crops : null,
      withVoice: $("vidWithVoice").checked,
      title: $("vidTitle").value.trim(), composer: $("vidComposer").value.trim(),
    };
    closeSync();
    $("btnMakeVideo").disabled = true;
    try {
      setProgress(0.01, "Re-making the video with your timing…");
      const { task } = await api(`api/scores/${meta.id}/video/remake`, "POST", body);
      const t = await waitTask(task, (t) => setProgress(t.progress, t.log.at(-1) || "Working…"));
      if (t.status === "error") throw new Error(t.error);
      setProgress(null, "✓ Video updated with your timing.");
      meta = await api(`api/scores/${meta.id}`);
      showVideo();
    } catch (e) { setProgress(null, ""); alert("Couldn't re-make the video: " + e.message); }
    finally { $("btnMakeVideo").disabled = false; }
  };

  return { refresh };
}
