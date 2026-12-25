"""Traditional-Chinese conversion with the real OpenCC: the sentence list and every engine path through the sidecar."""

from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
import unittest.mock
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import sidecar
import zh_convert

CASES = Path(__file__).resolve().parent / "data" / "zh-convert-cases.tsv"

# What OpenCC's tables cannot get right from Simplified input (vocabulary choices and one-to-many characters).
KNOWN_WRONG = {
    "若干天后才会知道结果", "柜台在一楼大厅", "新产品正式发布", "不准在这里停车", "他昨晚没睡好很困", "公园里有秋千",
}


def read_cases(path):
    lines = path.read_text(encoding="utf-8").splitlines()
    return [tuple(line.split("\t")) for line in lines if line and not line.startswith("#")]


def transcriber_for(kind):
    """A transcriber of the given kind without loading any model. A session class is wrapped the way the app wraps it,
    a string is an Apple speech locale."""
    if isinstance(kind, str):
        transcriber = object.__new__(sidecar.AppleSttTranscriber)
        transcriber.locale = sidecar.AppleSttTranscriber.LOCALE_MAP.get(kind, kind)
    elif kind.__name__.endswith("Transcriber"):
        transcriber = object.__new__(kind)
    else:
        transcriber = object.__new__(sidecar.SenseVoiceTranscriber)
        transcriber.recognizer = object.__new__(kind)
    transcriber.finalized_ids = set()
    return transcriber


def app_running(kind):
    app = sidecar.SidecarApp()
    if kind is not None:
        app.transcriber = transcriber_for(kind)
        app._remember_scripts()
    app.config = types.SimpleNamespace(
        mode="subtitle", session_id="s", source_lang="zh-TW", target_lang="zh-TW", translate_model="disabled",
        meeting_dictionary_text="", meeting_speaker_labels_enabled=False,
    )
    return app


def chunk(text):
    return sidecar.TranscriptChunk(
        mode="meeting", session_id="s", segment_id="1", source_text=text,
        started_at_ms=0, ended_at_ms=900, confidence=0.9, detected_lang="zh",
    )


class SentenceListTest(unittest.TestCase):
    def test_traditional_input_is_never_damaged(self):
        for simplified_source in (False, True):
            damaged = [t for t, _ in read_cases(CASES)
                       if zh_convert.to_taiwan_traditional(t, simplified_source=simplified_source) != t]
            self.assertEqual(damaged, [], f"simplified_source={simplified_source}")

    def test_simplified_input_is_converted_apart_from_the_known_limits(self):
        cases = read_cases(CASES)
        self.assertGreaterEqual(2 * len(cases), 200)
        wrong = {s for t, s in cases if zh_convert.to_taiwan_traditional(s, simplified_source=True) != t}
        self.assertEqual(wrong, KNOWN_WRONG)

    def test_each_clause_is_judged_on_its_own(self):
        self.assertEqual(zh_convert.to_taiwan_traditional("不要干擾他，这个问题很干脆"), "不要干擾他，這個問題很乾脆")

    def test_the_old_conversion_can_be_restored(self):
        legacy = sidecar.OpenCC("s2t")
        with patch.dict(os.environ, {zh_convert.LEGACY_ENV: "s2t"}):
            self.assertEqual(zh_convert.convert_recognized("台灣人吃飯", simplified_source=False, legacy=legacy),
                             legacy.convert("台灣人吃飯"))
        self.assertEqual(zh_convert.convert_recognized("台灣人吃飯", simplified_source=False, legacy=legacy), "台灣人吃飯")


