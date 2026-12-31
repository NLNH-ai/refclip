"""One short-lived download per process. No persistent library or account cookies."""

import asyncio
import http.client
import json
import math
import os
import re
import signal
import sys
import tempfile
import time
from collections import deque
from pathlib import Path

import httpx2 as httpx
from starlette.applications import Starlette
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Route


ORIGIN = os.getenv("REFCLIP_ORIGIN", "https://nlnh-ai.github.io")
YOUTUBE = re.compile(r"https://www\.youtube\.com/watch\?v=(?!videoseries)([a-zA-Z0-9_-]{11})")
REEL = re.compile(r"https://www\.instagram\.com/reel/([a-zA-Z0-9_-]{6,24})/")
SHARE = re.compile(r"https://www\.instagram\.com/share/reel/([a-zA-Z0-9_-]{6,24})/")
REDIRECT = re.compile(
    r"(?:https://(?:www\.|m\.)?instagram\.com)?/"
    r"(?:(?!share/)[a-zA-Z0-9_][a-zA-Z0-9_.]{0,29}/)?reels?/([a-zA-Z0-9_-]{6,24})/?(?:[?#][^\s\\]*)?"
)
QUALITIES = {"best": "res", "1080p": "res:1080", "720p": "res:720"}
MAX_BYTES = 96 * 1024 * 1024
USE_WEBDOWNLOADER = os.getenv("REFCLIP_YOUTUBE_PROVIDER") == "webdownloader"
PROVIDER = "https://save.brianrianrehan.com"
DOWNLOAD_API = PROVIDER + "/api/v1/download"
HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
starts = deque()
worker = asyncio.Lock()


class DownloadError(Exception):
    def __init__(self, message, status=422, code=None, available=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.available = available


async def _read_input(request):
    if request.headers.get("origin") != ORIGIN:
        raise DownloadError("Refclip 사이트에서 다시 시도해 주세요.", 403)
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise DownloadError("JSON 형식만 지원합니다.", 415)
    body = bytearray()
    async for part in request.stream():
        if len(body) + len(part) > 2048:
            raise DownloadError("링크 한 개씩 요청해 주세요.", 413)
        body.extend(part)
    try:
        data = json.loads(body.decode("utf-8"))
    except (ValueError, RecursionError):
        data = None
    if not isinstance(data, dict) or set(data) != {"url", "quality"}:
        raise DownloadError("링크와 화질을 확인해 주세요.", 400)
    url, quality = data["url"], data["quality"]
    if not isinstance(url, str) or not (YOUTUBE.fullmatch(url) or REEL.fullmatch(url) or SHARE.fullmatch(url)):
        raise DownloadError("유튜브 영상 또는 인스타그램 릴스의 원본 링크를 입력해 주세요.", 400)
    if not isinstance(quality, str) or quality not in QUALITIES:
        raise DownloadError("지원하는 화질을 선택해 주세요.", 400)
    return url, quality


def _resolve_share(token):
    # Read the first redirect only. Never follow its target or forward its query.
    connection = http.client.HTTPSConnection("www.instagram.com", timeout=10)
    try:
        connection.request("GET", f"/share/reel/{token}/")
        response = connection.getresponse()
        match = REDIRECT.fullmatch(response.getheader("Location", ""))
        if response.status in {301, 302, 303, 307, 308} and match:
            return f"https://www.instagram.com/reel/{match.group(1)}/"
    except (OSError, http.client.HTTPException):
        pass
    finally:
        connection.close()
    raise DownloadError("릴스를 열고 /reel/이 포함된 원본 주소를 복사해 주세요.")


def _reel_format(quality):
    if quality != "1080p":
        return "bv*+ba/b/bv"
    # Instagram may list a low-resolution combined MP4 alongside a Full HD DASH
    # track. Match the video dimensions first, leaving audio unfiltered. Try
    # versions with missing dimensions (?) last and verify the file with ffprobe.
    sizes = ("[width=1080][height>=1080]", "[height=1080][width>1080]",
             "[width=?1080][height>=?1080]", "[height=?1080][width>?1080]")
    return "/".join(f"bv*{size}+ba/b{size}/bv{size}" for size in sizes)


def _command(url, quality):
    reel = REEL.fullmatch(url)
    worker = [str(Path(__file__).resolve().with_name("reel.py"))] if reel else ["-m", "yt_dlp"]
    return [
        sys.executable, "-I", *worker, "--ignore-config", "--no-plugin-dirs",
        "--no-cache-dir", "--no-remote-components", "--no-js-runtimes", "--js-runtimes", "node",
        "--use-extractors", "instagram" if reel else "youtube",
        "--no-playlist", "--playlist-end", "1", "--no-simulate", "--no-progress",
        "--match-filters", "!is_live & live_status!=?is_upcoming & duration<=?900",
        "--socket-timeout", "12", "--retries", "1", "--extractor-retries", "1",
        "--fragment-retries", "1", "--abort-on-unavailable-fragments",
        "--max-filesize", str(MAX_BYTES), "-o", "clip.%(ext)s",
        "-f", _reel_format(quality) if reel else "bv*+ba/b",
        "--format-sort-force", "-S", QUALITIES[quality] + ",vcodec:h264,lang,acodec:aac",
        "--merge-output-format", "mp4", "--remux-video", "mp4", "--encoding", "utf-8",
        "--print", "after_move:%(title)j", "--", url,
    ]


def _filename(url, stdout):
    reel = REEL.fullmatch(url)
    video_id = (reel or YOUTUBE.fullmatch(url)).group(1)
    try:
        title = json.loads(stdout)
    except ValueError:
        title = None
    title = title if isinstance(title, str) else ""
    clean = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]', "", title)
    clean = " ".join(clean.split())[:48].strip(". ") or "Refclip"
    return f"{clean} [{'IG ' if reel else ''}{video_id}].mp4"


