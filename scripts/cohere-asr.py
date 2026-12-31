"""Loopback PCMU companion. Run with a local Cohere Transcribe 2/Nano snapshot."""
import argparse
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import BoundedSemaphore, Lock

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

import numpy as np
import torch
from scipy.signal import resample_poly
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor


class Recognizer:
    def __init__(self, snapshot, device, dtype):
        self.processor = AutoProcessor.from_pretrained(snapshot, local_files_only=True)
        self.model = AutoModelForSpeechSeq2Seq.from_pretrained(
            snapshot, local_files_only=True, dtype=dtype
        ).to(device).eval()

    def transcribe(self, data):
        samples = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768
        audio = resample_poly(samples, 2, 1)
        with torch.inference_mode():
            inputs = self.processor.apply_transcription_request(audio, language="en").to(
                self.model.device, dtype=self.model.dtype)
            outputs = self.model.generate(**inputs)
            text = self.processor.decode(outputs, skip_special_tokens=True,
                                         audio_chunk_index=inputs["audio_chunk_index"])[0]
        return text.strip().encode("utf-8")


class TranscriptionServer(ThreadingHTTPServer):
    def __init__(self, address, load_recognizer, *, rolling=False):
        # Transformers model initialization changes process-wide settings. Load
        # both instances before accepting requests or starting inference.
        self.final_recognizer = load_recognizer(False)
        self.partial_recognizer = load_recognizer(True) if rolling else None
        self.final_lock = Lock()
        self.partial_lock = Lock()
        # Waiting recognition jobs cannot occupy every HTTP thread.
        self.final_requests = BoundedSemaphore(16)
        self.connections = BoundedSemaphore(32)
        super().__init__(address, Transcriber)

    def get_request(self):
        connection, address = super().get_request()
        connection.settimeout(10)
        return connection, address

    def process_request(self, request, client_address):
        if not self.connections.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connections.release()

    def transcribe(self, data, partial):
        if partial:
            if self.partial_recognizer is None or not self.partial_lock.acquire(blocking=False):
                return None
            try:
                return self.partial_recognizer.transcribe(data)
            finally:
                self.partial_lock.release()
        if not self.final_requests.acquire(blocking=False):
            return None
        try:
            if not self.final_lock.acquire(timeout=10):
                return None
            try:
                return self.final_recognizer.transcribe(data)
            finally:
                self.final_lock.release()
        finally:
            self.final_requests.release()


class Transcriber(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle(self):
        try:
            super().handle()
        except ConnectionError:
            # A newer turn or a hangup can cancel the HTTP request.
            pass

    def do_GET(self):
        if (self.path != "/health" or self.headers.get("Origin") is not None
                or self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}"):
            self.send_error(400)
            return
        self.reply(b"ready")

    def reply(self, body, status=200):
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        partial = self.path == "/transcribe/partial"
        if (self.path not in ("/transcribe", "/transcribe/partial") or self.headers.get("Origin") is not None
                or self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}"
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
        except (TypeError, ValueError, OSError):
            self.send_error(422)
            return
        try:
            body = self.server.transcribe(data, partial)
        except Exception:
            self.send_error(422)
            return
        if body is None:
            self.reply(b"", 503)
        else:
            self.reply(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--port", type=int, default=8895)
    parser.add_argument("--rolling", action="store_true", help="Load a second CPU model for provisional transcripts.")
    args = parser.parse_args()
    if not args.snapshot.is_dir():
        parser.error("A local model directory is required.")
    cuda = torch.cuda.is_available() and torch.cuda.is_bf16_supported()
    def load_recognizer(partial):
        # Keep speculative work out of the final model and its GPU memory.
        if cuda and not partial:
            return Recognizer(args.snapshot, "cuda", torch.bfloat16)
        return Recognizer(args.snapshot, "cpu", torch.float32)

    TranscriptionServer(("127.0.0.1", args.port), load_recognizer, rolling=args.rolling).serve_forever()
