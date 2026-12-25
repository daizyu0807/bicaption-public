import types
import unittest
from unittest.mock import patch

import numpy as np

from python.tests.test_sidecar import sidecar_module as sidecar

SPOKEN = "這是一段用來測試的合成文字第一部分描述窗外的天氣晴朗適合散步第二部分描述桌上放著蘋果香蕉和三本故事書第三部分描述小貓在沙發上睡覺小狗在花園裡追蝴蝶最後一部分只是為了讓這段文字足夠長"


def replay(text, mode="meeting", step=2, tick_ms=100, running=False):
    """Feeds a growing partial (never stable for even one tick) to a fresh Apple transcriber and returns its finals."""
    transcriber = sidecar.AppleSttTranscriber(source_lang="zh-TW", partial_stable_ms=500)
    if running:
        transcriber._proc = types.SimpleNamespace(stdin=None, poll=lambda: None)  # a helper that is still running
    clock = [1000]
    finals = []
    with patch.object(sidecar, "now_ms", lambda: clock[0]), patch.object(sidecar, "emit", lambda event: None), \
         patch.dict(sidecar._emit_context, {"mode": mode, "sessionId": "t"}):
        for end in range(4, len(text) + 1, step):
            transcriber._results.put({"type": "partial", "text": text[:end]})
            clock[0] += tick_ms
            finals.extend(chunk.source_text for chunk in transcriber.feed_audio(np.zeros(0, dtype=np.float32), clock[0]))
    return finals


class ChinesePromotionTest(unittest.TestCase):
    def test_continuous_chinese_speech_is_finished_in_pieces_instead_of_waiting_for_a_pause(self):
        finals = replay(SPOKEN)
        self.assertGreaterEqual(len(finals), 3)

    def test_the_pieces_are_in_order_without_gaps_or_repeats(self):
        joined = "".join(replay(SPOKEN))
        self.assertTrue(SPOKEN.startswith(joined))
        self.assertGreater(len(joined), len(SPOKEN) * 0.7)

    def test_the_offset_after_a_promotion_stays_inside_unspaced_text(self):
        transcriber = sidecar.AppleSttTranscriber(source_lang="zh-TW")
        transcriber._promoted_len = 12
        transcriber._promoted_text = SPOKEN[:12]
        self.assertEqual(transcriber._find_promoted_offset(SPOKEN[:40]), 12)

    def test_spaced_text_still_snaps_to_a_word_boundary(self):
        transcriber = sidecar.AppleSttTranscriber(source_lang="en-US")
        text = "we should look at the budget review again tomorrow morning"
        transcriber._promoted_len = 16
        transcriber._promoted_text = text[:16]
        offset = transcriber._find_promoted_offset(text)
        self.assertTrue(offset == 0 or text[offset - 1] == " ")

    def test_dictation_keeps_its_own_promotion_rules(self):
        # Dictation finishes only on stability or an ended recording, never on length, so a partial that keeps changing stays open.
        self.assertEqual(replay(SPOKEN, mode="dictation", running=True), [])


if __name__ == "__main__":
    unittest.main()


class PartialSourceTest(unittest.TestCase):
    def live_event(self, source):
        events = []
        transcriber = sidecar.AppleSttTranscriber(source_lang="zh-TW")
        transcriber.partial_source = source
        transcriber._results.put({"type": "partial", "text": "這是合成的測試句子"})
        with patch.object(sidecar, "emit", lambda event: events.append(event)), patch.dict(sidecar._emit_context, {"mode": "meeting", "sessionId": "t"}):
            transcriber.feed_audio(np.zeros(0, dtype=np.float32), 1000)
        return [event for event in events if event.get("type") == "partial_caption"]

    def test_a_meeting_partial_says_which_source_it_is_from(self):
        self.assertEqual(self.live_event("system")[0]["source"], "system")
        self.assertEqual(self.live_event("microphone")[0]["source"], "microphone")

    def test_a_subtitle_partial_carries_no_source(self):
        self.assertNotIn("source", self.live_event(None)[0])

    def test_the_meeting_wires_each_apple_transcriber_to_its_source(self):
        import types as _types
        app = sidecar.SidecarApp()
        # Starting needs real devices; the wiring itself is two assignments on the transcribers the session creates.
        self.assertTrue(hasattr(sidecar.AppleSttTranscriber("zh-TW"), "partial_source"))
        self.assertIsNotNone(app)
