"""Letting go while the model loads, what the always-open microphone follows and when it closes, and how the process ends."""
import io
import json
import os
import threading
import time
import unittest
from unittest.mock import patch

from python.tests.test_sidecar import sidecar_module as sidecar

np = sidecar.np


class Stream:
    def __init__(self, device, hang=False):
        self.device, self.hang = device, hang
        self.closed = False
        self.release = threading.Event()

    def start(self):
        pass

    def stop(self):
        if self.hang:
            self.release.wait()

    def close(self):
        self.closed = True


class Lines:
    """A stdin that is written to while the command loop runs."""

    def __init__(self):
        self.read_end, self.write_end = os.pipe()
        self.reader = os.fdopen(self.read_end, 'r')
        self.writer = os.fdopen(self.write_end, 'w')

    def send(self, command, payload=None):
        self.writer.write(json.dumps({'command': command, 'payload': payload or {}}) + '\n')
        self.writer.flush()

    def __iter__(self):
        return iter(self.reader.readline, '')


class Base(unittest.TestCase):
    def setUp(self):
        self.events, self.streams = [], []
        self.hang = False
        self.hub = sidecar.WarmMicHub(stream_factory=self.open_stream)
        for patcher in (patch.object(sidecar, 'emit', self.events.append),
                        patch.object(sidecar, 'WARM_MIC', self.hub),
                        patch.object(sidecar, 'AUDIO_CLOSE_TIMEOUT_SECONDS', 0.2),
                        patch.object(sidecar, 'system_default_input_id', lambda: 7)):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(sidecar.AUDIO_HUNG.clear)
        self.addCleanup(lambda: [stream.release.set() for stream in self.streams])
        self.app = sidecar.SidecarApp()

    def open_stream(self, callback, device):
        stream = Stream(device, self.hang)
        self.streams.append(stream)
        return stream

    def speak(self, value):
        self.hub._callback(np.full((1024, 1), value, dtype=np.float32), 1024, None, None)

    def wait_for(self, check):
        end = time.monotonic() + 3
        while not check() and time.monotonic() < end:
            time.sleep(0.01)
        return check()


class WarmMicTests(Base):
    def test_going_back_to_the_system_default_leaves_the_chosen_device_at_once(self):
        fake = type('sd', (), {
            'query_devices': staticmethod(lambda *a: [{'name': 'built-in', 'max_input_channels': 1},
                                                      {'name': 'headset', 'max_input_channels': 1}]),
            'query_hostapis': staticmethod(lambda *a: {'default_input_device': 0}),
            '_terminate': staticmethod(lambda: None), '_initialize': staticmethod(lambda: None)})
        with patch.object(sidecar, 'sd', fake):
            self.app.set_warm_mic({'enabled': True, 'deviceId': 'headset'})
            self.app.set_warm_mic({'enabled': True, 'deviceId': sidecar.SYSTEM_DEFAULT_DEVICE_ID})
            self.assertEqual(self.hub.device_index, 0)
            self.app.set_warm_mic({'enabled': True, 'deviceId': sidecar.SYSTEM_DEFAULT_DEVICE_ID})
        self.assertEqual(len(self.streams), 2, 'an unchanged default is not reopened')

    def test_turning_it_off_closes_the_stream(self):
        self.hub.start(1)
        self.app.set_warm_mic({'enabled': False})
        self.assertTrue(self.streams[0].closed)

    def test_turning_it_off_during_a_meeting_closes_it_at_once(self):
        self.hub.start(1)
        self.app.active = True
        self.app.capture = type('Capture', (), {'_warm_attached': False})()
        self.app.set_warm_mic({'enabled': False})
        self.assertTrue(self.streams[0].closed)

    def test_a_dictation_using_it_keeps_it_until_it_lets_go(self):
        self.hub.wanted = True
        self.hub.start(1)
        with patch.object(sidecar, 'resolve_device', lambda *a, **k: 1):
            capture = sidecar.AudioCapture('1', 400, use_warm_mic=True)
        capture.start()
        self.app.active, self.app.capture = True, capture
        self.app.set_warm_mic({'enabled': False})
        self.assertFalse(self.streams[0].closed)
        capture.stop()
        self.assertTrue(self.streams[0].closed)


