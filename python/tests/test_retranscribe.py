import json
import os
import sys
import tempfile
import types
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import sidecar  # noqa: E402


def write_wav(path: str, samples: np.ndarray, rate: int) -> None:
    with wave.open(path, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(rate)
        writer.writeframes((np.clip(samples, -1, 1) * 32767).astype(np.int16).tobytes())


class LoadAudioTest(unittest.TestCase):
    def test_a_16k_wav_comes_back_as_float_samples_of_the_same_length(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "a.wav")
            write_wav(path, np.sin(np.linspace(0, 200, 16000)) * 0.5, 16000)
            audio = sidecar.load_audio_16k(path)
        self.assertEqual(audio.dtype, np.float32)
        self.assertAlmostEqual(audio.size, 16000, delta=64)

    def test_another_sample_rate_is_resampled_to_16k(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "b.wav")
            write_wav(path, np.zeros(48000), 48000)
            audio = sidecar.load_audio_16k(path)
        self.assertAlmostEqual(audio.size, 16000, delta=200)

    def test_an_unreadable_file_raises(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "c.wav")
            Path(path).write_bytes(b"not audio")
            with self.assertRaises(RuntimeError):
                sidecar.load_audio_16k(path)


class RetranscribeFailureTest(unittest.TestCase):
    def test_a_failed_run_leaves_neither_the_result_nor_a_partial_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "out.jsonl")
            code = sidecar.run_retranscribe(os.path.join(tmp, "missing.wav"), out)
            self.assertEqual(code, 1)
            self.assertFalse(os.path.exists(out))
            self.assertFalse(os.path.exists(out + ".partial"))

    def test_only_the_two_chinese_english_engines_can_retranscribe(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "out.jsonl")
            for engine in ("sensevoice", "breeze-asr-25", "qwen3-asr"):
                self.assertEqual(sidecar.run_retranscribe("meeting.wav", out, engine=engine), 1, engine)
            self.assertFalse(os.path.exists(out))

    def test_a_recording_that_ends_mid_sentence_is_followed_by_enough_silence_to_close_it(self):
        fed = []
        model = types.SimpleNamespace(new_session=lambda vocabulary: None)
        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(sidecar, "load_audio_16k", lambda path: np.ones(16000, dtype=np.float32)), \
                patch.object(sidecar, "ProbVadSegmenter", lambda *args, **kwargs: None), \
                patch.object(sidecar, "SenseVoiceTranscriber", lambda **kwargs: types.SimpleNamespace(
                    feed_audio=lambda audio, base: fed.append(audio) or [], flush=lambda base: [])), \
                patch.object(sidecar, "get_tea_asr_model", lambda: model):
            sidecar.run_retranscribe("meeting.wav", os.path.join(tmp, "out.jsonl"), min_silence_seconds=0.6)
        self.assertGreater(fed[-1].size, 16000 * 0.6)
        self.assertFalse(fed[-1].any())

    def test_the_chosen_engine_model_is_the_one_loaded(self):
        for engine, loader, other in (("tea-asr", "get_tea_asr_model", "get_breeze_gguf_model"),
                                      ("breeze-gguf", "get_breeze_gguf_model", "get_tea_asr_model")):
            loaded = []
            model = types.SimpleNamespace(new_session=lambda vocabulary: loaded.append(vocabulary))
            with tempfile.TemporaryDirectory() as tmp, \
                    patch.object(sidecar, "load_audio_16k", lambda path: np.zeros(16000, dtype=np.float32)), \
                    patch.object(sidecar, "ProbVadSegmenter", lambda *args, **kwargs: None), \
                    patch.object(sidecar, "SenseVoiceTranscriber", lambda **kwargs: types.SimpleNamespace(
                        feed_audio=lambda audio, base: [], flush=lambda base: [])), \
                    patch.object(sidecar, loader, lambda: model), \
                    patch.object(sidecar, other, lambda: self.fail(f"{other} loaded for {engine}")):
                sidecar.run_retranscribe("meeting.wav", os.path.join(tmp, "out.jsonl"), engine=engine)
            self.assertEqual(loaded, [None], engine)


if __name__ == "__main__":
    unittest.main()


class SplitLongSegmentTest(unittest.TestCase):
    def make(self, seconds, quiet_at=None):
        rng = np.random.default_rng(0)
        samples = (rng.standard_normal(int(seconds * 16000)) * 0.1).astype(np.float32)
        if quiet_at is not None:
            samples[int(quiet_at * 16000):int((quiet_at + 0.4) * 16000)] = 0.0
        return sidecar.VadSegment(samples=samples, speech_samples=samples.size, start_ms=1000, end_ms=1000 + int(seconds * 1000))

    def test_a_segment_within_the_limit_is_left_alone(self):
        segment = self.make(25)
        self.assertEqual(sidecar.split_long_vad_segment(segment, 24.0), [segment])

    def test_a_long_segment_is_cut_in_the_pause_and_nothing_is_lost(self):
        segment = self.make(65, quiet_at=21.0)
        pieces = sidecar.split_long_vad_segment(segment, 24.0)
        self.assertGreater(len(pieces), 2)
        self.assertEqual(sum(piece.samples.size for piece in pieces), segment.samples.size)
        self.assertLess(abs(pieces[0].samples.size / 16000 - 21.2), 0.3)
        self.assertTrue(all(piece.samples.size / 16000 <= 28.1 for piece in pieces))
        self.assertEqual(pieces[0].start_ms, 1000)
        self.assertEqual(pieces[-1].end_ms, segment.end_ms)
        starts = [piece.start_ms for piece in pieces]
        self.assertEqual(starts, sorted(starts))
