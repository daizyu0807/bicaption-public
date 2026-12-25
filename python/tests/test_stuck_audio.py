"""A native audio stop that never returns, and the one-stream rule for the always-open dictation microphone."""
import threading
import time
import unittest
from unittest.mock import patch

from python.tests.test_sidecar import sidecar_module as sidecar


class FakeStream:
    def __init__(self, hang=False):
        self.release = threading.Event()
        self.hang = hang
        self.started = False
        self.closed = False

    def start(self):
        self.started = True

    def stop(self):
        if self.hang:
            self.release.wait()

    def close(self):
        self.closed = True


class StuckStreamTests(unittest.TestCase):
    def setUp(self):
        self.streams = []
        self.events = []
        for patcher in (patch.object(sidecar, 'emit', self.events.append),
                        patch.object(sidecar, 'AUDIO_CLOSE_TIMEOUT_SECONDS', 0.2)):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(sidecar.AUDIO_HUNG.clear)
        self.addCleanup(lambda: [stream.release.set() for stream in self.streams])

    def stream(self, hang=False):
        stream = FakeStream(hang)
        self.streams.append(stream)
        return stream

    def within(self, seconds, action):
        thread = threading.Thread(target=action, daemon=True)
        thread.start()
        thread.join(seconds)
        self.assertFalse(thread.is_alive(), 'stopping must not block the command loop')

    def test_a_capture_stop_that_never_returns_is_given_up_on(self):
        capture = sidecar.AudioCapture.__new__(sidecar.AudioCapture)
        capture._use_sck = False
        capture._warm_attached = False
        capture.stream, capture.output_stream = self.stream(hang=True), None
        capture._sck_pipe_fd = None
        capture._sck_proc = None
        self.within(2, capture.stop)
        self.assertTrue(sidecar.AUDIO_HUNG.is_set())

    def test_a_warm_microphone_stop_that_never_returns_is_given_up_on(self):
        hub = sidecar.WarmMicHub(stream_factory=lambda cb, dev: self.stream(hang=True))
        hub.start(1)
        self.within(2, hub.stop)
        self.assertTrue(sidecar.AUDIO_HUNG.is_set())
        with self.assertRaises(RuntimeError):
            hub.start(1)

    def test_a_clean_stop_closes_the_stream(self):
        hub = sidecar.WarmMicHub(stream_factory=lambda cb, dev: self.stream())
        hub.start(1)
        hub.stop()
        self.assertTrue(self.streams[0].closed)
        self.assertFalse(sidecar.AUDIO_HUNG.is_set())


class OneWarmStreamTests(unittest.TestCase):
    def setUp(self):
        self.streams = []
        self.reinitialised = []
        self.default_id = 7
        self.hub = sidecar.WarmMicHub(stream_factory=self._open)
        for patcher in (patch.object(sidecar, 'WARM_MIC', self.hub),
                        patch.object(sidecar, 'emit', lambda event: None),
                        patch.object(sidecar, 'system_default_input_id', lambda: self.default_id),
                        patch.object(sidecar.sd, '_terminate', lambda: self.reinitialised.append(
                            [s.closed for s in self.streams]), create=True),
                        patch.object(sidecar.sd, '_initialize', lambda: None, create=True),
                        patch.object(sidecar.sd, 'query_hostapis', lambda *_: {'default_input_device': 1}, create=True),
                        patch.object(sidecar.sd, 'query_devices', lambda *_: [{}, {'name': 'mic', 'max_input_channels': 1}],
                                     create=True)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def _open(self, callback, device):
        stream = FakeStream()
        self.streams.append(stream)
        return stream

    def warm(self):
        app = sidecar.SidecarApp.__new__(sidecar.SidecarApp)
        app.active = False
        app.set_warm_mic({'enabled': True, 'deviceId': sidecar.SYSTEM_DEFAULT_DEVICE_ID})

    def test_asking_twice_keeps_one_live_stream(self):
        self.warm()
        self.warm()
        self.assertEqual(len(self.streams), 1)
        self.assertFalse(self.streams[0].closed)
        self.assertEqual(len(self.reinitialised), 1, 'PortAudio is not re-initialised under an open stream')

    def test_resolving_the_default_for_a_dictation_reuses_it(self):
        self.warm()
        self.assertEqual(sidecar.resolve_device(sidecar.SYSTEM_DEFAULT_DEVICE_ID), 1)
        self.assertEqual(len(self.reinitialised), 1)
        self.assertTrue(self.hub.is_ready_for(1))

    def test_a_changed_default_closes_the_stream_before_re_initialising(self):
        self.warm()
        self.default_id = 8
        self.warm()
        self.assertEqual(self.reinitialised[-1], [True])
        self.assertEqual(len(self.streams), 2)

    def test_a_setting_that_arrives_during_a_session_waits_for_it_to_end(self):
        app = sidecar.SidecarApp.__new__(sidecar.SidecarApp)
        app.active = True
        app.set_warm_mic({'enabled': True, 'deviceId': sidecar.SYSTEM_DEFAULT_DEVICE_ID})
        self.assertEqual((self.streams, self.reinitialised), ([], []))


if __name__ == '__main__':
    unittest.main()