class Transcriber:
    def __init__(self):
        self.heard = []

    def feed_audio(self, samples, base_time_ms):
        self.heard.append(np.copy(samples))
        return []

    def flush(self, base_time_ms):
        return []


class ReleaseDuringLoadTests(Base):
    def test_letting_go_stops_listening_although_the_model_is_still_loading(self):
        loaded, transcriber, lines = threading.Event(), Transcriber(), Lines()
        self.addCleanup(loaded.set)

        def slow_load(config):
            loaded.wait(10)
            return transcriber

        self.hub.wanted = True
        self.hub.start(1)
        with patch.object(sidecar, 'resolve_device', lambda *a, **k: 1), \
                patch.object(sidecar, 'get_streaming_transcriber', slow_load), \
                patch.object(sidecar.sys, 'stdin', lines):
            loop = threading.Thread(target=self.app.run, daemon=True)
            loop.start()
            lines.send('start_session', {'mode': 'dictation', 'sessionId': 's', 'deviceId': '1', 'translateModel': 'disabled'})
            self.assertTrue(self.wait_for(lambda: self.hub._feed is not None))
            self.speak(0.25)
            lines.send('stop_session')
            self.assertTrue(self.wait_for(lambda: self.hub._feed is None), 'detached while the load is still running')
            self.speak(0.75)
            loaded.set()
            self.assertTrue(self.wait_for(lambda: any(e.get('type') == 'session_stopped_ack' for e in self.events)))
            lines.writer.close()
            loop.join(5)
        heard = np.concatenate(transcriber.heard)
        self.assertIn(0.25, heard, 'what was said before letting go is kept')
        self.assertNotIn(0.75, heard)


class ProcessExitTests(Base):
    def test_the_process_ends_when_the_audio_system_is_stuck(self):
        class Exited(BaseException):
            pass

        def exit_now(code):
            raise Exited(code)

        self.hang = True
        self.hub.start(1)
        with patch.object(sidecar.os, '_exit', exit_now), \
                patch.object(sidecar.sys, 'stdin', io.StringIO('{"command": "set_warm_mic", "payload": {"enabled": false}}\n')):
            with self.assertRaises(Exited) as raised:
                self.app.run()
        self.assertEqual(raised.exception.args, (sidecar.AUDIO_HUNG_EXIT_CODE,))


class PreloadSwitchTests(Base):
    def test_switching_engine_releases_the_other_model_and_a_superseded_load_is_skipped(self):
        order, gate = [], threading.Event()
        self.addCleanup(gate.set)
        releases = {name: patch.object(sidecar, f'release_idle_{name}', lambda ttl=None, n=name: order.append(f'release {n}'))
                    for name in ('tea_asr_model', 'breeze_gguf_model', 'sensevoice_recognizer')}

        def model(stt_model):
            def load():
                order.append(f'load {stt_model}')
                gate.wait(5)
            return (False, load) if stt_model else None

        for patcher in releases.values():
            patcher.start()
            self.addCleanup(patcher.stop)
        with patch.object(sidecar, '_dictation_model_to_load', model):
            threads = []
            for name in ('tea-asr', 'breeze-gguf', 'sensevoice'):
                self.app.preload_model({'sttModel': name})
                threads.append(self.app.preload_thread)
                time.sleep(0.05)
            gate.set()
            for thread in threads:
                thread.join(5)
        self.assertEqual([entry for entry in order if entry.startswith('load')], ['load tea-asr', 'load sensevoice'])
        self.assertIn('release tea_asr_model', order)


if __name__ == '__main__':
    unittest.main()