def _failure(url, quality, diagnostic):
    # Only return fixed messages. Diagnostics can include account or signed URL details.
    reason = (diagnostic or b"").decode("utf-8", errors="replace").lower()
    platform = "유튜브" if YOUTUBE.fullmatch(url) else "인스타그램"
    if "not a bot" in reason or "confirm you" in reason:
        return DownloadError(f"{platform}에서 서버에 사용자 확인을 요청해 이 영상을 저장할 수 없습니다.")
    if any(word in reason for word in ("sign in", "login", "log in", "private video")):
        return DownloadError(f"{platform}에서 로그인을 요청했습니다. 로그인 없이 열리는 공개 링크를 사용해 주세요.")
    if "429" in reason or "rate limit" in reason:
        return DownloadError(f"{platform}에서 일시적으로 요청을 제한했습니다. 잠시 후 다시 시도해 주세요.")
    if "403" in reason:
        return DownloadError(f"{platform}에서 서버의 영상 접근을 허용하지 않았습니다.")
    if "max-filesize" in reason or "larger than" in reason or "file too large" in reason:
        return DownloadError("96MB 이하 영상만 지원합니다. 화질을 낮춰 주세요.", 413)
    if quality == "1080p" and REEL.fullmatch(url) and "requested format is not available" in reason:
        match = re.search(r"(?m)^refclip_size=([1-9]\d{0,4})x([1-9]\d{0,4})\r?$", reason)
        if match:
            w, h = map(int, match.groups())
            return DownloadError(
                f"이 릴스에서 확인된 최고 화질은 {min(w, h)}p({w}×{h})입니다. 1080p를 받지 못했습니다.",
                code="quality_unavailable", available=f"{w}x{h}",
            )
        return DownloadError("이 릴스는 1080p로 받을 수 없습니다.", code="quality_unavailable")
    if "format is not available" in reason or "no video formats" in reason:
        return DownloadError("저장할 수 있는 영상 형식이 없습니다. 다른 공개 영상으로 시도해 주세요.")
    if "postprocessing" in reason or "ffmpeg" in reason:
        return DownloadError("영상을 MP4로 변환하지 못했습니다. 다른 화질로 시도해 주세요.")
    if "timed out" in reason or "network is unreachable" in reason:
        return DownloadError(f"{platform} 연결이 지연되고 있습니다. 잠시 후 다시 시도해 주세요.", 504)
    if "not available" in reason or "unavailable" in reason or "removed" in reason:
        return DownloadError("원본 영상을 열 수 없습니다. 주소와 공개 상태를 확인해 주세요.")
    return DownloadError("원본 접근이 제한되었거나 영상이 15분 또는 96MB를 초과합니다.")


