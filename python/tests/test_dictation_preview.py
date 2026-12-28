import unittest
from unittest import mock

import numpy as np

from python.tests.test_sidecar import sidecar_module as sidecar


class FakeSegmenter:
    def __init__(self):
        self.audio = None

    def open_audio(self):
        return self.audio


class FakeTranscriber:
    def __init__(self, clock):
        self.segmenter = FakeSegmenter()
        self.clock = clock
        self.text = ""
        self.cost = 0.0
        self.calls = 0

    def _recognize(self, audio):
        self.calls += 1
        self.clock.now += self.cost
        return self.text, "zh"


class Clock:
    now = 100.0

    def __call__(self):
        return self.now


def audio(seconds):
    return np.zeros(int(sidecar.SAMPLE_RATE * seconds), dtype=np.float32)


class DictationPreviewTest(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.transcriber = FakeTranscriber(self.clock)
        self.preview = sidecar.DictationPreview(self.transcriber, clock=self.clock)

    def test_silence_is_never_decoded(self):
        self.assertIsNone(self.preview.update([]))
        self.assertEqual(self.transcriber.calls, 0)

    def test_open_speech_is_rewritten_and_then_replaced_by_the_finished_segment(self):
        self.transcriber.segmenter.audio, self.transcriber.text = audio(1), "我們明天要"
        self.assertEqual(self.preview.update([]), "我們明天要")
        self.clock.now += 1
        self.transcriber.segmenter.audio, self.transcriber.text = audio(2), "我們明天要開會"
        self.assertEqual(self.preview.update([]), "我們明天要開會")
        self.transcriber.segmenter.audio = None
        self.assertEqual(self.preview.update(["我們明天要開會。"]), "我們明天要開會。")

    def test_a_slow_engine_is_given_as_long_as_its_last_decode_took(self):
        self.transcriber.cost, self.transcriber.text = 2.0, "one"
        self.transcriber.segmenter.audio = audio(1)
        self.preview.update([])
        self.transcriber.segmenter.audio = audio(2)
        self.clock.now += 1.9
        self.preview.update([])
        self.assertEqual(self.transcriber.calls, 1)
        self.clock.now += 0.2
        self.preview.update([])
        self.assertEqual(self.transcriber.calls, 2)

    def test_a_failing_decode_turns_the_preview_off_without_raising(self):
        self.transcriber.segmenter.audio = audio(1)
        self.transcriber._recognize = mock.Mock(side_effect=RuntimeError("boom"))
        self.assertIsNone(self.preview.update([]))
        self.assertFalse(self.preview.enabled)

    def test_an_engine_without_a_local_segmenter_has_no_preview(self):
        self.assertFalse(sidecar.DictationPreview(object()).enabled)

    def test_breeze_has_no_preview_because_it_would_delay_the_result(self):
        self.transcriber.recognizer = sidecar.BreezeGgufSession(None)
        self.assertFalse(sidecar.DictationPreview(self.transcriber).enabled)

    def test_words_are_spaced_for_english_but_not_for_chinese(self):
        self.assertEqual(sidecar.join_preview_text(["send me", "the report"]), "send me the report")
        self.assertEqual(sidecar.join_preview_text(["我們", "明天"]), "我們明天")

    def test_the_fallback_segmenter_reads_the_open_speech_without_consuming_it(self):
        segmenter = sidecar.VadSegmenter.__new__(sidecar.VadSegmenter)
        segmenter._history, segmenter._history_start, segmenter._history_size = [audio(2)], 0, audio(2).size
        segmenter._last_end, segmenter.pre_roll_samples = 0, 3200
        segmenter.vad = mock.Mock(current_segment=mock.Mock(start=sidecar.SAMPLE_RATE))
        segmenter.vad.is_speech_detected.return_value = True
        self.assertEqual(segmenter.open_audio().size, sidecar.SAMPLE_RATE + 3200)
        segmenter.vad.pop.assert_not_called()
        segmenter.vad.is_speech_detected.return_value = False
        self.assertIsNone(segmenter.open_audio())


if __name__ == "__main__":
    unittest.main()
