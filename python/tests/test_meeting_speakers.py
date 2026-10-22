import types
import unittest
from unittest.mock import patch

import numpy as np

from python.tests.test_sidecar import sidecar_module as sidecar


class SpeakerClustererTests(unittest.TestCase):
    def test_a_new_voice_starts_a_new_speaker_and_a_returning_voice_rejoins_its_own(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.5)
        a, b = [1.0, 0.1, 0.0], [0.0, 0.1, 1.0]
        self.assertEqual([clusterer.assign(v, 4.0) for v in (a, b, a, b, a)], [0, 1, 0, 1, 0])
        self.assertEqual(len(clusterer.centroids), 2)

    def test_slightly_different_clips_of_one_voice_stay_together(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.5)
        rng = np.random.default_rng(0)
        base = np.array([1.0, 0.5, -0.2, 0.3])
        indexes = [clusterer.assign(base + rng.normal(0, 0.05, 4), 4.0) for _ in range(10)]
        self.assertEqual(set(indexes), {0})

    def test_the_speaker_count_is_capped_and_extra_voices_join_the_closest(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.99, max_speakers=2)
        vectors = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.1, 0.9, 0.0]]
        indexes = [clusterer.assign(v, 4.0) for v in vectors]
        self.assertEqual(indexes[:2], [0, 1])
        self.assertIn(indexes[2], (0, 1))
        self.assertEqual(indexes[3], 1)
        self.assertEqual(len(clusterer.centroids), 2)


class ConfigDefaultTests(unittest.TestCase):
    def test_the_session_default_threshold_matches_the_clusterer_default(self):
        self.assertEqual(sidecar.SessionConfig.__dataclass_fields__["meeting_diarization_threshold"].default,
                         sidecar.MEETING_SPEAKER_THRESHOLD)


class ClustererDiagnosticsTests(unittest.TestCase):
    def test_it_reports_the_best_similarity_and_whether_a_speaker_was_created(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.5)
        clusterer.assign([1.0, 0.0], 4.0)
        self.assertIsNone(clusterer.last_similarity)
        self.assertTrue(clusterer.last_created)
        clusterer.assign([0.9, 0.1], 4.0)
        self.assertGreater(clusterer.last_similarity, 0.9)
        self.assertFalse(clusterer.last_created)
        clusterer.assign([0.0, 1.0], 4.0)
        self.assertLess(clusterer.last_similarity, 0.2)
        self.assertTrue(clusterer.last_created)


class ClustererDecisionTests(unittest.TestCase):
    def test_a_borderline_clip_does_not_flip_the_speaker_but_a_clear_one_does(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.5)
        a, b = np.array([1.0, 0.0]), np.array([0.0, 1.0])
        clusterer.assign(a, 4.0)
        clusterer.assign(b, 4.0)
        clusterer.assign(a, 4.0)  # back to A
        # Equally close to both (cosine ~0.7): keep A instead of flipping on noise.
        self.assertEqual(clusterer.assign(np.array([0.7, 0.7]), 3.0), 0)
        # Clearly B.
        self.assertEqual(clusterer.assign(np.array([0.1, 1.0]), 3.0), 1)

    def test_short_clips_never_start_a_speaker_or_move_a_centroid(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.5)
        clusterer.assign(np.array([1.0, 0.0]), 4.0)
        before = clusterer.centroids[0].copy()
        self.assertEqual(clusterer.assign_short(np.array([0.0, 1.0])), 0)  # nobody else known, so no new speaker
        self.assertEqual(len(clusterer.centroids), 1)
        self.assertTrue(np.allclose(clusterer.centroids[0], before))

    def test_a_short_clip_switches_only_with_strong_evidence_and_a_margin(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.5)
        clusterer.assign(np.array([1.0, 0.0]), 4.0)
        clusterer.assign(np.array([0.0, 1.0]), 4.0)  # B is current
        self.assertEqual(clusterer.assign_short(np.array([0.6, 0.55])), 1)  # barely A: stay with B
        self.assertEqual(clusterer.assign_short(np.array([1.0, 0.1])), 0)   # clearly A

    def test_short_or_unconfident_clips_do_not_refine_a_voice_model(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.5)
        for _ in range(3):
            clusterer.assign(np.array([1.0, 0.0]), 4.0)
        before = clusterer.centroids[0].copy()
        clusterer.assign(np.array([0.7, 0.7]), 1.5)  # too short to refine
        clusterer.assign(np.array([0.6, 0.8]), 4.0)  # long but not similar enough to refine
        self.assertTrue(np.allclose(clusterer.centroids[0], before))