async def _job_data(client, method, endpoint, **kwargs):
    async with client.stream(method, endpoint, **kwargs) as metadata:
        if metadata.status_code == 429:
            raise DownloadError("유튜브 요청이 많습니다. 잠시 후 다시 시도해 주세요.", 429)
        if metadata.status_code == 409:
            raise DownloadError("같은 영상을 이미 준비 중입니다. 잠시 후 다시 시도해 주세요.", 409)
        if metadata.status_code in (403, 404, 410, 422):
            raise DownloadError("영상을 가져올 수 없습니다. 공개 상태와 주소를 확인해 주세요.")
        if metadata.status_code not in (200, 202) or "application/json" not in metadata.headers.get("content-type", ""):
            raise DownloadError("유튜브 처리 서비스가 응답하지 않습니다. 잠시 후 다시 시도해 주세요.", 502)
        raw = bytearray()
        async for part in metadata.aiter_bytes():
            if len(raw) + len(part) > 262144:
                raise DownloadError("유튜브 영상 정보를 읽지 못했습니다.", 502)
            raw.extend(part)
    payload = json.loads(raw)
    data = payload.get("data") if isinstance(payload, dict) and payload.get("success") is True else None
    if not isinstance(data, dict):
        raise DownloadError("유튜브 영상 정보를 확인하지 못했습니다.", 502)
    return data


async def _wait_for_file(client, job):
    job_id = job.get("downloadId")
    if not isinstance(job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,80}", job_id):
        raise DownloadError("유튜브 다운로드를 시작하지 못했습니다.", 502)
    endpoint = DOWNLOAD_API + "/" + job_id
    try:
        # One start request only. Wait for the provider to finish merging both streams.
        for attempt in range(32):
            await asyncio.sleep(min(2 + attempt, 5))
            info = await _job_data(client, "GET", endpoint)
            if info.get("status") == "completed" and info.get("fileAvailable") is True:
                link = info.get("downloadUrl")
                prefix = PROVIDER + "/api/download/" + job_id + "/file?token="
                if (info.get("id") != job_id or not isinstance(link, str) or not link.startswith(prefix)
                        or not re.fullmatch(r"[^\s\\#&]{1,8192}", link[len(prefix):])):
                    raise DownloadError("유튜브 파일 주소를 확인하지 못했습니다.", 502)
                if int(info.get("sizeBytes") or 0) > MAX_BYTES:
                    raise DownloadError("96MB 이하 영상만 지원합니다. 화질을 낮춰 주세요.", 413)
                return link
            if info.get("status") in ("failed", "expired", "cancelled", "completed"):
                raise DownloadError("유튜브에서 영상을 준비하지 못했습니다. 공개 여부와 화질을 확인해 주세요.")
        raise DownloadError("영상 준비 시간이 초과됐습니다. 잠시 후 다시 시도해 주세요.", 504)
    except asyncio.CancelledError:
        # The browser closed or the request deadline was exceeded. Never log the job token.
        token = job.get("downloadToken")
        if isinstance(token, str) and token:
            try:
                async with asyncio.timeout(3):
                    await client.post(endpoint, json={"downloadToken": token})
            except (httpx.HTTPError, TimeoutError):
                pass
        raise


