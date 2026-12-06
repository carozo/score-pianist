"""YouTube: look for existing piano-only videos, and upload the ones we make.

One-time setup (your own Google account, nothing is shared with anyone else):
  1. https://console.cloud.google.com → create a project (any name, e.g. "Score Pianist")
  2. APIs & Services → Library → enable "YouTube Data API v3"
  3. APIs & Services → OAuth consent screen → External, add yourself as a test user
  4. Credentials → Create credentials → OAuth client ID → "Desktop app" → Download JSON
  5. Save it as  score-pianist/client_secret.json
The first time you connect, your browser asks you to allow access; the permission is saved in
youtube_token.json (both files are git-ignored).
"""
from __future__ import annotations

import threading
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).parent
SECRET = ROOT / "client_secret.json"
TOKEN = ROOT / "youtube_token.json"
SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"]

_connect = {"state": "idle", "error": None}
_lock = threading.Lock()


def libs_ok() -> bool:
    try:
        import google_auth_oauthlib  # noqa: F401
        import googleapiclient  # noqa: F401
        return True
    except ImportError:
        return False


def _creds():
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials
    if not TOKEN.exists():
        return None
    creds = Credentials.from_authorized_user_file(str(TOKEN), SCOPES)
    if creds and creds.expired and creds.refresh_token:
        try:
            creds.refresh(Request())
            TOKEN.write_text(creds.to_json())
        except Exception:
            return None
    return creds if creds and creds.valid else None


def _service():
    from googleapiclient.discovery import build
    creds = _creds()
    if not creds:
        raise PermissionError("YouTube isn't connected yet")
    return build("youtube", "v3", credentials=creds, cache_discovery=False)


def status() -> dict:
    st = {"libs": libs_ok(), "configured": SECRET.exists(), "connected": False, "channel": None,
          "connecting": _connect["state"] == "running", "error": _connect["error"]}
    if st["libs"] and TOKEN.exists():
        try:
            yt = _service()
            ch = yt.channels().list(part="snippet", mine=True).execute().get("items", [])
            st["connected"] = True
            st["channel"] = ch[0]["snippet"]["title"] if ch else None
        except Exception as e:  # token revoked / expired
            st["error"] = str(e)[:200]
    return st


def connect() -> None:
    """Open the browser for the Google consent screen (runs in the background)."""
    if not libs_ok():
        raise RuntimeError("Missing libraries: pip install google-api-python-client google-auth-oauthlib")
    if not SECRET.exists():
        raise FileNotFoundError("client_secret.json not found. See the YouTube setup steps in the README.")

    def run():
        from google_auth_oauthlib.flow import InstalledAppFlow
        try:
            flow = InstalledAppFlow.from_client_secrets_file(str(SECRET), SCOPES)
            creds = flow.run_local_server(port=0, open_browser=True, prompt="consent",
                                          success_message="Score Pianist is connected to YouTube. You can close this tab.")
            TOKEN.write_text(creds.to_json())
            _connect.update(state="done", error=None)
        except Exception as e:
            _connect.update(state="error", error=str(e)[:300])

    with _lock:
        if _connect["state"] == "running":
            return
        _connect.update(state="running", error=None)
        threading.Thread(target=run, daemon=True).start()


def save_secret(raw: bytes) -> None:
    """Store the OAuth client JSON downloaded from Google Cloud (Desktop app)."""
    import json
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict) or not ({"installed", "web"} & data.keys()):
        raise ValueError("That isn't an OAuth client file. Download it from Google Cloud → Credentials → your OAuth client (Desktop app).")
    SECRET.write_bytes(raw)
    disconnect()


def disconnect() -> None:
    TOKEN.unlink(missing_ok=True)
    _connect.update(state="idle", error=None)


def search(query: str, n: int = 8) -> list[dict]:
    yt = _service()
    res = yt.search().list(part="snippet", q=query, type="video", maxResults=n, videoEmbeddable="true").execute()
    out = []
    for it in res.get("items", []):
        sn = it["snippet"]
        out.append({"id": it["id"]["videoId"], "title": sn["title"], "channel": sn["channelTitle"],
                    "thumb": sn["thumbnails"].get("medium", sn["thumbnails"].get("default", {})).get("url"),
                    "url": f"https://www.youtube.com/watch?v={it['id']['videoId']}"})
    return out


def upload(path: Path, title: str, description: str, tags: list[str], privacy: str = "unlisted",
           thumbnail: Path | None = None, progress: Callable[[float], None] = lambda f: None) -> dict:
    from googleapiclient.http import MediaFileUpload
    yt = _service()
    body = {
        "snippet": {"title": title[:100], "description": description[:4900], "tags": tags[:30], "categoryId": "10"},
        "status": {"privacyStatus": privacy if privacy in ("private", "unlisted", "public") else "unlisted",
                   "selfDeclaredMadeForKids": False},
    }
    media = MediaFileUpload(str(path), mimetype="video/mp4", chunksize=8 * 1024 * 1024, resumable=True)
    req = yt.videos().insert(part="snippet,status", body=body, media_body=media)
    resp = None
    while resp is None:
        st, resp = req.next_chunk()
        if st:
            progress(st.progress())
    progress(1.0)
    vid = resp["id"]
    if thumbnail and thumbnail.exists():
        try:  # custom thumbnails need a verified channel; skip quietly otherwise
            yt.thumbnails().set(videoId=vid, media_body=MediaFileUpload(str(thumbnail), mimetype="image/jpeg")).execute()
        except Exception:
            pass
    return {"id": vid, "url": f"https://youtu.be/{vid}", "privacy": body["status"]["privacyStatus"]}
