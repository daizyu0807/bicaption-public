import json
from pathlib import Path
import subprocess
import sys
import unittest
import types
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

stubbed_modules = {
    "sounddevice": {},
    "sherpa_onnx": {},
    "opencc": {
        "OpenCC": type(
            "OpenCC",
            (),
            {
                "__init__": lambda self, *args, **kwargs: None,
                "convert": lambda self, text: text,
            },
        ),
    },
}

try:
    import numpy  # noqa: F401
except Exception:
    stubbed_modules["numpy"] = {}

for module_name, attrs in stubbed_modules.items():
    if module_name not in sys.modules:
        module = types.ModuleType(module_name)
        for attr_name, attr_value in attrs.items():
            setattr(module, attr_name, attr_value)
        sys.modules[module_name] = module

import numpy as np
import sidecar as sidecar_module
if not hasattr(sys.modules["opencc"], "__file__"):
    # The stubbed OpenCC has no dictionaries: these suites pin conversion with the converter they inject.
    # test_zh_convert.py runs the real conversion.
    sidecar_module.convert_recognized = lambda text, *, simplified_source, legacy: legacy.convert(text)
    sidecar_module.variant_partners = dict
HAS_REAL_NUMPY = hasattr(np, "array")

from sidecar import (
    AppleSttTranscriber,
    SidecarApp,
    StreamingLinearResampler,
    assess_speaker_audio,
    apply_dictation_dictionary,
    has_dictation_context,
    apply_dictation_rules_rewrite,
    build_speaker_fingerprint,
    build_local_llm_rewrite_prompt,
    compare_speaker_fingerprints,
    get_sidecar_invocation_command,
    get_local_llm_python_bin,
    LocalLlmRewriteProvider,
    MeetingSpeakerMatchStats,
    build_dictation_final_event,
    build_dictation_state_event,
    DictationFragment,
    TranscriptChunk,
    build_meeting_audio_path,
    build_meeting_audio_temp_path,
    append_dictation_fragment,
    count_transcript_units,
    looks_like_garbage_text,
    make_segment_id,
    make_meeting_segment_id,
    normalize_groq_transcription_lang,
    is_groq_transcription_quota_error,
    normalize_text,
    resolve_cloud_llm_model,
    parse_dictation_dictionary,
    parse_speaker_fingerprint,
    contains_cjk,
    prefers_traditional_chinese,
    serialize_speaker_fingerprint,
    should_use_local_llm_rewrite,
    get_local_llm_max_tokens,
    get_meeting_recording_sources,
    should_accept_rewrite,
    should_attempt_dictation_batch_fallback,
    summarize_meeting_match_stats,
    DictationRewriteResult,
    build_groq_transcription_prompt,
    build_meeting_mix_chunk,
    get_streaming_transcriber,
    mix_meeting_audio_sources,
)


