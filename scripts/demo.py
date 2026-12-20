"""Loopback demo server with a read-only, randomized local audio pool."""
import io
import json
import os
import random
import re
import secrets
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

root = Path(os.environ.get("MUSIC_DIR", "~/Music")).expanduser().resolve()
tracks = {}
for directory, dirs, files in os.walk(root):
    dirs[:] = [d for d in dirs if not d.startswith(".")]
    for name in files:
        path = Path(directory, name)
        if name.startswith(".") or path.suffix.lower() not in {
            ".mp3", ".flac", ".ogg", ".opus", ".wav", ".m4a"
        }:
            continue
        if not path.is_symlink() and path.is_file():
            tracks["/pool/" + secrets.token_hex(16)] = path


class DemoHandler(SimpleHTTPRequestHandler):
    def send_head(self):
        url = urlsplit(self.path).path
        if url == "/demo/pool.json":
            songs = random.sample(list(tracks), min(21, len(tracks)))
            data = json.dumps([{"url": key, "name": tracks[key].name} for key in songs]).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            return io.BytesIO(data)
        if url not in tracks:
            return super().send_head()

        path = tracks[url]
        try:
            if path.is_symlink() or not path.resolve().is_relative_to(root):
                return self.send_error(404)
            stream = path.open("rb")
        except OSError:
            return self.send_error(404)
        size = os.fstat(stream.fileno()).st_size
        # Media elements seek in compressed tracks via single byte ranges.
        match = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
        start, end = 0, size - 1
        if match:
            start = int(match[1])
            end = min(end, int(match[2] or end))
            if start > end:
                stream.close()
                return self.send_error(416)
            stream.seek(start)
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            self.send_response(200)
        self.send_header("Content-Type", self.guess_type(str(path)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.end_headers()
        self.remaining = end - start + 1
        return stream

    def copyfile(self, source, outputfile):
        if not hasattr(self, "remaining"):
            return super().copyfile(source, outputfile)
        try:
            while self.remaining:
                chunk = source.read(min(self.remaining, 65536))
                if not chunk:
                    break
                outputfile.write(chunk)
                self.remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass  # Browser paused or sought to a new offset.


print(f"Found {len(tracks)} tracks in {root}", flush=True)
ThreadingHTTPServer(("127.0.0.1", int(os.getenv("PORT", "4173"))), DemoHandler).serve_forever()