class NewSpeakerEvidenceTests(unittest.TestCase):
    """Two people must not turn into six: short or merely 'a bit different' clips never start a speaker."""

    def test_a_short_clip_never_starts_a_speaker_however_different_it_sounds(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.6)
        clusterer.assign(np.array([1.0, 0.0]), 4.0)
        for seconds in (1.3, 2.0, 2.9):
            clusterer.assign(np.array([0.0, 1.0]), seconds)
        self.assertEqual(len(clusterer.centroids), 1)

    def test_a_long_clip_that_is_only_somewhat_different_stays_with_the_known_speaker(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.6)
        clusterer.assign(np.array([1.0, 0.0]), 4.0)
        self.assertEqual(clusterer.assign(np.array([0.55, 0.835]), 4.0), 0)  # cosine 0.55, in the grey zone
        self.assertEqual(len(clusterer.centroids), 1)

    def test_a_long_clip_that_is_clearly_someone_else_starts_a_speaker(self):
        clusterer = sidecar.SpeakerClusterer(threshold=0.6)
        clusterer.assign(np.array([1.0, 0.0]), 4.0)
        self.assertEqual(clusterer.assign(np.array([0.2, 0.98]), 3.0), 1)
        self.assertEqual(len(clusterer.centroids), 2)

    def test_the_logged_spurious_clips_no_longer_multiply_speakers(self):
        # (seconds, best similarity) of the clips that created speakers 2-6 in a real two-person recording.
        clusterer = sidecar.SpeakerClusterer(threshold=0.6)
        clusterer.assign(np.array([1.0, 0.0]), 6.0)
        for seconds, similarity in ((1.3, 0.37), (3.7, 0.55), (2.4, 0.52), (1.7, 0.41), (2.5, 0.51), (1.6, 0.58)):
            vector = np.array([similarity, (1 - similarity ** 2) ** 0.5])
            clusterer.assign(vector, seconds)
        self.assertEqual(len(clusterer.centroids), 1)


def noisy(base, rng, scale=0.15):
    return np.asarray(base, dtype=np.float32) + rng.normal(0, scale, len(base)).astype(np.float32)


