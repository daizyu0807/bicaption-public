import types
import unittest
from unittest.mock import patch

import numpy as np

from python.tests.test_sidecar import sidecar_module as sidecar


def make_app(mode="meeting", active=True):
    app = sidecar.SidecarApp()
    app.active = active
    app.config = types.SimpleNamespace(
        mode=mode, session_id="m1", meeting_source_mode="microphone", meeting_diarization_enabled=False,
        partial_stable_ms=80, source_lang="zh-TW", target_lang="zh-TW", translate_model="disabled",
    )
    return app


class PauseCommandTests(unittest.TestCase):
    def test_pausing_and_resuming_announce_the_state_once(self):
        app = make_app()
        emitted = []
        with patch.object(sidecar, "emit", side_effect=emitted.append):
            app.set_meeting_paused(True)
            app.set_meeting_paused(True)   # already paused: nothing more to say
            app.set_meeting_paused(False)
            app.set_meeting_paused(False)
        self.assertEqual([e["state"] for e in emitted], ["paused", "streaming"])
        self.assertFalse(app.meeting_paused)

    def test_it_only_applies_to_an_active_meeting(self):
        for app in (make_app(active=False), make_app(mode="subtitle")):
            emitted = []
            with patch.object(sidecar, "emit", side_effect=emitted.append):
                app.set_meeting_paused(True)
            self.assertEqual(emitted, [])
            self.assertFalse(app.meeting_paused)

    def test_a_recognizer_that_cannot_resume_refuses_to_pause(self):
        app = make_app()
        app.meeting_mic_transcriber = sidecar.AppleSttTranscriber.__new__(sidecar.AppleSttTranscriber)
        emitted = []
        with patch.object(sidecar, "emit", side_effect=emitted.append):
            app.set_meeting_paused(True)
        self.assertFalse(app.meeting_paused)
        self.assertEqual(emitted[0]["code"], "meeting_pause_unsupported")
        self.assertTrue(emitted[0]["recoverable"])

    def test_settings_applied_during_a_pause_do_not_report_streaming(self):
        app = make_app()
        app.meeting_paused = True
        emitted = []
        with patch.object(sidecar, "emit", side_effect=emitted.append):
            app.update_session({"mode": "meeting", "sourceLang": "en"})
        self.assertEqual(emitted[-1]["state"], "paused")


class PauseLoopTests(unittest.TestCase):
    def run_one_pass(self, paused):
        app = make_app()
        app.meeting_paused = paused
        fed, written = [], []

        class Capture:
            def drain_primary(self_inner):
                app.stop_event.set()  # one pass of the loop body, then it exits
                return np.full(1600, 0.5, dtype=np.float32)

            def drain_output(self_inner):
                return np.zeros(0, dtype=np.float32)

        app.capture = Capture()
        app.meeting_mic_transcriber = object()
        app.meeting_system_transcriber = None
        app._append_meeting_audio = lambda source, audio: written.append((source, float(np.abs(audio).max()) if audio.size else 0.0))
        app._emit_metrics = lambda *a, **k: None
        app._feed_meeting_transcriber = lambda source, incoming, transcriber, start: fed.append((source, float(np.abs(incoming).max()) if incoming.size else 0.0))
        with patch.object(sidecar, "emit", lambda event: None), patch.object(sidecar.time, "sleep", lambda s: None):
            app._run_meeting_stream_loop()
        return fed, written

    def test_while_listening_the_audio_reaches_the_recognizer_and_the_recording(self):
        fed, written = self.run_one_pass(paused=False)
        self.assertIn(("microphone", 0.5), fed)
        self.assertIn(("microphone", 0.5), written)

    def test_while_paused_silence_of_the_same_length_keeps_the_timeline_and_the_recording_in_sync(self):
        fed, written = self.run_one_pass(paused=True)
        self.assertIn(("microphone", 0.0), fed)
        self.assertNotIn(("microphone", 0.5), fed)
        self.assertNotIn(("microphone", 0.5), written)


if __name__ == "__main__":
    unittest.main()
