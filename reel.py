"""Inspect public Instagram MP4 variants in the isolated yt-dlp worker."""

import http.client
import re
import subprocess
import sys

import yt_dlp
from yt_dlp.postprocessor import PostProcessor


CDN = re.compile(r"https://([a-zA-Z0-9.-]+\.(?:cdninstagram\.com|fbcdn\.net))(/[^\s\\#]+)")
PREFIX_BYTES = 256 * 1024
MAX_PROBES = 4


def probe(url):
    """Read a bounded MP4 header, without passing a remote URL to ffprobe."""
    match = CDN.fullmatch(url)
    if not match:
        return None
    connection = http.client.HTTPSConnection(match.group(1), timeout=4)
    try:
        connection.request("GET", match.group(2), headers={"Range": f"bytes=0-{PREFIX_BYTES - 1}"})
        response = connection.getresponse()
        if response.status not in (200, 206):
            return None
        data = response.read(PREFIX_BYTES)
        if data[4:8] != b"ftyp":
            return None
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-protocol_whitelist", "pipe", "-f", "mov",
             "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", "pipe:0"],
            input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3,
        )
        if not result.returncode and re.fullmatch(rb"[1-9]\d{0,4},[1-9]\d{0,4}", result.stdout.strip()):
            return tuple(map(int, result.stdout.split(b",")))
    except (OSError, ValueError, http.client.HTTPException, subprocess.TimeoutExpired):
        pass  # MP4 metadata may be at the end. Leave the candidate for the full file check.
    finally:
        connection.close()
    return None


def inspect_sizes(formats):
    """Prefer known Full HD tracks, then check the independent unlabelled versions."""
    videos = [f for f in formats if f.get("vcodec") != "none" and not f.get("has_drm")]
    sizes = [(f["width"], f["height"]) for f in videos if f.get("width") and f.get("height")]
    if any(min(size) == 1080 for size in sizes):
        return None
    checked = {}
    for fmt in videos:
        if fmt.get("width") and fmt.get("height"):
            continue
        url = fmt.get("url") or ""
        if url not in checked:
            if len(checked) >= MAX_PROBES or not CDN.fullmatch(url):
                continue
            checked[url] = probe(url)
        size = checked[url]
        if size:
            fmt["width"], fmt["height"] = size
            if min(size) == 1080:
                return None
            sizes.append(size)
    return max(sizes, key=min, default=None)


class ReelDimensions(PostProcessor):
    def run(self, info):
        available = inspect_sizes(info.get("formats") or [])
        if info.get("formats"):
            self._downloader.sort_formats(info)
        if available:
            # Pass dimensions alone to the parent. Never echo a media URL or a response.
            print(f"REFCLIP_SIZE={available[0]}x{available[1]}", file=sys.stderr)
        return [], info


def main(args):
    parsed = yt_dlp.parse_options(args)
    with yt_dlp.YoutubeDL(parsed.ydl_opts) as dl:
        dl.add_post_processor(ReelDimensions(), when="after_filter")
        try:
            return dl.download(parsed.urls)
        except yt_dlp.utils.DownloadError:
            return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