class ReclusterTests(unittest.TestCase):
    """The end-of-meeting pass: all clips in view, so one voice stays one speaker however the live pass wandered."""

    def setUp(self):
        self.rng = np.random.default_rng(1)
        self.a = [1.0, 0.0, 0.0, 0.0]
        self.b = [0.0, 1.0, 0.0, 0.0]
        self.c = [0.0, 0.0, 1.0, 0.0]

    def clips(self, pattern, seconds=4.0):
        bases = {"a": self.a, "b": self.b, "c": self.c}
        return [(noisy(bases[key], self.rng), seconds) for key in pattern]

    def test_two_voices_come_out_as_two_speakers_numbered_by_first_appearance(self):
        labels = sidecar.recluster_meeting_speakers(self.clips("abababba"))
        self.assertEqual(labels, [0, 1, 0, 1, 0, 1, 1, 0])

    def test_one_voice_that_the_live_pass_split_comes_back_together(self):
        labels = sidecar.recluster_meeting_speakers(self.clips("aaaaaaaa"))
        self.assertEqual(set(labels), {0})

    def test_a_stray_short_cluster_that_resembles_someone_is_merged_away(self):
        clips = self.clips("aaaaabbbbb")
        clips.insert(3, (noisy([0.6, 0.55, 0.3, 0.0], self.rng, 0.02), 2.0))  # one odd clip, similar to both
        labels = sidecar.recluster_meeting_speakers(clips)
        self.assertEqual(len(set(labels)), 2)

    def test_a_real_third_voice_with_enough_speech_stays(self):
        labels = sidecar.recluster_meeting_speakers(self.clips("aabbccaabbcc"))
        self.assertEqual(len(set(labels)), 3)

    def test_the_expected_count_is_an_upper_bound(self):
        clips = self.clips("aabbccaabbcc")
        self.assertEqual(len(set(sidecar.recluster_meeting_speakers(clips, expected_speakers=2))), 2)
        self.assertEqual(len(set(sidecar.recluster_meeting_speakers(clips, expected_speakers=5))), 3)  # never invents speakers

    def test_a_brief_real_speaker_survives_when_the_expected_count_asks_for_them(self):
        clips = self.clips("aaaabbbb") + [(noisy(self.c, self.rng), 2.5)]
        self.assertEqual(len(set(sidecar.recluster_meeting_speakers(clips, expected_speakers=3))), 3)

    def test_short_clips_join_the_closest_speaker_and_the_shortest_follow_the_previous_clip(self):
        clips = self.clips("aaaabbbb")
        clips.insert(4, (noisy(self.b, self.rng), 1.5))   # between the voices, but sounds like B
        clips.insert(1, (None, 0.5))                       # too short to embed: stays with the clip before it
        labels = sidecar.recluster_meeting_speakers(clips)
        self.assertEqual(labels[1], labels[0])
        self.assertEqual(labels[5], 1)

    def test_a_very_long_meeting_is_regrouped_in_bounded_time(self):
        import time
        rng = np.random.default_rng(5)
        clips = [(noisy(self.a if i % 2 else self.b, rng, 0.2), 3.0 + (i % 7) * 0.1) for i in range(1500)]
        started = time.time()
        labels = sidecar.recluster_meeting_speakers(clips)
        self.assertLess(time.time() - started, 8.0)
        self.assertEqual(len(labels), 1500)
        self.assertEqual(len(set(labels)), 2)

    def test_an_interjection_switches_speaker_only_on_strong_evidence(self):
        # A short "okay" from B in the middle of A's turn is B when it clearly sounds like B, and stays with A when it is ambiguous.
        clips = self.clips("aaaa") + [(noisy(self.b, self.rng, 0.02), 0.8)] + self.clips("aaaabbbb")
        labels = sidecar.recluster_meeting_speakers(clips)
        self.assertEqual(labels[4], 1)
        ambiguous = self.clips("aaaa") + [(np.array([0.7, 0.55, 0.0, 0.0]), 0.8)] + self.clips("aaaabbbb")
        self.assertEqual(sidecar.recluster_meeting_speakers(ambiguous)[4], 0)

    def test_nothing_reliable_means_one_speaker(self):
        self.assertEqual(sidecar.recluster_meeting_speakers([(None, 1.0), (noisy(self.a, self.rng), 1.0)]), [0, 0])
        self.assertEqual(sidecar.recluster_meeting_speakers([]), [])


class StableNumberTests(unittest.TestCase):
    def test_a_final_cluster_keeps_the_live_number_it_overlaps_most(self):
        # Live pass: speakers 0 and 1; the final pass numbers them the other way round.
        numbered = sidecar.stable_speaker_numbers([0, 0, 1, 1, 1], [1, 1, 0, 0, 0], [3.0, 3.0, 4.0, 4.0, 4.0])
        self.assertEqual(numbered, [0, 0, 1, 1, 1])

    def test_a_cluster_with_no_live_match_takes_the_lowest_free_number(self):
        numbered = sidecar.stable_speaker_numbers([0, 0, 0, 0], [0, 0, 1, 1], [5.0, 5.0, 2.0, 2.0])
        self.assertEqual(numbered, [0, 0, 1, 1])


