// "Video & YouTube" panel: find an existing piano-only video, or make one and upload it.
import { renderAsWritten } from "./render.js";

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
    $("vidComposer").value = meta.composer || "";
    const hasOriginal = (meta.sources || []).some((n) => !/\.(musicxml|xml|mxl)$/i.test(n));
    $("btnMakeVideo").disabled = !hasOriginal;
    $("btnMakeVideo").title = hasOriginal ? "" : "This score has no original PDF/photos to show in the video";
    showVideo();
    await refreshYT();
  }

  function showVideo() {
    const has = !!meta?.video;
    $("vidPreview").hidden = !has;
    if (has) {
      const v = $("vidPlayer");
      const src = `api/scores/${meta.id}/video?v=${Math.round(meta.video.created)}`;
      if (!v.src.endsWith(src)) v.src = src;
      $("vidDownload").href = src;
      $("vidDownload").download = `${meta.title} - piano accompaniment.mp4`.replace(/[\\/:*?"<>|]+/g, "");
      $("vidInfo").textContent = `${Math.floor(meta.video.seconds / 60)}:${String(Math.round(meta.video.seconds % 60)).padStart(2, "0")} · ${(meta.video.bytes / 1e6).toFixed(0)} MB · made ${new Date(meta.video.created * 1000).toLocaleString()}`;
    }
    $("ytUploaded").innerHTML = meta?.youtube
      ? `✓ On YouTube (${esc(meta.youtube.privacy)}): <a href="${esc(meta.youtube.url)}" target="_blank">${esc(meta.youtube.url)}</a>` : "";
    $("btnUpload").disabled = !has || !yt?.connected;
    if (!$("ytTitle").value || $("ytTitle").dataset.auto === "1") {
      $("ytTitle").value = defaultYtTitle(); $("ytTitle").dataset.auto = "1";
    }
  }

  const defaultYtTitle = () => {
    const t = $("vidTitle").value.trim(), c = $("vidComposer").value.trim();
    return `${t}${c ? " – " + c.split(" ").slice(-1)[0] : ""} | Piano accompaniment (karaoke) with score`;
  };
  const defaultDescription = () => {
    const t = $("vidTitle").value.trim(), c = $("vidComposer").value.trim();
    return `Piano accompaniment for “${t}”${c ? " by " + c : ""}, played as written, with the score and lyrics so you can sing along.\n\n` +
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
  $("btnMakeVideo").onclick = async () => {
    const id = ctx.getId(), score = ctx.getScore(), roles = ctx.getRoles();
    const pianoParts = score.parts.filter((p) => roles[p.id] === "piano");
    const voiceParts = score.parts.filter((p) => roles[p.id] === "voice");
    if (!pianoParts.length) return alert("Mark at least one part as “Piano plays”.");
    $("btnMakeVideo").disabled = true;
    try {
      setProgress(0.01, "Recording the piano as written…");
      const { wav, measureSecs, musicSecs } = await renderAsWritten(score, {
        pianoParts, voiceParts, tempoScale: ctx.getTempoScale(), onProgress: (f, t) => setProgress(f * 0.3, t),
      });
      setProgress(0.3, "Sending the recording to the video maker…");
      const fd = new FormData();
      fd.append("audio", wav, "piano.wav");
      fd.append("measureSecs", JSON.stringify(measureSecs));
      fd.append("musicSecs", String(musicSecs));
      fd.append("title", $("vidTitle").value.trim());
      fd.append("composer", $("vidComposer").value.trim());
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
  };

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

  return { refresh };
}