class TranslationProviderTest(unittest.TestCase):
    def test_breeze_meeting_translation_detects_each_fragment_in_a_mixed_batch(self):
        app = object.__new__(SidecarApp)
        app.translator = unittest.mock.Mock()
        app.translator.translate_many.return_value = ["Hello", "Hello"]
        config = types.SimpleNamespace(source_lang="auto", target_lang="en", stt_model="tea-asr", mode="meeting", session_id="mixed")
        chunks = [sidecar_module.MeetingChunk(source="microphone", speaker_id="mic", speaker_label="我方", turn_id="turn", chunk=TranscriptChunk(
            mode="meeting", session_id="mixed", segment_id=str(i), source_text=text,
            started_at_ms=i*100, ended_at_ms=i*100+50, confidence=1, detected_lang=lang))
            for i, (text, lang) in enumerate([("你好", "zh"), ("Hello", "en")])]
        app.translation_queue = unittest.mock.Mock()
        app.translation_queue.get.side_effect = [(chunks[0], config), (chunks[1], config), sidecar_module.queue.Empty(), SystemExit()]
        app._emit_meeting_chunk = unittest.mock.Mock()
        with self.assertRaises(SystemExit):
            app._translation_loop()
        app.translator.translate_many.assert_called_once_with(["你好", "Hello"], "auto", "en")
        self.assertEqual(app._emit_meeting_chunk.call_count, 2)

    def test_normalizes_whitespace(self) -> None:
        self.assertEqual(normalize_text("  hello   world "), "hello world")

    def test_count_transcript_units_uses_word_count_for_spaced_text(self) -> None:
        self.assertEqual(count_transcript_units("hello wonderful world"), 3)

    def test_count_transcript_units_uses_cjk_chars_for_unspaced_text(self) -> None:
        self.assertGreaterEqual(count_transcript_units("今天我們先確認語音輸入完成速度是否穩定"), 14)

    def test_prefers_traditional_chinese_uses_source_or_target_lang(self) -> None:
        self.assertTrue(prefers_traditional_chinese("zh-TW", "en", "zh"))
        self.assertTrue(prefers_traditional_chinese("en", "zh-TW", "zh"))
        self.assertFalse(prefers_traditional_chinese("en", "en", "zh"))

    def test_contains_cjk_detects_chinese_text(self) -> None:
        self.assertTrue(contains_cjk("今天開會測試"))
        self.assertFalse(contains_cjk("meeting test"))

    def test_apple_stt_residual_delta_prefers_unpromoted_suffix(self) -> None:
        transcriber = AppleSttTranscriber(source_lang="zh-TW")
        transcriber._promoted_len = len("然後是斷句的部分其實第一句可以斷")
        transcriber._promoted_text = "然後是斷句的部分其實第一句可以斷"
        delta = transcriber._build_residual_delta("然後是斷句的部分其實第一句可以斷然後第二句開始他就不會斷句")
        self.assertEqual(delta, "然後第二句開始他就不會斷句")

    def test_apple_promotions_preserve_negations_numbers_and_repeated_speech(self) -> None:
        transcriber = AppleSttTranscriber()
        chunks = []
        for text in ["we should approve the change today", "we should not approve the change today",
                     "we should pay 100 today", "we should pay 200 today", "we should pay 200 today"]:
            transcriber._append_result_chunk(chunks, text, 1000)
        self.assertEqual(len(chunks), 5)
        self.assertIn("not", chunks[1].source_text)

















    def test_meeting_label_uses_configured_source_labels(self) -> None:
        app = SidecarApp()
        app.config = types.SimpleNamespace(
            meeting_microphone_label="主持人",
            meeting_system_label="來賓",
        )

        self.assertEqual(app._build_meeting_label("microphone"), ("microphone", "主持人"))
        self.assertEqual(app._build_meeting_label("system"), ("system", "來賓"))


    def test_meeting_loop_polls_apple_transcriber_during_silence(self) -> None:
        app = SidecarApp()
        transcriber = AppleSttTranscriber(source_lang="zh-TW")
        calls: list[int] = []
        silent_chunk = types.SimpleNamespace(size=0)

        def fake_feed_audio(samples, base_time_ms):
            calls.append(samples.size)
            return []

        transcriber.feed_audio = fake_feed_audio  # type: ignore[assignment]
        app._feed_meeting_transcriber("microphone", silent_chunk, transcriber, 1000)
        self.assertEqual(calls, [0])

    def test_meeting_microphone_duplicate_of_recent_system_chunk_is_skipped(self) -> None:
        app = SidecarApp()
        app.config = types.SimpleNamespace(
            meeting_speaker_labels_enabled=True,
            meetingMicrophoneLabel="我方",
            meetingSystemLabel="遠端",
            meeting_local_speaker_verification_enabled=False,
            meeting_local_speaker_profile_id="",
            source_lang="en",
            target_lang="en",
            translate_model="disabled",
            session_id="meeting-dup",
        )
        emitted: list[dict[str, object]] = []
        silent_audio = types.SimpleNamespace(size=0)

        with patch.object(sidecar_module, "emit", side_effect=emitted.append):
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-dup",
                segment_id="system-1",
                source_text="What you know I don't know and I feel like your manager is almost like your representative.",
                started_at_ms=1000,
                ended_at_ms=3000,
                confidence=0.9,
                detected_lang="en",
            ), "system")
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-dup",
                segment_id="mic-1",
                source_text="What you know I don't know and I feel like your manager is almost like your representative.",
                started_at_ms=3200,
                ended_at_ms=5200,
                confidence=0.9,
                detected_lang="en",
            ), "microphone", silent_audio)

        meeting_events = [event for event in emitted if event.get("type") == "meeting_caption"]
        self.assertEqual(len(meeting_events), 1)
        self.assertEqual(meeting_events[0].get("source"), "system")

    def test_meeting_microphone_unique_chunk_is_not_skipped(self) -> None:
        app = SidecarApp()
        app.config = types.SimpleNamespace(
            meeting_speaker_labels_enabled=True,
            meetingMicrophoneLabel="我方",
            meetingSystemLabel="遠端",
            meeting_local_speaker_verification_enabled=False,
            meeting_local_speaker_profile_id="",
            source_lang="en",
            target_lang="en",
            translate_model="disabled",
            session_id="meeting-unique",
        )
        emitted: list[dict[str, object]] = []
        silent_audio = types.SimpleNamespace(size=0)

        with patch.object(sidecar_module, "emit", side_effect=emitted.append):
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-unique",
                segment_id="system-1",
                source_text="What you know I don't know and I feel like your manager is almost like your representative.",
                started_at_ms=1000,
                ended_at_ms=3000,
                confidence=0.9,
                detected_lang="en",
            ), "system")
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-unique",
                segment_id="mic-1",
                source_text="I think we should probably rewrite the onboarding checklist before next week.",
                started_at_ms=3200,
                ended_at_ms=5200,
                confidence=0.9,
                detected_lang="en",
            ), "microphone", silent_audio)

        meeting_events = [event for event in emitted if event.get("type") == "meeting_caption"]
        self.assertEqual(len(meeting_events), 2)
        self.assertEqual([event.get("source") for event in meeting_events], ["system", "microphone"])

    def test_meeting_verified_local_chunk_is_not_suppressed_even_if_text_matches(self) -> None:
        app = SidecarApp()
        app.config = types.SimpleNamespace(
            meeting_speaker_labels_enabled=True,
            meetingMicrophoneLabel="我方",
            meetingSystemLabel="遠端",
            meeting_local_speaker_verification_enabled=True,
            meeting_local_speaker_profile_id="profile-1",
            source_lang="en",
            target_lang="en",
            translate_model="disabled",
            session_id="meeting-verified-local",
        )
        emitted: list[dict[str, object]] = []
        silent_audio = types.SimpleNamespace(size=0)

        with patch.object(sidecar_module, "emit", side_effect=emitted.append):
            with patch.object(app, "_classify_meeting_speaker", return_value=("verified-local", "profile-1", 0.95)):
                app._emit_chunk_from_source(TranscriptChunk(
                    mode="meeting",
                    session_id="meeting-verified-local",
                    segment_id="system-1",
                    source_text="I need to be able to care about the kind of product that my company works for.",
                    started_at_ms=1000,
                    ended_at_ms=3000,
                    confidence=0.9,
                    detected_lang="en",
                ), "system")
                app._emit_chunk_from_source(TranscriptChunk(
                    mode="meeting",
                    session_id="meeting-verified-local",
                    segment_id="mic-1",
                    source_text="I need to be able to care about the kind of product that my company works for.",
                    started_at_ms=3200,
                    ended_at_ms=5200,
                    confidence=0.9,
                    detected_lang="en",
                ), "microphone", silent_audio)

        meeting_events = [event for event in emitted if event.get("type") == "meeting_caption"]
        self.assertEqual(len(meeting_events), 2)
        self.assertEqual(meeting_events[1].get("speakerKind"), "verified-local")

    def test_meeting_microphone_chunk_matching_combined_recent_system_text_is_skipped(self) -> None:
        app = SidecarApp()
        app.config = types.SimpleNamespace(
            meeting_speaker_labels_enabled=True,
            meetingMicrophoneLabel="我方",
            meetingSystemLabel="遠端",
            meeting_local_speaker_verification_enabled=False,
            meeting_local_speaker_profile_id="",
            source_lang="en",
            target_lang="en",
            translate_model="disabled",
            session_id="meeting-combined-dup",
        )
        emitted: list[dict[str, object]] = []
        silent_audio = types.SimpleNamespace(size=0)

        with patch.object(sidecar_module, "emit", side_effect=emitted.append):
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-combined-dup",
                segment_id="system-1",
                source_text="Second job is I actually have an opinion now on the tour that I want to do.",
                started_at_ms=1000,
                ended_at_ms=2600,
                confidence=0.9,
                detected_lang="en",
            ), "system")
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-combined-dup",
                segment_id="system-2",
                source_text="I feel like it's like I just want the actual work to be the right amount of challenging and interesting.",
                started_at_ms=2600,
                ended_at_ms=4200,
                confidence=0.9,
                detected_lang="en",
            ), "system")
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-combined-dup",
                segment_id="mic-1",
                source_text="Second job is I actually have an opinion now on the tour that I want to do. I feel like it's like I just want the actual work to be the right amount of challenging and interesting.",
                started_at_ms=4300,
                ended_at_ms=6500,
                confidence=0.9,
                detected_lang="en",
            ), "microphone", silent_audio)

        meeting_events = [event for event in emitted if event.get("type") == "meeting_caption"]
        self.assertEqual(len(meeting_events), 2)
        self.assertEqual([event.get("source") for event in meeting_events], ["system", "system"])

    def test_meeting_microphone_chunk_matching_long_history_is_skipped(self) -> None:
        app = SidecarApp()
        app.config = types.SimpleNamespace(
            meeting_speaker_labels_enabled=True,
            meetingMicrophoneLabel="我方",
            meetingSystemLabel="遠端",
            meeting_local_speaker_verification_enabled=False,
            meeting_local_speaker_profile_id="",
            source_lang="en",
            target_lang="en",
            translate_model="disabled",
            session_id="meeting-history-dup",
        )
        emitted: list[dict[str, object]] = []
        silent_audio = types.SimpleNamespace(size=0)

        with patch.object(sidecar_module, "emit", side_effect=emitted.append):
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-history-dup",
                segment_id="system-1",
                source_text="Doesn't feel like you're bashing your head against the wall you know what I mean.",
                started_at_ms=1000,
                ended_at_ms=2600,
                confidence=0.9,
                detected_lang="en",
            ), "system")
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-history-dup",
                segment_id="system-2",
                source_text="I have a question do you guys care about the kind of level of autonomy you have at work.",
                started_at_ms=5200,
                ended_at_ms=7000,
                confidence=0.9,
                detected_lang="en",
            ), "system")
            app._emit_chunk_from_source(TranscriptChunk(
                mode="meeting",
                session_id="meeting-history-dup",
                segment_id="mic-1",
                source_text="Doesn't feel like you're bashing your head against the wall you know what I mean. I have a question do you guys care about the kind of level of autonomy you have at work.",
                started_at_ms=18500,
                ended_at_ms=21500,
                confidence=0.9,
                detected_lang="en",
            ), "microphone", silent_audio)

        meeting_events = [event for event in emitted if event.get("type") == "meeting_caption"]
        self.assertEqual(len(meeting_events), 2)
        self.assertEqual([event.get("source") for event in meeting_events], ["system", "system"])

    def test_apple_stt_dictation_promotes_stable_partial_before_stop(self) -> None:
        transcriber = AppleSttTranscriber(source_lang="zh-TW", partial_stable_ms=600)
        transcriber._results.put({"type": "partial", "text": "我們現在先測試一下停頓之後會不會先切開"})
        sidecar_module._emit_context["mode"] = "dictation"
        sidecar_module._emit_context["sessionId"] = "session-apple-dictation"
        silent_samples = types.SimpleNamespace(size=0)

        with patch.object(sidecar_module, "now_ms", side_effect=[1000, 1000, 2000, 2000]):
            first = transcriber.feed_audio(silent_samples, 1000)
            second = transcriber.feed_audio(silent_samples, 1000)

        promoted = first or second
        self.assertEqual(len(promoted), 1)
        self.assertEqual(promoted[0].source_text, "我們現在先測試一下停頓之後會不會先切開")

    def test_update_session_preserves_meeting_sensevoice_segment_counter(self) -> None:
        app = SidecarApp()
        app.active = True
        app.config = types.SimpleNamespace(
            mode="meeting",
            source_lang="zh-TW",
            target_lang="zh-TW",
            translate_model="google",
            meeting_speaker_labels_enabled=True,
            partial_stable_ms=180,
            session_id="session-1",
        )
        class FakeSenseVoiceTranscriber:
            def __init__(self, min_silence_duration: float = 0.3) -> None:
                self.min_silence_duration = min_silence_duration
                self._segment_counter = 0

        mic = FakeSenseVoiceTranscriber(0.18)
        mic._segment_counter = 4
        app.meeting_mic_transcriber = mic
        app.meeting_system_transcriber = None
        with patch.object(sidecar_module, "SenseVoiceTranscriber", FakeSenseVoiceTranscriber):
            app.update_session({"mode": "meeting", "partialStableMs": 120})
        self.assertIsInstance(app.meeting_mic_transcriber, FakeSenseVoiceTranscriber)
        self.assertEqual(app.meeting_mic_transcriber._segment_counter, 4)

    def test_turning_translation_on_mid_meeting_creates_a_translator(self) -> None:
        app = SidecarApp()
        app.active = True
        app.config = types.SimpleNamespace(
            mode="meeting",
            source_lang="en",
            target_lang="zh-TW",
            translate_model="disabled",
            stt_model="sensevoice",
            meeting_speaker_labels_enabled=True,
            partial_stable_ms=180,
            session_id="session-translate",
        )
        app.translator = None
        created: list[object] = []

        def fake_provider(**_kwargs) -> object:
            created.append(object())
            return created[-1]

        with patch.object(sidecar_module, "AppleTranslationProvider", fake_provider):
            app.update_session({"mode": "meeting", "translateModel": "apple-translation"})
            self.assertIs(app.translator, created[0])
            self.assertTrue(app._should_translate(None))
            app.update_session({"mode": "meeting", "translateModel": "apple-translation"})
            self.assertEqual(len(created), 1)
            app.update_session({"mode": "meeting", "translateModel": "disabled"})
            self.assertIsNone(app.translator)
            self.assertFalse(app._should_translate(None))

    def test_segment_id_is_stable(self) -> None:
        self.assertEqual(make_segment_id(1049, 2899), "seg-10-29")

    def test_meeting_segment_id_includes_source_prefix(self) -> None:
        self.assertEqual(make_meeting_segment_id("microphone", "seg-10-29"), "microphone:seg-10-29")
        self.assertEqual(make_meeting_segment_id("system", "seg-10-29"), "system:seg-10-29")

    def test_filters_repeated_garbage_text(self) -> None:
        self.assertTrue(looks_like_garbage_text("M-M-M-M-M-M-M-M-"))

    def test_allows_normal_sentence(self) -> None:
        self.assertFalse(looks_like_garbage_text("People dream high in the quiet of the night"))

    def test_normalize_groq_transcription_lang_maps_traditional_chinese_and_auto(self) -> None:
        self.assertEqual(normalize_groq_transcription_lang("zh-TW"), "zh")
        self.assertEqual(normalize_groq_transcription_lang("en"), "en")
        self.assertEqual(normalize_groq_transcription_lang("auto"), "")

    def test_build_groq_transcription_prompt_includes_glossary_and_context(self) -> None:
        prompt = build_groq_transcription_prompt(
            "Claude, Codex",
            "AI agent 名稱\nCLI 工具名",
            "Claude Code\nCodex\nGemini CLI",
        )
        self.assertIn("Claude Code", prompt)
        self.assertIn("CLI 工具名", prompt)

    def test_is_groq_transcription_quota_error_detects_insufficient_quota(self) -> None:
        detail = json.dumps({
            "error": {
                "message": "You exceeded your current quota, please check your plan and billing details.",
                "type": "insufficient_quota",
            },
        })
        self.assertTrue(is_groq_transcription_quota_error(429, detail))

    def test_is_groq_transcription_quota_error_ignores_generic_rate_limit(self) -> None:
        detail = json.dumps({
            "error": {
                "message": "Rate limit reached for requests per minute.",
                "type": "rate_limit_exceeded",
            },
        })
        self.assertFalse(is_groq_transcription_quota_error(429, detail))

    def test_resolve_cloud_llm_model_defaults_auto_to_stable_model(self) -> None:
        self.assertEqual(resolve_cloud_llm_model("auto", "zh-TW", "polished"), "openai/gpt-oss-120b")
        self.assertEqual(resolve_cloud_llm_model("", "en", "polished"), "openai/gpt-oss-120b")

    def test_gpt_oss_cloud_requests_keep_reasoning_short_and_leave_room_for_the_answer(self) -> None:
        self.assertEqual(sidecar_module.cloud_llm_reasoning_options("openai/gpt-oss-120b", 80), {"reasoning_effort": "low", "max_tokens": 1104})
        self.assertEqual(sidecar_module.cloud_llm_reasoning_options("qwen/qwen3.8-27b", 80), {"max_tokens": 80})

    def test_cjk_spacing_never_puts_a_space_before_or_after_full_width_punctuation(self) -> None:
        self.assertEqual(sidecar_module.apply_cjk_spacing("跑了refactor，然後把PR開到GitHub上面。"), "跑了 refactor，然後把 PR 開到 GitHub 上面。")
        self.assertEqual(sidecar_module.apply_cjk_spacing("他說fail。CI掛了"), "他說 fail。CI 掛了")

    def test_transcribe_probe_reports_a_missing_runtime_instead_of_raising(self) -> None:
        with patch.dict(sys.modules, {"transcribe_cpp": None}):
            result = sidecar_module.run_transcribe_probe()
        self.assertFalse(result["ok"])
        self.assertEqual(result["stage"], "import")

    def test_transcribe_probe_loads_and_closes_a_model_and_returns_the_text(self) -> None:
        import os
        import tempfile
        import wave

        created: list = []
        with tempfile.TemporaryDirectory() as directory:
            wav = os.path.join(directory, "a.wav")
            with wave.open(wav, "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(16000)
                handle.writeframes(b"\x00\x00" * 1600)
            with patch.dict(sys.modules, {"transcribe_cpp": self._closing_fake(created)}):
                result = sidecar_module.run_transcribe_probe("/x/model.gguf", wav)
        self.assertEqual((result["ok"], result["stage"], result["text"]), (True, "recognise", "x"))
        self.assertTrue(created[0].closed)

    def test_whisper_silence_hallucinations_are_dropped_but_real_sentences_are_kept(self) -> None:
        for phrase in ("謝謝收看", "謝謝收看。", "感謝觀看本期節目", "請不吝點贊訂閱轉發", "字幕由 Amara.org 社群提供", "Thank you for watching.", "謝謝大家收看"):
            self.assertTrue(sidecar_module.is_whisper_hallucination(phrase), phrase)
        for phrase in ("謝謝你幫我看這個 bug", "我要訂閱這個方案，請幫我確認", "今天的字幕顯示有問題", "下午的 meeting 改到三點", ""):
            self.assertFalse(sidecar_module.is_whisper_hallucination(phrase), phrase)

    def test_breeze_gguf_session_returns_nothing_for_a_hallucinated_segment(self) -> None:
        class FakeResult:
            text = "謝謝收看"
            language = "zh"

        class FakeSession:
            def run(self, pcm, **kwargs):
                return FakeResult()

        text, _language = sidecar_module.BreezeGgufSession(FakeSession()).recognize(__import__("numpy").zeros(1600, dtype="float32"))
        self.assertEqual(text, "")

    def test_resolve_cloud_llm_model_preserves_manual_choice(self) -> None:
        self.assertEqual(resolve_cloud_llm_model("qwen/qwen3-32b", "zh-TW", "polished"), "qwen/qwen3-32b")

    def test_get_meeting_recording_sources_matches_source_mode(self) -> None:
        self.assertEqual(get_meeting_recording_sources("microphone"), ["microphone"])
        self.assertEqual(get_meeting_recording_sources("system-audio"), ["system"])
        self.assertEqual(get_meeting_recording_sources("dual"), ["mix"])

    def test_build_meeting_audio_path_uses_source_suffix(self) -> None:
        path = build_meeting_audio_path("/tmp", 1_700_000_000_000, "system")
        self.assertTrue(path.endswith("_meeting_system.m4a"))

    def test_build_meeting_audio_temp_path_uses_wav_suffix(self) -> None:
        path = build_meeting_audio_temp_path("/tmp", 1_700_000_000_000, "system")
        self.assertTrue(path.endswith("_meeting_system.wav"))

    def test_streaming_linear_resampler_preserves_expected_duration_for_44k1_input(self) -> None:
        if not HAS_REAL_NUMPY:
            self.skipTest("numpy unavailable in stubbed test environment")
        input_rate = 44_100
        target_rate = 16_000
        duration_seconds = 0.2
        total_samples = int(input_rate * duration_seconds)
        time_axis = np.arange(total_samples, dtype=np.float32) / np.float32(input_rate)
        source = np.sin(2 * np.pi * 440 * time_axis).astype(np.float32)

        resampler = StreamingLinearResampler(input_rate, target_rate)
        outputs = [
            resampler.process(source[:2_205]),
            resampler.process(source[2_205:4_410]),
            resampler.process(source[4_410:6_615]),
            resampler.process(source[6_615:]),
        ]
        combined = np.concatenate([chunk for chunk in outputs if chunk.size > 0]).astype(np.float32, copy=False)

        self.assertEqual(combined.size, int(target_rate * duration_seconds))
        self.assertGreater(float(np.max(np.abs(combined))), 0.1)

    def test_mix_meeting_audio_sources_combines_dual_inputs(self) -> None:
        if not HAS_REAL_NUMPY:
            self.skipTest("numpy unavailable in stubbed test environment")
        microphone = np.array([0.4, 0.2, -0.2], dtype=np.float32)
        system = np.array([0.2, -0.2], dtype=np.float32)
        mixed = mix_meeting_audio_sources(microphone, system)
        self.assertTrue(np.allclose(mixed, np.array([0.3, 0.0, -0.1], dtype=np.float32)))

    def test_build_meeting_mix_chunk_preserves_single_source_level(self) -> None:
        if not HAS_REAL_NUMPY:
            self.skipTest("numpy unavailable in stubbed test environment")
        mixed, pending_mic, pending_system = build_meeting_mix_chunk(
            np.zeros(0, dtype=np.float32),
            np.zeros(0, dtype=np.float32),
            np.array([0.6, -0.4, 0.2], dtype=np.float32),
            np.zeros(0, dtype=np.float32),
            max_skew_samples=1,
        )
        self.assertTrue(np.allclose(mixed, np.array([0.6, -0.4], dtype=np.float32)))
        self.assertTrue(np.allclose(pending_mic, np.array([0.2], dtype=np.float32)))
        self.assertEqual(pending_system.size, 0)

    def test_build_meeting_mix_chunk_aligns_overlap_and_keeps_remainder(self) -> None:
        if not HAS_REAL_NUMPY:
            self.skipTest("numpy unavailable in stubbed test environment")
        mixed, pending_mic, pending_system = build_meeting_mix_chunk(
            np.zeros(0, dtype=np.float32),
            np.zeros(0, dtype=np.float32),
            np.array([0.4, 0.2, -0.2], dtype=np.float32),
            np.array([0.2, -0.2], dtype=np.float32),
            max_skew_samples=4,
        )
        self.assertTrue(np.allclose(mixed, np.array([0.3, 0.0], dtype=np.float32)))
        self.assertTrue(np.allclose(pending_mic, np.array([-0.2], dtype=np.float32)))
        self.assertEqual(pending_system.size, 0)

    def test_dictation_batch_fallback_uses_buffer_length_for_mlx_whisper(self) -> None:
        self.assertTrue(should_attempt_dictation_batch_fallback("groq-whisper", [], 0.01, 16000))
        self.assertFalse(should_attempt_dictation_batch_fallback("groq-whisper", [], 0.5, 1000))

    def test_dictation_batch_fallback_uses_input_level_for_streaming_models(self) -> None:
        self.assertTrue(should_attempt_dictation_batch_fallback("sensevoice", [], 0.08, 1000))
        self.assertTrue(should_attempt_dictation_batch_fallback("sensevoice", [], 0.05, 16000))
        self.assertFalse(should_attempt_dictation_batch_fallback("sensevoice", ["hello"], 0.5, 16000))

    def test_sidecar_invocation_uses_script_path_under_python(self) -> None:
        with patch.object(sys, "executable", "/opt/homebrew/bin/python3"):
            command = get_sidecar_invocation_command()
        self.assertEqual(command[0], "/opt/homebrew/bin/python3")
        self.assertTrue(command[1].endswith("sidecar.py"))

    def test_sidecar_invocation_uses_single_binary_when_frozen(self) -> None:
        with patch.object(sys, "executable", "/Applications/BiCaption.app/Contents/Resources/sidecar/sidecar"):
            command = get_sidecar_invocation_command()
        self.assertEqual(command, ["/Applications/BiCaption.app/Contents/Resources/sidecar/sidecar"])

    def test_dictation_state_event_includes_state(self) -> None:
        event = build_dictation_state_event("recording", "Dictation session started")
        self.assertEqual(event["type"], "dictation_state")
        self.assertEqual(event["state"], "recording")
        self.assertEqual(event["detail"], "Dictation session started")

    def test_speaker_fingerprint_round_trip_and_similarity(self) -> None:
        if not HAS_REAL_NUMPY:
            self.skipTest("numpy is unavailable in this test environment")
        audio = np.zeros(16000, dtype="float32")
        t = np.arange(8000, dtype="float32") / 16000.0
        audio[4000:12000] = 0.18 * np.sin(2 * np.pi * 220 * t)
        fingerprint = build_speaker_fingerprint(audio)
        self.assertIsNotNone(fingerprint)
        encoded = serialize_speaker_fingerprint(fingerprint or [])
        parsed = parse_speaker_fingerprint(encoded)
        self.assertEqual(parsed, fingerprint)
        similarity = compare_speaker_fingerprints(fingerprint, parsed)
        self.assertGreaterEqual(similarity, 0.99)

    def test_speaker_fingerprint_rejects_too_short_audio(self) -> None:
        if not HAS_REAL_NUMPY:
            self.skipTest("numpy is unavailable in this test environment")
        audio = np.array([0.2] * 1000, dtype="float32")
        self.assertIsNone(build_speaker_fingerprint(audio))

    def test_speaker_audio_quality_rejects_silence(self) -> None:
        if not HAS_REAL_NUMPY:
            self.skipTest("numpy is unavailable in this test environment")
        audio = np.zeros(16000, dtype="float32")
        quality = assess_speaker_audio(audio)
        self.assertFalse(quality.valid)
        self.assertEqual(quality.speech_ratio, 0.0)

    def test_speaker_audio_quality_rejects_sparse_speech_for_enrollment(self) -> None:
        if not HAS_REAL_NUMPY:
            self.skipTest("numpy is unavailable in this test environment")
        audio = np.zeros(32000, dtype="float32")
        t = np.arange(3200, dtype="float32") / 16000.0
        audio[8000:11200] = 0.12 * np.sin(2 * np.pi * 220 * t)
        quality = assess_speaker_audio(audio, min_speech_ratio=0.5)
        self.assertFalse(quality.valid)
        self.assertLess(quality.speech_ratio, 0.5)

    def test_meeting_match_stats_summary_formats_counts_and_confidence(self) -> None:
        summary = summarize_meeting_match_stats(MeetingSpeakerMatchStats(
            attempted=3,
            verified=2,
            unverified=1,
            skipped_low_quality=4,
            skipped_fingerprint_unavailable=1,
            skipped_no_reference=2,
            confidence_sum=2.1,
            confidence_max=0.91,
        ))
        self.assertIn("attempted=3", summary)
        self.assertIn("verified=2", summary)
        self.assertIn("unverified=1", summary)
        self.assertIn("skipped_low_quality=4", summary)
        self.assertIn("skipped_fingerprint_unavailable=1", summary)
        self.assertIn("skipped_no_reference=2", summary)
        self.assertIn("avg_confidence=0.700", summary)
        self.assertIn("max_confidence=0.910", summary)

    def test_dictation_final_event_normalizes_buffered_text(self) -> None:
        event = build_dictation_final_event("session-1", ["  hello", "world  "], 10, 40)
        self.assertEqual(event["type"], "dictation_final")
        self.assertEqual(event["sessionId"], "session-1")
        self.assertEqual(event["literalTranscript"], "hello world")
        self.assertEqual(event["dictionaryText"], "hello world")
        self.assertEqual(event["finalText"], "hello world")
        self.assertEqual(event["rewriteBackend"], "disabled")
        self.assertFalse(event["rewriteApplied"])
        self.assertEqual(event["chunkCount"], 1)
        self.assertEqual(event["latencyMs"], 30)

    def test_dictation_final_applies_the_replacement_table(self) -> None:
        table = "標籤 <= 標千\n標籤 <= 標前 || 商品, 列印, 價格"
        for mode in ("disabled", "rules"):
            for spoken, expected in (
                ("這個商品的標前要換新的", "這個商品的標籤要換新的"),
                ("那張標千掉在地上", "那張標籤掉在地上"),
                ("大家在標前集合", "大家在標前集合"),
            ):
                with self.subTest(mode=mode, spoken=spoken):
                    event = build_dictation_final_event(
                        "s", [spoken], 0, 1, rewrite_mode=mode, output_style="literal", dictionary_text=table,
                    )
                    self.assertEqual(event["finalText"], expected)
                    self.assertEqual(event["dictionaryText"], expected)
                    self.assertEqual(event["literalTranscript"], spoken)
                    self.assertEqual(bool(event["matchedCorrections"]), spoken != expected)

    def test_dictation_hotwords_reach_the_tea_asr_session(self) -> None:
        options: dict = {}

        class Native:
            def run(self, audio, **kwargs):
                options.update(kwargs)
                return types.SimpleNamespace(text="", language="zh")

        vocabulary = sidecar_module.build_qwen3_vocabulary("", "", hotwords="Codex, 標籤")
        sidecar_module.Qwen3AsrSession(Native(), vocabulary).recognize([0.0])
        self.assertEqual(options["vocabulary"], ["Codex", "標籤"])

    def test_append_dictation_fragment_merges_short_tail_into_previous_part(self) -> None:
        parts: list[str] = []
        append_dictation_fragment(parts, "I'm a Mira and Amira and I are here today with a great")
        append_dictation_fragment(parts, "great lesson for you")
        self.assertEqual(parts, ["I'm a Mira and Amira and I are here today with a great great lesson for you"])

    def test_append_dictation_fragment_keeps_distinct_long_fragments_separate(self) -> None:
        parts: list[str] = []
        append_dictation_fragment(parts, "And two people are involved the waiter")
        append_dictation_fragment(parts, "I don't wanna say anymore don't say anymore let's just")
        self.assertEqual(parts, [
            "And two people are involved the waiter",
            "I don't wanna say anymore don't say anymore let's just",
        ])

    def test_dictation_final_event_converts_to_traditional_chinese(self) -> None:
        converter = types.SimpleNamespace(convert=lambda text: text.replace("汉", "漢").replace("语", "語"))
        event = build_dictation_final_event(
            "session-2",
            ["汉语", "  输入 "],
            10,
            40,
            convert_s2t=True,
            opencc_s2t=converter,
        )
        self.assertEqual(event["literalTranscript"], "漢語 输入")
        self.assertEqual(event["finalText"], "漢語 输入")

    def test_parse_dictation_dictionary_ignores_invalid_lines(self) -> None:
        entries = parse_dictation_dictionary("""
        # comment
        chat g p t => ChatGPT
        invalid line
        bicaption => BiCaption
        """)
        self.assertEqual(
            [(entry.canonical, entry.error_variants, entry.context_block) for entry in entries],
            [
                ("ChatGPT", ["chat g p t"], []),
                ("BiCaption", ["bicaption"], []),
            ],
        )

    def test_parse_dictation_dictionary_supports_contextual_error_variants(self) -> None:
        entries = parse_dictation_dictionary("""
        Claude <= Cloud, Clod || AI, Anthropic
        """)
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0].canonical, "Claude")
        self.assertEqual(entries[0].error_variants, ["Cloud", "Clod"])
        self.assertEqual(entries[0].context_block, ["AI", "Anthropic"])

    def test_apply_dictation_dictionary_replaces_known_terms(self) -> None:
        replaced, matched = apply_dictation_dictionary(
            "chat g p t works with bicaption",
            parse_dictation_dictionary("""
            chat g p t => ChatGPT
            bicaption => BiCaption
            """),
        )
        self.assertEqual(replaced, "ChatGPT works with BiCaption")
        self.assertEqual(matched, ["ChatGPT <= chat g p t", "BiCaption <= bicaption"])

    def test_apply_dictation_dictionary_requires_context_for_error_variants(self) -> None:
        replaced, matched = apply_dictation_dictionary(
            "Cloud is better in this AI workflow",
            parse_dictation_dictionary("Claude <= Cloud || AI, Anthropic"),
        )
        self.assertEqual(replaced, "Claude is better in this AI workflow")
        self.assertEqual(matched, ["Claude <= Cloud [context: AI, Anthropic]"])

    def test_apply_dictation_dictionary_skips_contextual_variant_without_context(self) -> None:
        replaced, matched = apply_dictation_dictionary(
            "cloud infrastructure bill is rising",
            parse_dictation_dictionary("Claude <= Cloud || AI, Anthropic"),
        )
        self.assertEqual(replaced, "cloud infrastructure bill is rising")
        self.assertEqual(matched, [])

    def test_apply_dictation_dictionary_matches_latin_variant_touching_chinese(self) -> None:
        entries = parse_dictation_dictionary("Claude Code <= cloudflow")
        for text, expected in (
            ("今天用cloudflow跑了一個", "今天用Claude Code跑了一個"),
            ("今天用 cloudflow 跑了一個", "今天用 Claude Code 跑了一個"),
            ("cloudflow。", "Claude Code。"),
        ):
            self.assertEqual(apply_dictation_dictionary(text, entries)[0], expected)

    def test_apply_dictation_dictionary_does_not_match_inside_a_longer_latin_word(self) -> None:
        entries = parse_dictation_dictionary("Claude Code <= cloudflow")
        for text in ("cloudflows are great", "supercloudflow", "cloudflow2 is out", "my_cloudflow"):
            self.assertEqual(apply_dictation_dictionary(text, entries)[0], text)

    def test_apply_dictation_dictionary_matches_chinese_variant_without_boundary(self) -> None:
        replaced, _ = apply_dictation_dictionary("我們發線這個問題", parse_dictation_dictionary("發現 <= 發線"))
        self.assertEqual(replaced, "我們發現這個問題")

    def test_dictation_context_term_may_touch_chinese(self) -> None:
        self.assertTrue(has_dictation_context("這個AI工具很好用", ["AI"]))
        self.assertFalse(has_dictation_context("this is said to work", ["AI"]))

    def test_apply_dictation_rules_rewrite_removes_fillers_and_duplicates(self) -> None:
        rewritten = apply_dictation_rules_rewrite("um um hello hello 那個 world")
        self.assertEqual(rewritten, "hello world")

    def test_apply_dictation_rules_rewrite_cleans_traditional_chinese_fillers_and_common_stt_typos(self) -> None:
        rewritten = apply_dictation_rules_rewrite(
            "對，現在來測試繁體中文的斷句，看是不是有變得比較正常了。那這一句話就會稍微長一點。哎，這麼說的話也會有蠻多的罪字的哈"
        )
        self.assertEqual(
            rewritten,
            "對，現在來測試繁體中文的斷句，看是不是有變得比較正常了。那這一句話就會稍微長一點。這麼說的話也會有蠻多的贅字的",
        )

    def test_dictation_final_event_applies_dictionary_and_rules(self) -> None:
        event = build_dictation_final_event(
            "session-3",
            ["um chat g p t", "works works"],
            10,
            80,
            rewrite_mode="rules",
            initial_prompt_text="ChatGPT, OpenAI",
        )
        self.assertEqual(event["literalTranscript"], "um chat g p t works works")
        self.assertEqual(event["dictionaryText"], "um chat g p t works works")
        self.assertEqual(event["finalText"], "chat g p t works")
        self.assertEqual(event["initialPromptText"], "ChatGPT, OpenAI")
        self.assertEqual(event["matchedCorrections"], [])
        self.assertEqual(event["rewriteBackend"], "rules")
        self.assertTrue(event["rewriteApplied"])

    def test_dictation_final_event_adds_lightweight_punctuation_for_polished_output(self) -> None:
        event = build_dictation_final_event(
            "session-3c",
            ["這個 功能 現在 很快 但是 斷句 還 不夠 穩定 我們 今天 先 補 基本 標點"],
            10,
            80,
            rewrite_mode="rules",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertIn("，但是", event["finalText"])
        self.assertFalse(event["finalText"].endswith("。"))

    def test_sensevoice_recognizer_is_built_once_and_reused_across_sessions(self) -> None:
        built = []

        class FakeRecognizer:
            pass

        class FakeOfflineRecognizer:
            @staticmethod
            def from_sense_voice(**kwargs):
                built.append(kwargs)
                return FakeRecognizer()

        class FakeSherpa:
            OfflineRecognizer = FakeOfflineRecognizer

        sidecar_module.reset_sensevoice_recognizer_cache()
        with patch.object(sidecar_module, "sherpa_onnx", FakeSherpa):
            first = sidecar_module.get_sensevoice_recognizer()
            second = sidecar_module.get_sensevoice_recognizer()
        sidecar_module.reset_sensevoice_recognizer_cache()
        self.assertIs(first, second)
        self.assertEqual(len(built), 1)

    def test_idle_sensevoice_recognizer_is_released_but_a_recent_one_is_kept(self) -> None:
        class FakeOfflineRecognizer:
            @staticmethod
            def from_sense_voice(**kwargs):
                return object()

        class FakeSherpa:
            OfflineRecognizer = FakeOfflineRecognizer

        sidecar_module.reset_sensevoice_recognizer_cache()
        with patch.object(sidecar_module, "sherpa_onnx", FakeSherpa), patch.object(sidecar_module.time, "monotonic", return_value=1000.0):
            first = sidecar_module.get_sensevoice_recognizer()
        with patch.object(sidecar_module.time, "monotonic", return_value=1000.0 + 599):
            self.assertFalse(sidecar_module.release_idle_sensevoice_recognizer(ttl_seconds=600))
        with patch.object(sidecar_module.time, "monotonic", return_value=1000.0 + 601):
            self.assertTrue(sidecar_module.release_idle_sensevoice_recognizer(ttl_seconds=600))
            self.assertFalse(sidecar_module.release_idle_sensevoice_recognizer(ttl_seconds=600))
        with patch.object(sidecar_module, "sherpa_onnx", FakeSherpa):
            second = sidecar_module.get_sensevoice_recognizer()
        sidecar_module.reset_sensevoice_recognizer_cache()
        self.assertIsNot(first, second)

    # ---- experimental GGUF SenseVoice backend (BICAPTION_SENSEVOICE_BACKEND=gguf) ----

    @staticmethod
    def _fake_sherpa(built: list):
        class FakeOfflineRecognizer:
            @staticmethod
            def from_sense_voice(**kwargs):
                built.append("sherpa")
                return object()

        class FakeSherpa:
            OfflineRecognizer = FakeOfflineRecognizer

        return FakeSherpa

    @staticmethod
    def _fake_transcribe_cpp(created: list):
        class FakeResult:
            def __init__(self, text, language):
                self.text = text
                self.language = language

        class FakeSession:
            def __init__(self):
                self.seen = []

            def run(self, pcm):
                self.seen.append(pcm)
                return FakeResult("你好 世界", "zh")

        class FakeModel:
            def __init__(self, path):
                created.append(path)
                self.closed = False

            def session(self):
                return FakeSession()

            def close(self):
                self.closed = True

        class FakeModule:
            Model = FakeModel
            log_handlers: list = []

            @staticmethod
            def set_log_callback(handler):
                FakeModule.log_handlers.append((len(created), handler))

        return FakeModule

    def _with_backend_env(self, **env):
        import os
        from unittest.mock import patch as _patch

        sidecar_module.reset_sensevoice_recognizer_cache()
        self.addCleanup(sidecar_module.reset_sensevoice_recognizer_cache)
        keys = ("BICAPTION_SENSEVOICE_BACKEND", "BICAPTION_SENSEVOICE_GGUF")
        patcher = _patch.dict(os.environ, {k: v for k, v in env.items()}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for key in keys:
            if key not in env:
                os.environ.pop(key, None)

    def test_sensevoice_backend_defaults_to_sherpa_even_if_a_gguf_path_is_set(self) -> None:
        built: list = []
        self._with_backend_env(BICAPTION_SENSEVOICE_GGUF="/tmp/does-not-matter.gguf")
        with patch.object(sidecar_module, "sherpa_onnx", self._fake_sherpa(built)):
            backend = sidecar_module.get_sensevoice_recognizer()
        self.assertNotIsInstance(backend, sidecar_module.GgufSenseVoiceModel)
        self.assertEqual(built, ["sherpa"])

    def test_gguf_backend_loads_the_model_once_and_hands_out_independent_sessions(self) -> None:
        import tempfile
        import numpy as np

        created: list = []
        with tempfile.NamedTemporaryFile(suffix=".gguf") as handle:
            self._with_backend_env(BICAPTION_SENSEVOICE_BACKEND="gguf", BICAPTION_SENSEVOICE_GGUF=handle.name)
            with patch.dict(sys.modules, {"transcribe_cpp": self._fake_transcribe_cpp(created)}):
                first = sidecar_module.acquire_sensevoice_session()
                second = sidecar_module.acquire_sensevoice_session()
                text, lang = first.recognize(np.zeros(1600, dtype=np.float64))
        self.assertEqual(created, [handle.name])
        self.assertIsNot(first, second)
        self.assertEqual((text, lang), ("你好 世界", "zh"))
        self.assertEqual(first._session.seen[0].dtype, np.float32)

    def test_gguf_backend_routes_native_logs_to_the_trace_file_and_never_to_stderr(self) -> None:
        import io
        import tempfile

        created: list = []
        traced: list = []
        fake = self._fake_transcribe_cpp(created)
        fake.log_handlers = []
        stderr = io.StringIO()
        with tempfile.NamedTemporaryFile(suffix=".gguf") as handle:
            self._with_backend_env(BICAPTION_SENSEVOICE_BACKEND="gguf", BICAPTION_SENSEVOICE_GGUF=handle.name)
            with patch.dict(sys.modules, {"transcribe_cpp": fake}), patch.object(sys, "stderr", stderr), \
                    patch.object(sidecar_module, "trace_debug", side_effect=traced.append):
                sidecar_module.get_sensevoice_recognizer()
                (models_created_before_handler, handler), = fake.log_handlers
                handler(1, "ggml_metal_library_init: using embedded metal library")
                handler(4, "debug noise")
                handler(2, "a warning")
                handler(3, "a real error")
        self.assertEqual(models_created_before_handler, 0, "the log handler must be installed before the model loads")
        self.assertEqual(stderr.getvalue(), "")
        joined = "\n".join(traced)
        self.assertNotIn("ggml_metal_library_init", joined)
        self.assertNotIn("debug noise", joined)
        self.assertIn("a warning", joined)
        self.assertIn("a real error", joined)
        self.assertIn("SenseVoice backend: gguf", joined)

    def test_gguf_backend_falls_back_to_sherpa_when_the_model_file_is_missing(self) -> None:
        import io

        built: list = []
        self._with_backend_env(BICAPTION_SENSEVOICE_BACKEND="gguf", BICAPTION_SENSEVOICE_GGUF="/nonexistent/model.gguf")
        stderr = io.StringIO()
        traced: list = []
        with patch.object(sidecar_module, "sherpa_onnx", self._fake_sherpa(built)), patch.object(sys, "stderr", stderr), \
                patch.object(sidecar_module, "trace_debug", side_effect=traced.append):
            backend = sidecar_module.get_sensevoice_recognizer()
        self.assertNotIsInstance(backend, sidecar_module.GgufSenseVoiceModel)
        self.assertEqual(built, ["sherpa"])
        self.assertTrue(any("falling back to sherpa-onnx" in line for line in traced))
        # Electron turns every stderr line into an error event, so this must stay quiet.
        self.assertEqual(stderr.getvalue(), "")

    def test_gguf_backend_falls_back_to_sherpa_when_the_binding_is_not_installed(self) -> None:
        import tempfile

        built: list = []
        with tempfile.NamedTemporaryFile(suffix=".gguf") as handle:
            self._with_backend_env(BICAPTION_SENSEVOICE_BACKEND="gguf", BICAPTION_SENSEVOICE_GGUF=handle.name)
            with patch.object(sidecar_module, "sherpa_onnx", self._fake_sherpa(built)), patch.dict(sys.modules, {"transcribe_cpp": None}):
                backend = sidecar_module.get_sensevoice_recognizer()
        self.assertNotIsInstance(backend, sidecar_module.GgufSenseVoiceModel)
        self.assertEqual(built, ["sherpa"])

    def test_sensevoice_transcriber_recognize_normalises_text_and_language_for_both_backends(self) -> None:
        class FakeSession:
            def __init__(self, text, lang):
                self._reply = (text, lang)

            def recognize(self, audio):
                return self._reply

        transcriber = object.__new__(sidecar_module.SenseVoiceTranscriber)
        transcriber.recognizer = FakeSession("你好  世界", "<|zh|>")
        self.assertEqual(transcriber._recognize(None), ("你好 世界", "zh"))
        transcriber.recognizer = FakeSession("hello", "en")
        self.assertEqual(transcriber._recognize(None), ("hello", "en"))

    def test_dictation_debug_audio_is_saved_only_when_the_env_dir_is_set(self) -> None:
        import json as _json
        import os
        import tempfile
        import wave as _wave

        audio = np.linspace(-0.5, 0.5, sidecar_module.SAMPLE_RATE // 2, dtype=np.float32)
        with tempfile.TemporaryDirectory() as directory:
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("BICAPTION_SAVE_DICTATION_AUDIO_DIR", None)
                self.assertIsNone(sidecar_module.maybe_save_dictation_debug_audio("abcdef123456", audio, "你好"))
            with patch.dict(os.environ, {"BICAPTION_SAVE_DICTATION_AUDIO_DIR": directory}):
                self.assertIsNone(sidecar_module.maybe_save_dictation_debug_audio("abcdef123456", np.zeros(0, dtype=np.float32), "x"))
                path = sidecar_module.maybe_save_dictation_debug_audio("abcdef123456", audio, "你好")
            self.assertTrue(path.endswith(".wav") and "abcdef12" in os.path.basename(path))
            with _wave.open(path) as handle:
                self.assertEqual((handle.getnchannels(), handle.getsampwidth(), handle.getframerate()), (1, 2, sidecar_module.SAMPLE_RATE))
                self.assertEqual(handle.getnframes(), audio.size)
            meta = _json.load(open(path[:-4] + ".json", encoding="utf-8"))
            self.assertEqual(meta["literal"], "你好")
            self.assertAlmostEqual(meta["seconds"], 0.5, places=2)

    def test_system_default_device_id_follows_the_current_default_input(self) -> None:
        calls: list = []

        class FakeSd:
            devices = [
                {"name": "MacBook Pro的麥克風", "max_input_channels": 1, "max_output_channels": 0},
                {"name": "AirPods", "max_input_channels": 1, "max_output_channels": 2},
                {"name": "MacBook Pro的揚聲器", "max_input_channels": 0, "max_output_channels": 2},
            ]
            default_input = 0

            @classmethod
            def query_devices(cls):
                calls.append("query")
                return cls.devices

            @classmethod
            def query_hostapis(cls, index):
                return {"default_input_device": cls.default_input, "default_output_device": 2}

            @staticmethod
            def _terminate():
                calls.append("terminate")

            @staticmethod
            def _initialize():
                calls.append("initialize")

        with patch.object(sidecar_module, "sd", FakeSd):
            self.assertEqual(sidecar_module.SYSTEM_DEFAULT_DEVICE_ID, "__system_default__")
            first = sidecar_module.resolve_device(sidecar_module.SYSTEM_DEFAULT_DEVICE_ID, require_input=True)
            FakeSd.default_input = 1  # the user connects AirPods and macOS switches the default input
            second = sidecar_module.resolve_device(sidecar_module.SYSTEM_DEFAULT_DEVICE_ID, require_input=True)
            output = sidecar_module.resolve_device(sidecar_module.SYSTEM_DEFAULT_DEVICE_ID, require_input=False)
        self.assertEqual((first, second, output), (0, 1, 2))
        # PortAudio caches its device list, so following the system means re-initialising it before each lookup.
        self.assertEqual(calls.count("terminate"), 3)
        self.assertEqual(calls.count("initialize"), 3)

    def test_system_default_device_does_not_report_a_fallback_error_and_survives_a_failed_refresh(self) -> None:
        emitted: list = []

        class FakeSd:
            @staticmethod
            def query_devices():
                return [{"name": "Mic", "max_input_channels": 1, "max_output_channels": 0}]

            @staticmethod
            def query_hostapis(index):
                return {"default_input_device": 0, "default_output_device": -1}

            @staticmethod
            def _terminate():
                raise RuntimeError("PortAudio busy")

            @staticmethod
            def _initialize():
                raise RuntimeError("PortAudio busy")

        with patch.object(sidecar_module, "sd", FakeSd), patch.object(sidecar_module, "emit", side_effect=emitted.append):
            self.assertEqual(sidecar_module.resolve_device(sidecar_module.SYSTEM_DEFAULT_DEVICE_ID), 0)
        self.assertEqual(emitted, [])

    def test_dictation_reports_recording_only_after_the_microphone_is_actually_open(self) -> None:
        order: list = []

        class FakeCapture:
            def __init__(self, *args, **kwargs):
                order.append("capture created")

            def start(self):
                order.append("capture started")  # on AirPods this call alone can block for seconds

            def stop(self):
                pass

        class FakeTranscriber:
            def stop(self):
                pass

        def fake_emit(event):
            if event.get("type") == "dictation_state":
                order.append(f"event {event.get('state')}")

        app = sidecar_module.SidecarApp()
        with patch.object(sidecar_module, "AudioCapture", FakeCapture), \
                patch.object(sidecar_module, "get_streaming_transcriber", return_value=FakeTranscriber()), \
                patch.object(sidecar_module, "emit", side_effect=fake_emit), \
                patch.object(sidecar_module.threading, "Thread"):
            app.start_session({"mode": "dictation", "sessionId": "t1", "deviceId": "__system_default__",
                               "translateModel": "disabled", "sttModel": "sensevoice"})
        self.assertIn("event recording", order)
        self.assertLess(order.index("capture started"), order.index("event recording"),
                        "the UI must not say recording before the microphone is open")

    # ---- recognition vocabulary ----

    def test_qwen3_vocabulary_merges_prompt_terms_and_dictionary_targets_without_junk(self) -> None:
        dictionary = "\n".join([
            "# comment",
            "Claude <= Cloud, Clod || AI, Anthropic",
            "TypeScript <= type script",
            "get hub => GitHub",
            "claude <= cloud",
            "bad line without arrows",
        ])
        terms = sidecar_module.build_qwen3_vocabulary("undefined, Claude, Codex, null,  , OpenAI", dictionary)
        self.assertEqual(terms, ["Claude", "Codex", "OpenAI", "TypeScript", "GitHub"])
        self.assertEqual(sidecar_module.build_qwen3_vocabulary("a, b, c, d", "", limit=2), ["a", "b"])
        # the dedicated hot-word list has priority (Qwen3 weighs earlier terms more), then the prompt terms, then the dictionary
        self.assertEqual(
            sidecar_module.build_qwen3_vocabulary("Claude, Codex", "TypeScript <= type script", hotwords="API, SDK, claude"),
            ["API", "SDK", "claude", "Codex", "TypeScript"],
        )
        self.assertEqual(sidecar_module.build_qwen3_vocabulary("", ""), [])

    def _qwen3_fake(self, created: list, runs: list):
        class FakeResult:
            text = "你好 world"
            language = "zh"

        class FakeSession:
            def run(self, pcm, **kwargs):
                runs.append(kwargs)
                return FakeResult()

        class FakeModel:
            def __init__(self, path):
                created.append(path)

            def session(self):
                return FakeSession()

            def close(self):
                pass

        class FakeWhisperRunOptions:
            def __init__(self, initial_prompt=None):
                self.initial_prompt = initial_prompt

        class FakeModule:
            Model = FakeModel
            WhisperRunOptions = FakeWhisperRunOptions

            @staticmethod
            def set_log_callback(handler):
                pass

        return FakeModule

    def test_dictation_passes_the_vocabulary_to_the_transcriber_only_for_dictation(self) -> None:
        seen: list = []

        class FakeTranscriber:
            def __init__(self, min_silence_duration=0.3, vocabulary=None):
                seen.append(vocabulary)

        def config(mode):
            return sidecar_module.SessionConfig(
                mode=mode, session_id="s", device_id="d", output_device_id="", source_lang="zh-TW", target_lang="zh-TW",
                stt_model="sensevoice", translate_model="disabled", chunk_ms=400, partial_stable_ms=500,
                dictation_initial_prompt_text="Claude, GitHub", dictation_dictionary_text="TypeScript <= type script",
                dictation_hotwords="API, SDK",
            )

        with patch.object(sidecar_module, "SenseVoiceTranscriber", FakeTranscriber):
            sidecar_module.get_streaming_transcriber(config("dictation"), announce=False)
            sidecar_module.get_streaming_transcriber(config("subtitle"), announce=False)
        self.assertEqual(seen, [["API", "SDK", "Claude", "GitHub", "TypeScript"], None])

    # ---- TEA-ASR 1.1 (stt_model "tea-asr") ----

    def _tea_fake(self, runs: list, texts: list, error_text: str | None = None):
        fake = self._qwen3_fake([], runs)

        class OutputTruncated(RuntimeError):
            partial_result = None

        class FakeSession:
            def run(self, pcm, **kwargs):
                runs.append(kwargs)
                result = type("Result", (), {"text": texts[0], "language": "zh"})()
                if error_text is not None:
                    error = OutputTruncated("output repetition")
                    error.partial_result = type("Result", (), {"text": error_text, "language": "zh"})()
                    raise error
                return result

        fake.Model.session = lambda self: FakeSession()
        fake.OutputTruncated = OutputTruncated
        return fake

    def test_tea_asr_forces_chinese_strips_private_use_marks_and_keeps_a_truncated_partial(self) -> None:
        runs: list = []
        audio = np.zeros(1600, dtype=np.float32)
        with patch.dict(sys.modules, {"transcribe_cpp": self._tea_fake(runs, ["今天\ue210開會\ue432"])}):
            text, language = sidecar_module.TeaAsrModel("model.gguf").new_session(["API"]).recognize(audio)
        self.assertEqual((text, language), ("今天開會", "zh"))
        self.assertEqual(runs[0], {"prompt": sidecar_module.QWEN3_CONTEXT_PROMPT, "vocabulary": ["API"], "language": "zh"})
        with patch.dict(sys.modules, {"transcribe_cpp": self._tea_fake([], ["unused"], error_text="重複\ue001前的文字")}):
            text, _language = sidecar_module.TeaAsrModel("model.gguf").new_session(None).recognize(audio)
        self.assertEqual(text, "重複前的文字")

    def test_the_tea_engine_takes_dictation_hot_words_and_the_meeting_dictionary(self) -> None:
        import os
        import tempfile

        runs: list = []
        seen: list = []

        class FakeTranscriber:
            def __init__(self, min_silence_duration=0.3, vocabulary=None, session=None):
                seen.append(session)

        sidecar_module.reset_tea_asr_model_cache()
        self.addCleanup(sidecar_module.reset_tea_asr_model_cache)
        with tempfile.TemporaryDirectory() as directory:
            open(os.path.join(directory, sidecar_module.TEA_ASR_MODEL_FILE), "wb").close()
            with patch.object(sidecar_module, "MODEL_BASE_DIR", directory), \
                    patch.dict(os.environ, {}, clear=False), \
                    patch.dict(sys.modules, {"transcribe_cpp": self._tea_fake(runs, ["好的"])}), \
                    patch.object(sidecar_module, "SenseVoiceTranscriber", FakeTranscriber):
                os.environ.pop(sidecar_module.TEA_ASR_GGUF_PATH_ENV, None)
                sidecar_module.get_streaming_transcriber(self._qwen3_engine_config(stt_model="tea-asr"), announce=False)
                sidecar_module.get_streaming_transcriber(self._qwen3_engine_config(
                    stt_model="tea-asr", mode="meeting", dictation_hotwords="", dictation_initial_prompt_text="",
                    dictation_dictionary_text="", meeting_dictionary_text="Kubernetes <= cube"), announce=False)
                for session in seen:
                    session.recognize(np.zeros(1600, dtype=np.float32))
                self.assertFalse(sidecar_module.release_idle_tea_asr_model(0), "a live session keeps the model open")
                seen.clear()
                del session
                self.assertTrue(sidecar_module.release_idle_tea_asr_model(0))
        self.assertEqual(runs[0]["vocabulary"], ["API", "SDK", "Claude", "GitHub", "TypeScript"])
        self.assertEqual(runs[1]["vocabulary"], ["Kubernetes"])

    def test_a_missing_tea_model_is_reported_and_falls_back_to_sensevoice(self) -> None:
        import os
        import tempfile

        emitted: list = []
        built: list = []

        class FakeTranscriber:
            def __init__(self, min_silence_duration=0.3, vocabulary=None, session=None):
                built.append(session)

        sidecar_module.reset_tea_asr_model_cache()
        with tempfile.TemporaryDirectory() as directory, patch.object(sidecar_module, "MODEL_BASE_DIR", directory), \
                patch.object(sidecar_module, "emit", side_effect=emitted.append), \
                patch.object(sidecar_module, "APPLE_STT_BIN", os.path.join(directory, "no-apple-stt")), \
                patch.object(sidecar_module, "SenseVoiceTranscriber", FakeTranscriber):
            os.environ.pop(sidecar_module.TEA_ASR_GGUF_PATH_ENV, None)
            sidecar_module.get_streaming_transcriber(self._qwen3_engine_config(stt_model="tea-asr"), announce=True)
        self.assertEqual(built, [None])
        errors = [event for event in emitted if event.get("type") == "error"]
        self.assertEqual(errors[0]["code"], "tea_asr_unavailable")
        self.assertTrue(errors[0]["recoverable"])
        self.assertIn("找不到 TEA-ASR 模型檔", errors[0]["message"])

    def test_dictation_falls_back_to_apple_speech_when_neither_tea_nor_sensevoice_is_there(self) -> None:
        import os
        import tempfile

        emitted: list = []

        class FakeApple:
            def __init__(self, source_lang="", partial_stable_ms=0, contextual_strings=None):
                self.locale = source_lang

            def start(self):
                pass

        sidecar_module.reset_tea_asr_model_cache()
        with tempfile.TemporaryDirectory() as directory:
            helper = os.path.join(directory, "apple-stt")
            open(helper, "w").close()
            with patch.object(sidecar_module, "MODEL_BASE_DIR", directory), \
                    patch.object(sidecar_module, "SENSEVOICE_MODEL_DIR", os.path.join(directory, "sensevoice")), \
                    patch.object(sidecar_module, "APPLE_STT_BIN", helper), \
                    patch.object(sidecar_module, "AppleSttTranscriber", FakeApple), \
                    patch.object(sidecar_module, "emit", side_effect=emitted.append):
                os.environ.pop(sidecar_module.TEA_ASR_GGUF_PATH_ENV, None)
                transcriber = sidecar_module.get_streaming_transcriber(
                    self._qwen3_engine_config(stt_model="tea-asr", source_lang="zh-TW"), announce=False)
        self.assertIsInstance(transcriber, FakeApple)
        self.assertEqual([event["code"] for event in emitted], ["tea_asr_unavailable", "apple_stt_fallback"])

    def test_a_segmentation_change_keeps_the_meeting_engine(self) -> None:
        transcriber = type("T", (), {"recognizer": object()})()
        self.assertEqual(sidecar_module._recognizer_of(transcriber), {"session": transcriber.recognizer})
        self.assertEqual(sidecar_module._recognizer_of(object()), {})

    def test_update_session_hands_the_meeting_recognizer_to_both_new_transcribers(self) -> None:
        app = SidecarApp()
        app.active = True
        app.config = types.SimpleNamespace(
            mode="meeting", source_lang="zh-TW", target_lang="zh-TW", translate_model="disabled",
            meeting_speaker_labels_enabled=True, partial_stable_ms=180, session_id="session-keep-engine",
        )

        class FakeTranscriber:
            def __init__(self, min_silence_duration: float = 0.3, session=None) -> None:
                self.min_silence_duration = min_silence_duration
                self.recognizer = session if session is not None else "sensevoice-default"
                self._segment_counter = 0

        app.meeting_mic_transcriber = FakeTranscriber(session="tea-mic")
        app.meeting_system_transcriber = FakeTranscriber(session="tea-system")
        with patch.object(sidecar_module, "SenseVoiceTranscriber", FakeTranscriber):
            app.update_session({"mode": "meeting", "partialStableMs": 120})
        self.assertEqual(app.meeting_mic_transcriber.recognizer, "tea-mic")
        self.assertEqual(app.meeting_system_transcriber.recognizer, "tea-system")
        self.assertEqual(app.meeting_mic_transcriber.min_silence_duration, 0.12)

    def test_tea_asr_reports_chinese_and_converts_stray_simplified_characters(self) -> None:
        class Converter:
            def __init__(self, config: str) -> None:
                pass

            def convert(self, text: str) -> str:
                return text.replace("开会", "開會")

        fake = self._tea_fake([], ["今天开会"])
        fake.Model.session = lambda self: type("S", (), {
            "run": lambda self, pcm, **kwargs: type("Result", (), {"text": "今天开会", "language": ""})()})()
        with patch.dict(sys.modules, {"transcribe_cpp": fake}), patch.object(sidecar_module, "OpenCC", Converter):
            text, language = sidecar_module.TeaAsrModel("model.gguf").new_session([]).recognize(
                np.zeros(1600, dtype=np.float32))
        self.assertEqual((text, language), ("今天開會", "zh"))

    def test_tea_asr_limits_translation_to_chinese_and_english(self) -> None:
        for engine, expected in (("tea-asr", ["en", "zh-Hant", "zh-Hans"]), ("breeze-gguf", None), ("sensevoice", None)):
            app = SidecarApp()
            app.config = types.SimpleNamespace(translate_model="apple-translation", stt_model=engine, mode="meeting")
            app.translator = None
            seen: list = []
            with patch.object(sidecar_module, "AppleTranslationProvider", lambda **kwargs: seen.append(kwargs) or object()):
                app._sync_translator()
            self.assertEqual(seen, [{"source_languages": expected}], engine)

    def test_loading_tea_releases_idle_gguf_models_and_the_reverse(self) -> None:
        released: list = []

        def spy(name):
            return lambda ttl_seconds=None: released.append((name, ttl_seconds))

        class Loaded:
            def __init__(self, path: str) -> None:
                pass

            def close(self) -> None:
                pass

        cases = (
            ("get_tea_asr_model", "TeaAsrModel", "_tea_asr_model", [("breeze", 0)]),
            ("get_breeze_gguf_model", "BreezeGgufModel", "_breeze_gguf_model", [("tea", 0)]),
        )
        for getter, model_class, cache, expected in cases:
            released.clear()
            with patch.object(sidecar_module, model_class, Loaded), patch.object(sidecar_module, cache, None), \
                    patch.object(sidecar_module, "release_idle_breeze_gguf_model", spy("breeze")), \
                    patch.object(sidecar_module, "release_idle_tea_asr_model", spy("tea")), \
                    patch.object(sidecar_module, "_close_model_at_exit", lambda model: None), \
                    patch.object(sidecar_module.os.path, "isfile", lambda path: True):
                getattr(sidecar_module, getter)()
                getattr(sidecar_module, getter)()  # already loaded: nothing to make room for
            self.assertEqual(released, expected, getter)

    def test_a_model_a_session_still_holds_is_not_released_to_make_room(self) -> None:
        class Busy:
            def in_use(self) -> bool:
                return True

            def close(self) -> None:
                raise AssertionError("closed under a live session")

        busy = Busy()
        with patch.object(sidecar_module, "_tea_asr_model", busy):
            self.assertFalse(sidecar_module.release_idle_tea_asr_model(0))

    def test_a_recognition_failure_is_reported_once_and_the_stream_goes_on(self) -> None:
        app = SidecarApp()
        app.meeting_samples_fed = {"microphone": 0}
        calls: list = []

        class Failing:
            def feed_audio(self, incoming, base_time_ms):
                calls.append(base_time_ms)
                raise MemoryError("out of memory")

        events: list = []
        lines: list = []
        with patch.object(sidecar_module, "emit", events.append), patch.object(sidecar_module, "trace_debug", lines.append):
            for _ in range(3):
                app._feed_meeting_transcriber("microphone", np.zeros(1600, dtype=np.float32), Failing(), 0)
        self.assertEqual(len(calls), 3)
        self.assertEqual([(event["type"], event["code"], event["recoverable"]) for event in events],
                         [("error", "recognition_failed", True)])
        self.assertIn("Traceback", lines[0])

    def test_a_tea_fallback_translates_every_language_and_replaces_the_narrow_translator(self) -> None:
        app = SidecarApp()
        app.translator = None
        seen: list = []

        def provider(**kwargs):
            seen.append(kwargs["source_languages"])
            return object()

        def config(fell_back):
            return types.SimpleNamespace(translate_model="apple-translation", stt_model="tea-asr", mode="meeting",
                                         engine_fell_back=fell_back)

        with patch.object(sidecar_module, "AppleTranslationProvider", provider):
            for fell_back in (False, False, True, False):
                app.config = config(fell_back)
                app._sync_translator()
        narrow = ["en", "zh-Hant", "zh-Hans"]
        self.assertEqual(seen, [narrow, None, narrow])
        self.assertTrue(sidecar_module.zh_en_only(config(False)))
        self.assertFalse(sidecar_module.zh_en_only(config(True)))

    def test_a_tea_engine_that_cannot_load_marks_the_session_as_fallen_back(self) -> None:
        config = self._qwen3_engine_config(mode="meeting", stt_model="tea-asr", meeting_dictionary_text="")

        def unavailable():
            raise RuntimeError("no model")

        with patch.object(sidecar_module, "get_tea_asr_model", unavailable), \
                patch.object(sidecar_module, "SenseVoiceTranscriber", lambda **kwargs: object()), \
                patch.object(sidecar_module, "emit", lambda event: None):
            sidecar_module.get_streaming_transcriber(config, announce=False)
        self.assertTrue(config.engine_fell_back)

    def test_the_dictation_stream_keeps_running_after_a_recognition_failure(self) -> None:
        app = SidecarApp()
        app.config = types.SimpleNamespace(mode="dictation")
        app.dictation_audio_buffer = []
        blocks = [np.zeros(1600, dtype=np.float32), np.zeros(1600, dtype=np.float32), np.zeros(0, dtype=np.float32)]
        fed: list = []

        class Failing:
            def feed_audio(self, incoming, base_time_ms):
                fed.append(incoming.size)
                raise MemoryError()

        app.capture = types.SimpleNamespace(drain=lambda: blocks.pop(0), level=0.0)
        app.transcriber = Failing()
        app._emit_metrics = lambda **kwargs: None  # reads the real capture queue when a block takes a millisecond
        app.stop_event.set()
        events: list = []
        with patch.object(sidecar_module, "emit", events.append), patch.object(sidecar_module, "trace_debug", lambda line: None):
            app._stream_loop()
        self.assertEqual(fed, [1600, 1600])
        errors = [event for event in events if event["type"] == "error"]
        self.assertEqual([event["message"] for event in errors], ["有一段語音沒有辨識到，文字可能不完整（MemoryError）"])

    def _qwen3_engine_config(self, **overrides):
        values = dict(
            mode="dictation", session_id="q3", device_id="d", output_device_id="", source_lang="zh-TW", target_lang="zh-TW",
            stt_model="sensevoice", translate_model="disabled", chunk_ms=400, partial_stable_ms=500,
            dictation_initial_prompt_text="Claude, GitHub", dictation_dictionary_text="TypeScript <= type script",
            dictation_hotwords="API, SDK",
        )
        values.update(overrides)
        return sidecar_module.SessionConfig(**values)

    # ---- Breeze ASR 25 GGUF as a dictation engine (stt_model "breeze-gguf") ----

    def _breeze_gguf_config(self):
        return self._qwen3_engine_config(stt_model="breeze-gguf")

    def test_the_breeze_gguf_engine_shares_one_model_forces_mandarin_and_feeds_the_vocabulary_as_the_whisper_initial_prompt(self) -> None:
        import os
        import tempfile

        created: list = []
        runs: list = []
        seen: list = []

        class FakeTranscriber:
            def __init__(self, min_silence_duration=0.3, vocabulary=None, session=None):
                seen.append(session)

        sidecar_module.reset_breeze_gguf_model_cache()
        self.addCleanup(sidecar_module.reset_breeze_gguf_model_cache)
        with tempfile.TemporaryDirectory() as directory:
            open(os.path.join(directory, sidecar_module.BREEZE_GGUF_MODEL_FILE), "wb").close()
            with patch.object(sidecar_module, "MODEL_BASE_DIR", directory), \
                    patch.dict(sys.modules, {"transcribe_cpp": self._qwen3_fake(created, runs)}), \
                    patch.object(sidecar_module, "SenseVoiceTranscriber", FakeTranscriber):
                os.environ.pop("BICAPTION_BREEZE_GGUF", None)
                sidecar_module.get_streaming_transcriber(self._breeze_gguf_config(), announce=False)
                sidecar_module.get_streaming_transcriber(self._breeze_gguf_config(), announce=False)
                seen[0].recognize(__import__("numpy").zeros(1600, dtype="float32"))
        self.assertEqual(created, [os.path.join(directory, sidecar_module.BREEZE_GGUF_MODEL_FILE)])
        self.assertIsNot(seen[0], seen[1])
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["language"], "zh")
        self.assertEqual(
            runs[0]["family"].initial_prompt, "API、SDK、Claude、GitHub、TypeScript",
            "hot-words first, then the prompt terms, then the dictionary spellings, as one Whisper initial prompt",
        )

    def test_the_breeze_gguf_prompt_keeps_whole_terms_in_priority_order_within_the_cap(self) -> None:
        build = sidecar_module.build_breeze_gguf_prompt
        self.assertEqual(build(None), "")
        self.assertEqual(build([]), "")
        self.assertEqual(build(["API", "SDK", "Redis"], max_chars=9), "API、SDK", "a term that would cross the cap is dropped whole")
        self.assertEqual(build(["先", "後"], max_chars=1), "先")

    def test_the_breeze_gguf_session_without_vocabulary_sends_only_the_language(self) -> None:
        runs: list = []

        class FakeResult:
            text = "你好"
            language = "zh"

        class FakeSession:
            def run(self, pcm, **kwargs):
                runs.append(kwargs)
                return FakeResult()

        sidecar_module.BreezeGgufSession(FakeSession()).recognize(__import__("numpy").zeros(1600, dtype="float32"))
        self.assertEqual(runs, [{"language": "zh"}])

    def test_a_missing_breeze_gguf_model_is_reported_and_dictation_falls_back_to_sensevoice(self) -> None:
        import os
        import tempfile

        emitted: list = []
        built: list = []

        class FakeTranscriber:
            def __init__(self, min_silence_duration=0.3, vocabulary=None, session=None):
                built.append(session)

        sidecar_module.reset_breeze_gguf_model_cache()
        with tempfile.TemporaryDirectory() as directory, patch.object(sidecar_module, "MODEL_BASE_DIR", directory), \
                patch.object(sidecar_module, "SENSEVOICE_MODEL_DIR", directory), \
                patch.object(sidecar_module, "emit", side_effect=emitted.append), \
                patch.object(sidecar_module, "SenseVoiceTranscriber", FakeTranscriber):
            # SenseVoice counts as installed, whatever this machine has: without it the Apple speech fallback applies.
            open(os.path.join(directory, "model.int8.onnx"), "w").close()
            os.environ.pop("BICAPTION_BREEZE_GGUF", None)
            transcriber = sidecar_module.get_streaming_transcriber(self._breeze_gguf_config(), announce=True)
        self.assertIsInstance(transcriber, FakeTranscriber)
        self.assertEqual(built[-1], None)
        errors = [event for event in emitted if event.get("type") == "error"]
        self.assertEqual(errors[0]["code"], "breeze_gguf_unavailable")
        self.assertTrue(errors[0]["recoverable"])

    def test_without_breeze_or_sensevoice_models_dictation_falls_back_to_apple_speech(self) -> None:
        import tempfile

        emitted: list = []
        started: list = []

        class FakeApple:
            def __init__(self, source_lang="en", partial_stable_ms=600, contextual_strings=None):
                self.source_lang = source_lang

            def start(self):
                started.append(self.source_lang)

        sidecar_module.reset_breeze_gguf_model_cache()
        with tempfile.TemporaryDirectory() as directory, patch.object(sidecar_module, "MODEL_BASE_DIR", directory), \
                patch.object(sidecar_module, "SENSEVOICE_MODEL_DIR", directory), \
                patch.object(sidecar_module.os.path, "isfile", side_effect=lambda path: str(path) == sidecar_module.APPLE_STT_BIN), \
                patch.object(sidecar_module, "emit", side_effect=emitted.append), \
                patch.object(sidecar_module, "AppleSttTranscriber", FakeApple):
            transcriber = sidecar_module.get_streaming_transcriber(self._breeze_gguf_config(), announce=False)
        self.assertIsInstance(transcriber, FakeApple)
        self.assertEqual(len(started), 1)
        self.assertEqual([e["code"] for e in emitted if e.get("type") == "error"], ["breeze_gguf_unavailable", "apple_stt_fallback"])

    def test_the_breeze_gguf_model_is_really_closed_after_three_idle_minutes_and_not_under_a_live_session(self) -> None:
        import gc
        import os
        import tempfile
        import weakref

        created: list = []
        sidecar_module.reset_breeze_gguf_model_cache()
        self.addCleanup(sidecar_module.reset_breeze_gguf_model_cache)
        with tempfile.TemporaryDirectory() as directory:
            open(os.path.join(directory, sidecar_module.BREEZE_GGUF_MODEL_FILE), "wb").close()
            with patch.object(sidecar_module, "MODEL_BASE_DIR", directory), \
                    patch.dict(sys.modules, {"transcribe_cpp": self._closing_fake(created)}), \
                    patch.object(sidecar_module.time, "monotonic", return_value=100.0):
                os.environ.pop("BICAPTION_BREEZE_GGUF", None)
                model = sidecar_module.get_breeze_gguf_model()
                session = model.new_session()
            self.assertEqual(sidecar_module.BREEZE_GGUF_IDLE_TTL_SECONDS, 180.0)
            with patch.object(sidecar_module.time, "monotonic", return_value=100.0 + 179):
                self.assertFalse(sidecar_module.release_idle_breeze_gguf_model())
            with patch.object(sidecar_module.time, "monotonic", return_value=100.0 + 181):
                self.assertFalse(sidecar_module.release_idle_breeze_gguf_model(), "a live session keeps the model open")
                del session
                gc.collect()
                reference = weakref.ref(model)
                del model
                self.assertTrue(sidecar_module.release_idle_breeze_gguf_model())
            gc.collect()
            self.assertTrue(created[0].closed)
            self.assertIsNone(reference(), "nothing else keeps the model alive after the release")

    def _closing_fake(self, created: list):
        class FakeSession:
            def run(self, pcm, **kwargs):
                class R:
                    text = "x"
                    language = "zh"
                return R()

        class FakeModel:
            def __init__(self, path):
                self.closed = False
                created.append(self)

            def session(self):
                return FakeSession()

            def close(self):
                self.closed = True

        class FakeModule:
            Model = FakeModel

            @staticmethod
            def set_log_callback(handler):
                pass

        return FakeModule

    def test_idle_release_really_frees_the_tea_asr_model_not_just_the_cache_entry(self) -> None:
        import gc
        import os
        import tempfile
        import weakref

        created: list = []
        sidecar_module.reset_tea_asr_model_cache()
        self.addCleanup(sidecar_module.reset_tea_asr_model_cache)
        with tempfile.TemporaryDirectory() as directory:
            open(os.path.join(directory, sidecar_module.TEA_ASR_MODEL_FILE), "wb").close()
            with patch.object(sidecar_module, "MODEL_BASE_DIR", directory), \
                    patch.dict(sys.modules, {"transcribe_cpp": self._closing_fake(created)}), \
                    patch.object(sidecar_module.time, "monotonic", return_value=100.0):
                os.environ.pop("BICAPTION_TEA_ASR_GGUF", None)
                model = sidecar_module.get_tea_asr_model()
        reference = weakref.ref(model)
        del model
        with patch.object(sidecar_module.time, "monotonic", return_value=100.0 + 181):
            self.assertTrue(sidecar_module.release_idle_tea_asr_model())
        gc.collect()
        self.assertTrue(created[0].closed, "the native model is closed when the cache lets go of it")
        self.assertIsNone(reference(), "nothing (atexit included) may keep the model object alive after the release")

    def test_idle_release_waits_while_a_session_is_still_in_use(self) -> None:
        import gc
        import os
        import tempfile

        created: list = []
        sidecar_module.reset_tea_asr_model_cache()
        self.addCleanup(sidecar_module.reset_tea_asr_model_cache)
        with tempfile.TemporaryDirectory() as directory:
            open(os.path.join(directory, sidecar_module.TEA_ASR_MODEL_FILE), "wb").close()
            with patch.object(sidecar_module, "MODEL_BASE_DIR", directory), \
                    patch.dict(sys.modules, {"transcribe_cpp": self._closing_fake(created)}), \
                    patch.object(sidecar_module.time, "monotonic", return_value=100.0):
                os.environ.pop("BICAPTION_TEA_ASR_GGUF", None)
                session = sidecar_module.get_tea_asr_model().new_session(None)
        with patch.object(sidecar_module.time, "monotonic", return_value=100.0 + 900):
            self.assertFalse(sidecar_module.release_idle_tea_asr_model(), "a long dictation must not lose its model")
            self.assertFalse(created[0].closed)
            del session
            gc.collect()
            self.assertTrue(sidecar_module.release_idle_tea_asr_model())
        self.assertTrue(created[0].closed)

    def test_idle_release_also_frees_the_sensevoice_gguf_model(self) -> None:
        import gc
        import tempfile
        import weakref

        created: list = []
        with tempfile.NamedTemporaryFile(suffix=".gguf") as handle:
            self._with_backend_env(BICAPTION_SENSEVOICE_BACKEND="gguf", BICAPTION_SENSEVOICE_GGUF=handle.name)
            with patch.dict(sys.modules, {"transcribe_cpp": self._closing_fake(created)}), \
                    patch.object(sidecar_module.time, "monotonic", return_value=100.0):
                backend = sidecar_module.get_sensevoice_recognizer()
            reference = weakref.ref(backend)
            del backend
            with patch.object(sidecar_module.time, "monotonic", return_value=100.0 + 601):
                self.assertTrue(sidecar_module.release_idle_sensevoice_recognizer())
            gc.collect()
        self.assertTrue(created[0].closed)
        self.assertIsNone(reference())

    def test_apply_dictation_rules_rewrite_keeps_a_final_question_or_exclamation_mark(self) -> None:
        self.assertEqual(apply_dictation_rules_rewrite("你覺得這樣可以嗎？"), "你覺得這樣可以嗎？")
        self.assertEqual(apply_dictation_rules_rewrite("Is this fine?"), "Is this fine?")
        self.assertEqual(apply_dictation_rules_rewrite("太好了！"), "太好了！")
        # Sentence-final periods are still dropped on purpose (chat-style output).
        self.assertEqual(apply_dictation_rules_rewrite("今天先到這裡。"), "今天先到這裡")

    def test_apply_dictation_rules_rewrite_adds_question_mark_before_turn_connector(self) -> None:
        rewritten = apply_dictation_rules_rewrite(
            "剛剛是這樣子嗎但是他沒有加上",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(rewritten, "剛剛是這樣子嗎？但是他沒有加上")

    def test_apply_dictation_rules_rewrite_does_not_force_question_mark_after_shi_bu_shi(self) -> None:
        rewritten = apply_dictation_rules_rewrite(
            "你剛剛是不是內容沒有送出去",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(rewritten, "你剛剛是不是內容沒有送出去")

    def test_apply_dictation_rules_rewrite_adds_clause_comma_after_ba(self) -> None:
        rewritten = apply_dictation_rules_rewrite(
            "好吧我們等一下就照這樣進行",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(rewritten, "好吧，我們等一下就照這樣進行")

    def test_apply_dictation_rules_rewrite_keeps_standalone_a_with_following_space(self) -> None:
        rewritten = apply_dictation_rules_rewrite(
            "我剛剛啊後面還沒講完",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(rewritten, "我剛剛啊 後面還沒講完")

    def test_apply_dictation_rules_rewrite_adds_exclamation_after_luo(self) -> None:
        rewritten = apply_dictation_rules_rewrite(
            "可以嘍我們開始吧",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(rewritten, "可以嘍！我們開始吧")

    def test_apply_dictation_rules_rewrite_adds_comma_before_list_heads(self) -> None:
        rewritten = apply_dictation_rules_rewrite(
            "第一個我們先確認模型另外一個是確認標點",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(rewritten, "第一個我們先確認模型，另外一個是確認標點")

    def test_apply_dictation_rules_rewrite_rolls_back_sentence_before_subordinate_head(self) -> None:
        rewritten = apply_dictation_rules_rewrite(
            "這個先保留。的話我們等一下再一起處理",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(rewritten, "這個先保留，的話我們等一下再一起處理")

    def test_apply_dictation_rules_rewrite_rolls_back_sentence_before_example_head(self) -> None:
        rewritten = apply_dictation_rules_rewrite(
            "我們先看兩個例子。例如第一個是 Claude Code",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(rewritten, "我們先看兩個例子，例如，第一個是 Claude Code")

    def test_dictation_final_event_uses_pause_gap_to_add_sentence_boundary(self) -> None:
        event = build_dictation_final_event(
            "session-pause-1",
            [
                DictationFragment("剛剛是這樣子嗎", 0, 600),
                DictationFragment("但是他沒有加上", 1700, 2400),
            ],
            0,
            2400,
            rewrite_mode="rules",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(event["finalText"], "剛剛是這樣子嗎？但是他沒有加上")

    def test_faithful_dictation_never_leaks_pause_markers(self) -> None:
        for gap_ms in (500, 900, 2500):
            event = build_dictation_final_event(
                "session-faithful-markers",
                [
                    DictationFragment("我用 typeless 它的", 0, 600),
                    DictationFragment("結果是一樣的", 600 + gap_ms, 1800 + gap_ms),
                ],
                0,
                1800 + gap_ms,
                rewrite_mode="rules",
                source_lang="zh-TW",
                output_style="literal",
            )
            self.assertNotIn("<<", event["finalText"], f"gap {gap_ms}")
            self.assertEqual(event["finalText"], "我用 typeless 它的 結果是一樣的", f"gap {gap_ms}")

    def test_dictation_final_event_falls_back_to_space_when_pause_boundary_is_ambiguous(self) -> None:
        event = build_dictation_final_event(
            "session-pause-2",
            [
                DictationFragment("Claude Code", 0, 300),
                DictationFragment("Codex", 520, 820),
                DictationFragment("Gemini CLI 這三個是我常用的 AI agent", 1950, 2800),
            ],
            0,
            2800,
            rewrite_mode="rules",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertIn("Claude Code Codex", event["literalTranscript"])
        self.assertIn("Claude Code Codex", event["finalText"])

    def test_dictation_final_event_uses_paragraph_boundary_for_long_pause(self) -> None:
        event = build_dictation_final_event(
            "session-pause-3",
            [
                DictationFragment("好我們先這樣", 0, 400),
                DictationFragment("接下來看第二部分", 2200, 2800),
            ],
            0,
            2800,
            rewrite_mode="rules",
            source_lang="zh-TW",
            output_style="polished",
        )
        self.assertEqual(event["finalText"], "好我們先這樣。接下來看第二部分")

    def test_dictation_final_event_does_not_protect_unmatched_dictionary_terms(self) -> None:
        event = build_dictation_final_event(
            "session-3b",
            ["hello world"],
            10,
            80,
            rewrite_mode="rules-and-local-llm",
        )
        self.assertEqual(event["fallbackReason"], "local_llm_model_missing")

    def test_should_accept_rewrite_only_requires_matched_dictionary_terms(self) -> None:
        accepted, fallback_reason = should_accept_rewrite(
            "CrossThinking Cloud should be formatted",
            "Cross Thinking Claude 應該要格式化",
            1.3,
            ["Cross Thinking Claude"],
        )
        self.assertTrue(accepted)
        self.assertIsNone(fallback_reason)

    def test_should_accept_rewrite_rejects_prompt_fragments_and_collapsed_answers(self) -> None:
        base = "好像判斷助音要出現在哪一個位置是足夠正確的但是使用哪一個標點符號還是會有問題"
        for answer in ("enabled", "Disabled", "- None", "好像判斷"):
            accepted, reason = should_accept_rewrite(base, answer, 1.3, [])
            self.assertFalse(accepted, answer)
            self.assertEqual(reason, "rewrite_too_short")
        accepted, _ = should_accept_rewrite(base, "好像判斷標點要出現在哪一個位置是足夠正確的，但是使用哪一個標點符號還是會有問題", 1.3, [])
        self.assertTrue(accepted)
        accepted, _ = should_accept_rewrite("呃我想說那個我們明天開會", "我們明天開會", 1.3, [])
        self.assertTrue(accepted, "removing fillers is still a valid rewrite")

    def test_rules_punctuation_does_not_split_a_clause_at_le_or_haiyou(self) -> None:
        self.assertEqual(apply_dictation_rules_rewrite("我昨天去了公司然後看到他", "zh-TW", "polished"), "我昨天去了公司，然後看到他")
        self.assertEqual(apply_dictation_rules_rewrite("為什麼它還有切換的問題", "zh-TW", "polished"), "為什麼它還有切換的問題")
        self.assertEqual(apply_dictation_rules_rewrite("這次你調整了什麼然後它的效果會更好", "zh-TW", "polished"), "這次你調整了什麼，然後它的效果會更好")

    def test_rules_punctuation_does_not_end_with_a_period_after_le(self) -> None:
        self.assertEqual(apply_dictation_rules_rewrite("已經做好了所以可以上線了", "zh-TW", "polished"), "已經做好了。所以可以上線了")

    def test_dictation_final_event_sets_fallback_reason_for_cloud_mode(self) -> None:
        event = build_dictation_final_event(
            "session-4",
            ["hello world"],
            10,
            80,
            rewrite_mode="rules-and-cloud",
        )
        self.assertEqual(event["finalText"], "hello world")
        self.assertEqual(event["rewriteBackend"], "cloud-llm")
        self.assertEqual(event["fallbackReason"], "cloud_llm_api_key_missing")

    def test_dictation_final_event_uses_groq_rewrite_when_configured(self) -> None:
        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc, tb):
                return False

            def read(self) -> bytes:
                return json.dumps({
                    "choices": [
                        {
                            "message": {
                                "content": json.dumps({
                                    "rewritten_text": "今天先確認語音輸入完成速度是否穩定，再決定要不要啟用潤稿。"
                                }, ensure_ascii=False)
                            }
                        }
                    ]
                }).encode("utf-8")

        with patch.object(sidecar_module.urllib.request, "urlopen", return_value=FakeResponse()):
            event = build_dictation_final_event(
                "session-4b",
                ["今天先確認語音輸入完成速度是否穩定再決定要不要啟用潤稿"],
                10,
                80,
                rewrite_mode="rules-and-cloud",
                source_lang="zh-TW",
                output_style="polished",
                cloud_api_key="gsk_test",
                cloud_model="qwen/qwen3-32b",
            )

        self.assertEqual(event["rewriteBackend"], "cloud-llm")
        self.assertTrue(event["rewriteApplied"])
        self.assertFalse(event["finalText"].endswith("。"))

    def test_dictation_final_event_sets_fallback_reason_for_local_llm_mode(self) -> None:
        event = build_dictation_final_event(
            "session-5",
            ["hello world"],
            10,
            80,
            rewrite_mode="rules-and-local-llm",
        )
        self.assertEqual(event["finalText"], "hello world")
        self.assertEqual(event["rewriteBackend"], "local-llm")
        self.assertEqual(event["fallbackReason"], "local_llm_model_missing")

    def test_local_llm_prompt_preserves_sayit_style_constraints(self) -> None:
        prompt = build_local_llm_rewrite_prompt(
            literal_transcript="um chat g p t works",
            vocabulary_context="- Claude Code: Anthropic AI coding agent\n- Codex: OpenAI coding agent",
            personal_glossary="Claude Code\nCodex\nGemini CLI",
            proper_noun_correction_enabled=True,
            source_lang="zh",
            output_style="polished",
        )
        self.assertIn("deterministic dictation cleanup engine", prompt)
        self.assertIn("Do not add facts", prompt)
        self.assertIn("Do not expand fragments into complete ideas", prompt)
        self.assertIn("Fix obvious speech-recognition mistakes", prompt)
        self.assertIn("Prefer the most natural and fluent wording", prompt)
        self.assertIn("Claude Code", prompt)
        self.assertIn("Codex", prompt)
        self.assertIn("Personal glossary", prompt)
        self.assertIn("Proper noun correction", prompt)

    @patch.dict("sidecar.os.environ", {"BICAPTION_LOCAL_LLM_PYTHON": "/custom/python"}, clear=False)
    def test_local_llm_python_bin_prefers_env(self) -> None:
        self.assertEqual(get_local_llm_python_bin(), "/custom/python")

    @patch.dict("sidecar.os.environ", {}, clear=True)
    @patch("sidecar.os.path.exists")
    @patch("sidecar.sys.executable", "/Users/test/.venv/bin/python")
    def test_local_llm_python_bin_uses_current_python_when_available(self, exists_mock) -> None:
        exists_mock.return_value = False
        self.assertEqual(get_local_llm_python_bin(), "/Users/test/.venv/bin/python")

    @patch.dict("sidecar.os.environ", {}, clear=True)
    @patch("sidecar.os.path.exists")
    @patch("sidecar.sys.executable", "/Applications/BiCaption.app/Contents/MacOS/bicaption-sidecar")
    def test_local_llm_python_bin_falls_back_to_project_venv(self, exists_mock) -> None:
        exists_mock.side_effect = lambda path: path.endswith(".venv/bin/python")
        self.assertTrue(get_local_llm_python_bin().endswith(".venv/bin/python"))

    def test_local_llm_provider_reports_missing_model(self) -> None:
        provider = LocalLlmRewriteProvider("/tmp/non-existent-rewriter.py")
        result = provider.rewrite("hello", "hello", "zh", "polished", 1.3, [])
        self.assertFalse(result.applied)
        self.assertEqual(result.backend, "local-llm")
        self.assertEqual(result.fallback_reason, "local_llm_model_missing")

    def test_personal_glossary_does_not_force_all_terms_into_every_rewrite(self) -> None:
        class FakeProvider:
            backend = "cloud-llm"

            def rewrite(self, literal_transcript, text, source_lang, output_style, max_expansion_ratio, protected_terms, **kwargs):
                return DictationRewriteResult(
                    text="我常用的三種 Agent 是 Codex、Gemini CLI 和 Claude Code",
                    backend="cloud-llm",
                    applied=True,
                )

        with patch.object(sidecar_module, "get_dictation_rewrite_provider", return_value=FakeProvider()):
            event = build_dictation_final_event(
                "session-6",
                ["我常用的三種 Agent 是 CC Jamila C L I 跟 count"],
                10,
                80,
                rewrite_mode="rules-and-cloud",
                output_style="literal",
                proper_noun_correction_enabled=True,
                personal_glossary="Claude Code\nCodex\nGemini CLI",
                cloud_api_key="test-key",
            )
        self.assertEqual(event["finalText"], "我常用的三種 Agent 是 Codex、Gemini CLI 和 Claude Code")
        self.assertTrue(event["rewriteApplied"])

    def test_local_llm_rewrite_skips_short_polished_text(self) -> None:
        self.assertTrue(should_use_local_llm_rewrite("ChatGPT works", "polished", True, "Claude Code"))
        self.assertTrue(should_use_local_llm_rewrite("今天我們先確認語音輸入完成速度是否穩定，再決定要不要啟用潤稿。", "polished", True, "Claude Code"))
        self.assertTrue(should_use_local_llm_rewrite("今天測試 Claude", "literal", True, "Claude Code"))
        self.assertFalse(should_use_local_llm_rewrite("今天測試", "literal", False, ""))

    def test_local_llm_max_tokens_scales_with_input_length(self) -> None:
        self.assertEqual(get_local_llm_max_tokens("短句"), 48)
        self.assertGreater(get_local_llm_max_tokens("今天我們先確認語音輸入完成速度是否穩定，再決定要不要啟用潤稿。"), 48)
        self.assertLessEqual(get_local_llm_max_tokens("a" * 500), 160)

    @patch.object(LocalLlmRewriteProvider, "_get_or_load_model", side_effect=subprocess.TimeoutExpired(cmd="rewriter", timeout=2.5))
    def test_local_llm_provider_reports_timeout(self, _loader) -> None:
        provider = LocalLlmRewriteProvider("/tmp/rewriter.py")
        result = provider.rewrite(
            "今天我們先確認語音輸入完成速度是否穩定，再決定要不要啟用潤稿。",
            "今天我們先確認語音輸入完成速度是否穩定，再決定要不要啟用潤稿。",
            "zh",
            "polished",
            1.3,
            [],
            local_model="mlx-community/Qwen2.5-3B-Instruct-4bit",
        )
        self.assertFalse(result.applied)
        self.assertEqual(result.fallback_reason, "local_llm_timeout")

    @patch.dict(sys.modules, {
        "mlx_lm": types.SimpleNamespace(
            generate=lambda *args, **kwargs: "ChatGPT works",
        ),
    }, clear=False)
    @patch.object(LocalLlmRewriteProvider, "_get_or_load_model")
    def test_local_llm_provider_accepts_valid_mlx_lm_response(self, load_mock) -> None:
        tokenizer = types.SimpleNamespace(
            apply_chat_template=lambda messages, tokenize=False, add_generation_prompt=True: "prompt",
        )
        load_mock.return_value = (object(), tokenizer)
        provider = LocalLlmRewriteProvider("/tmp/rewriter.py")
        result = provider.rewrite(
            "um chat g p t works",
            "ChatGPT works",
            "zh",
            "polished",
            1.3,
            ["ChatGPT"],
            local_model="mlx-community/Qwen2.5-3B-Instruct-4bit",
        )
        self.assertEqual(result.text, "ChatGPT works")
        self.assertEqual(result.backend, "local-llm")

class _FakeSpeech:
    def __init__(self, start: int, samples) -> None:
        self.start = start
        self.samples = samples


class _FakeVad:
    """Stands in for sherpa_onnx.VoiceActivityDetector with preset completed segments."""

    def __init__(self, segments: list[tuple[int, int]]) -> None:
        self._planned = list(segments)
        self.history = None

    def accept_waveform(self, window) -> None:
        pass

    def bind(self, segmenter) -> None:
        self.history = segmenter

    def empty(self) -> bool:
        return not self._planned

    @property
    def front(self) -> _FakeSpeech:
        start, length = self._planned[0]
        audio = self.history._audio(start, start + length)
        return _FakeSpeech(start, list(audio))

    def pop(self) -> None:
        self._planned.pop(0)


def _make_segmenter(segments: list[tuple[int, int]], pre_roll_ms: int) -> "sidecar_module.VadSegmenter":
    segmenter = object.__new__(sidecar_module.VadSegmenter)
    segmenter.vad = _FakeVad(segments)
    segmenter.vad.bind(segmenter)
    segmenter.vad_window = 512
    segmenter.pre_roll_samples = int(16_000 * pre_roll_ms / 1000)
    segmenter._pending = np.zeros(0, dtype=np.float32)
    segmenter._history = []
    segmenter._history_start = 0
    segmenter._history_size = 0
    segmenter._origin_ms = None
    segmenter._last_end = 0
    return segmenter


@unittest.skipUnless(HAS_REAL_NUMPY, "requires real numpy")
class VadSegmenterTest(unittest.TestCase):
    def test_segment_timestamps_follow_speech_position_not_emit_time(self) -> None:
        segmenter = _make_segmenter([(8_000, 4_000)], pre_roll_ms=0)
        segments = segmenter.feed(np.arange(32_000, dtype=np.float32), 5_000)
        self.assertEqual(len(segments), 1)
        self.assertEqual(segments[0].start_ms, 5_500)
        self.assertEqual(segments[0].end_ms, 5_750)
        self.assertEqual(segments[0].samples.size, 4_000)

    def test_pre_roll_prepends_audio_before_speech_start(self) -> None:
        segmenter = _make_segmenter([(8_000, 4_000)], pre_roll_ms=200)
        segment = segmenter.feed(np.arange(32_000, dtype=np.float32), 0)[0]
        self.assertEqual(segment.samples[0], 4_800)
        self.assertEqual(segment.samples.size, 7_200)
        self.assertEqual(segment.speech_samples, 4_000)
        self.assertEqual(segment.start_ms, 500)

    def test_pre_roll_never_repeats_previous_segment_audio(self) -> None:
        segmenter = _make_segmenter([(8_000, 4_000), (13_000, 2_000)], pre_roll_ms=200)
        first, second = segmenter.feed(np.arange(32_000, dtype=np.float32), 0)
        self.assertEqual(first.samples[-1], 11_999)
        self.assertEqual(second.samples[0], 12_000)
        self.assertEqual(second.samples.size, 3_000)

    def _prob_segmenter(self, probs: list[float], **kwargs) -> "sidecar_module.ProbVadSegmenter":
        segmenter = object.__new__(sidecar_module.ProbVadSegmenter)
        segmenter.vad_window = 512
        segmenter.threshold = 0.25
        segmenter.neg_threshold = 0.10
        segmenter.min_silence_samples = kwargs.get("min_silence_samples", 16 * 512)
        segmenter.min_speech_samples = 1_600
        segmenter.max_speech_samples = kwargs.get("max_speech_samples", 10 ** 9)
        segmenter.min_silence_at_max_samples = 3 * 512 - 1
        segmenter.split_at_longest_pause = True
        segmenter.end_pad_samples = kwargs.get("end_pad_samples", 0)
        segmenter.pre_roll_samples = 0
        segmenter._pending = np.zeros(0, dtype=np.float32)
        segmenter._history = []
        segmenter._history_start = 0
        segmenter._history_size = 0
        segmenter._origin_ms = None
        segmenter._last_end = 0
        segmenter._cursor = 0
        segmenter._triggered = False
        segmenter._start = 0
        segmenter._temp_end = 0
        segmenter._possible_ends = []
        segmenter._ready = []
        scripted = iter(probs)
        segmenter._prob = lambda window: next(scripted)
        return segmenter

    def test_prob_segmenter_cuts_long_speech_at_longest_pause(self) -> None:
        # speech 20 windows, pause 4, speech 10, pause 8, speech 40 -> max length reached during the last run
        probs = [0.9] * 20 + [0.05] * 4 + [0.9] * 10 + [0.05] * 8 + [0.9] * 40 + [0.0] * 20
        segmenter = self._prob_segmenter(probs, max_speech_samples=60 * 512)
        audio = np.arange(len(probs) * 512, dtype=np.float32)
        segments = segmenter.feed(audio, 0) + segmenter.flush()
        first = segments[0]
        self.assertEqual(first.start_ms, 0)
        self.assertEqual(first.end_ms, 34 * 512 * 1000 // 16_000)  # ends where the 8-window pause starts
        self.assertEqual(segments[1].start_ms, 42 * 512 * 1000 // 16_000)  # resumes after that pause

    def test_prob_segmenter_end_padding_stops_at_next_segment(self) -> None:
        probs = [0.9] * 20 + [0.05] * 20 + [0.9] * 20 + [0.0] * 30
        segmenter = self._prob_segmenter(probs, end_pad_samples=4_800)  # 300 ms, longer than the gap
        audio = np.arange(len(probs) * 512, dtype=np.float32)
        first, second = segmenter.feed(audio, 0) + segmenter.flush()
        self.assertEqual(first.end_ms, 20 * 512 * 1000 // 16_000)  # timestamp excludes the padding
        self.assertEqual(first.samples[-1], 20 * 512 + 4_800 - 1)  # padding is included in the audio
        self.assertGreaterEqual(second.samples[0], first.samples[-1] + 1)

    def test_dictation_cuts_vad_segments_at_short_pause(self) -> None:
        dictation = types.SimpleNamespace(mode="dictation", partial_stable_ms=600)
        meeting = types.SimpleNamespace(mode="meeting", partial_stable_ms=600)
        short = types.SimpleNamespace(mode="dictation", partial_stable_ms=200)
        self.assertAlmostEqual(sidecar_module.vad_silence_seconds(dictation), sidecar_module.DICTATION_VAD_SILENCE_MS / 1000)
        self.assertAlmostEqual(sidecar_module.vad_silence_seconds(meeting), 0.6)
        self.assertAlmostEqual(sidecar_module.vad_silence_seconds(short), 0.2)

    def test_vad_segmenter_falls_back_when_probability_vad_cannot_load(self) -> None:
        with patch.object(sidecar_module, "ProbVadSegmenter", side_effect=RuntimeError("bad model")), \
                patch.object(sidecar_module, "VadSegmenter", return_value="sherpa") as fallback:
            self.assertEqual(sidecar_module.make_vad_segmenter(0.5), "sherpa")
        fallback.assert_called_once_with(0.5)


if __name__ == "__main__":
    unittest.main()