class FinalizeMeetingTests(unittest.TestCase):
    def test_the_meeting_stop_relabels_clips_and_later_translations_use_the_final_labels(self):
        app = make_app()
        app.config.meeting_expected_speakers = 0
        app.config.mode = "meeting"
        rng = np.random.default_rng(3)
        a, b = np.array([1.0, 0.0, 0.0]), np.array([0.0, 1.0, 0.0])
        # The live pass wrongly gave the third and fifth clip new numbers; the vectors say they are A and B again.
        plan = [(a, 0), (b, 1), (a, 2), (b, 3), (a, 4), (b, 3)]
        for number, (vector, live) in enumerate(plan):
            app.meeting_speaker_log.append({
                "segment_id": f"system:seg-{number}", "source": "system", "start_ms": number * 5000, "end_ms": number * 5000 + 4000,
                "seconds": 4.0, "vector": vector + rng.normal(0, 0.05, 3), "live_index": live})
        emitted = []
        with patch.object(sidecar, "emit", side_effect=emitted.append):
            app._finalize_meeting_speakers()
        event = [e for e in emitted if e.get("type") == "meeting_speakers_relabeled"][0]
        ids = [entry["speakerId"] for entry in event["entries"]]
        # Voice B was mostly live speaker 4 (index 3), so its id keeps that number, but the label simply counts: 遠端 2.
        self.assertEqual(ids, ["system", "system-4", "system", "system-4", "system", "system-4"])
        self.assertEqual([entry["speakerLabel"] for entry in event["entries"]][:2], ["遠端", "遠端 2"])
        self.assertEqual(len({entry["turnId"] for entry in event["entries"]}), 6)  # alternating speakers: every clip its own turn
        # A translation that arrives after the meeting ended carries the final labels, not the live ones.
        late = sidecar.MeetingChunk(
            chunk=chunk("seg-2", 10000, 0.1), source="system", turn_id="turn-9", speaker_id="system-3", speaker_label="遠端 3")
        with patch.object(sidecar, "emit", side_effect=emitted.append):
            app._emit_meeting_chunk(late, "翻譯")
        self.assertEqual(emitted[-1]["speakerId"], "system")

    def test_nothing_happens_when_the_feature_is_off_or_the_meeting_was_empty(self):
        for app in (make_app(enabled=False), make_app()):
            emitted = []
            with patch.object(sidecar, "emit", side_effect=emitted.append):
                app._finalize_meeting_speakers()
            self.assertEqual(emitted, [])


class FakeEmbedder:
    """Maps a clip's mean amplitude to a direction: 0.1 is voice A, 0.3 is voice B."""

    def __init__(self, path):
        self.path = path

    def embed(self, audio):
        return np.array([1.0, 0.0]) if float(np.mean(audio)) < 0.2 else np.array([0.0, 1.0])


def make_app(enabled=True, model_path="model.onnx"):
    app = sidecar.SidecarApp()
    app.config = types.SimpleNamespace(
        meeting_dictionary_text="", meeting_diarization_enabled=enabled, meeting_speaker_model_path=model_path,
        meeting_speaker_labels_enabled=True, meeting_microphone_label="我方", meeting_system_label="遠端",
        meeting_local_speaker_verification_enabled=False, meeting_local_speaker_profile_id="",
        source_lang="zh-TW", target_lang="zh-TW", translate_model="disabled", session_id="m1",
    )
    return app


def chunk(segment_id, start_ms, level, seconds=4.0):
    return sidecar.TranscriptChunk(
        mode="meeting", session_id="m1", segment_id=segment_id, source_text="測試", started_at_ms=start_ms,
        ended_at_ms=start_ms + int(seconds * 1000), confidence=0.9, detected_lang="zh",
        audio=np.full(int(sidecar.SAMPLE_RATE * seconds), level, dtype=np.float32),
    )


def run(app, chunks, source="system"):
    emitted = []
    with patch.object(sidecar, "emit", side_effect=emitted.append):
        for item in chunks:
            app._emit_chunk_from_source(item, source)
    return [event for event in emitted if event.get("type") == "meeting_caption"], emitted


