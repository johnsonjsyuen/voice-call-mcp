"""Exercise loopback request scheduling with synthetic PCM and no model files."""

from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from threading import Event, Thread
from types import SimpleNamespace
from unittest.mock import patch


def load_companion():
    # The scheduler and HTTP handlers only need stdlib at test time.
    scipy_signal = SimpleNamespace(resample_poly=None)
    dependencies = {
        "numpy": SimpleNamespace(),
        "torch": SimpleNamespace(),
        "scipy": SimpleNamespace(signal=scipy_signal),
        "scipy.signal": scipy_signal,
        "transformers": SimpleNamespace(AutoModelForSpeechSeq2Seq=None, AutoProcessor=None),
    }
    spec = spec_from_file_location("cohere_asr", Path(__file__).with_name("cohere-asr.py"))
    module = module_from_spec(spec)
    with patch.dict("sys.modules", dependencies), patch.dict("os.environ"):
        spec.loader.exec_module(module)
    return module


def test_concurrent_requests():
    module = load_companion()
    partial_started, release_partial = Event(), Event()
    final_started, release_final = Event(), Event()
    loaded = []

    def load_recognizer(partial):
        loaded.append(partial)

        def transcribe(data):
            if partial:
                partial_started.set()
                assert release_partial.wait(5)
                return b"synthetic partial"
            if data == b"\x02\x00":
                final_started.set()
                assert release_final.wait(5)
            return b"synthetic final"

        return SimpleNamespace(transcribe=transcribe)

    with module.TranscriptionServer(("127.0.0.1", 0), load_recognizer, rolling=True) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()

        def request(path, body=None, extra_headers=None):
            headers = {"Content-Type": "audio/x-pcm-s16le-8000", **(extra_headers or {})}
            connection = HTTPConnection("127.0.0.1", server.server_port, timeout=2)
            try:
                connection.request("GET" if body is None else "POST", path, body, headers)
                response = connection.getresponse()
                return response.status, response.read()
            finally:
                connection.close()

        with ThreadPoolExecutor() as requests:
            try:
                assert loaded == [False, True]
                partial = requests.submit(request, "/transcribe/partial", b"\x01\x00")
                assert partial_started.wait(2)
                assert request("/health") == (200, b"ready")
                assert request("/transcribe/partial", b"\x01\x00") == (503, b"")
                assert request("/transcribe", b"\x01\x00") == (200, b"synthetic final")
                assert not partial.done()

                final = requests.submit(request, "/transcribe", b"\x02\x00")
                assert final_started.wait(2)
                next_final = requests.submit(request, "/transcribe", b"\x01\x00")
                assert request("/health") == (200, b"ready")
                assert request("/transcribe/partial", b"\x01")[0] == 422
                assert request("/transcribe/partial", b"\x01\x00", {"Origin": "https://example.invalid"})[0] == 400
                assert request("/health", extra_headers={"Host": "example.invalid"})[0] == 400
                assert not next_final.done()
                release_final.set()
                assert final.result(timeout=2) == (200, b"synthetic final")
                assert next_final.result(timeout=2) == (200, b"synthetic final")
                release_partial.set()
                assert partial.result(timeout=2) == (200, b"synthetic partial")
                assert request("/transcribe/partial", b"\x01\x00") == (200, b"synthetic partial")
                assert loaded == [False, True]
            finally:
                release_final.set()
                release_partial.set()
                server.shutdown()
                thread.join()

    loaded.clear()
    with module.TranscriptionServer(("127.0.0.1", 0), load_recognizer) as server:
        assert loaded == [False]
        assert server.transcribe(b"\x01\x00", True) is None
        assert server.transcribe(b"\x01\x00", False) == b"synthetic final"


if __name__ == "__main__":
    test_concurrent_requests()
    print("PASS independent health, final and partial transcription requests")
