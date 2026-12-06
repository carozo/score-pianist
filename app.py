#!/usr/bin/env python3
"""Score Pianist — small Flask server.

  python app.py            → http://localhost:5173

Endpoints
  POST /api/jobs            multipart "files" (one PDF, several images in page order, or .mxl/.musicxml)
                            optional form field "engine": auto | audiveris | homr | oemer
  GET  /api/jobs/<id>       {status: queued|running|done|error, log: [...], error?}
  GET  /api/jobs/<id>/score MusicXML text
  GET  /api/engines         which OMR engines are installed

Library (see library.py)
  GET    /api/scores                       list saved scores (most recently opened first)
  GET    /api/scores/<id>/musicxml         the score
  PATCH  /api/scores/<id>                  {title?, settings?}
  POST   /api/scores/<id>/musicxml         replace with a corrected MusicXML/.mxl ("file")
  GET    /api/scores/<id>/original/<name>  the PDF/photo it came from
  DELETE /api/scores/<id>                  moves it to library/.trash
  GET    /api/scores/<id>/lyrics?part=P1   {text, notes}
  POST   /api/scores/<id>/lyrics           {part, text} → writes lyrics into the MusicXML

Video & YouTube
  POST   /api/scores/<id>/video            multipart: audio (WAV of the piano as written), measureSecs, musicSecs,
                                           title, composer → job; makes library/<id>/video.mp4
  GET    /api/tasks/<job>                  progress of a video / upload job
  GET    /api/scores/<id>/video            the mp4 (thumbnail: /api/scores/<id>/thumbnail)
  GET    /api/youtube/status               is YouTube set up / connected
  POST   /api/youtube/secret               upload the OAuth client JSON (one-time setup)
  POST   /api/youtube/connect              opens the Google consent page in your browser
  POST   /api/youtube/disconnect           forget the saved YouTube sign-in
  GET    /api/youtube/search?q=            existing videos
  POST   /api/scores/<id>/youtube          {privacy, title, description} → upload job
"""
from __future__ import annotations

import os
import threading
import time
import uuid
from pathlib import Path

from flask import Flask, abort, jsonify, request, send_file, send_from_directory
from werkzeug.utils import secure_filename

import json

import library
import lyrics
import omr
import video
import youtube

ROOT = Path(__file__).parent
JOBS_DIR = ROOT / "jobs"
JOBS_DIR.mkdir(exist_ok=True)
ALLOWED = omr.IMAGE_EXT | omr.PDF_EXT | omr.XML_EXT | omr.MXL_EXT

app = Flask(__name__, static_folder=str(ROOT / "static"), static_url_path="")
app.config["MAX_CONTENT_LENGTH"] = 100 * 1024 * 1024

JOBS: dict[str, dict] = {}
LOCK = threading.Lock()


def _worker(job_id: str, files: list[Path], engine: str) -> None:
    job = JOBS[job_id]

    def log(msg: str) -> None:
        with LOCK:
            job["log"].append(msg)
            job["log"] = job["log"][-400:]

    job["status"] = "running"
    t0 = time.time()
    try:
        xml = omr.process(files, engine=engine, log=log, work_dir=JOBS_DIR / job_id / "work")
        (JOBS_DIR / job_id / "score.musicxml").write_text(xml, encoding="utf-8")
        meta = library.create(xml, files, None if all(f.suffix.lower() in omr.XML_EXT | omr.MXL_EXT for f in files) else engine)
        job["score_id"] = meta["id"]
        log(f"Saved to library as “{meta['title']}”.")
        log(f"Done in {time.time() - t0:.1f}s.")
        job["status"] = "done"
    except Exception as e:
        log(f"ERROR: {e}")
        job["status"] = "error"
        job["error"] = str(e)


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/engines")
def engines():
    return jsonify({name: omr.engine_available(name) for name in omr.ENGINES})


@app.get("/api/tools")
def tools():
    return jsonify({"ffmpeg": bool(video.ffmpeg_bin()), "youtube_libs": youtube.libs_ok()})


