"""Loopback PCMU companion. Run with a local Cohere Transcribe 2/Nano snapshot."""
import argparse
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

import numpy as np
import torch
from scipy.signal import resample_poly
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor


class Transcriber(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if (self.path != "/health" or self.headers.get("Origin") is not None
                or self.headers.get("Host") != f"127.0.0.1:{args.port}"):
            self.send_error(400)
            return
        self.reply(b"ready")

    def reply(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        self.connection.settimeout(10)
        if (self.path != "/transcribe" or self.headers.get("Origin") is not None
                or self.headers.get("Host") != f"127.0.0.1:{args.port}"
                or self.headers.get("Content-Type") != "audio/x-pcm-s16le-8000"):
            self.send_error(400)
            return
        try:
            size = int(self.headers["Content-Length"])
            if not 0 < size <= 30 * 16000 or size % 2:
                raise ValueError()
            data = self.rfile.read(size)
            if len(data) != size:
                raise ValueError()
            samples = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768
            audio = resample_poly(samples, 2, 1)
            with torch.inference_mode():
                inputs = processor.apply_transcription_request(audio, language="en").to(
                    model.device, dtype=model.dtype)
                outputs = model.generate(**inputs)
                text = processor.decode(outputs, skip_special_tokens=True,
                                        audio_chunk_index=inputs["audio_chunk_index"])[0]
            body = text.strip().encode("utf-8")
        except Exception:
            self.send_error(422)
            return
        self.reply(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--port", type=int, default=8895)
    args = parser.parse_args()
    if not args.snapshot.is_dir():
        parser.error("A local model directory is required.")
    cuda = torch.cuda.is_available() and torch.cuda.is_bf16_supported()
    processor = AutoProcessor.from_pretrained(args.snapshot, local_files_only=True)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(
        args.snapshot, local_files_only=True, dtype=torch.bfloat16 if cuda else torch.float32
    ).to("cuda" if cuda else "cpu").eval()
    HTTPServer(("127.0.0.1", args.port), Transcriber).serve_forever()