class MeetingSpeakerWiringTests(unittest.TestCase):
    def test_two_voices_in_one_source_get_separate_labels_ids_and_turns(self):
        with patch.object(sidecar, "SpeakerEmbedder", FakeEmbedder):
            events, _ = run(make_app(), [chunk("a1", 0, 0.1), chunk("b1", 2500, 0.3), chunk("a2", 5000, 0.1)])
        self.assertEqual([e["speakerLabel"] for e in events], ["遠端", "遠端 2", "遠端"])
        self.assertEqual([e["speakerId"] for e in events], ["system", "system-2", "system"])
        self.assertEqual(len({e["turnId"] for e in events}), 3)

    def test_the_same_voice_keeps_one_turn_when_the_pause_is_short(self):
        with patch.object(sidecar, "SpeakerEmbedder", FakeEmbedder):
            events, _ = run(make_app(), [chunk("a1", 0, 0.1), chunk("a2", 2300, 0.1)])
        self.assertEqual([e["speakerLabel"] for e in events], ["遠端", "遠端"])
        self.assertEqual(events[0]["turnId"], events[1]["turnId"])

    def test_a_short_interjection_that_clearly_sounds_like_a_known_speaker_gets_that_speaker(self):
        with patch.object(sidecar, "SpeakerEmbedder", FakeEmbedder):
            events, _ = run(make_app(), [chunk("a1", 0, 0.1), chunk("b1", 2500, 0.3), chunk("x", 5000, 0.1, seconds=0.5)])
        self.assertEqual([e["speakerLabel"] for e in events], ["遠端", "遠端 2", "遠端"])

    def test_an_ambiguous_short_clip_continues_the_previous_speaker(self):
        class Ambiguous(FakeEmbedder):
            def embed(self, audio):
                return np.array([0.5, 0.5]) if len(audio) < sidecar.MEETING_SPEAKER_MIN_SAMPLES else super().embed(audio)

        with patch.object(sidecar, "SpeakerEmbedder", Ambiguous):
            events, _ = run(make_app(), [chunk("a1", 0, 0.1), chunk("b1", 2500, 0.3), chunk("x", 5000, 0.1, seconds=0.5)])
        self.assertEqual([e["speakerLabel"] for e in events], ["遠端", "遠端 2", "遠端 2"])

    def test_a_clip_too_short_to_embed_never_changes_the_speaker(self):
        with patch.object(sidecar, "SpeakerEmbedder", FakeEmbedder):
            events, _ = run(make_app(), [chunk("a1", 0, 0.1), chunk("b1", 2500, 0.3), chunk("x", 5000, 0.1, seconds=0.2)])
        self.assertEqual([e["speakerLabel"] for e in events], ["遠端", "遠端 2", "遠端 2"])

    def test_each_source_is_clustered_on_its_own(self):
        app = make_app()
        with patch.object(sidecar, "SpeakerEmbedder", FakeEmbedder):
            system, _ = run(app, [chunk("s1", 0, 0.3)], source="system")
            mic, _ = run(app, [chunk("m1", 0, 0.1)], source="microphone")
        self.assertEqual(system[0]["speakerLabel"], "遠端")
        self.assertEqual(mic[0]["speakerLabel"], "我方")

    def test_the_session_threshold_decides_how_readily_a_new_speaker_starts(self):
        # A new speaker needs a similarity below (threshold - 0.1): 0.55 is not low enough at 0.6, but is at 0.72.
        class SlightlyDifferent(FakeEmbedder):
            def embed(self, audio):
                return np.array([1.0, 0.0]) if float(np.mean(audio)) < 0.2 else np.array([0.55, 0.835])  # cosine ~0.55 to voice A

        for threshold, expected in ((0.6, ["遠端", "遠端"]), (0.72, ["遠端", "遠端 2"])):
            app = make_app()
            app.config.meeting_diarization_threshold = threshold
            with patch.object(sidecar, "SpeakerEmbedder", SlightlyDifferent):
                events, _ = run(app, [chunk("a1", 0, 0.1), chunk("b1", 2500, 0.3)])
            self.assertEqual([e["speakerLabel"] for e in events], expected, threshold)

    def test_disabled_or_without_a_model_the_labels_stay_source_only(self):
        for app in (make_app(enabled=False), make_app(model_path="")):
            with patch.object(sidecar, "SpeakerEmbedder", FakeEmbedder):
                events, _ = run(app, [chunk("a1", 0, 0.1), chunk("b1", 2500, 0.3)])
            self.assertEqual([e["speakerLabel"] for e in events], ["遠端", "遠端"])

    def test_an_unloadable_model_reports_once_and_falls_back_to_source_labels(self):
        def broken(path):
            raise RuntimeError("bad model")

        app = make_app()
        with patch.object(sidecar, "SpeakerEmbedder", broken):
            events, emitted = run(app, [chunk("a1", 0, 0.1), chunk("b1", 2500, 0.3), chunk("a2", 5000, 0.1)])
        self.assertEqual([e["speakerLabel"] for e in events], ["遠端", "遠端", "遠端"])
        errors = [e for e in emitted if e.get("code") == "meeting_speaker_model_unavailable"]
        self.assertEqual(len(errors), 1)
        self.assertTrue(errors[0]["recoverable"])


if __name__ == "__main__":
    unittest.main()
