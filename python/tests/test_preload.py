"""Loading the dictation model in the background after the app starts, and saying so while a press waits for it."""
import os
import queue
import tempfile
import threading
import unittest
from unittest.mock import patch

from python.tests.test_sidecar import sidecar_module as sidecar


class Model:
    loads = 0

    def __init__(self, path):
        type(self).loads += 1
        self.gate.wait(5)

    def new_session(self, vocabulary=None):
        return object()

    def in_use(self):
        return False

    def close(self):
        pass


class PreloadTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.gate = threading.Event()
        Model.loads, Model.gate = 0, self.gate
        with tempfile.NamedTemporaryFile(delete=False) as file:
            self.path = file.name
        self.addCleanup(os.unlink, self.path)
        for patcher in (patch.object(sidecar, 'emit', self.events.append),
                        patch.object(sidecar, 'TeaAsrModel', Model),
                        patch.object(sidecar, 'tea_asr_model_path', lambda: self.path),
                        patch.object(sidecar, '_close_model_at_exit', lambda model: None)):
            patcher.start()
            self.addCleanup(patcher.stop)
        sidecar.reset_tea_asr_model_cache()
        self.addCleanup(sidecar.reset_tea_asr_model_cache)
        self.addCleanup(self.gate.set)
        self.app = sidecar.SidecarApp()

    def preload(self, stt_model='tea-asr'):
        self.app.preload_model({'sttModel': stt_model})
        return self.app.preload_thread

    def test_preloading_does_not_hold_up_the_command_loop_and_a_press_joins_the_same_load(self):
        thread = self.preload()
        self.assertTrue(thread.is_alive(), 'still loading, yet the command returned')
        press = threading.Thread(target=sidecar.get_tea_asr_model, daemon=True)
        press.start()
        self.gate.set()
        thread.join(5)
        press.join(5)
        self.assertEqual(Model.loads, 1)

    def test_nothing_is_loaded_during_a_session_without_the_file_or_for_a_cloud_engine(self):
        self.app.active = True
        self.assertIsNone(self.preload())
        self.app.active = False
        self.assertIsNone(self.preload('groq-whisper'))
        self.assertIsNone(self.preload('apple-stt'))
        with patch.object(sidecar, 'tea_asr_model_path', lambda: self.path + '.absent'):
            self.assertIsNone(self.preload())
        self.assertEqual(Model.loads, 0)

    def test_a_preloaded_model_is_released_after_the_usual_idle_time(self):
        self.gate.set()
        self.preload().join(5)
        self.assertFalse(sidecar.release_idle_tea_asr_model())
        self.assertTrue(sidecar.release_idle_tea_asr_model(0))

    def record(self):
        outer = self

        class Capture:
            level = 0.0

            def __init__(self, *args, **kwargs):
                self.queue = queue.Queue()

            def start(self):
                pass

            def stop(self):
                pass

            def drain(self):
                return sidecar.np.zeros(0)

        with patch.object(sidecar, 'AudioCapture', Capture), \
                patch.object(sidecar, 'get_streaming_transcriber', lambda config: object()), \
                patch.object(sidecar.SidecarApp, '_stream_loop', lambda app: None):
            outer.app.start_session({'mode': 'dictation', 'sessionId': 's', 'sttModel': 'tea-asr', 'translateModel': 'disabled'})
        outer.app.active = False
        return [e['detail'] for e in outer.events if e.get('type') == 'dictation_state' and e.get('state') == 'recording']

    def test_recording_says_the_model_is_still_loading(self):
        self.assertEqual(self.record(), ['model_loading'])

    def test_recording_is_plain_once_the_model_is_loaded(self):
        self.gate.set()
        sidecar.get_tea_asr_model()
        self.assertEqual(self.record(), ['Dictation session started'])


if __name__ == '__main__':
    unittest.main()