async def _public_youtube(client, url, quality, path):
    job = await _job_data(client, "POST", DOWNLOAD_API + "?wait=false", json={
        "url": url, "format": "video", "quality": quality, "outputFormat": "mp4", "convert": False,
    })
    link = await _wait_for_file(client, job)
    async with client.stream("GET", link) as video:
        if video.status_code != 200 or video.headers.get("content-type", "").split(";")[0] != "video/mp4":
            raise DownloadError("유튜브 MP4 파일을 가져올 수 없습니다. 잠시 후 다시 시도해 주세요.")
        expected = int(video.headers.get("content-length", "0"))
        with path.open("xb") as output:
            async for part in video.aiter_bytes(chunk_size=65536):
                if max(expected, output.tell() + len(part)) > MAX_BYTES:
                    raise DownloadError("96MB 이하 영상만 지원합니다. 화질을 낮춰 주세요.", 413)
                output.write(part)
        if expected and path.stat().st_size != expected:
            raise DownloadError("파일 전송이 중단됐습니다. 다시 시도해 주세요.", 502)
    return path, _filename(url, json.dumps(job.get("title")))


async def _resolution(path):
    # Do not trust a remote label or filename as evidence of format or duration.
    proc = await asyncio.create_subprocess_exec(
        "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-f", "mov", "-select_streams", "v:0",
        "-show_entries", "stream=width,height:format=duration", "-of", "json", str(path),
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=12)
        probe = json.loads(stdout)
        stream = probe["streams"][0]
        duration = float(probe["format"]["duration"])
        width, height = int(stream["width"]), int(stream["height"])
        if proc.returncode or not math.isfinite(duration) or duration <= 0 or min(width, height) <= 0:
            raise ValueError()
        if duration > 900:
            raise DownloadError("15분 이내의 영상만 지원합니다.", 413)
        return f"{width}x{height}"
    except (ValueError, KeyError, TypeError, IndexError, TimeoutError):
        raise DownloadError("재생 가능한 MP4 영상을 확인하지 못했습니다.")
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()


async def prepare(url, quality, directory):
    if USE_WEBDOWNLOADER and YOUTUBE.fullmatch(url):
        try:
            async with asyncio.timeout(150), httpx.AsyncClient(
                timeout=50, follow_redirects=False, trust_env=False,
                headers={"Accept-Encoding": "identity", "User-Agent": "Refclip/2.0"}
            ) as client:
                return await _public_youtube(client, url, quality, directory / "clip.mp4")
        except (ValueError, httpx.HTTPError, TimeoutError):
            raise DownloadError("유튜브 파일을 받지 못했습니다. 잠시 후 다시 시도해 주세요.", 502)
    share = SHARE.fullmatch(url)
    if share:
        url = await asyncio.to_thread(_resolve_share, share.group(1))
    # No shell, user-supplied paths or remote options. Kill the whole Linux process
    # group (including ffmpeg and Node) if the request is cancelled or times out.
    proc = await asyncio.create_subprocess_exec(
        *_command(url, quality), cwd=directory,
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, start_new_session=os.name == "posix",
    )
    try:
        stdout, diagnostic = await asyncio.wait_for(proc.communicate(), timeout=150)
    except TimeoutError:
        raise DownloadError("처리 시간이 초과됐습니다. 더 짧은 영상으로 시도해 주세요.", 504)
    finally:
        if proc.returncode is None:
            try:
                if os.name == "posix":
                    os.killpg(proc.pid, signal.SIGKILL)
                else:
                    proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
    path = directory / "clip.mp4"
    if proc.returncode or path.is_symlink() or not path.is_file():
        raise _failure(url, quality, diagnostic)
    if path.stat().st_size > MAX_BYTES:
        raise DownloadError("96MB 이하 영상만 지원합니다. 화질을 낮춰 주세요.", 413)
    with path.open("rb") as file:
        if file.read(12)[4:8] != b"ftyp":
            raise DownloadError("유효한 MP4 파일을 만들지 못했습니다.")
    return path, _filename(url, stdout)


async def _prepare_or_disconnect(request, url, quality, directory):
    task = asyncio.create_task(prepare(url, quality, directory))
    disconnected = asyncio.create_task(request.receive())
    try:
        await asyncio.wait((task, disconnected), return_when=asyncio.FIRST_COMPLETED)
        if disconnected.done():
            raise DownloadError("연결이 종료됐습니다.", 400)
        return await task
    finally:
        for pending in (disconnected, task):
            pending.cancel()
        await asyncio.gather(disconnected, task, return_exceptions=True)