@app.post("/api/jobs")
def create_job():
    uploads = request.files.getlist("files")
    if not uploads:
        abort(400, "no files")
    job_id = uuid.uuid4().hex[:12]
    d = JOBS_DIR / job_id
    d.mkdir(parents=True)
    paths = []
    for i, f in enumerate(uploads):
        name = secure_filename(f.filename or f"upload-{i}")
        ext = Path(name).suffix.lower()
        if ext not in ALLOWED:
            abort(400, f"unsupported file type {ext}")
        p = d / f"{i:03d}-{name}"
        f.save(p)
        paths.append(p)
    engine = request.form.get("engine", "auto")
    JOBS[job_id] = {"status": "queued", "log": [f"Received {len(paths)} file(s)."]}
    threading.Thread(target=_worker, args=(job_id, paths, engine), daemon=True).start()
    return jsonify({"id": job_id})


@app.get("/api/jobs/<job_id>")
def job_status(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        abort(404)
    with LOCK:
        return jsonify({k: v for k, v in job.items()})


@app.get("/api/jobs/<job_id>/score")
def job_score(job_id: str):
    p = JOBS_DIR / secure_filename(job_id) / "score.musicxml"
    if not p.exists():
        abort(404)
    return p.read_text(encoding="utf-8"), 200, {"Content-Type": "application/vnd.recordare.musicxml+xml"}


# ------------------------------------------------------------------ library

def _lib(fn, *a):
    try:
        return fn(*a)
    except KeyError:
        abort(404)


@app.get("/api/scores")
def scores_list():
    return jsonify(library.list_scores())


@app.get("/api/scores/<sid>")
def scores_get(sid: str):
    return jsonify(_lib(library.get, sid))


@app.get("/api/scores/<sid>/musicxml")
def scores_xml(sid: str):
    xml = _lib(library.musicxml, sid)
    return xml, 200, {"Content-Type": "application/vnd.recordare.musicxml+xml"}


@app.patch("/api/scores/<sid>")
def scores_patch(sid: str):
    return jsonify(_lib(library.update, sid, request.get_json(force=True) or {}))


@app.post("/api/scores/<sid>/musicxml")
def scores_replace(sid: str):
    f = request.files.get("file")
    if not f:
        abort(400, "no file")
    ext = Path(f.filename or "").suffix.lower()
    if ext in omr.MXL_EXT:
        tmp = JOBS_DIR / f"upload-{uuid.uuid4().hex}.mxl"
        f.save(tmp)
        xml = omr.read_mxl(tmp)
        tmp.unlink(missing_ok=True)
    elif ext in omr.XML_EXT:
        xml = f.read().decode("utf-8")
    else:
        abort(400, "upload a .musicxml, .xml or .mxl file")
    return jsonify(_lib(library.replace_musicxml, sid, xml))


@app.get("/api/scores/<sid>/original/<path:name>")
def scores_original(sid: str, name: str):
    return send_file(_lib(library.original_path, sid, name))


@app.get("/api/scores/<sid>/lyrics")
def lyrics_get(sid: str):
    xml = _lib(library.musicxml, sid, False)
    try:
        return jsonify(lyrics.get_text(xml, request.args.get("part", "")))
    except KeyError:
        abort(404, "no such part")


@app.post("/api/scores/<sid>/lyrics")
def lyrics_set(sid: str):
    body = request.get_json(force=True) or {}
    xml = _lib(library.musicxml, sid, False)
    try:
        new_xml, stats = lyrics.set_text(xml, body.get("part", ""), body.get("text", ""))
    except KeyError:
        abort(404, "no such part")
    _lib(library.replace_musicxml, sid, new_xml, True)
    return jsonify(stats)


# ------------------------------------------------------------------ video & youtube

TASKS: dict[str, dict] = {}


def _task(kind: str, fn) -> str:
    tid = uuid.uuid4().hex[:12]
    task = {"kind": kind, "status": "running", "progress": 0.0, "log": [], "result": None, "error": None}
    TASKS[tid] = task

    def log(msg: str) -> None:
        with LOCK:
            task["log"] = (task["log"] + [msg])[-200:]

    def prog(f: float) -> None:
        task["progress"] = round(float(f), 3)

    def run():
        try:
            task["result"] = fn(log, prog)
            task["status"] = "done"
        except Exception as e:
            log(f"ERROR: {e}")
            task["status"], task["error"] = "error", str(e)

    threading.Thread(target=run, daemon=True).start()
    return tid


@app.get("/api/tasks/<tid>")
def task_status(tid: str):
    t = TASKS.get(tid)
    if not t:
        abort(404)
    with LOCK:
        return jsonify(t)


@app.post("/api/scores/<sid>/video")
def video_make(sid: str):
    meta = _lib(library.get, sid)
    audio = request.files.get("audio")
    if not audio:
        abort(400, "no audio")
    srcs = library.sources(sid)
    if not srcs:
        abort(400, "This score has no original PDF or images to show. Upload the PDF/photos to make a video.")
    if not video.ffmpeg_bin():
        abort(400, "ffmpeg isn't installed. On a Mac: brew install ffmpeg")
    wav = library.path(sid, "video_audio.wav")
    audio.save(wav)
    measure_secs = [float(x) for x in json.loads(request.form["measureSecs"])]
    music_secs = float(request.form["musicSecs"])
    title = request.form.get("title") or meta["title"]
    composer = request.form.get("composer", meta.get("composer", ""))
    library.update(sid, {"title": title, "composer": composer})
    out = library.path(sid, "video.mp4")

    def work(log, prog):
        tmp = out.with_suffix(".tmp.mp4")
        video.make_video(library.path(sid, ""), srcs, wav, measure_secs, music_secs, title, composer, tmp,
                         max_staves=library.staves_per_system(sid), log=log, progress=prog)
        tmp.replace(out)
        info = {"created": time.time(), "title": title, "composer": composer, "seconds": music_secs,
                "bytes": out.stat().st_size}
        library.update(sid, {"video": info}, bump=False)
        return info

    return jsonify({"task": _task("video", work)})


@app.get("/api/scores/<sid>/video")
def video_get(sid: str):
    p = _lib(library.path, sid, "video.mp4")
    if not p.exists():
        abort(404)
    return send_file(p, mimetype="video/mp4", conditional=True)


@app.get("/api/scores/<sid>/thumbnail")
def video_thumb(sid: str):
    p = _lib(library.path, sid, "thumbnail.jpg")
    if not p.exists():
        abort(404)
    return send_file(p, mimetype="image/jpeg")


@app.get("/api/youtube/status")
def yt_status():
    return jsonify(youtube.status())


@app.post("/api/youtube/connect")
def yt_connect():
    try:
        youtube.connect()
    except Exception as e:
        abort(400, str(e))
    return jsonify({"ok": True})


@app.post("/api/youtube/secret")
def yt_secret():
    f = request.files.get("file")
    if not f:
        abort(400, "no file")
    try:
        youtube.save_secret(f.read())
    except Exception as e:
        abort(400, str(e))
    return jsonify({"ok": True})


@app.post("/api/youtube/disconnect")
def yt_disconnect():
    youtube.disconnect()
    return jsonify({"ok": True})


@app.get("/api/youtube/search")
def yt_search():
    try:
        return jsonify(youtube.search(request.args.get("q", "")))
    except PermissionError as e:
        abort(409, str(e))
    except Exception as e:
        abort(502, str(e)[:300])


@app.post("/api/scores/<sid>/youtube")
def yt_upload(sid: str):
    meta = _lib(library.get, sid)
    mp4 = library.path(sid, "video.mp4")
    if not mp4.exists():
        abort(400, "Make the video first")
    body = request.get_json(force=True) or {}
    title = body.get("title") or meta["title"]
    description = body.get("description", "")
    privacy = body.get("privacy", "unlisted")
    tags = [t for t in [meta["title"], meta.get("composer", ""), "piano accompaniment", "karaoke", "accompaniment",
                        "base de piano", "piano", "sheet music", "score"] if t]

    def work(log, prog):
        log(f"Uploading “{title}” ({privacy})…")
        res = youtube.upload(mp4, title, description, tags, privacy, library.path(sid, "thumbnail.jpg"), prog)
        library.update(sid, {"youtube": {**res, "uploaded": time.time(), "title": title}}, bump=False)
        log(f"Uploaded: {res['url']}")
        return res

    return jsonify({"task": _task("youtube", work)})


@app.delete("/api/scores/<sid>")
def scores_delete(sid: str):
    _lib(library.delete, sid)
    return jsonify({"ok": True})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5173))
    print(f"Score Pianist → http://localhost:{port}")
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
