"""Optional loopback-only companion. Supply local model and voice files explicitly."""
import argparse
from http.server import BaseHTTPRequestHandler, HTTPServer

import numpy as np
from kokoro_onnx import Kokoro
from scipy.signal import resample_poly


class Renderer(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Never log request data.

    def do_POST(self):
        self.connection.settimeout(10)
        if (self.path != "/render" or self.headers.get("Origin") is not None
                or self.headers.get("Host") != f"127.0.0.1:{args.port}"
                or self.headers.get("Content-Type") != "text/plain; charset=utf-8"):
            self.send_error(400)
            return
        try:
            size = int(self.headers["Content-Length"])
            if not 0 < size <= 16384:
                raise ValueError()
            data = self.rfile.read(size)
            if len(data) != size:
                raise ValueError()
            samples, rate = engine.create(data.decode("utf-8"), voice=args.voice,
                                          speed=1.0, lang=args.language)
            if rate != 24000 or samples.ndim != 1 or not np.isfinite(samples).all():
                raise ValueError()
            audio = resample_poly(samples, 1, 3)
            body = (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()
        except Exception:
            self.send_error(422)
            return
        self.send_response(200)
        self.send_header("Content-Type", "audio/x-pcm-s16le-8000")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model")
    parser.add_argument("voices")
    parser.add_argument("--voice", default="af_sarah")
    parser.add_argument("--language", default="en-us")
    parser.add_argument("--port", type=int, default=8894)
    args = parser.parse_args()
    engine = Kokoro(args.model, args.voices)
    HTTPServer(("127.0.0.1", args.port), Renderer).serve_forever()