class EnginePathTest(unittest.TestCase):
    def test_only_the_listed_recognisers_count_as_writing_traditional(self):
        for kind in (sidecar.TeaAsrSession, sidecar.BreezeGgufSession, "zh-TW"):
            self.assertTrue(sidecar.recognizer_writes_traditional(transcriber_for(kind)), kind)
        for kind in (sidecar.SherpaSenseVoiceSession, sidecar.GgufSenseVoiceSession, sidecar.Qwen3AsrSession,
                     sidecar.GroqWhisperBatchTranscriber, "zh", "zh-CN", "zh-HK", "en", "ja", "auto"):
            self.assertFalse(sidecar.recognizer_writes_traditional(transcriber_for(kind)), kind)
        self.assertFalse(sidecar.recognizer_writes_traditional(object()))

    def test_groq_and_mainland_apple_output_is_converted_at_least_as_well_as_before(self):
        legacy = sidecar.OpenCC("s2t")
        for kind in (sidecar.GroqWhisperBatchTranscriber, "zh", None):
            app = app_running(kind)
            for text in ("然后", "之后", "最后", "干部", "干什么", "干杯", "模范", "多余", "白云", "好了，然后呢", "然后開会"):
                converted = app._convert_s2t(text)
                self.assertEqual(converted, legacy.convert(text), (kind, text))

    def test_a_clause_mixing_both_scripts_uses_the_phrase_context(self):
        for simplified_source in (False, True):
            self.assertEqual(zh_convert.to_taiwan_traditional("頭发", simplified_source=simplified_source), "頭髮")

    def test_the_script_is_remembered_per_source_and_outlives_the_recogniser(self):
        app = app_running(None)
        app.meeting_mic_transcriber = transcriber_for(sidecar.TeaAsrSession)
        app.meeting_system_transcriber = transcriber_for(sidecar.SherpaSenseVoiceSession)
        app._remember_scripts()
        app.meeting_mic_transcriber = app.meeting_system_transcriber = None
        self.assertEqual(app._convert_s2t("然后", "microphone"), "然后")
        self.assertEqual(app._convert_s2t("然后", "system"), "然後")

    def test_a_translation_arriving_after_the_stop_repeats_the_same_text(self):
        app = app_running(sidecar.SherpaSenseVoiceSession)
        app.meeting_relabels = {}
        meeting = sidecar.MeetingChunk(chunk=chunk("好，然后，最后"), source="", turn_id="t", speaker_id="m", speaker_label="")
        first = self.emitted(app, lambda a: a._emit_meeting_chunk(meeting))
        app.transcriber = None
        app._writes_simplified = {}
        second = self.emitted(app, lambda a: a._emit_meeting_chunk(meeting, translated_text="x"))
        self.assertEqual((first[0]["text"], second[0]["text"]), ("好，然後，最後", "好，然後，最後"))

    def test_a_translated_subtitle_keeps_the_converted_source_text(self):
        app = app_running(sidecar.SherpaSenseVoiceSession)
        app.config.translate_model, app.config.stt_model = "apple-translation", "sensevoice"
        app.translator = types.SimpleNamespace(translate_many=lambda texts, source, target: ["x" for _ in texts])
        events = self.emitted(app, lambda a: a._emit_final_chunk(chunk("周末见")))
        queued = app.translation_queue.get_nowait()
        self.assertEqual(queued[0].source_text, "周末见")  # the translator still gets what the recogniser wrote
        app.transcriber = None
        app.translation_queue = unittest.mock.MagicMock()
        app.translation_queue.get.side_effect = [queued, sidecar.queue.Empty(), SystemExit()]
        resent = []
        with patch.object(sidecar, "emit", resent.append), self.assertRaises(SystemExit):
            app._translation_loop()
        captions = [event["sourceText"] for event in events + resent if event.get("type") == "final_caption"]
        self.assertEqual(captions, ["週末見", "週末見"])

    def test_the_spelling_a_dictionary_entry_writes_is_not_converted_again(self):
        for canonical in ("臺北醫院", "爲民裏", "羣牀"):
            app = app_running(sidecar.TeaAsrSession)
            app.meeting_relabels = {}
            app.meeting_speaker_log = []
            app.config.meeting_dictionary_text = f"{canonical} <= 抬北醫院"
            corrected = app._correct_meeting_chunk(chunk("抬北醫院"))
            meeting = sidecar.MeetingChunk(chunk=corrected, source="", turn_id="t", speaker_id="m", speaker_label="")
            events = self.emitted(app, lambda a: a._emit_meeting_chunk(meeting))
            self.assertEqual(events[0]["text"], canonical)

    def emitted(self, app, action):
        events = []
        with patch.object(sidecar, "emit", events.append):
            action(app)
        return events

    def test_subtitles_and_meetings_keep_correct_traditional_text(self):
        text = "台灣的干擾很多，吃飯"
        for session_type in (sidecar.SherpaSenseVoiceSession, sidecar.TeaAsrSession, sidecar.BreezeGgufSession):
            app = app_running(session_type)
            captions = self.emitted(app, lambda a: a._emit_final_chunk(chunk(text)))
            self.assertEqual(captions[0]["sourceText"], text, session_type)
            meeting = sidecar.MeetingChunk(chunk=chunk(text), source="microphone", turn_id="t", speaker_id="m",
                                           speaker_label="", speaker_kind="local", speaker_profile_id="",
                                           speaker_match_confidence=0.0)
            app.meeting_relabels = {}
            events = self.emitted(app, lambda a: a._emit_meeting_chunk(meeting, translated_text=text))
            self.assertEqual((events[0]["text"], events[0]["translatedText"]), (text, text), session_type)

    def test_simplified_recogniser_output_is_converted(self):
        app = app_running(sidecar.SherpaSenseVoiceSession)
        captions = self.emitted(app, lambda a: a._emit_final_chunk(chunk("周末一起吃饭")))
        self.assertEqual(captions[0]["sourceText"], "週末一起吃飯")

    def test_dictation_final_text_uses_the_same_conversion(self):
        app = app_running(sidecar.SherpaSenseVoiceSession)
        event = sidecar.build_dictation_final_event(
            "s", ["台湾的干扰"], 0, 10, convert_s2t=True, opencc_s2t=types.SimpleNamespace(convert=app._convert_s2t))
        self.assertEqual(event["finalText"], "台灣的干擾")

    def test_dictionary_entries_match_either_written_form(self):
        entries = sidecar.parse_dictation_dictionary("舞台劇 <= 午台劇\n群組 <= 裙羣")
        self.assertEqual(sidecar.apply_dictation_dictionary("看午臺劇", entries)[0], "看舞台劇")
        self.assertEqual(sidecar.apply_dictation_dictionary("加入裙群", entries)[0], "加入群組")

    def matches(self, written, heard):
        entries = sidecar.parse_dictation_dictionary(f"正確詞 <= 測{written}詞")
        return sidecar.apply_dictation_dictionary(f"測{heard}詞", entries)[0] == "正確詞"

    def test_every_spelling_the_two_conversions_disagree_on_matches_both_ways(self):
        legacy = sidecar.OpenCC("s2t")
        pairs = set()
        for name in ("STCharacters.txt", "TWVariants.txt"):
            for key, values in zh_convert._table(name).items():
                for character in (key, *values):
                    pairs |= zh_convert.spelling_differences(character, legacy)
        for key, values in zh_convert._table("STPhrases.txt").items():
            for text in (key, values[0], legacy.convert(key), zh_convert.convert_fully(key)):
                pairs |= zh_convert.spelling_differences(text, legacy)
        self.assertGreater(len(pairs), 100)
        pairs -= {("幹", "乾"), ("乾", "幹")}  # left out on purpose, see zh_convert._PHRASE_VARIANTS
        missing = sorted((old, new) for old, new in pairs if not (self.matches(old, new) and self.matches(new, old)))
        self.assertEqual(missing, [])

    def test_variant_spellings_do_not_reach_unrelated_words(self):
        for old, new in (("污", "汙"), ("癡", "痴"), ("竈", "灶"), ("洩", "泄")):
            self.assertTrue(self.matches(old, new) and self.matches(new, old), old + new)
        # 干 can have been written 幹 or 乾, which are different words from each other.
        self.assertFalse(self.matches("乾", "幹"))
        self.assertFalse(self.matches("幹", "乾"))
        self.assertFalse(self.matches("檯", "颱"))
        self.assertFalse(self.matches("污", "水"))
        entries = sidecar.parse_dictation_dictionary("污染物 <= 烏染物")
        self.assertEqual(sidecar.apply_dictation_dictionary("汙水與烏雲", entries), ("汙水與烏雲", []))

    def test_starting_a_session_records_the_script_of_each_source(self):
        class Capture:
            def __init__(self, *args, **kwargs):
                pass

            def start(self):
                pass

            def stop(self):
                pass

        def started(payload, kinds):
            app = sidecar.SidecarApp()
            waiting = list(kinds)
            with patch.object(sidecar, "AudioCapture", Capture), \
                    patch.object(sidecar, "get_streaming_transcriber", lambda *args, **kwargs: transcriber_for(waiting.pop(0))), \
                    patch.object(app, "_sync_translator"), patch.object(app, "_stream_loop"), \
                    patch.object(sidecar, "emit"), patch.object(sidecar, "trace_debug"):
                app.start_session(payload)
                app.thread.join()
            return app

        app = started({"mode": "subtitle"}, [sidecar.BreezeGgufSession])
        self.assertEqual(app._writes_simplified, {"": False})
        app = started({"mode": "meeting", "meetingSourceMode": "dual", "meetingSaveTranscript": False},
                      [sidecar.TeaAsrSession, sidecar.SherpaSenseVoiceSession])
        self.assertEqual(app._writes_simplified, {"microphone": False, "system": True})

    def test_meeting_dictionary_corrects_converted_text(self):
        app = app_running(sidecar.SherpaSenseVoiceSession)
        app.config.meeting_dictionary_text = "台積電 <= 台機電"
        self.assertEqual(app._correct_meeting_chunk(chunk("台机电的消息")).source_text, "台積電的消息")

    def test_a_dictionary_larger_than_the_re_cache_is_compiled_only_once(self):
        lines = "\n".join(f"詞條{i} <= 台詞{i}號" for i in range(700))  # `re` itself keeps 512
        entries = sidecar.parse_dictation_dictionary(lines)
        sidecar.dictation_term_pattern.cache_clear()
        first = sidecar.apply_dictation_dictionary("臺詞3號", entries)[0]
        compiled = sidecar.dictation_term_pattern.cache_info().misses
        self.assertEqual(sidecar.apply_dictation_dictionary("臺詞3號", entries)[0], first)
        self.assertEqual((first, compiled), ("詞條3", 700))
        self.assertEqual(sidecar.dictation_term_pattern.cache_info().misses, compiled)

    def test_retranscribe_converts_the_same_way(self):
        class Transcriber:
            def __init__(self, **kwargs):
                pass

            def feed_audio(self, audio, base_time_ms):
                return []

            def flush(self, base_time_ms):
                return [chunk("台灣的干擾，开会")]

        model = types.SimpleNamespace(new_session=lambda vocabulary: None)
        for mode, target, expected in (("", "zh-TW", "台灣的干擾，開會"), ("s2t", "zh-TW", "台灣的干擾，开会"),
                                       ("", "en", "台灣的干擾，开会")):
            with tempfile.TemporaryDirectory() as directory, \
                    patch.dict(os.environ, {zh_convert.LEGACY_ENV: mode}), \
                    patch.object(sidecar, "load_audio_16k", lambda path: np.zeros(sidecar.SAMPLE_RATE, dtype=np.float32)), \
                    patch.object(sidecar, "ProbVadSegmenter", lambda *args, **kwargs: None), \
                    patch.object(sidecar, "SenseVoiceTranscriber", Transcriber), \
                    patch.object(sidecar, "get_breeze_gguf_model", lambda: model), \
                    redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                out = os.path.join(directory, "out.jsonl")
                self.assertEqual(sidecar.run_retranscribe("meeting.wav", out, source_lang="auto", target_lang=target, engine="breeze-gguf"), 0)
                with open(out, encoding="utf-8") as handle:
                    self.assertEqual(json.loads(handle.readline())["text"], expected, mode)

    def test_the_retranscribe_command_line_passes_the_languages(self):
        seen = []
        argv = ["sidecar.py", "--source-lang", "zh-TW", "--target-lang", "en", "--retranscribe", "--audio-path", "a", "--out", "b"]
        with patch.object(sys, "argv", argv), patch.object(sidecar, "run_retranscribe", lambda *args: seen.append(args) or 0):
            self.assertEqual(sidecar.cli(), 0)
        self.assertEqual(seen[0][-3:], ("zh-TW", "en", "tea-asr"))

    def test_tea_text_is_converted_once_on_the_dictation_and_meeting_paths(self):
        unchanged = "吃飯、審核、剛才、不准、干擾、台北"
        heard = {unchanged: unchanged, f"{unchanged}，今天开会讨论": f"{unchanged}，今天開會討論"}
        languages = [(source, target) for source in ("auto", "zh-TW", "zh-Hant", "zh", "en", "ja")
                     for target in ("zh-TW", "zh-Hant", "zh-CN", "en", "ja")]
        fake = types.ModuleType("transcribe_cpp")
        fake.OutputTruncated = type("OutputTruncated", (Exception,), {})
        real_convert = sidecar.convert_recognized
        for raw, expected in heard.items():
            for source_lang, target_lang in languages:
                converted = []

                def counting(text, **kwargs):
                    converted.append(text)
                    return real_convert(text, **kwargs)

                session = object.__new__(sidecar.TeaAsrSession)
                session._traditional = sidecar.OpenCC("s2t")
                with patch.dict(sys.modules, {"transcribe_cpp": fake}), \
                        patch.object(sidecar, "convert_recognized", counting), \
                        patch.object(sidecar.Qwen3AsrSession, "recognize", lambda self, audio: (raw, "")):
                    text = session.recognize(None)[0]
                    app = app_running(sidecar.TeaAsrSession)
                    app.config.source_lang, app.config.target_lang = source_lang, target_lang
                    app.meeting_relabels = {}
                    caption = self.emitted(app, lambda a: a._emit_final_chunk(chunk(text)))[0]["sourceText"]
                    meeting = sidecar.MeetingChunk(
                        chunk=chunk(text), source="", turn_id="t", speaker_id="m", speaker_label="")
                    line = self.emitted(app, lambda a: a._emit_meeting_chunk(meeting))[0]["text"]
                    final = sidecar.build_dictation_final_event(
                        "s", [text], 0, 10, convert_s2t=sidecar.wants_traditional(source_lang, target_lang),
                        opencc_s2t=types.SimpleNamespace(convert=app._convert_s2t))["finalText"]
                case = (raw, source_lang, target_lang)
                self.assertEqual((caption, line, final), (expected, expected, expected), case)
                self.assertEqual(converted, [raw], case)

    def test_tea_session_keeps_traditional_text(self):
        session = object.__new__(sidecar.TeaAsrSession)
        session._traditional = sidecar.OpenCC("s2t")
        fake = types.ModuleType("transcribe_cpp")
        fake.OutputTruncated = type("OutputTruncated", (Exception,), {})
        with patch.dict(sys.modules, {"transcribe_cpp": fake}), patch.object(
                sidecar.Qwen3AsrSession, "recognize", lambda self, audio: ("台灣的干擾，开会", "")):
            self.assertEqual(session.recognize(None), ("台灣的干擾，開會", "zh"))


if __name__ == "__main__":
    unittest.main()
