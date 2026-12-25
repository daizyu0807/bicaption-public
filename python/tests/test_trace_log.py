import io
import json
import os
import tempfile
import time
import types
import unittest
import unittest.mock
from pathlib import Path
from unittest.mock import patch

from python.tests.test_sidecar import sidecar_module as sidecar
import trace_log

SECRET = "PURPLE-ELEPHANT 機密內容"


class TraceLogTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.path = str(self.directory / "dictation-trace.log")
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("BICAPTION_TRACE_CONTENT", None)

    def test_rotates_and_total_size_stays_bounded(self) -> None:
        for index in range(500):
            trace_log.append_trace(self.path, f"{index} " + "x" * 90, max_bytes=1000, keep=3)
        logs = sorted(path.name for path in self.directory.glob("*.log"))
        self.assertEqual(logs, ["dictation-trace.1.log", "dictation-trace.2.log", "dictation-trace.3.log", "dictation-trace.log"])
        self.assertLessEqual(sum(path.stat().st_size for path in self.directory.iterdir()), 4000)

    def test_oversized_old_log_is_renamed_and_kept(self) -> None:
        Path(self.path).write_text("o" * 5000, encoding="utf-8")
        for _ in range(500):
            trace_log.append_trace(self.path, "y" * 90, max_bytes=1000, keep=3)
        legacy = list(self.directory.glob("dictation-trace.legacy-*.log"))
        self.assertEqual(len(legacy), 1)
        self.assertEqual(legacy[0].read_text(encoding="utf-8"), "o" * 5000)

    def test_a_held_lock_does_not_drop_the_line(self) -> None:
        Path(self.path + ".lock").write_text("", encoding="utf-8")
        trace_log.append_trace(self.path, "still written", max_bytes=1000, keep=3)
        self.assertIn("still written", Path(self.path).read_text(encoding="utf-8"))

    def test_a_held_lock_is_skipped_and_a_stale_one_expires(self) -> None:
        for _ in range(8):
            trace_log.append_trace(self.path, "a" * 90, max_bytes=1000, keep=3)
        lock = Path(self.path + ".lock")
        lock.write_text("", encoding="utf-8")
        started = time.monotonic()
        for _ in range(8):
            trace_log.append_trace(self.path, "b" * 90, max_bytes=1000, keep=3)
        self.assertLess(time.monotonic() - started, 0.5)
        self.assertFalse((self.directory / "dictation-trace.1.log").exists())
        os.utime(lock, (time.time() - 60, time.time() - 60))
        for _ in range(3):
            trace_log.append_trace(self.path, "c" * 90, max_bytes=1000, keep=3)
        self.assertTrue((self.directory / "dictation-trace.1.log").exists())
        self.assertFalse(lock.exists())

    def test_a_trace_that_cannot_be_written_does_not_disturb_recognition(self) -> None:
        (self.directory / "file").write_text("", encoding="utf-8")
        for path in (str(self.directory / "file" / "trace.log"), str(self.directory), "bad\0path"):
            trace_log.append_trace(path, "ignored")
            self.assertEqual(self._feed(path), [SECRET])
        with patch.object(trace_log.os, "write", side_effect=OSError(28, "No space left on device")):
            self.assertEqual(self._feed(self.path), [SECRET])

    def test_a_traceback_is_recorded_in_full(self) -> None:
        def decode() -> None:
            raise ValueError("model file is truncated")

        with patch.object(sidecar, "TRACE_PATH", self.path):
            try:
                decode()
            except ValueError:
                sidecar.trace_debug(f"session_start_failed\n{sidecar.traceback.format_exc()}")
        written = Path(self.path).read_text(encoding="utf-8")
        for expected in ("Traceback (most recent call last):", "in decode", 'raise ValueError("model file is truncated")',
                         "ValueError: model file is truncated"):
            self.assertIn(expected, written)

    def test_sidecar_stderr_prints_carry_no_text_by_default(self) -> None:
        def run() -> str:
            app = object.__new__(sidecar.SidecarApp)
            app.config = None
            app.transcriber = None
            app.translator = unittest.mock.Mock()
            app.translation_queue = unittest.mock.Mock()
            app._should_translate = lambda chunk: False
            chunk = sidecar.TranscriptChunk(mode="subtitle", session_id="s", segment_id="seg-1", source_text=SECRET,
                                            started_at_ms=0, ended_at_ms=1, confidence=1, detected_lang="zh")
            stderr = io.StringIO()
            with patch.object(sidecar.sys, "stderr", stderr), patch.object(sidecar, "emit", lambda event: None), \
                    patch.dict(sidecar._emit_context, {"mode": "subtitle"}):
                app._emit_final_chunk(chunk)
                app.translator.translate_many.return_value = [SECRET]
                config = types.SimpleNamespace(source_lang="zh", target_lang="en", stt_model="apple-stt", mode="subtitle", session_id="s")
                app.translation_queue.get.side_effect = [(chunk, config), sidecar.queue.Empty(), SystemExit()]
                with self.assertRaises(SystemExit):
                    app._translation_loop()
            return stderr.getvalue()

        quiet = run()
        self.assertIn("final_caption id=seg-1", quiet)
        self.assertIn("[translate] results=<1 items", quiet)
        self.assertNotIn("PURPLE", quiet)
        self.assertNotIn("機密", quiet)
        os.environ["BICAPTION_TRACE_CONTENT"] = "1"
        self.assertIn(SECRET, run())

    def test_cloud_error_bodies_are_reduced_to_type_and_code(self) -> None:
        body = json.dumps({"error": {"type": "invalid_request_error", "code": "model_not_found", "message": SECRET}})
        described = trace_log.describe_error_body(body)
        self.assertEqual(described, f"type=invalid_request_error code=model_not_found body=<{len(body)} chars>")
        self.assertNotIn("PURPLE", trace_log.describe_error_body(SECRET))

    def _feed(self, path: str) -> list:
        with patch.object(sidecar, "TRACE_PATH", path), patch.object(sidecar, "emit", lambda event: None), \
                patch.dict(sidecar._emit_context, {"mode": "dictation"}):
            transcriber = sidecar.AppleSttTranscriber("zh-TW")
            transcriber._results.put({"type": "final", "text": SECRET})
            return [chunk.source_text for chunk in transcriber.feed_audio(sidecar.np.zeros(0, dtype=sidecar.np.float32), 0)]

    def test_app_version_comes_from_electron_or_package_json(self) -> None:
        os.environ["BICAPTION_APP_VERSION"] = "9.8.7"
        self.assertEqual(sidecar.app_version(), "9.8.7")
        del os.environ["BICAPTION_APP_VERSION"]
        package = Path(__file__).resolve().parents[2] / "package.json"
        self.assertEqual(sidecar.app_version(), json.loads(package.read_text(encoding="utf-8"))["version"])

    def _recognise(self) -> str:
        """Runs a made-up partial and final through the real trace call sites."""
        with patch.object(sidecar, "TRACE_PATH", self.path), patch.object(sidecar, "emit", lambda event: None):
            transcriber = sidecar.AppleSttTranscriber("zh-TW")
            transcriber._results.put({"type": "partial", "text": SECRET})
            transcriber._results.put({"type": "final", "text": SECRET})
            transcriber.feed_audio(sidecar.np.zeros(0, dtype=sidecar.np.float32), 0)
            sidecar.trace_dictation_debug("gap_boundary", previousText=SECRET, textPreview=SECRET, gapMs=12)
        return Path(self.path).read_text(encoding="utf-8")

    def test_recognised_text_stays_out_of_the_log_by_default(self) -> None:
        written = self._recognise()
        self.assertNotIn("PURPLE", written)
        self.assertNotIn("機密", written)
        self.assertNotIn("apple_stt_raw_partial", written)
        self.assertIn(f"text=<{len(SECRET)} chars>", written)
        self.assertIn('"previousChars"', written)

    def test_content_switch_puts_the_text_back(self) -> None:
        os.environ["BICAPTION_TRACE_CONTENT"] = "1"
        written = self._recognise()
        self.assertIn("apple_stt_raw_partial", written)
        self.assertIn(SECRET, written)


if __name__ == "__main__":
    unittest.main()