def _reserve():
    # These limits apply to the entire single-worker service, including requests
    # with forged Origin headers. CORS alone does not authenticate a caller.
    now = time.monotonic()
    while starts and now - starts[0] >= 60:
        starts.popleft()
    if worker.locked() or len(starts) >= 10:
        raise DownloadError("다른 다운로드를 처리 중입니다. 잠시 뒤 다시 시도해 주세요.", 429)
    starts.append(now)


class Download:
    async def __call__(self, scope, receive, send):
        request = Request(scope, receive)
        sending = False
        try:
            url, quality = await asyncio.wait_for(_read_input(request), timeout=10)
            _reserve()
            async with worker:
                with tempfile.TemporaryDirectory(prefix="refclip-") as temp:
                    path, name = await _prepare_or_disconnect(request, url, quality, Path(temp))
                    resolution = await _resolution(path)
                    if quality == "1080p":
                        short_edge = min(map(int, resolution.split("x")))
                        if short_edge != 1080:
                            raise DownloadError(
                                f"1080p를 요청했지만 받은 영상은 {short_edge}p라 저장하지 않았습니다.",
                                code="quality_unavailable",
                            )
                    response = FileResponse(path, filename=name, media_type="video/mp4",
                                            headers={**HEADERS, "X-Video-Resolution": resolution})
                    sending = True
                    await asyncio.wait_for(response(scope, receive, send), timeout=180)
                    return
        except DownloadError as exc:
            error = {"error": str(exc)}
            if exc.code:
                error["code"] = exc.code
            if exc.available:
                error["availableResolution"] = exc.available
            response = JSONResponse(error, status_code=exc.status, headers=HEADERS)
        except Exception:
            if sending:
                raise
            response = JSONResponse({"error": "영상을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요."},
                                    status_code=500, headers=HEADERS)
        await response(scope, receive, send)


async def health(request):
    return JSONResponse({"ok": True}, headers=HEADERS)


# Only fixed labels may reach the private log. Never log the request or its headers.
VISITS = ({"home", "youtube", "instagram", "mobile"}, {"new", "return", "repeat", "unknown"},
          {"direct", "google", "naver", "daum", "kakao", "bing", "ai", "github", "blog", "x",
           "community", "share", "other", "internal"})
DOWNLOADS = ({"youtube", "instagram"}, {"start", "success", "failure", "quality", "cancel"},
             {"1080p", "720p", "best", "resize"})
event_times = deque()


async def usage(request):
    if request.headers.get("origin") != ORIGIN:
        return Response(status_code=403)
    if request.headers.get("content-type", "").split(";")[0].strip() != "text/plain":
        return Response(status_code=415)
    now = time.monotonic()
    while event_times and now - event_times[0] >= 60:
        event_times.popleft()
    if len(event_times) >= 600:
        return Response(status_code=429)
    event_times.append(now)
    data = bytearray()
    try:
        async with asyncio.timeout(5):
            async for part in request.stream():
                if len(data) + len(part) > 80:
                    return Response(status_code=413)
                data.extend(part)
        fields = data.decode("ascii").split("|")
    except (UnicodeError, TimeoutError):
        return Response(status_code=400)
    schema = {"view": VISITS, "download": DOWNLOADS}.get(fields[0])
    if fields != ["probe"] and (not schema or len(fields) != 4 or
                                any(v not in choices for v, choices in zip(fields[1:], schema))):
        return Response(status_code=400)
    print("refclip.v1|" + "|".join(fields), flush=True)
    return Response(status_code=204, headers=HEADERS)


app = Starlette(routes=[
    Route("/health", health),
    Route("/api/usage", usage, methods=["POST"]),
    Route("/api/download", Download(), methods=["POST"]),
])
app.add_middleware(CORSMiddleware, allow_origins=[ORIGIN], allow_methods=["POST"],
                   allow_headers=["Content-Type"], expose_headers=["Content-Disposition", "X-Video-Resolution"])
