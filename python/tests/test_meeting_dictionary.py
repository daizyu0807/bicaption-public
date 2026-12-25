import os
import types
import unittest
from unittest.mock import patch

from python.tests.test_sidecar import sidecar_module as sidecar


class FakeOpenCC:
    """The suite may stub OpenCC out, so the conversion is pinned to a tiny table."""

    def __init__(self, config):
        pass

    def convert(self, text):
        return text.translate(str.maketrans("这笔签", "這筆簽"))


def make_app(dictionary_text, source_lang="zh-TW", target_lang="zh-TW"):
    app = sidecar.SidecarApp()
    app.opencc_s2t = FakeOpenCC("s2t")
    app.config = types.SimpleNamespace(
        meeting_dictionary_text=dictionary_text,
        meeting_speaker_labels_enabled=True,
        meeting_microphone_label="我方",
        meeting_system_label="遠端",
        meeting_local_speaker_verification_enabled=False,
        meeting_local_speaker_profile_id="",
        source_lang=source_lang,
        target_lang=target_lang,
        translate_model="disabled",
        session_id="meeting-dict",
    )
    return app


def chunk(text, lang="zh"):
    return sidecar.TranscriptChunk(
        mode="meeting", session_id="meeting-dict", segment_id="s1", source_text=text,
        started_at_ms=0, ended_at_ms=900, confidence=0.9, detected_lang=lang,
    )


class MeetingDictionaryEntryTests(unittest.TestCase):
    def test_entries_drop_one_character_chinese_variants_but_keep_latin_ones(self):
        entries = sidecar.meeting_dictionary_entries("預算 <= 萬, 日算\nAPI <= a\n發布 => 發佈")
        flat = {entry.canonical: entry.error_variants for entry in entries}
        self.assertEqual(flat["預算"], ["日算"])
        self.assertEqual(flat["API"], ["a"])
        self.assertEqual(flat["發佈"], ["發布"])

    def test_a_dictionary_that_only_has_one_character_chinese_variants_is_empty(self):
        self.assertEqual(sidecar.meeting_dictionary_entries("預算 <= 萬"), [])
        self.assertEqual(sidecar.meeting_dictionary_entries(""), [])


class MeetingDictionaryTests(unittest.TestCase):
    def test_a_chunk_is_corrected_after_the_traditional_conversion(self):
        app = make_app("預算 <= 日算\n簽核 <= 籤和")
        corrected = app._correct_meeting_chunk(chunk("这笔日算需要籤和"))
        self.assertEqual(corrected.source_text, "這筆預算需要簽核")

    def test_dictionary_terms_reach_the_trace_only_in_content_mode(self):
        for flag, expected in (("", False), ("1", True)):
            lines = []
            with patch.dict(os.environ, {"BICAPTION_TRACE_CONTENT": flag}), \
                    patch.object(sidecar, "trace_debug", side_effect=lines.append):
                make_app("預算 <= 日算")._correct_meeting_chunk(chunk("日算"))
            joined = "\n".join(lines)
            self.assertIn("meeting dictionary corrections=", joined)
            self.assertEqual("預算" in joined or "日算" in joined, expected)

    def test_no_dictionary_or_no_match_leaves_the_same_chunk_object(self):
        original = chunk("这笔日算")
        self.assertIs(make_app("")._correct_meeting_chunk(original), original)
        self.assertIs(make_app("預算 <= 萬")._correct_meeting_chunk(original), original)  # one-character Chinese variant skipped
        self.assertIs(make_app("簽核 <= 籤和")._correct_meeting_chunk(original), original)

    def test_the_dictionary_is_reparsed_when_the_session_text_changes(self):
        app = make_app("預算 <= 日算")
        self.assertEqual(app._correct_meeting_chunk(chunk("日算")).source_text, "預算")
        app.config.meeting_dictionary_text = "預算 <= 日算\n發布 => 發佈"
        self.assertEqual(app._correct_meeting_chunk(chunk("發布日算")).source_text, "發佈預算")

    def test_the_emitted_caption_carries_the_corrected_text(self):
        app = make_app("預算 <= 日算")
        emitted = []
        with patch.object(sidecar, "emit", side_effect=emitted.append):
            app._emit_chunk_from_source(chunk("這筆日算需要確認"), "system")
        events = [event for event in emitted if event.get("type") == "meeting_caption"]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["text"], "這筆預算需要確認")

    def test_english_text_is_corrected_without_conversion(self):
        app = make_app("API <= a p i, ay pee eye", source_lang="en", target_lang="en")
        self.assertEqual(app._correct_meeting_chunk(chunk("call the a p i today", "en")).source_text, "call the API today")


if __name__ == "__main__":
    unittest.main()
