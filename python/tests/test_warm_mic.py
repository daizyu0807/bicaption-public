import unittest

import numpy as np

from python.tests.test_sidecar import sidecar_module as sidecar


class FakeStream:
    def __init__(self):
        self.started = False
        self.closed = False

    def start(self):
        self.started = True

    def stop(self):
        pass

    def close(self):
        self.closed = True


def make_hub():
    streams = []
    callbacks = []

    def factory(callback, device):
        stream = FakeStream()
        streams.append((stream, device))
        callbacks.append(callback)
        return stream

    hub = sidecar.WarmMicHub(stream_factory=factory)
    return hub, streams, callbacks


def push(hub, value, blocks=1):
    for _ in range(blocks):
        hub._callback(np.full((hub.BLOCKSIZE, 1), value, dtype=np.float32), hub.BLOCKSIZE, None, None)


class WarmMicHubTest(unittest.TestCase):
    def test_attach_replays_only_the_recent_pre_roll_then_streams_live_blocks(self):
        hub, _streams, _ = make_hub()
        hub.start(3)
        push(hub, 0.1, blocks=30)  # far more than the pre-roll holds
        got = []
        replayed = hub.attach(got.append)
        max_samples = hub._ring.maxlen * hub.BLOCKSIZE
        self.assertEqual(replayed, max_samples)
        self.assertLessEqual(replayed * 1000 / sidecar.SAMPLE_RATE, hub.PRE_ROLL_MS + 64)
        push(hub, 0.5)
        self.assertEqual(len(got), hub._ring.maxlen + 1)
        self.assertAlmostEqual(float(got[-1][0]), 0.5)

    def test_audio_is_not_replayed_into_the_next_session(self):
        hub, _streams, _ = make_hub()
        hub.start(3)
        push(hub, 0.1, blocks=3)
        first = []
        hub.attach(first.append)
        push(hub, 0.9, blocks=2)  # spoken during the first session
        hub.detach()
        second = []
        self.assertEqual(hub.attach(second.append), 0)
        self.assertEqual(second, [])

    def test_ready_only_for_the_running_device_and_while_fresh(self):
        hub, _streams, _ = make_hub()
        self.assertFalse(hub.is_ready_for(3))
        hub.start(3)
        self.assertTrue(hub.is_ready_for(3))
        self.assertFalse(hub.is_ready_for(4))
        hub._last_block_at -= hub.STALE_AFTER_SECONDS + 1
        self.assertFalse(hub.is_ready_for(3))

    def test_restart_on_another_device_closes_the_old_stream_and_stop_clears_everything(self):
        hub, streams, _ = make_hub()
        hub.start(3)
        hub.start(3)
        self.assertEqual(len(streams), 1)
        hub.start(5)
        self.assertTrue(streams[0][0].closed)
        self.assertEqual(streams[1][1], 5)
        hub.stop()
        self.assertTrue(streams[1][0].closed)
        self.assertFalse(hub.is_ready_for(5))

    def test_a_feed_gets_pre_roll_and_live_blocks_until_it_detaches(self):
        hub, _streams, _ = make_hub()
        hub.start(3)
        push(hub, 0.2, blocks=4)
        got = []
        hub.attach(got.append)
        push(hub, 0.7)
        self.assertEqual(len(got), 5)
        hub.detach()
        push(hub, 0.7)
        self.assertEqual(len(got), 5)


if __name__ == "__main__":
    unittest.main()
