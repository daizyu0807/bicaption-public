#!/usr/bin/env python3
from __future__ import annotations

import argparse
import base64
import dataclasses
import collections
import ctypes
import functools
import importlib
import json
import math
import multiprocessing
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import atexit
import gc
import time
import traceback
import types
import uuid
import urllib.error
import urllib.request
import wave
import difflib
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import sounddevice as sd
from opencc import OpenCC
import sherpa_onnx
from apple_helper_launch import launch_apple_helper
from dictation_local_fix import local_dictation_text
from trace_log import append_trace, describe_error_body, private_text, private_texts, trace_content_enabled
from zh_convert import convert_recognized, variant_partners

SAMPLE_RATE = 16_000
CHANNELS = 1
TRANSLATION_BATCH_WINDOW_MS = 220
SHORT_SEGMENT_WORDS = 4
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
MODEL_BASE_DIR = os.environ.get("BICAPTION_MODEL_DIR", SCRIPT_DIR)
SENSEVOICE_MODEL_DIR = os.path.join(MODEL_BASE_DIR, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17")
SILERO_VAD_MODEL = os.path.join(MODEL_BASE_DIR, "silero_vad.onnx")
# Prefer the .app-bundled binary so ScreenCaptureKit's XPC connection stays
# alive (bare CLI binaries get "application connection interrupted" on macOS 15+).
# Dev mode: project_root/AppleSTTHelper.app/Contents/MacOS/apple-stt
# Production: BiCaption.app/Contents/Resources/AppleSTTHelper.app/Contents/MacOS/apple-stt
def _resolve_apple_stt_bin() -> str:
    _helper_bin = os.path.join("AppleSTTHelper.app", "Contents", "MacOS", "apple-stt")
    candidates = [
        os.path.join(os.path.dirname(SCRIPT_DIR), _helper_bin),  # dev: project_root/
    ]
    if getattr(sys, "frozen", False):
        # production: PyInstaller onedir code runs from Resources/sidecar/_internal/,
        # while the helper app lives next to sidecar/ under Resources/.
        resources_dir = os.path.dirname(os.path.dirname(SCRIPT_DIR))
        candidates.insert(0, os.path.join(resources_dir, _helper_bin))
    for p in candidates:
        if os.path.isfile(p):
            return p
    return os.path.join(SCRIPT_DIR, "apple-stt")  # bare binary fallback

APPLE_STT_BIN = _resolve_apple_stt_bin()
if getattr(sys, "frozen", False):
    LOCAL_LLM_REWRITE_BIN = os.path.join(sys._MEIPASS, "local-llm-rewrite.py")
else:
    LOCAL_LLM_REWRITE_BIN = os.path.join(SCRIPT_DIR, "local-llm-rewrite.py")
DEFAULT_EMIT_CONTEXT = {
    "mode": "subtitle",
    "sessionId": "bootstrap",
}
_emit_context = dict(DEFAULT_EMIT_CONTEXT)
TRACE_PATH = os.environ.get("BICAPTION_TRACE_PATH", "").strip()
LOCAL_SPEAKER_PROFILE_ID = "meeting-local-speaker"
LOCAL_SPEAKER_MIN_ENROLL_SECONDS = 5.0
LOCAL_SPEAKER_MATCH_THRESHOLD = 0.82
LOCAL_SPEAKER_MIN_RUNTIME_SPEECH_RATIO = 0.2
LOCAL_SPEAKER_MIN_ENROLL_SPEECH_RATIO = 0.5
LOCAL_SPEAKER_MIN_PEAK_LEVEL = 0.02
LOCAL_SPEAKER_MIN_RMS_LEVEL = 0.008
MEETING_SYSTEM_HISTORY_WINDOW_MS = 60_000
MEETING_DUPLICATE_WINDOW_MS = 2500
MEETING_DUPLICATE_MIN_WORDS = 4
MEETING_DUPLICATE_OVERLAP_RATIO = 0.8
MEETING_DUPLICATE_TEXT_SIMILARITY = 0.78
MEETING_DUPLICATE_HISTORY_COVERAGE = 0.72
FALLBACK_FFMPEG_DIRS = (
    "/opt/homebrew/bin",
    "/usr/local/bin",
)
METRICS_EMIT_INTERVAL_MS = 200


def app_version() -> str:
    """Electron passes the app's version; a sidecar run by hand from the source tree reads package.json."""
    version = os.environ.get("BICAPTION_APP_VERSION", "").strip()
    if version:
        return version
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "package.json"), encoding="utf-8") as handle:
            return str(json.load(handle)["version"])
    except (OSError, ValueError, KeyError):
        return "unknown"


def trace_debug(message: str) -> None:
    if not TRACE_PATH:
        return
    append_trace(TRACE_PATH, f"{time.strftime('%Y-%m-%dT%H:%M:%S')} [python-sidecar] {message}")


DICTATION_AUDIO_DIR_ENV = "BICAPTION_SAVE_DICTATION_AUDIO_DIR"


def maybe_save_dictation_debug_audio(session_id: str, audio: np.ndarray, literal_text: str) -> str | None:
    """Opt-in debugging aid: keep what the microphone heard so a mis-recognition can be replayed through other engines.
    Does nothing unless BICAPTION_SAVE_DICTATION_AUDIO_DIR is set; files never leave the machine."""
    directory = os.environ.get(DICTATION_AUDIO_DIR_ENV, "").strip()
    if not directory or audio is None or audio.size == 0:
        return None
    try:
        os.makedirs(directory, exist_ok=True)
        stem = os.path.join(directory, f"{time.strftime('%Y%m%d-%H%M%S')}-{session_id[:8]}")
        pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype(np.int16)
        with wave.open(stem + ".wav", "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(SAMPLE_RATE)
            handle.writeframes(pcm.tobytes())
        with open(stem + ".json", "w", encoding="utf-8") as handle:
            json.dump({"session": session_id, "literal": literal_text, "seconds": audio.size / SAMPLE_RATE}, handle, ensure_ascii=False)
        return stem + ".wav"
    except OSError as error:
        trace_debug(f"saving dictation debug audio failed: {error}")
        return None


def _truncate_trace_text(text: str, limit: int = 80) -> str:
    normalized = normalize_text(text)
    if len(normalized) <= limit:
        return normalized
    return normalized[:limit] + "..."


def trace_dictation_debug(event_type: str, **payload: Any) -> None:
    if not TRACE_PATH:
        return
    record = {
        "type": event_type,
        "sessionId": _emit_context.get("sessionId", ""),
        "mode": _emit_context.get("mode", ""),
        **payload,
    }
    if not trace_content_enabled():
        for key in [name for name in record if name.endswith(("Text", "Preview"))]:
            record[key.replace("Text", "Chars").replace("Preview", "Chars")] = len(record.pop(key))
    trace_debug("dictation_debug " + json.dumps(record, ensure_ascii=False, sort_keys=True))


def emit(event: dict[str, Any]) -> None:
    event.setdefault("mode", _emit_context["mode"])
    event.setdefault("sessionId", _emit_context["sessionId"])
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def set_emit_context(mode: str, session_id: str) -> None:
    _emit_context["mode"] = mode
    _emit_context["sessionId"] = session_id


def now_ms() -> int:
    return int(time.time() * 1000)


def normalize_text(text: str) -> str:
    return " ".join(text.strip().split())


def normalize_dictation_final_text(text: str, output_style: str) -> str:
    normalized = normalize_text(strip_pause_boundary_markers(text))
    if output_style != "polished" or not normalized:
        return normalized
    return re.sub(r"[。．｡]+$", "", normalized)


def clamp(value: float, minimum: float, maximum: float) -> float:
    return max(minimum, min(maximum, value))


def format_meeting_recording_timestamp(timestamp_ms: int) -> str:
    return time.strftime("%y%m%d_%H%M", time.localtime(timestamp_ms / 1000))


def get_meeting_recording_sources(meeting_source_mode: str) -> list[str]:
    if meeting_source_mode == "microphone":
        return ["microphone"]
    if meeting_source_mode == "system-audio":
        return ["system"]
    return ["mix"]


def build_meeting_audio_path(directory: str, started_at_ms: int, source: str) -> str:
    stamp = format_meeting_recording_timestamp(started_at_ms)
    return os.path.join(directory, f"{stamp}_meeting_{source}.m4a")


def build_meeting_audio_temp_path(directory: str, started_at_ms: int, source: str) -> str:
    stamp = format_meeting_recording_timestamp(started_at_ms)
    return os.path.join(directory, f"{stamp}_meeting_{source}.wav")


def mix_meeting_audio_sources(microphone: np.ndarray, system: np.ndarray) -> np.ndarray:
    if microphone.size == 0:
        return np.copy(system)
    if system.size == 0:
        return np.copy(microphone)

    target_len = max(microphone.size, system.size)
    mixed = np.zeros(target_len, dtype=np.float32)
    mixed[:microphone.size] += microphone.astype(np.float32, copy=False)
    mixed[:system.size] += system.astype(np.float32, copy=False)
    mixed *= 0.5
    return np.clip(mixed, -1.0, 1.0)


def calculate_rms(samples: np.ndarray) -> float:
    if samples.size == 0:
        return 0.0
    return float(np.sqrt(np.mean(np.square(samples.astype(np.float32, copy=False)))))


MEETING_MIX_MAX_SKEW_SAMPLES = int(SAMPLE_RATE * 0.12)


def build_meeting_mix_chunk(
    pending_microphone: np.ndarray,
    pending_system: np.ndarray,
    incoming_microphone: np.ndarray,
    incoming_system: np.ndarray,
    max_skew_samples: int = MEETING_MIX_MAX_SKEW_SAMPLES,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    microphone = np.concatenate([pending_microphone, incoming_microphone]).astype(np.float32, copy=False)
    system = np.concatenate([pending_system, incoming_system]).astype(np.float32, copy=False)

    if microphone.size == 0 and system.size == 0:
        return np.zeros(0, dtype=np.float32), microphone, system

    overlap = min(microphone.size, system.size)
    output_parts: list[np.ndarray] = []
    if overlap > 0:
        output_parts.append(mix_meeting_audio_sources(microphone[:overlap], system[:overlap]))
        microphone = microphone[overlap:]
        system = system[overlap:]

    if microphone.size > max_skew_samples:
        flush_count = microphone.size - max_skew_samples
        output_parts.append(np.copy(microphone[:flush_count]))
        microphone = microphone[flush_count:]
    if system.size > max_skew_samples:
        flush_count = system.size - max_skew_samples
        output_parts.append(np.copy(system[:flush_count]))
        system = system[flush_count:]

    if not output_parts:
        return np.zeros(0, dtype=np.float32), microphone, system
    return np.concatenate(output_parts).astype(np.float32, copy=False), microphone, system


class StreamingLinearResampler:
    def __init__(self, input_rate: int, output_rate: int) -> None:
        self.input_rate = max(1, int(input_rate))
        self.output_rate = max(1, int(output_rate))
        self._step = self.input_rate / self.output_rate
        self._buffer = np.zeros(0, dtype=np.float32)
        self._next_position = 0.0

    def process(self, samples: np.ndarray) -> np.ndarray:
        if samples.size == 0:
            return np.zeros(0, dtype=np.float32)
        samples = samples.astype(np.float32, copy=False)
        if self.input_rate == self.output_rate:
            return np.copy(samples)

        if self._buffer.size == 0:
            self._buffer = np.copy(samples)
        else:
            self._buffer = np.concatenate([self._buffer, samples]).astype(np.float32, copy=False)

        if self._buffer.size < 2:
            return np.zeros(0, dtype=np.float32)

        max_position = self._buffer.size - 1
        positions = np.arange(self._next_position, max_position, self._step, dtype=np.float64)
        if positions.size == 0:
            self._trim_buffer()
            return np.zeros(0, dtype=np.float32)

        indices = np.floor(positions).astype(np.int64)
        fractional = positions - indices
        output = (
            self._buffer[indices] * (1.0 - fractional)
            + self._buffer[indices + 1] * fractional
        ).astype(np.float32, copy=False)

        self._next_position = float(positions[-1] + self._step)
        self._trim_buffer()
        return output

    def _trim_buffer(self) -> None:
        trim = max(0, int(math.floor(self._next_position)) - 1)
        if trim <= 0:
            return
        self._buffer = self._buffer[trim:]
        self._next_position -= trim


def build_child_process_env() -> dict[str, str]:
    env = os.environ.copy()
    
    # Ensure all HuggingFace and related environment variables are passed
    # This is critical for MLX to find models downloaded by the main process
    for key, value in os.environ.items():
        if key.startswith("HF_") or key.startswith("TRANSFORMERS_") or key.startswith("BICAPTION_"):
            env[key] = value

    path_entries: list[str] = []
    current_path = env.get("PATH", "")
    if current_path:
        path_entries.extend([entry for entry in current_path.split(os.pathsep) if entry])

    ffmpeg_path = shutil.which("ffmpeg")
    if ffmpeg_path:
        ffmpeg_dir = os.path.dirname(ffmpeg_path)
        if ffmpeg_dir:
            path_entries.insert(0, ffmpeg_dir)

    for fallback_dir in FALLBACK_FFMPEG_DIRS:
        if os.path.isdir(fallback_dir):
            path_entries.append(fallback_dir)

    deduped_path_entries: list[str] = []
    seen: set[str] = set()
    for entry in path_entries:
        if entry not in seen:
            deduped_path_entries.append(entry)
            seen.add(entry)

    env["PATH"] = os.pathsep.join(deduped_path_entries)
    return env


def transcode_meeting_audio_to_m4a(source_path: str, target_path: str) -> bool:
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin or not source_path or not os.path.isfile(source_path):
        return False
    try:
        subprocess.run(
            [
                ffmpeg_bin,
                "-y",
                "-i",
                source_path,
                "-vn",
                "-c:a",
                "aac",
                "-b:a",
                "48k",
                target_path,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=build_child_process_env(),
        )
        return os.path.isfile(target_path)
    except Exception as error:
        trace_debug(f"meeting audio transcode failed source={source_path} target={target_path} error={error}")
        return False


@dataclass
class SpeakerAudioQuality:
    valid: bool
    peak_level: float
    rms_level: float
    speech_ratio: float
    frame_count: int


@dataclass
class MeetingSpeakerMatchStats:
    attempted: int = 0
    verified: int = 0
    unverified: int = 0
    skipped_low_quality: int = 0
    skipped_fingerprint_unavailable: int = 0
    skipped_no_reference: int = 0
    confidence_sum: float = 0.0
    confidence_max: float = 0.0


def summarize_meeting_match_stats(stats: MeetingSpeakerMatchStats) -> str:
    average_confidence = stats.confidence_sum / stats.attempted if stats.attempted > 0 else 0.0
    return (
        "meeting speaker summary "
        f"attempted={stats.attempted} "
        f"verified={stats.verified} "
        f"unverified={stats.unverified} "
        f"skipped_low_quality={stats.skipped_low_quality} "
        f"skipped_fingerprint_unavailable={stats.skipped_fingerprint_unavailable} "
        f"skipped_no_reference={stats.skipped_no_reference} "
        f"avg_confidence={average_confidence:.3f} "
        f"max_confidence={stats.confidence_max:.3f}"
    )


def count_words(text: str) -> int:
    return len([token for token in re.split(r"\s+", normalize_text(text)) if token])


def count_transcript_units(text: str) -> int:
    normalized = normalize_text(text)
    if not normalized:
        return 0
    if re.search(r"\s", normalized):
        return count_words(normalized)
    cjk_chars = re.findall(r"[\u3400-\u4dbf\u4e00-\u9fff]", normalized)
    if len(cjk_chars) >= 2:
        return len(cjk_chars)
    return count_words(normalized)


def looks_like_garbage_text(text: str) -> bool:
    normalized = normalize_text(text)
    if not normalized:
        return True
    compact = normalized.replace(" ", "")
    if len(compact) < 4:
        return False
    if re.search(r"(.)\1{5,}", compact):
        return True
    if re.fullmatch(r"(?:[A-Za-z]-?){6,}", normalized):
        return True
    if normalized.count("-") >= 4 and len(set(compact.lower())) <= 4:
        return True
    return False


def make_segment_id(start_ms: int, end_ms: int) -> str:
    return f"seg-{round(start_ms / 100)}-{round(end_ms / 100)}"


def make_meeting_segment_id(source: str, segment_id: str) -> str:
    normalized_source = normalize_text(source).lower() or "unknown"
    normalized_segment_id = normalize_text(segment_id) or "segment"
    return f"{normalized_source}:{normalized_segment_id}"



def assess_speaker_audio(
    audio: np.ndarray,
    min_speech_ratio: float = LOCAL_SPEAKER_MIN_RUNTIME_SPEECH_RATIO,
) -> SpeakerAudioQuality:
    if audio.size < int(SAMPLE_RATE * 0.8):
        return SpeakerAudioQuality(False, 0.0, 0.0, 0.0, 0)
    samples = np.asarray(audio, dtype=np.float32)
    peak_level = float(np.max(np.abs(samples))) if samples.size else 0.0
    rms_level = float(np.sqrt(np.mean(np.square(samples)))) if samples.size else 0.0
    if peak_level < LOCAL_SPEAKER_MIN_PEAK_LEVEL or rms_level < LOCAL_SPEAKER_MIN_RMS_LEVEL:
        return SpeakerAudioQuality(False, peak_level, rms_level, 0.0, 0)
    frame_size = 512
    hop_size = 256
    if samples.size < frame_size:
        samples = np.pad(samples, (0, frame_size - samples.size))
    frame_rms: list[float] = []
    for start in range(0, max(1, samples.size - frame_size + 1), hop_size):
        frame = samples[start:start + frame_size]
        if frame.size < frame_size:
            frame = np.pad(frame, (0, frame_size - frame.size))
        frame_rms.append(float(np.sqrt(np.mean(np.square(frame)))))
    if not frame_rms:
        return SpeakerAudioQuality(False, peak_level, rms_level, 0.0, 0)
    frame_rms_np = np.asarray(frame_rms, dtype=np.float32)
    noise_floor = float(np.percentile(frame_rms_np, 20))
    speech_threshold = max(LOCAL_SPEAKER_MIN_RMS_LEVEL, noise_floor * 2.5, rms_level * 0.6)
    speech_ratio = float(np.mean(frame_rms_np >= speech_threshold))
    return SpeakerAudioQuality(
        speech_ratio >= min_speech_ratio,
        peak_level,
        rms_level,
        speech_ratio,
        int(frame_rms_np.size),
    )


def build_speaker_fingerprint(
    audio: np.ndarray,
    min_speech_ratio: float = LOCAL_SPEAKER_MIN_RUNTIME_SPEECH_RATIO,
) -> list[float] | None:
    if audio.size < int(SAMPLE_RATE * 0.8):
        return None
    samples = np.asarray(audio, dtype=np.float32)
    quality = assess_speaker_audio(samples, min_speech_ratio=min_speech_ratio)
    if not quality.valid:
        return None
    peak = quality.peak_level
    samples = samples / peak
    frame_size = 1024
    hop_size = 512
    if samples.size < frame_size:
        samples = np.pad(samples, (0, frame_size - samples.size))
    frame_count = 1 + max(0, (samples.size - frame_size) // hop_size)
    if frame_count <= 0:
        return None
    window = np.hanning(frame_size).astype(np.float32)
    band_edges_hz = [80, 180, 320, 500, 720, 1000, 1400, 1900, 2500, 3200, 4000]
    band_sums = np.zeros(len(band_edges_hz) - 1, dtype=np.float32)
    freq_bins = np.fft.rfftfreq(frame_size, d=1.0 / SAMPLE_RATE)
    for index in range(frame_count):
        start = index * hop_size
        frame = samples[start:start + frame_size]
        if frame.size < frame_size:
            frame = np.pad(frame, (0, frame_size - frame.size))
        spectrum = np.abs(np.fft.rfft(frame * window)).astype(np.float32)
        if not np.any(spectrum):
            continue
        for band_index, (low_hz, high_hz) in enumerate(zip(band_edges_hz[:-1], band_edges_hz[1:])):
            mask = (freq_bins >= low_hz) & (freq_bins < high_hz)
            if np.any(mask):
                band_sums[band_index] += float(np.mean(spectrum[mask]))
    if not np.any(band_sums):
        return None
    features = np.log1p(band_sums)
    features -= float(np.mean(features))
    norm = float(np.linalg.norm(features))
    if norm <= 1e-8:
        return None
    normalized = features / norm
    return [round(float(item), 6) for item in normalized.tolist()]


def serialize_speaker_fingerprint(features: list[float]) -> str:
    payload = json.dumps({"v": 1, "bands": features}, separators=(",", ":")).encode("utf-8")
    return base64.b64encode(payload).decode("ascii")


def parse_speaker_fingerprint(payload: str) -> list[float] | None:
    normalized = payload.strip()
    if not normalized:
        return None
    try:
        decoded = base64.b64decode(normalized.encode("ascii"))
        parsed = json.loads(decoded.decode("utf-8"))
    except Exception:
        return None
    bands = parsed.get("bands")
    if not isinstance(bands, list) or not bands:
        return None
    try:
        return [float(item) for item in bands]
    except (TypeError, ValueError):
        return None


def compare_speaker_fingerprints(reference: list[float] | None, candidate: list[float] | None) -> float:
    if not reference or not candidate or len(reference) != len(candidate):
        return 0.0
    ref = np.asarray(reference, dtype=np.float32)
    cand = np.asarray(candidate, dtype=np.float32)
    ref_norm = float(np.linalg.norm(ref))
    cand_norm = float(np.linalg.norm(cand))
    if ref_norm <= 1e-8 or cand_norm <= 1e-8:
        return 0.0
    similarity = float(np.dot(ref, cand) / (ref_norm * cand_norm))
    return clamp(similarity, 0.0, 1.0)


def enroll_local_speaker(device_id: str, duration_sec: float) -> dict[str, Any]:
    effective_duration = max(LOCAL_SPEAKER_MIN_ENROLL_SECONDS, duration_sec)
    capture = AudioCapture(device_id, 400)
    chunks: list[np.ndarray] = []
    started_at_ms = now_ms()
    try:
        capture.start()
        deadline = time.monotonic() + effective_duration
        while time.monotonic() < deadline:
            time.sleep(0.05)
            drained = capture.drain_primary()
            if drained.size > 0:
                chunks.append(np.copy(drained))
    finally:
        capture.stop()
    if not chunks:
        raise RuntimeError("No microphone audio was captured during enrollment.")
    audio = np.concatenate(chunks).astype(np.float32)
    quality = assess_speaker_audio(audio, min_speech_ratio=LOCAL_SPEAKER_MIN_ENROLL_SPEECH_RATIO)
    if not quality.valid:
        raise RuntimeError(
            "Enrollment audio did not contain enough clear speech. "
            f"speech_ratio={quality.speech_ratio:.2f} rms={quality.rms_level:.4f} peak={quality.peak_level:.4f}"
        )
    fingerprint_features = build_speaker_fingerprint(audio, min_speech_ratio=LOCAL_SPEAKER_MIN_ENROLL_SPEECH_RATIO)
    if fingerprint_features is None:
        raise RuntimeError("Enrollment audio was too short or too quiet to build a speaker fingerprint.")
    return {
        "profileId": LOCAL_SPEAKER_PROFILE_ID,
        "fingerprint": serialize_speaker_fingerprint(fingerprint_features),
        "sampleDurationMs": int(round(audio.size / SAMPLE_RATE * 1000)),
        "enrolledAtMs": started_at_ms,
        "speechRatio": round(quality.speech_ratio, 3),
        "qualityScore": round(clamp((quality.speech_ratio * 0.7) + min(1.0, quality.rms_level / 0.03) * 0.3, 0.0, 1.0), 3),
    }


def should_attempt_dictation_batch_fallback(
    stt_model: str,
    dictation_parts: list[str],
    max_input_level: float,
    buffered_sample_count: int,
) -> bool:
    trace_debug(
        f"should_attempt_batch_fallback: model={stt_model} parts={len(dictation_parts)} "
        f"max_level={max_input_level:.4f} samples={buffered_sample_count}"
    )
    if dictation_parts or buffered_sample_count <= 0:
        return False
    
    # The cloud engine always attempts when there is audio: it can hallucinate even on quiet audio.
    if stt_model.lower() == "groq-whisper":
        return buffered_sample_count >= (SAMPLE_RATE * 0.3) # At least 0.3s
        
    return max_input_level >= 0.05 # Lowered from 0.08


def build_dictation_state_event(state: str, detail: str | None = None) -> dict[str, Any]:
    event: dict[str, Any] = {
        "type": "dictation_state",
        "state": state,
    }
    if detail:
        event["detail"] = detail
    return event


def should_merge_dictation_fragment(previous: str, current: str) -> bool:
    previous_words = count_words(previous)
    current_words = count_words(current)
    if previous_words <= 0 or current_words <= 0:
        return False

    previous_ends_sentence = previous.rstrip().endswith((".", "!", "?", "。", "！", "？"))
    current_starts_lower = current[:1].islower()

    if current_words <= 4:
        return True
    if previous_words <= 2:
        return True
    if current_starts_lower and not previous_ends_sentence:
        return True
    if previous_words <= 6 and current_words <= 6 and not previous_ends_sentence:
        return True
    return False


def _get_dictation_fragment_text(fragment: str | DictationFragment) -> str:
    return fragment.text if isinstance(fragment, DictationFragment) else fragment


def _normalize_dictation_fragment(
    fragment: str | DictationFragment,
    fallback_started_at_ms: int = 0,
    fallback_ended_at_ms: int = 0,
) -> DictationFragment | None:
    raw_text = _get_dictation_fragment_text(fragment)
    normalized = normalize_text(raw_text)
    if not normalized:
        return None
    if isinstance(fragment, DictationFragment):
        return DictationFragment(
            text=normalized,
            started_at_ms=fragment.started_at_ms,
            ended_at_ms=fragment.ended_at_ms,
        )
    return DictationFragment(
        text=normalized,
        started_at_ms=fallback_started_at_ms,
        ended_at_ms=fallback_ended_at_ms,
    )


def append_dictation_fragment(
    transcript_parts: list[str | DictationFragment],
    fragment: str,
    started_at_ms: int = 0,
    ended_at_ms: int = 0,
) -> list[str | DictationFragment]:
    normalized = normalize_text(fragment)
    if not normalized:
        return transcript_parts
    use_structured_fragments = (
        started_at_ms > 0
        or ended_at_ms > 0
        or any(isinstance(part, DictationFragment) for part in transcript_parts)
    )
    if not use_structured_fragments:
        plain_parts = [str(part) for part in transcript_parts]
        if not plain_parts:
            transcript_parts.append(normalized)
            return transcript_parts
        if should_merge_dictation_fragment(plain_parts[-1], normalized):
            transcript_parts[-1] = normalize_text(f"{plain_parts[-1]} {normalized}")
        else:
            transcript_parts.append(normalized)
        return transcript_parts
    if not transcript_parts:
        transcript_parts.append(DictationFragment(normalized, started_at_ms, ended_at_ms))
        return transcript_parts

    previous_fragment = _normalize_dictation_fragment(transcript_parts[-1])
    if previous_fragment is None:
        transcript_parts[-1] = DictationFragment(normalized, started_at_ms, ended_at_ms)
        return transcript_parts

    has_explicit_timing = (
        previous_fragment.started_at_ms > 0
        or previous_fragment.ended_at_ms > 0
        or started_at_ms > 0
        or ended_at_ms > 0
    )
    if has_explicit_timing:
        if previous_fragment.ended_at_ms > 0 and started_at_ms > previous_fragment.ended_at_ms:
            transcript_parts.append(DictationFragment(normalized, started_at_ms, ended_at_ms))
            return transcript_parts

    if should_merge_dictation_fragment(previous_fragment.text, normalized):
        transcript_parts[-1] = DictationFragment(
            text=normalize_text(f"{previous_fragment.text} {normalized}"),
            started_at_ms=previous_fragment.started_at_ms,
            ended_at_ms=max(previous_fragment.ended_at_ms, ended_at_ms),
        )
    else:
        transcript_parts.append(DictationFragment(normalized, started_at_ms, ended_at_ms))
    return transcript_parts


def build_dictation_transcript_from_fragments(
    transcript_parts: list[str | DictationFragment],
    started_at_ms: int = 0,
    ended_at_ms: int = 0,
) -> tuple[str, list[DictationFragment]]:
    normalized_parts: list[DictationFragment] = []
    for part in transcript_parts:
        if isinstance(part, DictationFragment):
            append_dictation_fragment(
                normalized_parts,
                part.text,
                started_at_ms=part.started_at_ms,
                ended_at_ms=part.ended_at_ms,
            )
        else:
            append_dictation_fragment(
                normalized_parts,
                part,
                started_at_ms=started_at_ms,
                ended_at_ms=ended_at_ms,
            )

    if not normalized_parts:
        return "", []

    pieces: list[str] = [normalized_parts[0].text]
    for previous, current in zip(normalized_parts, normalized_parts[1:]):
        gap_ms = max(0, current.started_at_ms - previous.ended_at_ms)
        bucket = "none"
        marker = "space"
        if gap_ms >= DICTATION_PARAGRAPH_GAP_MS:
            bucket = "paragraph"
            marker = DICTATION_PARAGRAPH_BOUNDARY_MARKER
            pieces.append(DICTATION_PARAGRAPH_BOUNDARY_MARKER)
        elif gap_ms >= DICTATION_SENTENCE_GAP_MS:
            bucket = "sentence"
            marker = DICTATION_SENTENCE_BOUNDARY_MARKER
            pieces.append(DICTATION_SENTENCE_BOUNDARY_MARKER)
        elif gap_ms >= DICTATION_CLAUSE_GAP_MS:
            bucket = "clause"
            marker = DICTATION_CLAUSE_BOUNDARY_MARKER
            pieces.append(DICTATION_CLAUSE_BOUNDARY_MARKER)
        elif gap_ms >= DICTATION_HESITATION_GAP_MS:
            bucket = "hesitation"
            pieces.append(" ")
        else:
            pieces.append(" ")
        trace_dictation_debug(
            "gap_boundary",
            gapMs=gap_ms,
            bucket=bucket,
            marker=marker,
            previousText=_truncate_trace_text(previous.text),
            currentText=_truncate_trace_text(current.text),
        )
        pieces.append(current.text)
    return normalize_text("".join(pieces)), normalized_parts


@functools.lru_cache(maxsize=1)
def _simplifier() -> OpenCC:
    return OpenCC("t2s")


def _to_simplified(text: str) -> str:
    return _simplifier().convert(text)


def build_dictation_final_event(
    session_id: str,
    transcript_parts: list[str | DictationFragment],
    started_at_ms: int,
    ended_at_ms: int,
    convert_s2t: bool = False,
    opencc_s2t: OpenCC | None = None,
    rewrite_mode: str = "disabled",
    source_lang: str = "auto",
    output_style: str = "polished",
    initial_prompt_text: str = "",
    vocabulary_context: str = "",
    proper_noun_correction_enabled: bool = True,
    personal_glossary: str = "",
    cloud_api_key: str = "",
    cloud_model: str = "",
    cloud_prompt: str = "",
    max_rewrite_expansion_ratio: float = 1.3,
    local_llm_model: str = "",
    local_llm_runner: str = "",
    local_llm_prompt: str = "",
    dictionary_text: str = "",
) -> dict[str, Any]:
    transcript_with_boundaries, normalized_parts = build_dictation_transcript_from_fragments(
        transcript_parts,
        started_at_ms=started_at_ms,
        ended_at_ms=ended_at_ms,
    )
    transcript = normalize_text(
        transcript_with_boundaries
        .replace(DICTATION_PARAGRAPH_BOUNDARY_MARKER, " ")
        .replace(DICTATION_SENTENCE_BOUNDARY_MARKER, " ")
        .replace(DICTATION_CLAUSE_BOUNDARY_MARKER, " ")
    )
    if convert_s2t and opencc_s2t is not None and transcript:
        transcript = opencc_s2t.convert(transcript)
        transcript_with_boundaries = opencc_s2t.convert(transcript_with_boundaries)
    # The replacement table applies to every take, whatever polishes it afterwards.
    entries = parse_dictation_dictionary(dictionary_text)
    dictionary_result, matched_corrections = apply_dictation_dictionary(transcript, entries)
    transcript_with_boundaries, _ = apply_dictation_dictionary(transcript_with_boundaries, entries)
    final_text = dictionary_result
    rewrite_backend = "disabled"
    rewrite_applied = False
    fallback_reason: str | None = None
    # Personal glossary should guide the LLM, but it should not force every rewrite
    # to contain every glossary term. That would reject otherwise-good outputs.
    protected_terms: list[str] = []
    if rewrite_mode != "disabled":
        rules_result = RulesRewriteProvider().rewrite(
            transcript_with_boundaries,
            transcript_with_boundaries,
            source_lang,
            output_style,
            max_rewrite_expansion_ratio,
            protected_terms,
            vocabulary_context=vocabulary_context,
            proper_noun_correction_enabled=proper_noun_correction_enabled,
            personal_glossary=personal_glossary,
            local_model="",
            local_runner="",
            local_prompt="",
        )
        final_text = rules_result.text
        rewrite_backend = rules_result.backend
        rewrite_applied = rules_result.applied
        fallback_reason = rules_result.fallback_reason

        provider = get_dictation_rewrite_provider(rewrite_mode)
        if provider is not None and provider.backend != "rules":
            provider_result = provider.rewrite(
                transcript,
                final_text,
                source_lang,
                output_style,
                max_rewrite_expansion_ratio,
                protected_terms,
                vocabulary_context=vocabulary_context,
                proper_noun_correction_enabled=proper_noun_correction_enabled,
                personal_glossary=personal_glossary,
                cloud_api_key=cloud_api_key,
                cloud_model=cloud_model,
                cloud_prompt=cloud_prompt,
                local_model=local_llm_model,
                local_runner=local_llm_runner,
                local_prompt=local_llm_prompt,
            )
            rewrite_backend = provider_result.backend
            if provider_result.applied:
                final_text = provider_result.text
                rewrite_applied = True
                fallback_reason = provider_result.fallback_reason
            elif fallback_reason is None:
                fallback_reason = provider_result.fallback_reason

    final_text = normalize_dictation_final_text(final_text, output_style)

    event = {
        "type": "dictation_final",
        "sessionId": session_id,
        "literalTranscript": transcript,
        "dictionaryText": dictionary_result,
        "finalText": final_text,
        "initialPromptText": normalize_text(initial_prompt_text),
        "matchedCorrections": matched_corrections,
        "rewriteBackend": rewrite_backend,
        "rewriteApplied": rewrite_applied,
        **({"fallbackReason": fallback_reason} if fallback_reason else {}),
        "chunkCount": len(normalized_parts),
        "startedAtMs": started_at_ms,
        "endedAtMs": ended_at_ms,
        "latencyMs": max(0, ended_at_ms - started_at_ms),
    }
    # What the app pastes when Apple Intelligence does not polish this take; a cloud or LLM rewrite stands as it is.
    if rewrite_backend in ("disabled", "rules") and contains_cjk(final_text):
        fix_started = time.monotonic()
        local_text, punctuated = local_dictation_text(final_text, MODEL_BASE_DIR, _to_simplified)
        trace_debug(
            f"dictation local_fix ms={int((time.monotonic() - fix_started) * 1000)} punct_model={punctuated}"
        )
        if local_text != final_text:
            event["localText"] = local_text
    trace_debug(
        "dictation final "
        f"backend={rewrite_backend} "
        f"applied={rewrite_applied} "
        f"fallback={fallback_reason or 'none'} "
        f"literal_len={len(transcript)} "
        f"dictionary={len(matched_corrections)} "
        f"final_len={len(final_text)}"
    )
    return event


def parse_sensevoice_lang(lang_tag: str) -> str:
    """Extract language code from SenseVoice tag like '<|zh|>' -> 'zh'"""
    if lang_tag and lang_tag.startswith("<|") and lang_tag.endswith("|>"):
        return lang_tag[2:-2]
    return lang_tag or ""


def list_audio_devices() -> list[dict[str, Any]]:
    devices: list[dict[str, Any]] = []
    for index, device in enumerate(sd.query_devices()):
        max_inputs = int(device.get("max_input_channels", 0))
        max_outputs = int(device.get("max_output_channels", 0))
        if max_inputs <= 0 and max_outputs <= 0:
            continue
        name = str(device.get("name", ""))
        if max_inputs > 0 and max_outputs > 0:
            kind = "duplex"
            ch_label = f"{max_inputs}in/{max_outputs}out"
        elif max_inputs > 0:
            kind = "input"
            ch_label = f"{max_inputs}ch"
        else:
            kind = "output"
            ch_label = f"{max_outputs}ch"
        devices.append(
            {
                "id": name,
                "index": index,
                "name": name,
                "label": f"{name} ({ch_label})",
                "kind": kind,
                "maxInputChannels": max_inputs,
                "maxOutputChannels": max_outputs,
                "defaultSampleRate": int(device.get("default_samplerate", SAMPLE_RATE)),
            }
        )
    return devices


# Follow whatever macOS currently uses instead of a device picked once in settings.
SYSTEM_DEFAULT_DEVICE_ID = "__system_default__"


# PortAudio can deadlock inside CoreAudio while stopping a stream (PortAudio issue #1174: the IO thread and
# AudioOutputUnitStop each wait for the other's lock). Nothing in this process can break it, so a stop that does not
# return is left on its own thread, the recording already captured is still recognised, and the process then exits for
# the app to start a fresh one. A healthy stop takes well under a second.
AUDIO_CLOSE_TIMEOUT_SECONDS = 3.0
AUDIO_HUNG_EXIT_CODE = 75
AUDIO_HUNG = threading.Event()


def close_stream(stream) -> None:
    """Stops and closes a stream within a bounded time. Sets AUDIO_HUNG and gives up if the native call never returns."""
    if AUDIO_HUNG.is_set():
        return  # PortAudio is locked for good; touching it again would block the caller
    errors: list[Exception] = []

    def work() -> None:
        try:
            stream.stop()
            stream.close()
        except Exception as error:
            errors.append(error)

    worker = threading.Thread(target=work, name="close-audio-stream", daemon=True)
    worker.start()
    worker.join(AUDIO_CLOSE_TIMEOUT_SECONDS)
    if worker.is_alive():
        AUDIO_HUNG.set()
        trace_debug(f"audio stream did not stop within {AUDIO_CLOSE_TIMEOUT_SECONDS:.0f}s; restarting after this command")
    elif errors:
        trace_debug(f"audio stream stop failed ({errors[0]})")


def require_working_audio() -> None:
    if AUDIO_HUNG.is_set():
        raise RuntimeError("macOS 的音訊系統沒有回應，語音引擎正在重新啟動，請再試一次。")


def system_default_input_id() -> int | None:
    """The CoreAudio id of the current default input. PortAudio only sees a change after being re-initialised."""
    class Address(ctypes.Structure):
        _fields_ = [("selector", ctypes.c_uint32), ("scope", ctypes.c_uint32), ("element", ctypes.c_uint32)]

    try:
        core_audio = ctypes.CDLL("/System/Library/Frameworks/CoreAudio.framework/CoreAudio")
        address = Address(int.from_bytes(b"dIn ", "big"), int.from_bytes(b"glob", "big"), 0)
        device = ctypes.c_uint32(0)
        size = ctypes.c_uint32(ctypes.sizeof(device))
        status = core_audio.AudioObjectGetPropertyData(
            ctypes.c_uint32(1), ctypes.byref(address), ctypes.c_uint32(0), None, ctypes.byref(size), ctypes.byref(device))
        return device.value if status == 0 and device.value else None
    except Exception as error:
        trace_debug(f"default input lookup failed: {error}")
        return None


def refresh_audio_devices() -> None:
    """PortAudio snapshots the device list when it is first used, so a device connected (or a default changed) later is
    invisible until it is re-initialised. Only safe while no stream is open, i.e. at session start."""
    # Terminating PortAudio closes every stream behind its owner's back, so the warm microphone is closed properly first.
    WARM_MIC.stop()
    if AUDIO_HUNG.is_set():
        return
    try:
        sd._terminate()
        sd._initialize()
    except Exception as error:
        trace_debug(f"refresh_audio_devices failed: {error}")


def resolve_system_default_device(require_input: bool) -> int | None:
    if require_input and WARM_MIC.follows_default():
        return WARM_MIC.device_index  # the open stream is already on the default input; leave it alone
    refresh_audio_devices()
    devices = sd.query_devices()
    channel_key = "max_input_channels" if require_input else "max_output_channels"
    try:
        default_key = "default_input_device" if require_input else "default_output_device"
        default_index = int(sd.query_hostapis(0).get(default_key, -1))
        if 0 <= default_index < len(devices) and int(devices[default_index].get(channel_key, 0)) > 0:
            trace_debug(f"following system default {'input' if require_input else 'output'}: {devices[default_index].get('name')}")
            return default_index
    except Exception as error:
        trace_debug(f"system default device lookup failed: {error}")
    return None


def resolve_device(device_id: str, require_input: bool = True) -> int | None:
    if device_id == SYSTEM_DEFAULT_DEVICE_ID:
        return resolve_system_default_device(require_input)
    devices = sd.query_devices()
    channel_key = "max_input_channels" if require_input else "max_output_channels"

    # Try exact numeric index first
    if device_id.isdigit():
        index = int(device_id)
        if 0 <= index < len(devices) and int(devices[index].get(channel_key, 0)) > 0:
            return index

    # Try name substring match
    lowered = device_id.lower()
    for index, device in enumerate(devices):
        if int(device.get(channel_key, 0)) <= 0:
            continue
        name = str(device.get("name", ""))
        if name == device_id:
            return index
    for index, device in enumerate(devices):
        if int(device.get(channel_key, 0)) <= 0:
            continue
        name = str(device.get("name", "")).lower()
        if lowered in name:
            return index

    # Fallback: system default input/output device
    try:
        default_key = "default_input_device" if require_input else "default_output_device"
        hostapi = sd.query_hostapis(0)
        default_index = int(hostapi.get(default_key, -1))
        if default_index >= 0 and int(devices[default_index].get(channel_key, 0)) > 0:
            emit({"type": "error", "code": "device_fallback", "message": f"Device '{device_id}' not found, using default device", "recoverable": True})
            return default_index
    except Exception:
        pass

    return None


from apple_translation import AppleTranslationProvider


class TranslationProvider:
    def translate(self, text: str, source_lang: str, target_lang: str) -> str:
        raise NotImplementedError

    def translate_many(self, texts: list[str], source_lang: str, target_lang: str) -> list[str]:
        return [self.translate(text, source_lang, target_lang) for text in texts]


def prefers_traditional_chinese(source_lang: str, target_lang: str, detected_lang: str = "") -> bool:
    lowered_source = (source_lang or "").lower()
    lowered_target = (target_lang or "").lower()
    lowered_detected = (detected_lang or "").lower()
    if not lowered_detected.startswith("zh"):
        return False
    return lowered_source in {"zh-tw", "zh-hant"} or lowered_target in {"zh-tw", "zh-hant"}


def contains_cjk(text: str) -> bool:
    return bool(re.search(r"[\u4e00-\u9fff]", text or ""))


@dataclass
class SessionConfig:
    mode: str
    session_id: str
    device_id: str
    output_device_id: str
    source_lang: str
    target_lang: str
    stt_model: str
    translate_model: str
    chunk_ms: int
    partial_stable_ms: int
    dictation_rewrite_mode: str = "disabled"
    dictation_cloud_enhancement_enabled: bool = False
    dictation_output_style: str = "literal"
    dictation_initial_prompt_text: str = ""
    dictation_dictionary_text: str = ""
    dictation_hotwords: str = ""
    dictation_vocabulary_context: str = ""
    dictation_proper_noun_correction_enabled: bool = True
    dictation_personal_glossary: str = ""
    dictation_cloud_api_key: str = ""
    dictation_cloud_model: str = ""
    dictation_cloud_llm_prompt: str = ""
    dictation_max_rewrite_expansion_ratio: float = 2.0
    dictation_local_llm_model: str = ""
    dictation_local_llm_runner: str = ""
    dictation_local_llm_prompt: str = ""
    meeting_source_mode: str = "dual"
    meeting_speaker_labels_enabled: bool = True
    meeting_microphone_label: str = "我方"
    meeting_system_label: str = "遠端"
    meeting_local_speaker_verification_enabled: bool = False
    meeting_local_speaker_profile_id: str = ""
    meeting_local_speaker_fingerprint: str = ""
    meeting_notes_prompt: str = ""
    meeting_save_transcript: bool = True
    meeting_dictionary_text: str = ""
    meeting_diarization_enabled: bool = False
    meeting_speaker_model_path: str = ""
    meeting_diarization_threshold: float = 0.6  # keep equal to MEETING_SPEAKER_THRESHOLD (defined further down)
    meeting_expected_speakers: int = 0  # 0 = not given; otherwise the most speakers one source may have
    meeting_transcript_directory: str = ""
    engine_fell_back: bool = False  # set when the chosen recogniser could not load and another one runs instead






def is_translate_model_enabled(model: str) -> bool:
    return (model or "").strip().lower() not in {"disabled", "off", "none"}










@dataclass
class DictationRewriteResult:
    text: str
    backend: str
    applied: bool
    fallback_reason: str | None = None


@dataclass
class DictationDictionaryEntry:
    canonical: str
    error_variants: list[str]
    context_block: list[str]


def parse_csv_terms(text: str) -> list[str]:
    terms = [normalize_text(part) for part in text.split(",")]
    return [term for term in terms if term]


def parse_dictation_dictionary(dictionary_text: str) -> list[DictationDictionaryEntry]:
    entries: list[DictationDictionaryEntry] = []
    for raw_line in dictionary_text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if "<=" in line:
            canonical_part, variants_part = (part.strip() for part in line.split("<=", 1))
            canonical_normalized = normalize_text(canonical_part)
            if not canonical_normalized:
                continue
            context_block: list[str] = []
            if "||" in variants_part:
                variants_text, context_text = (part.strip() for part in variants_part.split("||", 1))
                context_block = parse_csv_terms(context_text)
            else:
                variants_text = variants_part
            error_variants = parse_csv_terms(variants_text)
            if not error_variants:
                continue
            entries.append(DictationDictionaryEntry(
                canonical=canonical_normalized,
                error_variants=error_variants,
                context_block=context_block,
            ))
            continue
        if "=>" in line:
            spoken, canonical = (part.strip() for part in line.split("=>", 1))
            spoken_normalized = normalize_text(spoken)
            canonical_normalized = normalize_text(canonical)
            if not spoken_normalized or not canonical_normalized:
                continue
            entries.append(DictationDictionaryEntry(
                canonical=canonical_normalized,
                error_variants=[spoken_normalized],
                context_block=[],
            ))
    entries.sort(key=lambda item: max((len(variant) for variant in item.error_variants), default=0), reverse=True)
    return entries


_LATIN_WORD_CHARACTER = re.compile(r"[A-Za-z0-9_]")
# Meeting text is matched against every term for every segment, and `re` only keeps 512 compiled patterns. The pattern
# depends on the term alone (the spelling variants are fixed tables, whatever BICAPTION_ZH_CONVERSION says), so the term
# is the whole key. The limit is far above a large dictionary (2000 entries with a few variants each): a cycle through more
# terms than the limit would miss on every one. A compiled pattern is under 1 KiB.
DICTATION_PATTERN_CACHE_SIZE = 16384


@functools.lru_cache(maxsize=DICTATION_PATTERN_CACHE_SIZE)
def dictation_term_pattern(term: str) -> re.Pattern[str]:
    """Match a dictionary term case-insensitively. A side that begins or ends with a Latin letter or digit must not touch
    another Latin letter or digit, but Chinese next to it is fine: Qwen3 and SenseVoice write "用cloudflow跑" with no
    spaces, which the plain \\w boundary used to miss. A side that begins or ends with Chinese has no boundary.
    A character also matches the other ways it can have been written (台 and 臺), so entries typed against the old
    conversion's output still match; the text is only changed where an entry matches."""
    before = r"(?<![A-Za-z0-9_])" if _LATIN_WORD_CHARACTER.match(term[:1]) else ""
    after = r"(?![A-Za-z0-9_])" if _LATIN_WORD_CHARACTER.match(term[-1:]) else ""
    partners = variant_partners()
    body = "".join(f"[{re.escape(char + partners[char])}]" if char in partners else re.escape(char) for char in term)
    return re.compile(f"{before}{body}{after}", re.IGNORECASE)


def has_dictation_context(text: str, context_terms: list[str]) -> bool:
    if not context_terms:
        return True
    haystack = normalize_text(text)
    if not haystack:
        return False
    for term in context_terms:
        if dictation_term_pattern(term).search(haystack):
            return True
    return False


def apply_dictation_dictionary(text: str, dictionary_entries: list[DictationDictionaryEntry]) -> tuple[str, list[str]]:
    result = normalize_text(text)
    if not result:
        return "", []
    matched_corrections: list[str] = []
    for entry in dictionary_entries:
        if entry.context_block and not has_dictation_context(result, entry.context_block):
            continue
        for variant in entry.error_variants:
            pattern = dictation_term_pattern(variant)
            if not pattern.search(result):
                continue
            result = pattern.sub(entry.canonical, result)
            if entry.context_block:
                matched_corrections.append(
                    f"{entry.canonical} <= {variant} [context: {', '.join(entry.context_block)}]"
                )
            else:
                matched_corrections.append(f"{entry.canonical} <= {variant}")
    return normalize_text(result), matched_corrections


def apply_cjk_spacing(text: str) -> str:
    """Add a half-width space between CJK characters and Latin letters / digits. Full-width punctuation is not a CJK
    letter: the old class included it and turned "refactor，然後" into "refactor ，然後"."""
    text = re.sub(r'([\u3400-\u4dbf\u4e00-\u9fff])([A-Za-z0-9])', r'\1 \2', text)
    text = re.sub(r'([A-Za-z0-9])([\u3400-\u4dbf\u4e00-\u9fff])', r'\1 \2', text)
    return text


def choose_pause_boundary_punctuation(previous_text: str, next_text: str, boundary_kind: str) -> tuple[str, str]:
    previous = normalize_text(previous_text)
    upcoming = normalize_text(next_text)
    if not previous:
        return " ", "empty_previous"

    for rule in DICTATION_TAIL_PUNCTUATION_RULES:
        if rule.punctuation == "。" or not re.search(rf"({'|'.join(map(re.escape, rule.tokens))})$", previous):
            continue
        if boundary_kind == "paragraph":
            return f"{rule.punctuation} ", f"{rule.category}:tail"
        return rule.punctuation, f"{rule.category}:tail"
    if boundary_kind == "paragraph":
        return "。 ", "paragraph_default"
    if boundary_kind == "clause":
        for rule in DICTATION_HEAD_PUNCTUATION_RULES:
            if rule.punctuation == "，" and re.match(rf"^({'|'.join(map(re.escape, rule.tokens))})", upcoming):
                return "，", f"{rule.category}:head"
        return " ", "clause_space_fallback"
    if re.match(r"^(我|你|他|她|它|這|那|現在|然後|另外|接著|最後|不過|但是|可是)", upcoming):
        return "。", "sentence_pronoun_or_turn_head"
    for rule in DICTATION_TAIL_PUNCTUATION_RULES:
        if rule.punctuation == "。" and re.search(rf"({'|'.join(map(re.escape, rule.tokens))})$", previous):
            return "。", f"{rule.category}:tail"
    return " ", "sentence_space_fallback"


def strip_pause_boundary_markers(text: str) -> str:
    return (
        text
        .replace(DICTATION_PARAGRAPH_BOUNDARY_MARKER, " ")
        .replace(DICTATION_SENTENCE_BOUNDARY_MARKER, " ")
        .replace(DICTATION_CLAUSE_BOUNDARY_MARKER, " ")
    )


def apply_pause_boundary_markers(text: str) -> str:
    if not text:
        return text
    pattern = re.compile(
        rf"{re.escape(DICTATION_PARAGRAPH_BOUNDARY_MARKER)}|"
        rf"{re.escape(DICTATION_SENTENCE_BOUNDARY_MARKER)}|"
        rf"{re.escape(DICTATION_CLAUSE_BOUNDARY_MARKER)}"
    )
    result_parts: list[str] = []
    cursor = 0
    while True:
        match = pattern.search(text, cursor)
        if match is None:
            result_parts.append(text[cursor:])
            break
        result_parts.append(text[cursor:match.start()])
        previous_text = "".join(result_parts)
        next_text = text[match.end():]
        if match.group(0) == DICTATION_PARAGRAPH_BOUNDARY_MARKER:
            boundary_kind = "paragraph"
        elif match.group(0) == DICTATION_SENTENCE_BOUNDARY_MARKER:
            boundary_kind = "sentence"
        else:
            boundary_kind = "clause"
        punctuation, matched_rule = choose_pause_boundary_punctuation(previous_text, next_text, boundary_kind)
        trace_dictation_debug(
            "pause_punctuation",
            boundaryKind=boundary_kind,
            chosenPunctuation=punctuation,
            matchedRule=matched_rule,
            previousText=_truncate_trace_text(previous_text),
            nextText=_truncate_trace_text(next_text),
        )
        result_parts.append(punctuation)
        cursor = match.end()
    return "".join(result_parts)


def insert_head_punctuation_before_token(text: str, token: str, punctuation: str) -> str:
    pattern = re.compile(rf"(?<!^){re.escape(token)}")

    def replacer(match: re.Match[str]) -> str:
        start = match.start()
        prefix = text[:start].rstrip()
        if not prefix:
            return match.group(0)
        previous_char = prefix[-1]
        if previous_char in "，。！？；：,.;:!?":
            return match.group(0)
        return f"{punctuation}{match.group(0)}"

    return pattern.sub(replacer, text)


DICTATION_SENTENCE_TO_CLAUSE_ROLLBACK_HEADS = (
    "的話",
    "的部分",
    "的時候",
    "的原因",
    "的問題",
    "的做法",
    "的狀況",
    "的內容",
    "的是",
    "比如說",
    "例如",
    "像是",
)


def apply_dictation_boundary_rollbacks(text: str) -> str:
    if not text:
        return text
    rollback_heads_pattern = "|".join(map(re.escape, DICTATION_SENTENCE_TO_CLAUSE_ROLLBACK_HEADS))
    replacements: list[str] = []

    def replacer(match: re.Match[str]) -> str:
        head = match.group(1)
        replacements.append(head)
        return "，"

    rewritten = re.sub(
        rf"。(?=({rollback_heads_pattern}))",
        replacer,
        text,
    )
    for head in replacements:
        trace_dictation_debug(
            "boundary_rollback",
            rollbackHead=head,
            fromPunctuation="。",
            toPunctuation="，",
            textPreview=_truncate_trace_text(rewritten),
        )
    return rewritten


def apply_lightweight_dictation_punctuation(text: str, source_lang: str, output_style: str) -> str:
    normalized = normalize_text(text)
    if not normalized:
        return normalized
    if output_style != "polished":
        # Faithful mode adds no punctuation, but the internal pause markers must never reach the user's text.
        return normalize_text(strip_pause_boundary_markers(normalized))
    normalized = apply_pause_boundary_markers(normalized)

    lowered_lang = (source_lang or "").lower()
    is_cjk = bool(re.search(r"[\u4e00-\u9fff]", normalized)) or lowered_lang.startswith(("zh", "ja", "ko"))

    if is_cjk:
        punctuated = normalized
        connector_tokens = tuple(
            token
            for rule in DICTATION_HEAD_PUNCTUATION_RULES
            if rule.category == "turn-head"
            for token in rule.tokens
        )
        connector_hint = rf"(?:{'|'.join(map(re.escape, connector_tokens))})"
        for rule in DICTATION_TAIL_PUNCTUATION_RULES:
            if rule.punctuation == "？" and "嗎" in rule.tokens:
                punctuated = re.sub(
                    rf"({'|'.join(map(re.escape, rule.tokens))})(?=$|[\s]|{connector_hint})",
                    rf"\1{rule.punctuation}",
                    punctuated,
                )
                continue
            if rule.category == "statement-le-tail":
                punctuated = re.sub(
                    rf"({'|'.join(map(re.escape, rule.tokens))})(?=$|[\s]|{connector_hint})",
                    rf"\1{rule.punctuation}",
                    punctuated,
                )
                continue
            punctuated = re.sub(
                rf"({'|'.join(map(re.escape, rule.tokens))})(?=$|[\s\u4e00-\u9fff])",
                rf"\1{rule.punctuation}",
                punctuated,
            )
        for rule in DICTATION_HEAD_PUNCTUATION_RULES:
            if rule.punctuation != "，":
                continue
            for token in rule.tokens:
                punctuated = insert_head_punctuation_before_token(punctuated, token, rule.punctuation)
        punctuated = re.sub(r"([？！])，", r"\1", punctuated)
        if " " in punctuated and not re.search(r"[A-Za-z]", punctuated):
            words = [part for part in punctuated.split(" ") if part]
            rebuilt: list[str] = []
            for index, word in enumerate(words, start=1):
                rebuilt.append(word)
                should_break_sentence = index % 14 == 0
                should_break_clause = index % 7 == 0
                if re.search(r"[，。！？；：]$", word):
                    continue
                if should_break_sentence and index < len(words):
                    rebuilt.append("。")
                elif should_break_clause and index < len(words):
                    rebuilt.append("，")
            punctuated = "".join(rebuilt)
        punctuated = re.sub(r"[，,]$", "", punctuated)
        punctuated = apply_dictation_boundary_rollbacks(punctuated)
        return normalize_text(punctuated)
    return normalized


def apply_dictation_rules_rewrite(text: str, source_lang: str = "auto", output_style: str = "polished") -> str:
    rewritten = normalize_text(text)
    if not rewritten:
        return ""
    # Sentence-final periods are dropped on purpose, but a final ? or ! carries meaning and must survive.
    final_mark = re.search(r"([？?！!])\s*$", rewritten)
    deterministic_replacements = [
        ("罪字", "贅字"),
        ("標底符號", "標點符號"),
        ("Pump", "prompt"),
    ]
    for source, target in deterministic_replacements:
        rewritten = rewritten.replace(source, target)
    rewritten = apply_cjk_spacing(rewritten)
    filler_patterns = [
        r"\b(?:um|uh|erm|hmm|mm)\b",
        r"(?:(?<=^)|(?<=[\s，。！？；：,]))(?:那個|就是|嗯|呃|哎|欸|誒|唉|哈|啦|咧|喔|哦)(?=$|(?=[\s，。！？；：,]))",
        r"(?:那個|就是|嗯|呃|哎|欸|誒|唉|哈|啦|咧|喔|哦)(?=[，。！？；：,]?$)",
    ]
    for pattern in filler_patterns:
        rewritten = re.sub(pattern, " ", rewritten, flags=re.IGNORECASE)
    rewritten = re.sub(r"啊(?=[^\s，。！？；：,])", "啊 ", rewritten)
    rewritten = re.sub(r"\b(\w+)(?:\s+\1\b)+", r"\1", rewritten, flags=re.IGNORECASE)
    rewritten = re.sub(r"(.)\1{2,}", r"\1\1", rewritten)
    rewritten = re.sub(r"([。！？；：])\s*([，；：])", r"\1 ", rewritten)
    rewritten = re.sub(r"([。！？])\s*([^。！？；：，,\s])", r"\1 \2", rewritten)
    rewritten = re.sub(r"([。！？；：，])\s+([\u4e00-\u9fff])", r"\1\2", rewritten)
    rewritten = re.sub(r"\s+([,.;:!?，。！？；：])", r"\1", rewritten)
    rewritten = re.sub(r"([,.;:!?，。！？；：]){2,}", r"\1", rewritten)
    rewritten = re.sub(r"\s+", " ", rewritten).strip(" ,.;:!?，。！？；：")
    rewritten = apply_lightweight_dictation_punctuation(rewritten, source_lang, output_style)
    rewritten = re.sub(r"啊(?=[^\s，。！？；：,])", "啊 ", rewritten)
    if final_mark and rewritten:
        rewritten = rewritten.rstrip(" ,.;:，。；：？?！!") + final_mark.group(1)
    else:
        # The punctuation pass can put a period back after a final 了; the convention is no sentence-final period.
        rewritten = rewritten.rstrip(" ，。；：")
    return normalize_text(rewritten)


def should_accept_rewrite(
    base_text: str,
    rewritten_text: str,
    max_expansion_ratio: float,
    protected_terms: list[str],
) -> tuple[bool, str | None]:
    if not rewritten_text:
        return False, "rewrite_empty"
    base_compact = normalize_text(base_text)
    rewritten_compact = normalize_text(rewritten_text)
    if not base_compact:
        return False, "rewrite_empty"
    if len(rewritten_compact) > max(1, math.ceil(len(base_compact) * max_expansion_ratio)):
        return False, "rewrite_expanded_too_much"
    # A small model sometimes answers with a fragment of the prompt ("enabled", "disabled") instead of the text. Cleanup
    # never legitimately drops more than about 60% of a dictation, so such answers are not a rewrite.
    if rewritten_compact.lower() in {"enabled", "disabled", "none", "- none"} or len(rewritten_compact) < len(re.sub(r"<<dictation-[a-z-]+>>", "", base_compact)) * 0.4:
        return False, "rewrite_too_short"
    rewritten_lower = rewritten_compact.lower()
    for term in protected_terms:
        if term and term.lower() not in rewritten_lower:
            return False, "rewrite_dropped_dictionary_term"
    return True, None


def parse_personal_glossary(glossary_text: str) -> list[str]:
    terms: list[str] = []
    seen: set[str] = set()
    for line in glossary_text.splitlines():
        normalized = normalize_text(line.strip("-,• \t"))
        if not normalized:
            continue
        key = normalized.lower()
        if key in seen:
            continue
        seen.add(key)
        terms.append(normalized)
    return terms


def normalize_groq_transcription_lang(source_lang: str) -> str:
    lang = (source_lang or "").strip().lower()
    if not lang or lang == "auto":
        return ""
    if lang in {"zh-tw", "zh-hant", "zh"}:
        return "zh"
    return lang


def build_groq_transcription_prompt(initial_prompt: str, vocabulary_context: str, personal_glossary: str) -> str:
    glossary_terms = parse_personal_glossary(personal_glossary)
    parts: list[str] = []
    normalized_initial = normalize_text(initial_prompt)
    if normalized_initial:
        parts.append(f"Preferred terms and spellings: {normalized_initial}")
    if glossary_terms:
        parts.append("Important product and tool names: " + ", ".join(glossary_terms[:20]))
    vocab_lines = [normalize_text(line) for line in vocabulary_context.splitlines() if normalize_text(line)]
    if vocab_lines:
        parts.append("Context: " + " | ".join(vocab_lines[:8]))
    prompt = "\n".join(parts).strip()
    return prompt[:1000]


def is_groq_transcription_quota_error(status_code: int, detail: str) -> bool:
    if status_code not in {402, 403, 429}:
        return False
    normalized_detail = (detail or "").strip().lower()
    if not normalized_detail:
        return False
    quota_markers = (
        "insufficient_quota",
        "exceeded your current quota",
        "quota exceeded",
        "quota has been exceeded",
        "out of credits",
        "credit balance",
        "billing",
        "usage limit",
        "spend limit",
    )
    return any(marker in normalized_detail for marker in quota_markers)


def build_local_llm_rewrite_prompt(
    literal_transcript: str,
    vocabulary_context: str,
    personal_glossary: str,
    proper_noun_correction_enabled: bool,
    source_lang: str,
    output_style: str,
    custom_prompt_template: str = "",
) -> str:
    language_label = {
        "zh": "Traditional Chinese",
        "zh-tw": "Traditional Chinese",
        "zh-hant": "Traditional Chinese",
        "en": "English",
        "ja": "Japanese",
        "ko": "Korean",
        "auto": "match input language",
        "": "match input language",
    }.get(source_lang.lower(), source_lang or "match input language")
    style_label = "smoothed and readable cleanup" if output_style == "polished" else "faithful typo correction"
    vocab_context = vocabulary_context.strip() or "- None"
    glossary_terms = parse_personal_glossary(personal_glossary)
    glossary_block = "\n".join(f"- {term}" for term in glossary_terms) if glossary_terms else "- None"
    proper_noun_mode = "enabled" if proper_noun_correction_enabled else "disabled"
    mode_guidance = (
        "Mode: 忠實修正 (Faithful Fix).\n"
        "Preserve the original wording as much as possible: fix recognition mistakes, restore likely product or tool names, and add punctuation.\n"
        "Do not smooth away pauses or rewrite phrasing unless it is necessary to make the sentence readable.\n"
    ) if output_style != "polished" else (
        "Mode: 潤飾整理 (Smooth Cleanup).\n"
        "First restore the likely intended words, then remove meaningless fillers, hesitations, and spoken tics to make the text read naturally.\n"
        "You may tighten phrasing for readability, but do not add any new facts or change the speaker's meaning.\n"
    )
    
    if custom_prompt_template:
        prompt = custom_prompt_template.replace("{language_label}", language_label)
        prompt = prompt.replace("{style_label}", style_label)
        prompt = prompt.replace("{vocab_context}", vocab_context)
        prompt = prompt.replace("{personal_glossary}", glossary_block)
        prompt = prompt.replace("{proper_noun_mode}", proper_noun_mode)
        prompt = prompt.replace("{protected_block}", "- None")
        prompt = prompt.replace("{literal_transcript}", literal_transcript)
        prompt = prompt.replace("{dictionary_text}", literal_transcript)
        if "{vocab_context}" not in custom_prompt_template and vocab_context != "- None":
            prompt += f"\n\nCommon vocabulary context:\n{vocab_context}"
        if "{personal_glossary}" not in custom_prompt_template and glossary_block != "- None":
            prompt += f"\n\nPersonal glossary:\n{glossary_block}"
        if "{proper_noun_mode}" not in custom_prompt_template:
            prompt += f"\n\nProper noun correction:\n{proper_noun_mode}"
        return prompt
    return (
        "You are a deterministic dictation cleanup engine.\n"
        "Rewrite the text for direct insertion into another app.\n"
        f"Target language: {language_label}.\n"
        f"Output style: {style_label}.\n"
        f"{mode_guidance}"
        "Strict rules:\n"
        "1. Keep the original meaning exactly.\n"
        "2. Do not add facts, explanations, or missing context.\n"
        "3. Do not expand fragments into complete ideas.\n"
        "4. Preserve protected terms exactly.\n"
        "5. Remove fillers, hesitation sounds, and spoken tics when they do not carry meaning.\n"
        "6. Fix obvious speech-recognition mistakes and homophones based on context.\n"
        "7. When proper noun correction is enabled, aggressively restore likely AI product names, CLI tools, model names, and brand names from near-sounding fragments.\n"
        "8. Prefer the most natural and fluent wording that matches what the speaker clearly meant.\n"
        "9. MUST add necessary punctuation to segment the text into proper sentences.\n"
        "10. Use punctuation that matches the target language.\n"
        "11. For Traditional Chinese, MUST use full-width punctuation (， 。 ： ； ？ ！).\n"
        "12. Return only the rewritten text.\n"
        "Proper noun correction:\n"
        f"{proper_noun_mode}\n"
        "Personal glossary:\n"
        f"{glossary_block}\n"
        "Common vocabulary context:\n"
        f"{vocab_context}\n"
        "Literal transcript:\n"
        f"{literal_transcript}"
    )


def should_use_local_llm_rewrite(text: str, output_style: str, proper_noun_correction_enabled: bool, personal_glossary: str) -> bool:
    normalized = normalize_text(text)
    if not normalized:
        return False
    compact = normalized.replace(" ", "")
    word_count = count_words(normalized)
    glossary_terms = parse_personal_glossary(personal_glossary)
    if proper_noun_correction_enabled and glossary_terms:
        # Short utterances are often where product names need the most help.
        return len(compact) >= 6 or word_count >= 2
    if output_style == "polished":
        return len(compact) >= 24 or word_count >= 8
    return len(compact) >= 16 or word_count >= 5


def get_local_llm_max_tokens(text: str) -> int:
    compact_len = max(1, len(normalize_text(text).replace(" ", "")))
    return max(48, min(160, compact_len * 2))


def extract_chat_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str) and text.strip():
                    parts.append(text.strip())
        return "\n".join(parts).strip()
    return ""


def strip_reasoning_blocks(text: str) -> str:
    cleaned = re.sub(r"<think>.*?</think>", " ", text, flags=re.DOTALL | re.IGNORECASE)
    return normalize_text(cleaned)


def extract_rewrite_text(content: Any) -> str:
    raw = strip_reasoning_blocks(extract_chat_text(content)).strip()
    if not raw:
        return ""
    try:
        payload = json.loads(raw)
    except Exception:
        return raw
    if isinstance(payload, dict):
        for key in ("rewritten_text", "text", "rewrite"):
            value = payload.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return raw


def cloud_llm_reasoning_options(model: str, max_tokens: int) -> dict[str, Any]:
    """gpt-oss models reason before answering and the reasoning counts against max_tokens, so a 48-160 token cap yields an
    empty reply. Keep the reasoning short and leave room for the answer."""
    if "gpt-oss" in model.lower():
        return {"reasoning_effort": "low", "max_tokens": max_tokens + 1024}
    return {"max_tokens": max_tokens}


def resolve_cloud_llm_model(model: str, source_lang: str, output_style: str) -> str:
    candidate = (model or "").strip()
    if candidate and candidate.lower() != "auto":
        return candidate
    # Product default: prioritize the most stable non-reasoning rewrite model.
    return "openai/gpt-oss-120b"


def get_local_llm_python_bin() -> str:
    env_python = os.environ.get("BICAPTION_LOCAL_LLM_PYTHON", "").strip()
    if env_python:
        return env_python
    executable_name = os.path.basename(sys.executable).lower()
    if executable_name.startswith("python"):
        return sys.executable
    project_python = os.path.join(os.path.dirname(SCRIPT_DIR), ".venv", "bin", "python")
    if os.path.exists(project_python):
        return project_python
    for candidate in ["/opt/homebrew/bin/python3", "/usr/bin/python3", "python3"]:
        if candidate == "python3" or os.path.exists(candidate):
            return candidate
    return sys.executable


def get_sidecar_invocation_command() -> list[str]:
    executable_name = os.path.basename(sys.executable).lower()
    if executable_name.startswith("python"):
        return [sys.executable, os.path.abspath(__file__)]
    return [sys.executable]


class DictationRewriteProvider:
    backend = "disabled"

    def rewrite(
        self,
        literal_transcript: str,
        text: str,
        source_lang: str,
        output_style: str,
        max_expansion_ratio: float,
        protected_terms: list[str],
        vocabulary_context: str = "",
        proper_noun_correction_enabled: bool = True,
        personal_glossary: str = "",
        cloud_api_key: str = "",
        cloud_model: str = "",
        cloud_prompt: str = "",
        local_model: str = "",
        local_runner: str = "",
        local_prompt: str = "",
    ) -> DictationRewriteResult:
        return DictationRewriteResult(text=text, backend=self.backend, applied=False)


class RulesRewriteProvider(DictationRewriteProvider):
    backend = "rules"

    def rewrite(
        self,
        literal_transcript: str,
        text: str,
        source_lang: str,
        output_style: str,
        max_expansion_ratio: float,
        protected_terms: list[str],
        vocabulary_context: str = "",
        proper_noun_correction_enabled: bool = True,
        personal_glossary: str = "",
        cloud_api_key: str = "",
        cloud_model: str = "",
        cloud_prompt: str = "",
        local_model: str = "",
        local_runner: str = "",
        local_prompt: str = "",
    ) -> DictationRewriteResult:
        candidate = apply_dictation_rules_rewrite(text, source_lang, output_style)
        accepted, fallback_reason = should_accept_rewrite(
            text,
            candidate,
            max_expansion_ratio,
            protected_terms,
        )
        if not accepted:
            return DictationRewriteResult(
                text=text,
                backend=self.backend,
                applied=False,
                fallback_reason=fallback_reason,
            )
        return DictationRewriteResult(
            text=candidate,
            backend=self.backend,
            applied=candidate != text,
        )


class UnavailableRewriteProvider(DictationRewriteProvider):
    def __init__(self, backend: str, fallback_reason: str) -> None:
        self.backend = backend
        self.fallback_reason = fallback_reason

    def rewrite(
        self,
        literal_transcript: str,
        text: str,
        source_lang: str,
        output_style: str,
        max_expansion_ratio: float,
        protected_terms: list[str],
        vocabulary_context: str = "",
        proper_noun_correction_enabled: bool = True,
        personal_glossary: str = "",
        cloud_api_key: str = "",
        cloud_model: str = "",
        cloud_prompt: str = "",
        local_model: str = "",
        local_runner: str = "",
        local_prompt: str = "",
    ) -> DictationRewriteResult:
        return DictationRewriteResult(
            text=text,
            backend=self.backend,
            applied=False,
            fallback_reason=self.fallback_reason,
        )


class LocalLlmRewriteProvider(DictationRewriteProvider):
    backend = "local-llm"
    _cached_model_id: str = ""
    _cached_model: Any = None
    _cached_tokenizer: Any = None

    def __init__(self, script_path: str, timeout_seconds: float = 8.0) -> None:
        self.script_path = script_path
        self.timeout_seconds = timeout_seconds

    @classmethod
    def _get_or_load_model(cls, local_model: str) -> tuple[Any, Any]:
        if cls._cached_model_id == local_model and cls._cached_model is not None:
            trace_debug(f"MLX LLM cache hit: model={local_model}")
            return cls._cached_model, cls._cached_tokenizer

        trace_debug(f"MLX LLM loading model: model={local_model}")
        from mlx_lm import load  # type: ignore
        model, tokenizer = load(local_model)
        cls._cached_model = model
        cls._cached_tokenizer = tokenizer
        cls._cached_model_id = local_model
        return cls._cached_model, cls._cached_tokenizer

    def rewrite(
        self,
        literal_transcript: str,
        text: str,
        source_lang: str,
        output_style: str,
        max_expansion_ratio: float,
        protected_terms: list[str],
        vocabulary_context: str = "",
        proper_noun_correction_enabled: bool = True,
        personal_glossary: str = "",
        cloud_api_key: str = "",
        cloud_model: str = "",
        cloud_prompt: str = "",
        local_model: str = "",
        local_runner: str = "",
        local_prompt: str = "",
    ) -> DictationRewriteResult:
        try:
            # Physical path alignment for frozen binary
            if getattr(sys, 'frozen', False):
                base_dir = os.path.dirname(sys.executable)
                internal_path = os.path.join(base_dir, "_internal")
                if os.path.exists(internal_path) and internal_path not in sys.path:
                    sys.path.insert(0, internal_path)

            if not local_model:
                return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="local_llm_model_missing")
            if not should_use_local_llm_rewrite(text, output_style, proper_noun_correction_enabled, personal_glossary):
                return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="local_llm_skipped_short_text")

            import contextlib

            prompt = build_local_llm_rewrite_prompt(
                literal_transcript=literal_transcript,
                vocabulary_context=vocabulary_context,
                personal_glossary=personal_glossary,
                proper_noun_correction_enabled=proper_noun_correction_enabled,
                source_lang=source_lang,
                output_style=output_style,
                custom_prompt_template=local_prompt,
            )

            trace_debug(f"MLX LLM starting in-process rewrite: model={local_model}")
            model, tokenizer = self._get_or_load_model(local_model)
            messages = [
                {"role": "system", "content": "You are a deterministic dictation cleanup engine. Return only the rewritten text."},
                {"role": "user", "content": prompt},
            ]
            try:
                formatted_prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
            except Exception:
                formatted_prompt = tokenizer.apply_chat_template(messages, tokenize=False)
            from mlx_lm import generate  # type: ignore
            max_tokens = get_local_llm_max_tokens(text)
            with contextlib.redirect_stdout(sys.stderr):
                generated = generate(model, tokenizer, prompt=formatted_prompt, max_tokens=max_tokens, verbose=False)

            raw_text = generated.text if hasattr(generated, "text") else str(generated)
            candidate = apply_cjk_spacing(raw_text.strip())
            accepted, fallback_reason = should_accept_rewrite(text, candidate, max_expansion_ratio, protected_terms)
            
            return DictationRewriteResult(
                text=candidate if accepted else text,
                backend=self.backend,
                applied=accepted,
                fallback_reason=fallback_reason,
            )

        except Exception as e:
            fallback_reason = "local_llm_provider_error"
            if isinstance(e, subprocess.TimeoutExpired):
                fallback_reason = "local_llm_timeout"
            elif isinstance(e, ImportError) or "No module named" in str(e):
                fallback_reason = "local_llm_dependency_missing"
            trace_debug(f"MLX LLM in-process rewrite error: {e}")
            return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason=fallback_reason)
        return DictationRewriteResult(
            text=candidate,
            backend=self.backend,
            applied=candidate != text,
        )


class CloudLlmRewriteProvider(DictationRewriteProvider):
    backend = "cloud-llm"

    def __init__(self, timeout_seconds: float = 8.0) -> None:
        self.timeout_seconds = timeout_seconds

    def _send_request(self, api_key: str, payload: dict[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(
            "https://api.groq.com/openai/v1/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": f"BiCaption/{app_version()} (dev; macOS)",
            },
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
            return json.loads(response.read().decode("utf-8"))

    def rewrite(
        self,
        literal_transcript: str,
        text: str,
        source_lang: str,
        output_style: str,
        max_expansion_ratio: float,
        protected_terms: list[str],
        vocabulary_context: str = "",
        proper_noun_correction_enabled: bool = True,
        personal_glossary: str = "",
        cloud_api_key: str = "",
        cloud_model: str = "",
        cloud_prompt: str = "",
        local_model: str = "",
        local_runner: str = "",
        local_prompt: str = "",
    ) -> DictationRewriteResult:
        api_key = (cloud_api_key or "").strip()
        model = resolve_cloud_llm_model(cloud_model, source_lang, output_style)
        if not api_key:
            return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_api_key_missing")
        if not model:
            return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_model_missing")
        if not should_use_local_llm_rewrite(text, output_style, proper_noun_correction_enabled, personal_glossary):
            return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_skipped_short_text")

        prompt = build_local_llm_rewrite_prompt(
            literal_transcript=literal_transcript,
            vocabulary_context=vocabulary_context,
            personal_glossary=personal_glossary,
            proper_noun_correction_enabled=proper_noun_correction_enabled,
            source_lang=source_lang,
            output_style=output_style,
            custom_prompt_template=cloud_prompt,
        )
        json_request_payload = {
            "model": model,
            "temperature": 0.1,
            **cloud_llm_reasoning_options(model, get_local_llm_max_tokens(text)),
            "response_format": {"type": "json_object"},
            "messages": [
                {
                    "role": "system",
                    "content": (
                        "You are a deterministic dictation cleanup engine. "
                        "Return a JSON object only with the exact shape "
                        '{"rewritten_text":"..."} and no extra keys.'
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        f"{prompt}\n\n"
                        "Output contract:\n"
                        'Return valid JSON only: {"rewritten_text":"..."}\n'
                        "Do not include markdown, code fences, or explanations."
                    ),
                },
            ],
        }
        text_request_payload = {
            "model": model,
            "temperature": 0.1,
            **cloud_llm_reasoning_options(model, get_local_llm_max_tokens(text)),
            "messages": [
                {
                    "role": "system",
                    "content": "You are a deterministic dictation cleanup engine. Return only the rewritten text.",
                },
                {
                    "role": "user",
                    "content": prompt,
                },
            ],
        }
        try:
            payload = self._send_request(api_key, json_request_payload)
            choices = payload.get("choices")
            if not isinstance(choices, list) or not choices:
                return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_invalid_response")
            message = choices[0].get("message", {}) if isinstance(choices[0], dict) else {}
            candidate = apply_cjk_spacing(extract_rewrite_text(message.get("content")).strip())
            accepted, fallback_reason = should_accept_rewrite(text, candidate, max_expansion_ratio, protected_terms)
            return DictationRewriteResult(
                text=candidate if accepted else text,
                backend=self.backend,
                applied=accepted,
                fallback_reason=fallback_reason,
            )
        except urllib.error.HTTPError as error:
            detail = ""
            try:
                detail = error.read().decode("utf-8", errors="ignore")
            except Exception:
                detail = ""
            if error.code == 400 and "json_validate_failed" in detail:
                try:
                    payload = self._send_request(api_key, text_request_payload)
                    choices = payload.get("choices")
                    if not isinstance(choices, list) or not choices:
                        return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_invalid_response")
                    message = choices[0].get("message", {}) if isinstance(choices[0], dict) else {}
                    candidate = apply_cjk_spacing(extract_chat_text(message.get("content")).strip())
                    accepted, fallback_reason = should_accept_rewrite(text, candidate, max_expansion_ratio, protected_terms)
                    return DictationRewriteResult(
                        text=candidate if accepted else text,
                        backend=self.backend,
                        applied=accepted,
                        fallback_reason=fallback_reason,
                    )
                except Exception as retry_error:
                    trace_debug(f"Groq cloud rewrite retry error: {retry_error}")
            trace_debug(f"Groq cloud rewrite http_error status={error.code} detail={describe_error_body(detail)}")
            return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_http_error")
        except TimeoutError:
            return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_timeout")
        except urllib.error.URLError as error:
            if isinstance(getattr(error, "reason", None), TimeoutError):
                return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_timeout")
            trace_debug(f"Groq cloud rewrite url_error error={error}")
            return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_provider_error")
        except Exception as error:
            trace_debug(f"Groq cloud rewrite error: {error}")
            return DictationRewriteResult(text=text, backend=self.backend, applied=False, fallback_reason="cloud_llm_provider_error")


def get_dictation_rewrite_provider(rewrite_mode: str) -> DictationRewriteProvider | None:
    if rewrite_mode == "rules":
        return RulesRewriteProvider()
    if rewrite_mode == "rules-and-cloud":
        return CloudLlmRewriteProvider()
    if rewrite_mode == "rules-and-local-llm":
        return LocalLlmRewriteProvider(LOCAL_LLM_REWRITE_BIN)
    return None


def _apple_stt_fallback_for_missing_models(config: SessionConfig):
    """A fresh install defaults to TEA-ASR for dictation, and both it and SenseVoice have to be downloaded.
    When neither is there, Apple speech recognition (no download, needs a fixed locale) keeps dictation working."""
    if config.mode != "dictation" or config.source_lang == "auto":
        return None
    if os.path.isfile(os.path.join(SENSEVOICE_MODEL_DIR, "model.int8.onnx")) or not os.path.isfile(APPLE_STT_BIN):
        return None
    emit({
        "type": "error",
        "code": "apple_stt_fallback",
        "message": "Breeze／TEA-ASR 無法使用，SenseVoice 模型也尚未安裝，這次改用 Apple 語音辨識。",
        "recoverable": True,
    })
    try:
        transcriber = AppleSttTranscriber(source_lang=config.source_lang, partial_stable_ms=config.partial_stable_ms)
        transcriber.start()
        return transcriber
    except Exception as error:
        trace_debug(f"apple-stt fallback failed error={error}")
        return None


DICTATION_VAD_SILENCE_MS = int(os.environ.get("BICAPTION_DICTATION_VAD_SILENCE_MS", "300"))


def vad_silence_seconds(config: SessionConfig) -> float:
    """Pause that closes a VAD segment.

    Dictation cuts at a short pause so most of the speech is already recognized
    when the key is released; punctuation still follows the real pause lengths.
    """
    if config.mode == "dictation":
        return min(config.partial_stable_ms, DICTATION_VAD_SILENCE_MS) / 1000.0
    return config.partial_stable_ms / 1000.0


def zh_en_only(config) -> bool:
    """Whether the recogniser that is actually running produces only Chinese and English."""
    return config.stt_model in ZH_EN_ENGINES and not getattr(config, "engine_fell_back", False)


def get_streaming_transcriber(config: SessionConfig, announce: bool = True):
    if config.stt_model == "groq-whisper":
        if not (config.dictation_cloud_api_key or "").strip():
            raise ValueError("Groq Whisper 需要先設定 Groq API Key")
        if announce:
            emit({"type": "session_state", "state": "connecting", "detail": "Preparing Groq Whisper cloud transcription..."})
        return GroqWhisperBatchTranscriber(
            api_key=config.dictation_cloud_api_key,
            source_lang=config.source_lang,
            initial_prompt=config.dictation_initial_prompt_text if config.mode == "dictation" else "",
            vocabulary_context=config.dictation_vocabulary_context if config.mode == "dictation" else "",
            personal_glossary=config.dictation_personal_glossary if config.mode == "dictation" else "",
        )
    if config.stt_model == "apple-stt":
        if announce:
            emit({"type": "session_state", "state": "connecting", "detail": "Starting Apple Speech Recognition..."})
        contextual_strings = build_qwen3_vocabulary(
            config.dictation_initial_prompt_text, config.dictation_dictionary_text, hotwords=config.dictation_hotwords,
        ) if config.mode == "dictation" else []
        # Apple has no automatic language detection and its fallback for "auto" is English, which garbles Chinese. In subtitles
        # and meetings "auto" therefore listens in Traditional Chinese, which also reads the English words mixed into it.
        apple_lang = "zh-TW" if config.source_lang == "auto" and config.mode in {"subtitle", "meeting"} else config.source_lang
        transcriber = AppleSttTranscriber(
            source_lang=apple_lang,
            partial_stable_ms=config.partial_stable_ms,
            contextual_strings=contextual_strings,
        )
        transcriber.start()
        return transcriber
    if announce:
        emit({"type": "session_state", "state": "connecting", "detail": "Loading SenseVoice model..."})
    if config.stt_model == "breeze-gguf":
        if announce:
            emit({"type": "session_state", "state": "connecting", "detail": "Loading Breeze ASR model..."})
        try:
            breeze_vocabulary = build_qwen3_vocabulary(
                config.dictation_initial_prompt_text, config.dictation_dictionary_text, hotwords=config.dictation_hotwords,
            ) if config.mode == "dictation" else None
            return SenseVoiceTranscriber(
                min_silence_duration=vad_silence_seconds(config),
                session=get_breeze_gguf_model().new_session(breeze_vocabulary),
            )
        except Exception as error:
            emit({
                "type": "error",
                "code": "breeze_gguf_unavailable",
                "message": f"Breeze無法使用，這次改用 SenseVoice：{error}",
                "recoverable": True,
            })
            apple_fallback = _apple_stt_fallback_for_missing_models(config)
            if apple_fallback is not None:
                return apple_fallback
            if announce:
                emit({"type": "session_state", "state": "connecting", "detail": "Falling back to SenseVoice..."})
    if config.stt_model == "tea-asr":
        if announce:
            emit({"type": "session_state", "state": "connecting", "detail": "Loading TEA-ASR model..."})
        try:
            # A meeting sends no dictation hot words; its terms come from the dictionary it is already allowed to use.
            vocabulary = build_qwen3_vocabulary("", config.meeting_dictionary_text) if config.mode == "meeting" else (
                build_qwen3_vocabulary(
                    config.dictation_initial_prompt_text, config.dictation_dictionary_text, hotwords=config.dictation_hotwords))
            return SenseVoiceTranscriber(
                min_silence_duration=vad_silence_seconds(config),
                session=get_tea_asr_model().new_session(vocabulary),
            )
        except Exception as error:
            config.engine_fell_back = True
            emit({
                "type": "error",
                "code": "tea_asr_unavailable",
                "message": f"TEA-ASR 無法使用，這次改用 SenseVoice：{error}",
                "recoverable": True,
            })
            apple_fallback = _apple_stt_fallback_for_missing_models(config)
            if apple_fallback is not None:
                return apple_fallback
            if announce:
                emit({"type": "session_state", "state": "connecting", "detail": "Falling back to SenseVoice..."})
    vocabulary = None
    if config.mode == "dictation":
        vocabulary = build_qwen3_vocabulary(config.dictation_initial_prompt_text, config.dictation_dictionary_text, hotwords=config.dictation_hotwords)
    return SenseVoiceTranscriber(min_silence_duration=vad_silence_seconds(config), vocabulary=vocabulary)


def recognizer_writes_traditional(transcriber) -> bool:
    """True only for the recognisers known to write Traditional Chinese: Breeze, TEA-ASR and Apple speech
    listening in zh-TW. Anything else, including a recogniser added later, is converted as a Simplified writer."""
    if isinstance(transcriber, AppleSttTranscriber):
        return str(getattr(transcriber, "locale", "")).lower() == "zh-tw"
    if isinstance(transcriber, SenseVoiceTranscriber):
        return isinstance(getattr(transcriber, "recognizer", None), (BreezeGgufSession, TeaAsrSession))
    return False


def wants_traditional(source_lang: str, target_lang: str) -> bool:
    return (source_lang or "").lower() in {"zh-tw", "zh-hant"} or (target_lang or "").lower() in {"zh-tw", "zh-hant"}


@dataclass
class TranscriptChunk:
    mode: str
    session_id: str
    segment_id: str
    source_text: str
    started_at_ms: int
    ended_at_ms: int
    confidence: float
    detected_lang: str = ""
    # The speech this text came from (16 kHz mono float32). Only meeting transcribers fill it, for speaker clustering.
    audio: Any = field(default=None, repr=False, compare=False)
    # The text as shown and saved, converted once; None until then. source_text stays what the translator is given.
    display_text: str | None = field(default=None, repr=False, compare=False)


@dataclass
class DictationFragment:
    text: str
    started_at_ms: int = 0
    ended_at_ms: int = 0


@dataclass(frozen=True)
class DictationPunctuationRule:
    category: str
    position: str
    tokens: tuple[str, ...]
    punctuation: str


DICTATION_CLAUSE_BOUNDARY_MARKER = "<<dictation-clause-break>>"
DICTATION_SENTENCE_BOUNDARY_MARKER = "<<dictation-sentence-break>>"
DICTATION_PARAGRAPH_BOUNDARY_MARKER = "<<dictation-paragraph-break>>"
DICTATION_HESITATION_GAP_MS = 150
DICTATION_CLAUSE_GAP_MS = 400
DICTATION_SENTENCE_GAP_MS = 800
DICTATION_PARAGRAPH_GAP_MS = 1400

DICTATION_TAIL_PUNCTUATION_RULES: tuple[DictationPunctuationRule, ...] = (
    DictationPunctuationRule("question-tail", "tail", ("嗎", "對不對"), "？"),
    DictationPunctuationRule("soft-tail", "tail", ("吧",), "，"),
    DictationPunctuationRule("exclaim-tail", "tail", ("嘍", "囉"), "！"),
    DictationPunctuationRule("question-soft-tail", "tail", ("呢",), "？"),
    DictationPunctuationRule("statement-tail", "tail", ("啦", "喔", "哦"), "。"),
    # 了 also sits inside a clause ("去了公司", "調整了什麼"), so it only ends a sentence at the end or before a connector.
    DictationPunctuationRule("statement-le-tail", "tail", ("了",), "。"),
)

DICTATION_HEAD_PUNCTUATION_RULES: tuple[DictationPunctuationRule, ...] = (
    DictationPunctuationRule("turn-head", "head", ("但", "但是", "不過", "所以", "因此", "然後", "另外", "而且", "最後", "接著", "可是", "因為"), "，"),
    DictationPunctuationRule("list-head", "head", ("第一個", "第二個", "第三個", "第一點", "第二點", "第三點", "另外一個", "另一個", "接下來"), "，"),
)


@dataclass
class MeetingChunk:
    chunk: TranscriptChunk
    source: str
    turn_id: str
    speaker_id: str
    speaker_label: str
    speaker_kind: str = "source-default"
    speaker_profile_id: str = ""
    speaker_match_confidence: float = 0.0



# Speaker clustering inside one meeting source. The CAM++ cosine of two clips of the same voice is high and of different
# voices low; the threshold is NOT calibrated on real multi-speaker recordings yet (synthetic voices: same >= 0.88,
# different <= 0.34; on real speech 1.5 s clips of one voice scored a median of 0.65 against each other).
MEETING_SPEAKER_THRESHOLD = 0.6
MEETING_SPEAKER_MAX_SPEAKERS = 8
MEETING_SPEAKER_MIN_SAMPLES = int(SAMPLE_RATE * 1.2)  # shorter clips give unreliable embeddings
MEETING_SPEAKER_CENTROID_WINDOW = 20  # a centroid averages at most this many clips so it can follow a changing voice
# Short interjections ("對", "嗯，好") are too brief for a reliable embedding, so they may only switch to a speaker that
# is already known, and only on strong evidence; they never start a speaker or move a centroid.
MEETING_SPEAKER_SHORT_MIN_SAMPLES = int(SAMPLE_RATE * 0.4)
MEETING_SPEAKER_SHORT_SWITCH_SIMILARITY = 0.55
MEETING_SPEAKER_SHORT_SWITCH_MARGIN = 0.12
# A very short clip scores low against every voice, so a wide gap over the current speaker also counts on its own.
MEETING_SPEAKER_SHORT_SWITCH_WIDE_MARGIN = 0.2
# A full-length clip leaves the previous speaker only when it is clearly closer to someone else, so noise on a
# borderline clip does not flip the label back and forth inside one person's turn.
MEETING_SPEAKER_SWITCH_MARGIN = 0.05
# Only confident, long clips refine a centroid, so an interjection or a mixed clip cannot drag a voice model off course.
MEETING_SPEAKER_UPDATE_MIN_SIMILARITY = 0.65
MEETING_SPEAKER_UPDATE_MIN_SECONDS = 2.0
# Starting a new speaker is the costly mistake (labels multiply and never merge back), so it needs strong evidence:
# a clip long enough to trust AND clearly unlike everyone known. On real video audio one voice scored 0.5-0.85 against
# itself and short clips of 1.3-2.5 s scored 0.36-0.58, which spawned six "speakers" for two people.
MEETING_SPEAKER_NEW_MIN_SECONDS = 3.0
MEETING_SPEAKER_NEW_MARGIN = 0.1  # a new speaker needs a best similarity below threshold minus this
# End-of-meeting pass: the whole meeting is clustered again with every clip in view, which the live pass cannot do.
MEETING_RECLUSTER_RELIABLE_SECONDS = 2.0  # only clips this long decide the clusters; shorter ones are placed afterwards
MEETING_RECLUSTER_MAX_DECIDERS = 800
MEETING_RECLUSTER_SMALL_CLUSTER_SECONDS = 4.0  # a cluster with less speech than this is merged away when it resembles another
MEETING_RECLUSTER_SMALL_CLUSTER_MIN_SIMILARITY = 0.35


class SpeakerClusterer:
    """Greedy online clustering of speaker embeddings: join the closest centroid above the threshold, else start a new one."""

    def __init__(self, threshold: float = MEETING_SPEAKER_THRESHOLD, max_speakers: int = MEETING_SPEAKER_MAX_SPEAKERS) -> None:
        self.threshold = threshold
        self.max_speakers = max_speakers
        self.centroids: list[np.ndarray] = []
        self.counts: list[int] = []
        self.last_index = 0
        self.last_similarity: float | None = None  # best cosine of the latest clip, None for the first clip
        self.last_created = False

    @staticmethod
    def _unit(vector: Any) -> np.ndarray:
        array = np.asarray(vector, dtype=np.float32)
        norm = float(np.linalg.norm(array))
        return array / norm if norm > 0 else array

    def _similarities(self, unit: np.ndarray) -> list[float]:
        return [float(np.dot(unit, centroid)) for centroid in self.centroids]

    def _start_speaker(self, unit: np.ndarray, similarity: float | None) -> int:
        self.centroids.append(unit)
        self.counts.append(1)
        self.last_index = len(self.centroids) - 1
        self.last_similarity = similarity
        self.last_created = True
        return self.last_index

    def _refine(self, index: int, unit: np.ndarray) -> None:
        count = min(self.counts[index], MEETING_SPEAKER_CENTROID_WINDOW)
        self.centroids[index] = self._unit(self.centroids[index] * count + unit)
        self.counts[index] += 1

    def assign(self, vector: Any, seconds: float = MEETING_SPEAKER_UPDATE_MIN_SECONDS) -> int:
        """A full-length clip: join the closest speaker, or start a new one when the clip is long and nobody is anywhere near."""
        unit = self._unit(vector)
        self.last_created = False
        if not self.centroids:
            return self._start_speaker(unit, None)
        similarities = self._similarities(unit)
        best = int(np.argmax(similarities))
        self.last_similarity = similarities[best]
        if (
            similarities[best] < self.threshold - MEETING_SPEAKER_NEW_MARGIN
            and seconds >= MEETING_SPEAKER_NEW_MIN_SECONDS
            and len(self.centroids) < self.max_speakers
        ):
            return self._start_speaker(unit, similarities[best])
        previous = self.last_index
        # Stay with the previous speaker unless the clip is clearly closer to someone else.
        if best != previous and previous < len(similarities) and similarities[previous] >= self.threshold \
                and similarities[best] - similarities[previous] < MEETING_SPEAKER_SWITCH_MARGIN:
            best = previous
        if similarities[best] >= MEETING_SPEAKER_UPDATE_MIN_SIMILARITY and seconds >= MEETING_SPEAKER_UPDATE_MIN_SECONDS:
            self._refine(best, unit)
        elif len(self.centroids) == 1 and self.counts[0] < 3:
            self._refine(best, unit)  # the very first clips have nothing better to build the voice from
        self.last_index = best
        return best

    def assign_short(self, vector: Any) -> int:
        """A short interjection: keep the current speaker unless a known speaker is clearly and strongly closer."""
        unit = self._unit(vector)
        self.last_created = False
        if not self.centroids:
            self.last_similarity = None
            return self.last_index
        similarities = self._similarities(unit)
        best = int(np.argmax(similarities))
        self.last_similarity = similarities[best]
        previous = self.last_index if self.last_index < len(similarities) else 0
        margin = similarities[best] - similarities[previous]
        if best != previous and (
            margin >= MEETING_SPEAKER_SHORT_SWITCH_WIDE_MARGIN
            or (similarities[best] >= MEETING_SPEAKER_SHORT_SWITCH_SIMILARITY and margin >= MEETING_SPEAKER_SHORT_SWITCH_MARGIN)
        ):
            self.last_index = best
            return best
        return previous


def recluster_meeting_speakers(
    clips: list[tuple[np.ndarray | None, float]],
    threshold: float = MEETING_SPEAKER_THRESHOLD,
    expected_speakers: int = 0,
    trace: list[str] | None = None,
) -> list[int]:
    """Cluster the speaker embeddings of one source again after the meeting, with every clip in view.

    `clips` are (embedding or None, seconds) in time order; the result is a 0-based speaker number per clip, numbered by first
    appearance. Long clips decide the clusters (average linkage on cosine similarity, stopping below threshold - 0.1 like the
    live pass). Clusters with very little speech that resemble another are merged away, and `expected_speakers`, when given,
    is an upper bound. Shorter clips join the closest cluster; the shortest keep the previous clip's speaker."""
    if not clips:
        return []
    merge_floor = threshold - MEETING_SPEAKER_NEW_MARGIN
    units: list[np.ndarray | None] = []
    for vector, _seconds in clips:
        if vector is None:
            units.append(None)
            continue
        array = np.asarray(vector, dtype=np.float32)
        norm = float(np.linalg.norm(array))
        units.append(array / norm if norm > 0 else None)
    reliable = [i for i, (_v, seconds) in enumerate(clips) if units[i] is not None and seconds >= MEETING_RECLUSTER_RELIABLE_SECONDS]
    if trace is not None:
        trace.append(f"clips={len(clips)} reliable={len(reliable)} merge_floor={merge_floor:.2f} expected={expected_speakers or '-'}")
    if not reliable:
        return [0] * len(clips)
    if len(reliable) > MEETING_RECLUSTER_MAX_DECIDERS:
        # A very long meeting: the longest clips decide the clusters (the cost grows with the cube of their number), the rest are placed after.
        keep = set(sorted(reliable, key=lambda i: -clips[i][1])[:MEETING_RECLUSTER_MAX_DECIDERS])
        reliable = [i for i in reliable if i in keep]

    members: list[list[int]] = [[i] for i in reliable]
    weights: list[float] = [clips[i][1] for i in reliable]
    matrix = np.array([[float(np.dot(units[a], units[b])) for b in reliable] for a in reliable])  # type: ignore[arg-type]
    # Average linkage weighted by seconds: a cluster's similarity to another is the mean over all of its clip pairs, so one odd clip
    # cannot pull two different voices together and a single stray clip does not become a cluster of its own.
    pair_weight = np.outer(weights, weights)
    totals = matrix * pair_weight  # sum of w_i * w_j * s_ij, kept per pair of clusters
    totals_by_cluster = totals.copy()

    def merge(a: int, b: int) -> None:
        nonlocal totals_by_cluster, pair_weight
        totals_by_cluster[a, :] += totals_by_cluster[b, :]
        totals_by_cluster[:, a] += totals_by_cluster[:, b]
        pair_weight = np.outer(weights, weights)
        members[a] += members[b]
        weights[a] += weights[b]
        keep = [k for k in range(len(members)) if k != b]
        totals_by_cluster = totals_by_cluster[np.ix_(keep, keep)]
        del members[b], weights[b]
        pair_weight = np.outer(weights, weights)

    def similarity_matrix() -> np.ndarray:
        return totals_by_cluster / pair_weight

    cap = expected_speakers if expected_speakers > 0 else 0

    def closest_pair() -> tuple[float, int, int]:
        sims = np.where(np.triu(np.ones(sims_shape := (len(members), len(members))), k=1) > 0, similarity_matrix(), -2.0)
        flat = int(np.argmax(sims))
        a, b = divmod(flat, sims_shape[1])
        return float(sims[a, b]), a, b

    while len(members) > 1:
        similarity, a, b = closest_pair()
        if similarity < merge_floor:
            if trace is not None:
                trace.append(f"stop: closest pair sim={similarity:.2f} < floor; clusters={len(members)} seconds={[round(w, 1) for w in weights]}")
            break
        merge(a, b)
    # Little speech and a resemblance to someone else: a stray, not a person. Skipped while the count is within the expected one.
    while len(members) > 1 and not (cap and len(members) <= cap):
        smallest = min(range(len(weights)), key=lambda k: weights[k])
        if weights[smallest] >= MEETING_RECLUSTER_SMALL_CLUSTER_SECONDS:
            break
        sims = similarity_matrix()[smallest].copy()
        sims[smallest] = -2.0
        nearest = int(np.argmax(sims))
        if sims[nearest] < MEETING_RECLUSTER_SMALL_CLUSTER_MIN_SIMILARITY:
            break
        if trace is not None:
            trace.append(f"absorb: cluster of {weights[smallest]:.1f}s into one of {weights[nearest]:.1f}s (sim={sims[nearest]:.2f})")
        merge(nearest, smallest)
    # Only then enforce the expected count, so it removes the least distinct voices rather than whatever merges first.
    while cap and len(members) > cap:
        _similarity, a, b = closest_pair()
        merge(a, b)

    centroids: list[np.ndarray] = []
    for indexes in members:
        total = np.sum([units[i] * clips[i][1] for i in indexes], axis=0)  # type: ignore[operator]
        norm = float(np.linalg.norm(total))
        centroids.append(total / norm if norm > 0 else total)

    labels: list[int | None] = [None] * len(clips)
    for cluster, indexes in enumerate(members):
        for i in indexes:
            labels[i] = cluster
    previous: int | None = None
    for i, (_vector, seconds) in enumerate(clips):
        if labels[i] is None and units[i] is not None:
            similarities = [float(np.dot(units[i], centroid)) for centroid in centroids]
            best = int(np.argmax(similarities))
            if seconds >= MEETING_SPEAKER_MIN_SAMPLES / SAMPLE_RATE:
                labels[i] = best
            elif seconds >= MEETING_SPEAKER_SHORT_MIN_SAMPLES / SAMPLE_RATE and previous is not None:
                # An interjection: it leaves the previous speaker only on the same strong evidence the live pass asks for.
                margin = similarities[best] - similarities[previous]
                if best != previous and (
                    margin >= MEETING_SPEAKER_SHORT_SWITCH_WIDE_MARGIN
                    or (similarities[best] >= MEETING_SPEAKER_SHORT_SWITCH_SIMILARITY and margin >= MEETING_SPEAKER_SHORT_SWITCH_MARGIN)
                ):
                    labels[i] = best
        if labels[i] is None:
            labels[i] = previous
        previous = labels[i]
    following: int | None = None
    for i in range(len(labels) - 1, -1, -1):
        if labels[i] is None:
            labels[i] = following
        following = labels[i]
    order: dict[int, int] = {}
    result: list[int] = []
    for label in labels:
        key = 0 if label is None else label
        if key not in order:
            order[key] = len(order)
        result.append(order[key])
    return result


def stable_speaker_numbers(live: list[int], final: list[int], weights: list[float]) -> list[int]:
    """Give each final cluster the live speaker number it overlaps most (by seconds), when nobody else claimed it, so the
    names the user already typed stay attached to the right voice; the rest take the lowest numbers left."""
    overlap: dict[tuple[int, int], float] = {}
    for old, new, weight in zip(live, final, weights):
        overlap[(new, old)] = overlap.get((new, old), 0.0) + weight
    mapping: dict[int, int] = {}
    taken: set[int] = set()
    for (new, old), _weight in sorted(overlap.items(), key=lambda item: -item[1]):
        if new in mapping or old in taken:
            continue
        mapping[new] = old
        taken.add(old)
    next_free = 0
    for new in sorted(set(final)):
        if new in mapping:
            continue
        while next_free in taken:
            next_free += 1
        mapping[new] = next_free
        taken.add(next_free)
    return [mapping[new] for new in final]


class SpeakerEmbedder:
    """CAM++ speaker embeddings through sherpa-onnx."""

    def __init__(self, model_path: str) -> None:
        extractor_config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=model_path, num_threads=1)
        if not extractor_config.validate():
            raise RuntimeError(f"speaker embedding model is not usable: {model_path}")
        self._extractor = sherpa_onnx.SpeakerEmbeddingExtractor(extractor_config)

    def embed(self, audio: np.ndarray) -> np.ndarray:
        stream = self._extractor.create_stream()
        stream.accept_waveform(sample_rate=SAMPLE_RATE, waveform=np.asarray(audio, dtype=np.float32))
        stream.input_finished()
        return np.asarray(self._extractor.compute(stream), dtype=np.float32)


def run_transcribe_probe(model_path: str = "", audio_path: str = "") -> dict[str, Any]:
    """Packaging check: can this build load transcribe.cpp (and, given a GGUF and a WAV, really recognise speech)?
    Used by scripts/verify-app-artifact.sh against the packaged sidecar."""
    try:
        import transcribe_cpp
    except Exception as error:  # noqa: BLE001 - the probe reports, it never raises
        return {"ok": False, "stage": "import", "error": f"{type(error).__name__}: {error}"}
    result: dict[str, Any] = {"ok": True, "stage": "import", "provider": None}
    try:
        from transcribe_cpp import _library

        result["provider"] = _library.selected_provider()
    except Exception:  # noqa: BLE001
        pass
    if not model_path:
        return result
    try:
        transcribe_cpp.set_log_callback(_route_native_log)
        model = transcribe_cpp.Model(model_path)
        try:
            result["stage"] = "load"
            if audio_path:
                import wave

                with wave.open(audio_path) as handle:
                    samples = np.frombuffer(handle.readframes(handle.getnframes()), dtype=np.int16).astype(np.float32) / 32768
                result["text"] = model.session().run(samples, language="zh").text
                result["stage"] = "recognise"
        finally:
            model.close()
    except Exception as error:  # noqa: BLE001
        return {"ok": False, "stage": result["stage"], "error": f"{type(error).__name__}: {error}"}
    return result


class GroqWhisperBatchTranscriber:
    """Batch dictation transcriber backed by Groq audio transcription."""

    def __init__(
        self,
        api_key: str,
        source_lang: str = "auto",
        initial_prompt: str = "",
        vocabulary_context: str = "",
        personal_glossary: str = "",
        model: str = "whisper-large-v3-turbo",
        timeout_seconds: float = 20.0,
    ) -> None:
        self.finalized_ids: set[str] = set()
        self._segment_counter = 0
        self._api_key = api_key.strip()
        self._source_lang = normalize_groq_transcription_lang(source_lang)
        self._prompt = build_groq_transcription_prompt(initial_prompt, vocabulary_context, personal_glossary)
        self._model = model
        self._timeout_seconds = timeout_seconds

    def feed_audio(self, samples: np.ndarray, base_time_ms: int) -> list[TranscriptChunk]:
        return []

    def flush(self, base_time_ms: int) -> list[TranscriptChunk]:
        return []

    def stop(self) -> None:
        return

    def _build_multipart_body(self, wav_bytes: bytes, filename: str) -> tuple[bytes, str]:
        boundary = f"----BiCaption{uuid.uuid4().hex}"
        parts: list[bytes] = []

        def add_text(name: str, value: str) -> None:
            parts.extend([
                f"--{boundary}\r\n".encode("utf-8"),
                f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"),
                value.encode("utf-8"),
                b"\r\n",
            ])

        add_text("model", self._model)
        if self._prompt:
            add_text("prompt", self._prompt)
        if self._source_lang:
            add_text("language", self._source_lang)
        add_text("response_format", "verbose_json")

        parts.extend([
            f"--{boundary}\r\n".encode("utf-8"),
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'.encode("utf-8"),
            b"Content-Type: audio/wav\r\n\r\n",
            wav_bytes,
            b"\r\n",
            f"--{boundary}--\r\n".encode("utf-8"),
        ])
        return b"".join(parts), boundary

    def _send_request(self, wav_bytes: bytes) -> dict[str, Any]:
        body, boundary = self._build_multipart_body(wav_bytes, "dictation.wav")
        request = urllib.request.Request(
            "https://api.groq.com/openai/v1/audio/transcriptions",
            data=body,
            headers={
                "Authorization": f"Bearer {self._api_key}",
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "Accept": "application/json",
                "User-Agent": f"BiCaption/{app_version()} (dev; macOS)",
            },
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=self._timeout_seconds) as response:
            return json.loads(response.read().decode("utf-8"))

    def transcribe_buffer(self, audio: np.ndarray, base_time_ms: int) -> list[TranscriptChunk]:
        if audio.size < (SAMPLE_RATE * 0.3) or not self._api_key:
            return []

        pcm16 = np.clip(audio, -1.0, 1.0)
        pcm16 = (pcm16 * 32767).astype(np.int16)
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as handle:
            temp_path = handle.name
        try:
            with wave.open(temp_path, "wb") as wav_file:
                wav_file.setnchannels(CHANNELS)
                wav_file.setsampwidth(2)
                wav_file.setframerate(SAMPLE_RATE)
                wav_file.writeframes(pcm16.tobytes())
            with open(temp_path, "rb") as handle:
                payload = self._send_request(handle.read())
        except urllib.error.HTTPError as error:
            detail = ""
            try:
                detail = error.read().decode("utf-8", errors="ignore")
            except Exception:
                detail = ""
            trace_debug(f"Groq transcription http_error status={error.code} detail={describe_error_body(detail)}")
            if is_groq_transcription_quota_error(error.code, detail):
                emit({
                    "type": "error",
                    "code": "groq_whisper_quota_exceeded",
                    "message": "Groq Whisper 額度已用完，請改用本地 STT 或稍後再試。",
                    "recoverable": True,
                })
            return []
        except Exception as error:
            trace_debug(f"Groq transcription error: {error}")
            return []
        finally:
            try:
                os.unlink(temp_path)
            except OSError:
                pass

        text = normalize_text(str(payload.get("text", "")))
        detected_lang = normalize_text(str(payload.get("language", self._source_lang or "")))
        if not text:
            return []

        self._segment_counter += 1
        duration_ms = int(audio.size / SAMPLE_RATE * 1000)
        return [TranscriptChunk(
            mode=_emit_context["mode"],
            session_id=_emit_context["sessionId"],
            segment_id=f"groq-whisper-{self._segment_counter}",
            source_text=text,
            started_at_ms=base_time_ms,
            ended_at_ms=base_time_ms + duration_ms,
            confidence=0.0,
            detected_lang=detected_lang,
        )]


SCREENCAPTUREKIT_DEVICE_ID = "__screencapturekit__"
DISABLED_DEVICE_ID = "__disabled__"


class WarmMicHub:
    """Keeps one microphone stream open and the last few hundred milliseconds of it, so a dictation that starts on a key press
    can begin with the audio from just before the press. Opening a stream per press loses the first ~200 ms.

    A capture attaches by handing in a feed callable: it first receives the buffered pre-roll, then every new block, so the
    audio it sees is contiguous. Detaching leaves the stream running."""

    PRE_ROLL_MS = 450
    BLOCKSIZE = 1024
    STALE_AFTER_SECONDS = 1.0

    def __init__(self, stream_factory=None) -> None:
        self._stream_factory = stream_factory
        self._lock = threading.Lock()
        self._stream = None
        self._device_index: int | None = None
        self._ring: collections.deque[np.ndarray] = collections.deque(
            maxlen=max(1, math.ceil(self.PRE_ROLL_MS * SAMPLE_RATE / 1000 / self.BLOCKSIZE)))
        self._feed = None
        self._last_block_at = 0.0
        self._default_input_id: int | None = None
        self._opened_as_default = False  # False for a device the user picked, even if it happens to be the default
        # Set by the app's setting: dictation then records through this stream and never opens a second one.
        self.wanted = False

    @property
    def device_index(self) -> int | None:
        return self._device_index

    def follows_default(self) -> bool:
        """True while the stream was opened as the system default and that is still the current default input."""
        return (self._opened_as_default and self.is_ready_for(self._device_index) and self._default_input_id is not None
                and system_default_input_id() == self._default_input_id)

    def _callback(self, indata, _frames, _time_info, _status) -> None:
        mono = np.copy(indata[:, 0])
        with self._lock:
            self._last_block_at = time.monotonic()
            feed = self._feed
            if feed is None:
                self._ring.append(mono)
        if feed is not None:
            feed(mono)

    def start(self, device_index: int | None, as_default: bool = False) -> None:
        if device_index is None:
            self.stop()
            return
        if self.is_ready_for(device_index) and system_default_input_id() == self._default_input_id:
            self._opened_as_default = as_default
            return
        self.stop()
        require_working_audio()
        factory = self._stream_factory or (lambda cb, dev: sd.InputStream(
            samplerate=SAMPLE_RATE, channels=CHANNELS, dtype="float32", device=dev, callback=cb, blocksize=self.BLOCKSIZE))
        stream = factory(self._callback, device_index)
        stream.start()
        with self._lock:
            self._stream = stream
            self._device_index = device_index
            self._default_input_id = system_default_input_id()
            self._opened_as_default = as_default
            self._last_block_at = time.monotonic()
            self._ring.clear()
        trace_debug(f"warm mic started device_index={device_index}")

    def stop(self) -> None:
        with self._lock:
            stream, self._stream = self._stream, None
            self._device_index = None
            self._feed = None
            self._ring.clear()
        if stream is not None:
            close_stream(stream)
            trace_debug("warm mic stopped")

    def is_ready_for(self, device_index: int | None) -> bool:
        """True while the stream runs on this device and has produced audio recently (a stalled one is not trusted)."""
        with self._lock:
            return (self._stream is not None and device_index is not None and self._device_index == device_index
                    and time.monotonic() - self._last_block_at < self.STALE_AFTER_SECONDS)

    def attach(self, feed) -> int:
        """Replays the pre-roll into `feed`, then routes live blocks to it. Returns the pre-roll length in samples."""
        with self._lock:
            pre_roll = list(self._ring)
            self._ring.clear()
            self._feed = feed
        for block in pre_roll:
            feed(block)
        return int(sum(block.size for block in pre_roll))

    def detach(self) -> None:
        with self._lock:
            self._feed = None


WARM_MIC = WarmMicHub()


class AudioCapture:
    def __init__(self, device_id: str, chunk_ms: int, output_device_id: str | None = None,
                 sck_pipe_path: str | None = None, sck_sample_rate: int = 48000, use_warm_mic: bool = False) -> None:
        self.device_id = device_id
        self._use_warm_mic = use_warm_mic
        self._warm_attached = False
        self._mic_disabled = device_id == DISABLED_DEVICE_ID
        if self._mic_disabled:
            self.device_index = None
        else:
            self.device_index = resolve_device(device_id, require_input=True)
            if self.device_index is None:
                raise RuntimeError(f"Audio input device not found: {device_id}")
        self.output_device_id = output_device_id
        self.output_device_index: int | None = None
        self._sck_proc: subprocess.Popen | None = None
        self._sck_thread: threading.Thread | None = None
        self._sck_stderr_thread: threading.Thread | None = None
        self._sck_pipe_path: str | None = sck_pipe_path
        self._sck_pipe_thread: threading.Thread | None = None
        self._sck_pipe_fd: int | None = None
        self._sck_sample_rate: int = sck_sample_rate
        self._sck_resampler = StreamingLinearResampler(self._sck_sample_rate, SAMPLE_RATE)
        self._use_sck = output_device_id == SCREENCAPTUREKIT_DEVICE_ID
        if not self._use_sck and output_device_id and output_device_id not in {"", "none", "disabled"}:
            self.output_device_index = resolve_device(output_device_id, require_input=True)
        self.chunk_ms = max(200, chunk_ms)
        self.queue: queue.Queue[np.ndarray] = queue.Queue()
        self.output_queue: queue.Queue[np.ndarray] = queue.Queue()
        self.level = 0.0
        self.stream: sd.InputStream | None = None
        self.output_stream: sd.InputStream | None = None
        self._sck_bytes_received = 0
        self._sck_samples_received = 0
        self._sck_chunks_received = 0
        self._sck_peak = 0.0  # loudest sample so far: tells silence from no packets in the trace
        self._sck_started_at_monotonic = 0.0
        self._sck_last_trace_at_monotonic = 0.0

    def _make_callback(self, target_queue: queue.Queue[np.ndarray], is_primary: bool = True):
        def callback(indata: np.ndarray, frames: int, _time_info: Any, status: sd.CallbackFlags) -> None:
            if status:
                emit({"type": "error", "code": "audio_callback_status", "message": str(status), "recoverable": True})
            mono = np.copy(indata[:, 0])
            if is_primary:
                self.level = max(0.0, min(1.0, math.sqrt(float(np.mean(np.abs(mono))) * 8)))
            target_queue.put(mono)
        return callback

    def _note_sck_audio(self, byte_count: int, sample_count: int, source: str) -> None:
        now = time.monotonic()
        if self._sck_started_at_monotonic <= 0:
            self._sck_started_at_monotonic = now
        self._sck_bytes_received += byte_count
        self._sck_samples_received += sample_count
        self._sck_chunks_received += 1
        if now - self._sck_last_trace_at_monotonic < (1.0 if trace_content_enabled() else 10.0):
            return
        self._sck_last_trace_at_monotonic = now
        elapsed_ms = int((now - self._sck_started_at_monotonic) * 1000)
        trace_debug(
            "sck_audio_progress "
            f"source={source} elapsed_ms={elapsed_ms} "
            f"bytes={self._sck_bytes_received} samples={self._sck_samples_received} "
            f"chunks={self._sck_chunks_received} peak={self._sck_peak:.3f}"
        )

    def _read_sck_pipe(self) -> None:
        """Background thread: read PCM float32 from apple-stt --audio-tap stdout."""
        proc = self._sck_proc
        if proc is None or proc.stdout is None:
            return
        chunk_bytes = 1024 * 4  # 1024 samples * 4 bytes per float32 = 64ms at 16kHz
        try:
            while True:
                data = proc.stdout.read(chunk_bytes)
                if not data:
                    break
                samples = np.frombuffer(data, dtype=np.float32).copy()
                if samples.size > 0:
                    self._sck_peak = max(self._sck_peak, float(np.max(np.abs(samples))))
                    self._note_sck_audio(len(data), int(samples.size), 'apple-stt-stdout')
                    self.output_queue.put(samples)
        except Exception as exc:
            emit({"type": "error", "code": "sck_pipe_error", "message": str(exc), "recoverable": True})
        finally:
            trace_debug(
                "sck_audio_reader_exit "
                "source=apple-stt-stdout "
                f"bytes={self._sck_bytes_received} samples={self._sck_samples_received} "
                f"chunks={self._sck_chunks_received} peak={self._sck_peak:.3f}"
            )

    def _read_electron_sck_pipe(self) -> None:
        """Background thread: read PCM float32 from Electron-created named pipe."""
        pipe_path = self._sck_pipe_path
        if not pipe_path:
            return
        chunk_bytes = 960 * 4  # ~20ms at 48kHz, 960 samples * 4 bytes
        try:
            fd = os.open(pipe_path, os.O_RDONLY)
            self._sck_pipe_fd = fd
            trace_debug(
                f"_read_electron_sck_pipe opened {pipe_path} "
                f"input_rate={self._sck_sample_rate} output_rate={SAMPLE_RATE}"
            )
            with os.fdopen(fd, "rb") as f:
                while True:
                    data = f.read(chunk_bytes)
                    if not data:
                        break
                    samples = np.frombuffer(data, dtype=np.float32).copy()
                    if samples.size == 0:
                        continue
                    samples = self._sck_resampler.process(samples)
                    if samples.size == 0:
                        continue
                    # Update level from SCK audio when mic is disabled.
                    if self._mic_disabled:
                        self.level = max(0.0, min(1.0, math.sqrt(float(np.mean(np.abs(samples))) * 8)))
                    self._sck_peak = max(self._sck_peak, float(np.max(np.abs(samples))))
                    self._note_sck_audio(len(data), int(samples.size), 'electron-pipe')
                    self.output_queue.put(samples)
        except Exception as exc:
            emit({"type": "error", "code": "sck_pipe_error", "message": str(exc), "recoverable": True})
        finally:
            self._sck_pipe_fd = None
            trace_debug(
                "sck_audio_reader_exit "
                "source=electron-pipe "
                f"bytes={self._sck_bytes_received} samples={self._sck_samples_received} "
                f"chunks={self._sck_chunks_received} peak={self._sck_peak:.3f}"
            )

    def _read_sck_stderr(self) -> None:
        """Background thread: relay stderr lines from apple-stt --audio-tap as log events."""
        proc = self._sck_proc
        if proc is None or proc.stderr is None:
            return
        try:
            for raw_line in proc.stderr:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                trace_debug(f"audio_tap_stderr {line}")
                try:
                    msg = json.loads(line)
                    emit({"type": "info", "message": f"[audio-tap] {msg.get('type', 'unknown')}: {msg.get('message', line)}"})
                except json.JSONDecodeError:
                    emit({"type": "info", "message": f"[audio-tap] {line}"})
        except Exception:
            pass

    def start(self) -> None:
        # Use a small fixed blocksize for low-latency audio callbacks.
        # Previously tied to chunk_ms, but that created 200ms+ buffers.
        # 1024 samples = 64ms at 16kHz — matches Apple's recommended tap size.
        blocksize = 1024
        require_working_audio()
        if not self._mic_disabled and self._use_warm_mic and WARM_MIC.wanted and not WARM_MIC.is_ready_for(self.device_index):
            try:
                WARM_MIC.start(self.device_index, self.device_id == SYSTEM_DEFAULT_DEVICE_ID)
            except Exception as error:
                trace_debug(f"warm mic reopen failed ({error}); opening for this recording only")
                require_working_audio()
        if not self._mic_disabled and self._use_warm_mic and WARM_MIC.is_ready_for(self.device_index):
            def feed(mono: np.ndarray) -> None:
                self.level = max(0.0, min(1.0, math.sqrt(float(np.mean(np.abs(mono))) * 8)))
                self.queue.put(mono)
            pre_roll_samples = WARM_MIC.attach(feed)
            self._warm_attached = True
            trace_debug(f"AudioCapture.start warm mic pre_roll_ms={int(pre_roll_samples * 1000 / SAMPLE_RATE)}")
        elif not self._mic_disabled:
            self.stream = sd.InputStream(
                samplerate=SAMPLE_RATE, channels=CHANNELS, dtype="float32",
                device=self.device_index, callback=self._make_callback(self.queue, is_primary=True),
                blocksize=blocksize,
            )
            self.stream.start()
        trace_debug(f"AudioCapture.start mic_disabled={self._mic_disabled} _use_sck={self._use_sck} output_device_id={self.output_device_id!r} output_device_index={self.output_device_index}")
        if self._use_sck:
            if self._sck_pipe_path:
                # Electron drives SCK capture via desktopCapturer; read PCM from named pipe.
                self._sck_pipe_thread = threading.Thread(target=self._read_electron_sck_pipe, daemon=True)
                self._sck_pipe_thread.start()
                emit({"type": "info", "message": f"Reading system audio from Electron pipe: {self._sck_pipe_path}"})
            else:
                # Fallback: spawn apple-stt --audio-tap for ScreenCaptureKit system audio.
                if not os.path.isfile(APPLE_STT_BIN):
                    emit({"type": "error", "code": "sck_binary_missing",
                          "message": f"apple-stt binary not found at {APPLE_STT_BIN}. "
                                     "Run: bash scripts/build-apple-stt.sh",
                          "recoverable": False})
                    return
                self._sck_proc = subprocess.Popen(
                    [APPLE_STT_BIN, "--audio-tap"],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                )
                trace_debug(f"AudioCapture.start launched apple-stt pid={self._sck_proc.pid} bin={APPLE_STT_BIN}")
                import time as _time
                _time.sleep(0.5)
                if self._sck_proc.poll() is not None:
                    stderr_out = ""
                    if self._sck_proc.stderr:
                        stderr_out = self._sck_proc.stderr.read().decode("utf-8", errors="replace").strip()
                    emit({"type": "error", "code": "sck_process_failed",
                          "message": f"audio-tap process exited immediately: {stderr_out}",
                          "recoverable": True})
                    self._sck_proc = None
                    self._use_sck = False
                    return
                self._sck_thread = threading.Thread(target=self._read_sck_pipe, daemon=True)
                self._sck_thread.start()
                self._sck_stderr_thread = threading.Thread(target=self._read_sck_stderr, daemon=True)
                self._sck_stderr_thread.start()
                emit({"type": "info", "message": "ScreenCaptureKit system audio tap started"})
        elif self.output_device_index is not None:
            self.output_stream = sd.InputStream(
                samplerate=SAMPLE_RATE, channels=CHANNELS, dtype="float32",
                device=self.output_device_index, callback=self._make_callback(self.output_queue, is_primary=False),
                blocksize=blocksize,
            )
            self.output_stream.start()

    def stop(self) -> None:
        if self._use_sck:
            trace_debug(
                "AudioCapture.stop sck_summary "
                f"bytes={self._sck_bytes_received} samples={self._sck_samples_received} "
                f"chunks={self._sck_chunks_received}"
            )
        if self._warm_attached:
            WARM_MIC.detach()
            self._warm_attached = False
            if not WARM_MIC.wanted:
                WARM_MIC.stop()
        for s in [self.stream, self.output_stream]:
            if s is not None:
                close_stream(s)
        self.stream = None
        self.output_stream = None
        # Close Electron SCK pipe if open.
        if self._sck_pipe_fd is not None:
            try:
                os.close(self._sck_pipe_fd)
            except OSError:
                pass
            self._sck_pipe_fd = None
        self._sck_pipe_path = None
        if self._sck_proc is not None:
            self._sck_proc.terminate()
            try:
                self._sck_proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self._sck_proc.kill()
            self._sck_proc = None

    def _drain_queue(self, q: queue.Queue[np.ndarray]) -> np.ndarray:
        chunks: list[np.ndarray] = []
        while True:
            try:
                chunks.append(q.get_nowait())
            except queue.Empty:
                break
        if not chunks:
            return np.zeros(0, dtype=np.float32)
        return np.concatenate(chunks).astype(np.float32)

    def _has_output_source(self) -> bool:
        return self.output_device_index is not None or self._use_sck

    def drain(self) -> np.ndarray:
        primary = self.drain_primary()
        if not self._has_output_source():
            return primary
        secondary = self.drain_output()
        if primary.size == 0 and secondary.size == 0:
            return np.zeros(0, dtype=np.float32)
        if primary.size == 0:
            return secondary
        if secondary.size == 0:
            return primary
        max_len = max(primary.size, secondary.size)
        if primary.size < max_len:
            primary = np.pad(primary, (0, max_len - primary.size))
        if secondary.size < max_len:
            secondary = np.pad(secondary, (0, max_len - secondary.size))
        return np.clip(primary + secondary, -1.0, 1.0).astype(np.float32)

    def drain_primary(self) -> np.ndarray:
        return self._drain_queue(self.queue)

    def drain_output(self) -> np.ndarray:
        if not self._has_output_source():
            return np.zeros(0, dtype=np.float32)
        return self._drain_queue(self.output_queue)


MAX_SPEECH_SECONDS = 10.0  # Force segment split for multi-speaker scenarios
MIN_SPEECH_SAMPLES = int(SAMPLE_RATE * 0.3)  # Ignore segments shorter than 0.3s
VAD_THRESHOLD = 0.25  # Silero speech probability needed to start a segment
VAD_PRE_ROLL_MS = 200  # Audio kept before each VAD speech start so leading consonants reach the recognizer
VAD_END_PAD_MS = 150  # Audio kept after each speech end (Silero-probability segmenter only)
VAD_HISTORY_SECONDS = 65  # Covers the VAD's 60s buffer (segments can run past MAX_SPEECH_SECONDS) plus pre-roll


_JUNK_TERMS = {"undefined", "null", "none"}


def build_qwen3_vocabulary(initial_prompt_text: str, dictionary_text: str, limit: int = 100, hotwords: str = "") -> list[str]:
    """Hot-words for Qwen3-ASR, in priority order (it weighs earlier terms more): the dedicated hot-word list, then the
    comma-separated initial prompt terms, then the spellings the personal dictionary maps to (the left side of
    'X <= wrong' and the right side of 'wrong => X'). Case-insensitive de-duplication keeps the first spelling;
    settings written by older builds can contain the literal word 'undefined', which is dropped."""
    candidates: list[str] = []
    for source in (hotwords, initial_prompt_text):
        for raw in (source or "").replace("\n", ",").split(","):
            candidates.append(normalize_text(raw))
    try:
        candidates.extend(entry.canonical for entry in parse_dictation_dictionary(dictionary_text or ""))
    except Exception as error:
        trace_debug(f"qwen3 vocabulary: dictionary ignored ({error})")
    seen: set[str] = set()
    terms: list[str] = []
    for term in candidates:
        key = term.lower()
        if not term or key in _JUNK_TERMS or key in seen:
            continue
        seen.add(key)
        terms.append(term)
        if len(terms) >= limit:
            break
    return terms


_sensevoice_recognizer = None
_sensevoice_recognizer_last_used = 0.0
_sensevoice_recognizer_lock = threading.Lock()
# The loaded recognizer holds ~730 MB of RAM, so it is dropped after this much idle time (the next press reloads in ~0.7s).
STOP_CONSUMER_JOIN_SECONDS = float(os.environ.get("BICAPTION_STOP_CONSUMER_JOIN_SECONDS", "8"))
SENSEVOICE_IDLE_TTL_SECONDS = float(os.environ.get("BICAPTION_SENSEVOICE_IDLE_SECONDS", "600"))
# Experimental: BICAPTION_SENSEVOICE_BACKEND=gguf plus BICAPTION_SENSEVOICE_GGUF=<model.gguf> runs SenseVoice through
# the transcribe.cpp Python binding (~60% less memory in the benchmark). Anything else keeps sherpa-onnx.
SENSEVOICE_BACKEND_ENV = "BICAPTION_SENSEVOICE_BACKEND"
SENSEVOICE_GGUF_PATH_ENV = "BICAPTION_SENSEVOICE_GGUF"
# Fixed Traditional-Chinese prompt for the Qwen3-ASR family (TEA-ASR is a tune of it).
QWEN3_CONTEXT_PROMPT = "以下是台灣人用繁體中文口語說的話，常夾雜英文技術名詞。"


class SherpaSenseVoiceSession:
    """One transcriber's view of the shared sherpa-onnx recognizer."""

    def __init__(self, recognizer) -> None:
        self._recognizer = recognizer

    def recognize(self, audio: np.ndarray) -> tuple[str, str]:
        stream = self._recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE, audio)
        self._recognizer.decode_stream(stream)
        result = stream.result
        return result.text, result.lang


class GgufSenseVoiceSession:
    def __init__(self, session) -> None:
        self._session = session

    def recognize(self, audio: np.ndarray) -> tuple[str, str]:
        result = self._session.run(np.asarray(audio, dtype=np.float32))
        return result.text, result.language


def _route_native_log(level: int, message: str) -> None:
    """transcribe.cpp log levels: 1=info, 2=warn, 3=error, 4=debug. Only warnings and errors are kept."""
    if level in (2, 3) and message.strip():
        trace_debug(f"transcribe.cpp {'error' if level == 3 else 'warning'}: {message.strip()}")


def _close_model_at_exit(model) -> None:
    """Close a model at interpreter exit without keeping it alive: _close_model_at_exit(model) stores a bound method,
    i.e. a strong reference, which made every idle release a no-op because the model could never be collected."""
    import weakref

    reference = weakref.ref(model)

    def close() -> None:
        target = reference()
        if target is not None:
            target.close()

    atexit.register(close)


class _SessionTracking:
    """Remembers which sessions are still alive so an idle release never closes a model under a running dictation."""

    def _track(self, session):
        import weakref

        if not hasattr(self, "_live_sessions"):
            self._live_sessions = weakref.WeakSet()
        self._live_sessions.add(session)
        return session

    def in_use(self) -> bool:
        return len(getattr(self, "_live_sessions", ())) > 0


class Qwen3AsrSession:
    def __init__(self, session, vocabulary: list[str] | None) -> None:
        self._session = session
        self._options: dict[str, Any] = {"prompt": QWEN3_CONTEXT_PROMPT}
        if vocabulary:
            self._options["vocabulary"] = list(vocabulary)

    def recognize(self, audio: np.ndarray) -> tuple[str, str]:
        result = self._session.run(np.asarray(audio, dtype=np.float32), **self._options)
        return result.text, result.language


class Qwen3AsrModel(_SessionTracking):
    """Qwen3-ASR through transcribe.cpp; one model, a session per transcriber carrying that session's vocabulary."""

    def __init__(self, model_path: str) -> None:
        import transcribe_cpp

        transcribe_cpp.set_log_callback(_route_native_log)
        self._model = transcribe_cpp.Model(model_path)

    def new_session(self, vocabulary: list[str] | None = None) -> Qwen3AsrSession:
        return self._track(Qwen3AsrSession(self._model.session(), vocabulary))

    def close(self) -> None:
        try:
            self._model.close()
        except Exception:
            pass


# Engines for Chinese and English only: the translator prepares just those sources.
ZH_EN_ENGINES = ("tea-asr",)
TEA_ASR_GGUF_PATH_ENV = "BICAPTION_TEA_ASR_GGUF"
TEA_ASR_IDLE_TTL_SECONDS = float(os.environ.get("BICAPTION_TEA_ASR_IDLE_SECONDS", "180"))
# Required, not a preference: without it TEA-ASR 1.1 writes its own language tag into the transcript and Mandarin-only
# speech comes out as garbage.
TEA_ASR_LANGUAGE = "zh"
# TEA-ASR marks some tokens with Private Use Area characters that its original tokenizer strips when decoding; the GGUF
# keeps them.
_PRIVATE_USE_CHARACTERS = re.compile("[\ue000-\uf8ff]+")


class TeaAsrSession(Qwen3AsrSession):
    def __init__(self, session, vocabulary: list[str] | None) -> None:
        super().__init__(session, vocabulary)
        self._options["language"] = TEA_ASR_LANGUAGE
        self._traditional = OpenCC("s2t")

    def recognize(self, audio: np.ndarray) -> tuple[str, str]:
        import transcribe_cpp

        try:
            text, language = super().recognize(audio)
        except transcribe_cpp.OutputTruncated as error:  # OutputRepetition included: keep what was decoded
            partial = error.partial_result
            if partial is None:
                raise
            trace_debug(f"TEA-ASR decode cut short: {error}")
            text, language = partial.text, partial.language
        # The app's own Traditional-Chinese conversion is skipped for some language settings, so this session converts
        # its text itself, and the app does not convert it again (_remember_scripts). Reporting "zh" (transcribe.cpp
        # reports nothing for a forced language) does not affect that.
        cleaned = _PRIVATE_USE_CHARACTERS.sub("", text)
        converted = convert_recognized(cleaned, simplified_source=False, legacy=self._traditional)
        return converted, language or TEA_ASR_LANGUAGE


class TeaAsrModel(Qwen3AsrModel):
    """TEA-ASR 1.1 (Qwen3-ASR 1.7B tuned for Taiwan Mandarin and code-switching) as a Q6_K GGUF."""

    def new_session(self, vocabulary: list[str] | None = None) -> TeaAsrSession:
        return self._track(TeaAsrSession(self._model.session(), vocabulary))


BREEZE_GGUF_PATH_ENV = "BICAPTION_BREEZE_GGUF"
BREEZE_GGUF_IDLE_TTL_SECONDS = float(os.environ.get("BICAPTION_BREEZE_GGUF_IDLE_SECONDS", "180"))
BREEZE_GGUF_LANGUAGE = "zh"  # Breeze ASR 25 is tuned for Taiwanese Mandarin with English terms
# Breeze is a Whisper model, so vocabulary reaches it as Whisper's initial prompt (a "、"-joined term list, most
# important first). Whisper reads at most ~224 prompt tokens and a long prompt invites hallucination, so it is capped.
BREEZE_GGUF_PROMPT_MAX_CHARS = 300


# Whisper-family models invent subtitle credits and sign-offs when a segment is only noise or silence.
WHISPER_HALLUCINATION_PATTERN = re.compile(
    r"^(?:(?:謝謝|感謝|多謝)(?:大家)?(?:您|你|各位)?(?:的)?(?:收看|觀看|收聽|觀賞|觀看本期|收看本期|聆聽)(?:本期)?(?:節目)?"
    r"|(?:請|歡迎)?(?:不吝|多多)?(?:點贊|訂閱|按讚|訂閱我的頻道|訂閱本頻道|點讚訂閱)[^，。]*"
    r"|(?:中文)?字幕(?:由|志願者|提供|製作|組)[^，。]*"
    r"|(?:下集|下期|我們下(?:次|期|集))(?:再見|見)"
    r"|(?:bye|goodbye|thank you(?: for watching)?|thanks for watching|subtitles? by[^，。]*|amara\.org[^，。]*))"
    r"[\s，。！!？?、.]*$",
    re.IGNORECASE,
)


def is_whisper_hallucination(text: str) -> bool:
    """True for the stock phrases Whisper-family models emit on silence ("謝謝收看", "字幕由…提供", ...)."""
    return bool(WHISPER_HALLUCINATION_PATTERN.match((text or "").strip()))


def build_breeze_gguf_prompt(vocabulary: list[str] | None, max_chars: int = BREEZE_GGUF_PROMPT_MAX_CHARS) -> str:
    """Whisper initial prompt from the vocabulary: whole terms in priority order until the character cap."""
    parts: list[str] = []
    used = 0
    for term in vocabulary or []:
        extra = len(term) + (1 if parts else 0)
        if used + extra > max_chars:
            break
        parts.append(term)
        used += extra
    return "、".join(parts)


class BreezeGgufSession:
    def __init__(self, session, initial_prompt: str = "") -> None:
        self._session = session
        self._initial_prompt = initial_prompt

    def recognize(self, audio: np.ndarray) -> tuple[str, str]:
        kwargs: dict[str, Any] = {"language": BREEZE_GGUF_LANGUAGE}
        if self._initial_prompt:
            import transcribe_cpp

            kwargs["family"] = transcribe_cpp.WhisperRunOptions(initial_prompt=self._initial_prompt)
        result = self._session.run(np.asarray(audio, dtype=np.float32), **kwargs)
        if is_whisper_hallucination(result.text):
            trace_debug(f"Breeze GGUF dropped a silence hallucination: {private_text(result.text)}")
            return "", result.language
        return result.text, result.language


class BreezeGgufModel(_SessionTracking):
    """Breeze ASR 25 (Whisper large-v2 tuned for Taiwanese Mandarin and code-switching) as a Q4 GGUF through transcribe.cpp."""

    def __init__(self, model_path: str) -> None:
        import transcribe_cpp

        transcribe_cpp.set_log_callback(_route_native_log)
        self._model = transcribe_cpp.Model(model_path)

    def new_session(self, vocabulary: list[str] | None = None) -> BreezeGgufSession:
        return self._track(BreezeGgufSession(self._model.session(), build_breeze_gguf_prompt(vocabulary)))

    def close(self) -> None:
        try:
            self._model.close()
        except Exception:
            pass


class GgufSenseVoiceModel(_SessionTracking):
    """transcribe.cpp model shared by every transcriber; each transcriber gets its own session."""

    def __init__(self, model_path: str) -> None:
        import transcribe_cpp

        # Electron treats every stderr line as an error event, and ggml-metal logs dozens of lines while loading,
        # so native logging goes to the trace file only. Must be installed before the model loads.
        transcribe_cpp.set_log_callback(_route_native_log)
        self._model = transcribe_cpp.Model(model_path)

    def new_session(self, vocabulary: list[str] | None = None) -> GgufSenseVoiceSession:
        return self._track(GgufSenseVoiceSession(self._model.session()))

    def close(self) -> None:
        # ggml-metal aborts the process at exit if a model is still open, so this also runs from atexit.
        try:
            self._model.close()
        except Exception:
            pass


def _build_sensevoice_backend():
    requested = os.environ.get(SENSEVOICE_BACKEND_ENV, "").strip().lower()
    if requested == "gguf":
        model_path = os.environ.get(SENSEVOICE_GGUF_PATH_ENV, "").strip()
        try:
            if not model_path or not os.path.isfile(model_path):
                raise FileNotFoundError(f"{SENSEVOICE_GGUF_PATH_ENV} does not point to a file: {model_path!r}")
            backend = GgufSenseVoiceModel(model_path)
            _close_model_at_exit(backend)
            trace_debug(f"SenseVoice backend: gguf ({os.path.basename(model_path)})")
            return backend
        except Exception as error:  # a broken experiment must never take dictation down
            trace_debug(f"GGUF SenseVoice unavailable ({error}); falling back to sherpa-onnx")
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=os.path.join(SENSEVOICE_MODEL_DIR, "model.int8.onnx"),
        tokens=os.path.join(SENSEVOICE_MODEL_DIR, "tokens.txt"),
        num_threads=2,
        use_itn=True,
        language="",  # auto-detect
        debug=False,
    )




TEA_ASR_MODEL_FILE = "TEA-ASR-1.1-Q6_K.gguf"
_tea_asr_model = None
_tea_asr_model_last_used = 0.0
_tea_asr_model_lock = threading.Lock()


def tea_asr_model_path() -> str:
    return os.environ.get(TEA_ASR_GGUF_PATH_ENV, "").strip() or os.path.join(MODEL_BASE_DIR, TEA_ASR_MODEL_FILE)


def get_tea_asr_model() -> "TeaAsrModel":
    """Load TEA-ASR once and reuse it; raises RuntimeError with a readable reason when it cannot run."""
    global _tea_asr_model, _tea_asr_model_last_used
    if _tea_asr_model is None and os.path.isfile(tea_asr_model_path()):
        # About 3 GB is coming: do not wait for the idle timers of models no session holds. Done before taking this
        # model's lock so the two directions can never wait on each other.
        release_idle_breeze_gguf_model(0)
    with _tea_asr_model_lock:
        if _tea_asr_model is None:
            path = tea_asr_model_path()
            if not os.path.isfile(path):
                raise RuntimeError(f"找不到 TEA-ASR 模型檔：{path}")
            try:
                model = TeaAsrModel(path)
            except ImportError as error:
                raise RuntimeError("TEA-ASR 需要 transcribe-cpp 套件") from error
            _close_model_at_exit(model)
            _tea_asr_model = model
            trace_debug(f"TEA-ASR engine loaded ({os.path.basename(path)})")
        _tea_asr_model_last_used = time.monotonic()
        return _tea_asr_model


def release_idle_tea_asr_model(ttl_seconds: float | None = None) -> bool:
    """Close and drop the cached model (about 3 GB while in use) once it has been idle and no session holds it."""
    global _tea_asr_model
    with _tea_asr_model_lock:
        if _tea_asr_model is None:
            return False
        if time.monotonic() - _tea_asr_model_last_used < (TEA_ASR_IDLE_TTL_SECONDS if ttl_seconds is None else ttl_seconds):
            return False
        if _tea_asr_model.in_use():
            return False
        released, _tea_asr_model = _tea_asr_model, None
    released.close()
    trace_debug("TEA-ASR engine released")
    return True


def reset_tea_asr_model_cache() -> None:
    global _tea_asr_model
    with _tea_asr_model_lock:
        _tea_asr_model = None


BREEZE_GGUF_MODEL_FILE = "Breeze-ASR-25-Q4_K_M.gguf"
_breeze_gguf_model = None
_breeze_gguf_model_last_used = 0.0
_breeze_gguf_model_lock = threading.Lock()


def breeze_gguf_model_path() -> str:
    return os.environ.get(BREEZE_GGUF_PATH_ENV, "").strip() or os.path.join(MODEL_BASE_DIR, BREEZE_GGUF_MODEL_FILE)


def get_breeze_gguf_model() -> "BreezeGgufModel":
    """Load the Breeze GGUF model once and reuse it; raises RuntimeError with a readable reason when it cannot run."""
    global _breeze_gguf_model, _breeze_gguf_model_last_used
    if _breeze_gguf_model is None and os.path.isfile(breeze_gguf_model_path()):
        release_idle_tea_asr_model(0)
    with _breeze_gguf_model_lock:
        if _breeze_gguf_model is None:
            path = breeze_gguf_model_path()
            if not os.path.isfile(path):
                raise RuntimeError(f"找不到 Breeze 模型檔：{path}")
            try:
                model = BreezeGgufModel(path)
            except ImportError as error:
                raise RuntimeError("Breeze需要 transcribe-cpp 套件") from error
            _close_model_at_exit(model)
            _breeze_gguf_model = model
            trace_debug(f"Breeze GGUF engine loaded ({os.path.basename(path)})")
        _breeze_gguf_model_last_used = time.monotonic()
        return _breeze_gguf_model


def release_idle_breeze_gguf_model(ttl_seconds: float | None = None) -> bool:
    """Close and drop the cached model (about 1.4 GB while in use) once idle; a live session keeps it open."""
    global _breeze_gguf_model
    with _breeze_gguf_model_lock:
        if _breeze_gguf_model is None:
            return False
        if time.monotonic() - _breeze_gguf_model_last_used < (BREEZE_GGUF_IDLE_TTL_SECONDS if ttl_seconds is None else ttl_seconds):
            return False
        if _breeze_gguf_model.in_use():
            return False
        released, _breeze_gguf_model = _breeze_gguf_model, None
    released.close()
    del released
    gc.collect()
    return True


def reset_breeze_gguf_model_cache() -> None:
    global _breeze_gguf_model
    with _breeze_gguf_model_lock:
        _breeze_gguf_model = None


def _dictation_model_to_load(stt_model: str):
    """(is it cached, how to load it) for the local model a dictation with this engine will use; None for the engines
    that have no model of ours. A missing or unusable choice ends up on SenseVoice, as a session would."""
    if stt_model == "tea-asr" and os.path.isfile(tea_asr_model_path()):
        return _tea_asr_model is not None, get_tea_asr_model
    if stt_model == "breeze-gguf" and os.path.isfile(breeze_gguf_model_path()):
        return _breeze_gguf_model is not None, get_breeze_gguf_model
    if stt_model == "sensevoice" and os.path.isfile(os.path.join(SENSEVOICE_MODEL_DIR, "model.int8.onnx")):
        return _sensevoice_recognizer is not None, get_sensevoice_recognizer
    return None


def release_other_dictation_models(stt_model: str) -> None:
    """Lets go of the cached models of engines other than this one. A model a session is using stays."""
    if stt_model != "tea-asr":
        release_idle_tea_asr_model(0)
    if stt_model != "breeze-gguf":
        release_idle_breeze_gguf_model(0)
    if stt_model != "sensevoice":
        release_idle_sensevoice_recognizer(0)


def get_sensevoice_recognizer():
    """Build the SenseVoice backend once and reuse it; loading it on every hotkey press cost ~0.9s."""
    global _sensevoice_recognizer, _sensevoice_recognizer_last_used
    with _sensevoice_recognizer_lock:
        if _sensevoice_recognizer is None:
            _sensevoice_recognizer = _build_sensevoice_backend()
        _sensevoice_recognizer_last_used = time.monotonic()
        return _sensevoice_recognizer


def acquire_sensevoice_session(vocabulary: list[str] | None = None):
    backend = get_sensevoice_recognizer()
    if isinstance(backend, GgufSenseVoiceModel):
        return backend.new_session(vocabulary)
    return SherpaSenseVoiceSession(backend)


def release_idle_sensevoice_recognizer(ttl_seconds: float | None = None) -> bool:
    """Drop the cached recognizer after ttl_seconds without a get.
    GGUF-backed models are closed explicitly and only once no session is alive; the sherpa recogniser is simply dropped."""
    global _sensevoice_recognizer
    with _sensevoice_recognizer_lock:
        if _sensevoice_recognizer is None:
            return False
        if ttl_seconds is None:
            ttl_seconds = SENSEVOICE_IDLE_TTL_SECONDS
        if time.monotonic() - _sensevoice_recognizer_last_used < ttl_seconds:
            return False
        closable = isinstance(_sensevoice_recognizer, GgufSenseVoiceModel)
        if closable and _sensevoice_recognizer.in_use():
            return False
        released, _sensevoice_recognizer = _sensevoice_recognizer, None
    if closable:
        released.close()
    del released
    gc.collect()
    return True


def _sensevoice_idle_watchdog() -> None:
    while True:
        time.sleep(60)
        release_idle_sensevoice_recognizer()
        release_idle_tea_asr_model()
        release_idle_breeze_gguf_model()


def start_sensevoice_idle_watchdog() -> None:
    threading.Thread(target=_sensevoice_idle_watchdog, name="sensevoice-idle-watchdog", daemon=True).start()


def reset_sensevoice_recognizer_cache() -> None:
    global _sensevoice_recognizer
    with _sensevoice_recognizer_lock:
        _sensevoice_recognizer = None


@dataclass
class VadSegment:
    samples: np.ndarray  # audio to recognize: speech, prefixed with pre-roll when available
    speech_samples: int  # length of the speech itself (pre-roll excluded)
    start_ms: int  # stream time where the speech starts (pre-roll excluded)
    end_ms: int


class VadSegmenter:
    """Silero VAD over a continuous stream.

    Keeps a short history of accepted audio so that each completed segment can
    be returned with a pre-roll, and maps the VAD's sample offsets back to
    stream time so segment timestamps follow the actual speech position rather
    than the moment the segment was closed.
    """

    def __init__(
        self,
        min_silence_duration: float,
        pre_roll_ms: int | None = None,
        threshold: float | None = None,
    ) -> None:
        vad_config = sherpa_onnx.VadModelConfig()
        vad_config.silero_vad.model = SILERO_VAD_MODEL
        vad_config.silero_vad.min_silence_duration = max(0.12, min(1.2, float(min_silence_duration)))
        vad_config.silero_vad.min_speech_duration = 0.1
        vad_config.silero_vad.max_speech_duration = MAX_SPEECH_SECONDS
        vad_config.silero_vad.threshold = VAD_THRESHOLD if threshold is None else float(threshold)
        vad_config.sample_rate = SAMPLE_RATE
        self.vad = sherpa_onnx.VoiceActivityDetector(vad_config, buffer_size_in_seconds=60)
        self.vad_window = 512  # Silero VAD window for 16kHz
        self.pre_roll_samples = int(SAMPLE_RATE * max(0, VAD_PRE_ROLL_MS if pre_roll_ms is None else pre_roll_ms) / 1000)
        self._pending = np.zeros(0, dtype=np.float32)
        self._history: list[np.ndarray] = []  # recent VAD windows, oldest first
        self._history_start = 0  # absolute sample index of _history[0][0]
        self._history_size = 0
        self._origin_ms: int | None = None  # stream time of sample 0
        self._last_end = 0  # absolute sample index where the previous segment ended

    def _accept(self, window: np.ndarray) -> None:
        self.vad.accept_waveform(window)
        self._history.append(window)
        self._history_size += window.size
        while self._history_size - self._history[0].size >= SAMPLE_RATE * VAD_HISTORY_SECONDS:
            dropped = self._history.pop(0)
            self._history_start += dropped.size
            self._history_size -= dropped.size

    def _audio(self, start: int, end: int) -> np.ndarray:
        """Accepted audio for absolute sample range [start, end)."""
        start = max(start, self._history_start)
        if end <= start:
            return np.zeros(0, dtype=np.float32)
        joined = np.concatenate(self._history) if self._history else np.zeros(0, dtype=np.float32)
        return joined[start - self._history_start:end - self._history_start]

    def open_audio(self) -> np.ndarray | None:
        """Audio of the speech still being said (not yet returned as a segment). Reads only; changes nothing."""
        if not self.vad.is_speech_detected():
            return None
        start = max(int(self.vad.current_segment.start), self._history_start)
        pre_from = max(start - self.pre_roll_samples, self._last_end, self._history_start)
        return self._audio(min(pre_from, start), self._history_start + self._history_size)

    def feed(self, samples: np.ndarray, base_time_ms: int) -> list[VadSegment]:
        if self._origin_ms is None:
            self._origin_ms = int(base_time_ms)
        self._pending = np.concatenate([self._pending, samples.reshape(-1).astype(np.float32, copy=False)])
        while self._pending.size >= self.vad_window:
            window = self._pending[:self.vad_window]
            self._pending = self._pending[self.vad_window:]
            self._accept(window)
        return self._drain()

    def flush(self) -> list[VadSegment]:
        if self._pending.size > 0:
            padding = (self.vad_window - self._pending.size % self.vad_window) % self.vad_window
            padded = np.pad(self._pending, (0, padding))
            self._pending = np.zeros(0, dtype=np.float32)
            while padded.size > 0:
                self._accept(padded[:self.vad_window])
                padded = padded[self.vad_window:]
        silence_windows = int(math.ceil(0.35 * SAMPLE_RATE / self.vad_window))
        for _ in range(max(1, silence_windows)):
            self._accept(np.zeros(self.vad_window, dtype=np.float32))
        # That silence is not always enough for the detector to close the last segment; without this the words being
        # said when the key was let go were silently dropped.
        self.vad.flush()
        return self._drain()

    def _segment(self, start: int, end: int, pre_from: int | None = None) -> VadSegment:
        origin = self._origin_ms or 0
        audio_from = start if pre_from is None else pre_from
        self._last_end = max(self._last_end, end)
        return VadSegment(
            samples=self._audio(audio_from, end),
            speech_samples=end - start,
            start_ms=origin + int(start * 1000 / SAMPLE_RATE),
            end_ms=origin + int(end * 1000 / SAMPLE_RATE),
        )

    def _drain(self) -> list[VadSegment]:
        segments: list[VadSegment] = []
        while not self.vad.empty():
            speech = self.vad.front
            start = max(int(speech.start), self._history_start)
            end = int(speech.start) + len(speech.samples)
            self.vad.pop()
            pre_from = None
            if self.pre_roll_samples:
                # Never reach back into the previous segment, so no word is recognized twice.
                candidate = max(start - self.pre_roll_samples, self._last_end, self._history_start)
                if candidate < start:
                    pre_from = candidate
            segments.append(self._segment(start, end, pre_from))
        return segments


class ProbVadSegmenter(VadSegmenter):
    """Silero VAD run directly on its speech probabilities, segmented the way
    Silero's own get_speech_timestamps does it.

    Differences from the sherpa-onnx detector used by VadSegmenter:
    - the exit threshold (neg_threshold) can be set independently of the start threshold;
    - a segment reaching the maximum length is cut at the longest pause inside it
      (at least `min_silence_at_max_ms`) instead of a forced cut;
    - optional padding after the speech end.
    Requires onnxruntime, because sherpa-onnx does not expose per-window probabilities.
    """

    def __init__(
        self,
        min_silence_duration: float,
        pre_roll_ms: int | None = None,
        threshold: float | None = None,
        neg_threshold: float | None = None,
        split_at_longest_pause: bool = True,
        end_pad_ms: int = 0,
        min_silence_at_max_ms: int = 98,
        max_speech_seconds: float = MAX_SPEECH_SECONDS,
    ) -> None:
        import onnxruntime  # noqa: PLC0415 - optional dependency, only needed for this segmenter

        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        self._session = onnxruntime.InferenceSession(SILERO_VAD_MODEL, sess_options=options, providers=["CPUExecutionProvider"])
        names = {i.name for i in self._session.get_inputs()}
        if names != {"x", "h", "c"}:
            # Silero v5 models also need 64 context samples before every window; only v4 is supported here.
            raise RuntimeError(f"unsupported Silero VAD model inputs: {sorted(names)}")
        self._reset_model_state()
        self.vad_window = 512
        self.threshold = VAD_THRESHOLD if threshold is None else float(threshold)
        self.neg_threshold = max(self.threshold - 0.15, 0.01) if neg_threshold is None else float(neg_threshold)
        self.min_silence_samples = int(max(0.12, min(1.2, float(min_silence_duration))) * SAMPLE_RATE)
        self.min_speech_samples = int(0.1 * SAMPLE_RATE)
        self.max_speech_samples = int(max_speech_seconds * SAMPLE_RATE)
        self.min_silence_at_max_samples = int(min_silence_at_max_ms * SAMPLE_RATE / 1000)
        self.split_at_longest_pause = bool(split_at_longest_pause)
        self.end_pad_samples = int(max(0, end_pad_ms) * SAMPLE_RATE / 1000)
        self.pre_roll_samples = int(SAMPLE_RATE * max(0, VAD_PRE_ROLL_MS if pre_roll_ms is None else pre_roll_ms) / 1000)
        self._pending = np.zeros(0, dtype=np.float32)
        self._history: list[np.ndarray] = []
        self._history_start = 0
        self._history_size = 0
        self._origin_ms: int | None = None
        self._last_end = 0
        self._cursor = 0  # absolute sample index of the next window
        self._triggered = False
        self._start = 0
        self._temp_end = 0
        self._possible_ends: list[tuple[int, int]] = []
        self._ready: list[tuple[int, int]] = []  # [start, end) segments decided but awaiting their end padding

    def _reset_model_state(self) -> None:
        self._h = np.zeros((2, 1, 64), dtype=np.float32)
        self._c = np.zeros((2, 1, 64), dtype=np.float32)

    def _prob(self, window: np.ndarray) -> float:
        x = window.reshape(1, -1).astype(np.float32, copy=False)
        prob, self._h, self._c = self._session.run(None, {"x": x, "h": self._h, "c": self._c})
        return float(np.asarray(prob).reshape(-1)[0])

    def _close(self, start: int, end: int) -> None:
        if end - start > self.min_speech_samples:
            self._ready.append((start, end))

    def _accept(self, window: np.ndarray) -> None:
        cur = self._cursor
        self._cursor += window.size
        self._history.append(window)
        self._history_size += window.size
        while self._history_size - self._history[0].size >= SAMPLE_RATE * VAD_HISTORY_SECONDS:
            dropped = self._history.pop(0)
            self._history_start += dropped.size
            self._history_size -= dropped.size
        prob = self._prob(window)

        if prob >= self.threshold and self._temp_end:
            silence = cur - self._temp_end
            if silence > self.min_silence_at_max_samples:
                self._possible_ends.append((self._temp_end, silence))
            self._temp_end = 0
        if prob >= self.threshold and not self._triggered:
            self._triggered = True
            self._start = cur
            return
        if self._triggered and cur - self._start > self.max_speech_samples:
            if self.split_at_longest_pause and self._possible_ends:
                pause_start, pause_len = max(self._possible_ends, key=lambda item: item[1])
                self._close(self._start, pause_start)
                self._start = pause_start + pause_len
            else:
                self._close(self._start, cur)
                self._triggered = False
            self._temp_end = 0
            self._possible_ends = []
            return
        if prob < self.neg_threshold and self._triggered:
            if not self._temp_end:
                self._temp_end = cur
            if cur - self._temp_end >= self.min_silence_samples:
                self._close(self._start, self._temp_end)
                self._triggered = False
                self._temp_end = 0
                self._possible_ends = []

    def _drain(self) -> list[VadSegment]:
        segments: list[VadSegment] = []
        while self._ready:
            start, end = self._ready[0]
            padded_end = end + self.end_pad_samples
            if padded_end > self._cursor and not self._flushing:
                break  # wait until the end padding has been captured
            self._ready.pop(0)
            padded_end = min(padded_end, self._cursor)
            next_start = self._ready[0][0] if self._ready else (self._start if self._triggered else None)
            if next_start is not None:
                padded_end = min(padded_end, max(end, next_start))  # never pad into the next segment
            pre_from = None
            if self.pre_roll_samples:
                candidate = max(start - self.pre_roll_samples, self._last_end, self._history_start)
                if candidate < start:
                    pre_from = candidate
            segment = self._segment(start, end, pre_from)
            if padded_end > end:
                segment.samples = self._audio(pre_from if pre_from is not None else start, padded_end)
                self._last_end = max(self._last_end, padded_end)
            segments.append(segment)
        return segments

    _flushing = False

    def open_audio(self) -> np.ndarray | None:
        """Audio of the speech still being said (not yet returned as a segment). Reads only; changes nothing."""
        if self._ready:
            start = self._ready[0][0]
        elif self._triggered:
            start = self._start
        else:
            return None
        pre_from = max(start - self.pre_roll_samples, self._last_end, self._history_start)
        return self._audio(min(pre_from, start), self._cursor)

    def flush(self) -> list[VadSegment]:
        if self._pending.size > 0:
            padding = (self.vad_window - self._pending.size % self.vad_window) % self.vad_window
            padded = np.pad(self._pending, (0, padding))
            self._pending = np.zeros(0, dtype=np.float32)
            while padded.size > 0:
                self._accept(padded[:self.vad_window])
                padded = padded[self.vad_window:]
        if self._triggered:
            self._close(self._start, self._temp_end or self._cursor)
            self._triggered = False
            self._temp_end = 0
            self._possible_ends = []
        self._flushing = True
        try:
            return self._drain()
        finally:
            self._flushing = False


def make_vad_segmenter(min_silence_duration: float) -> VadSegmenter:
    """Segmenter used by the VAD-based transcribers.

    Prefers the Silero-probability segmenter (cuts over-long segments at the
    longest pause, pads the speech end); falls back to the sherpa-onnx detector
    when onnxruntime is not installed.
    """
    try:
        return ProbVadSegmenter(min_silence_duration, end_pad_ms=VAD_END_PAD_MS)
    except Exception as error:  # missing onnxruntime, unreadable or unsupported model, runtime load failure
        trace_debug(f"Silero probability VAD unavailable, using sherpa-onnx VAD segmentation: {error}")
        return VadSegmenter(min_silence_duration)


class SenseVoiceTranscriber:
    """VAD + SenseVoice offline recognizer for near-realtime transcription."""

    def __init__(
        self,
        min_silence_duration: float = 0.3,
        vocabulary: list[str] | None = None,
        session=None,
        pre_roll_ms: int | None = None,
        vad_threshold: float | None = None,
        segmenter: VadSegmenter | None = None,
    ) -> None:
        self.recognizer = session if session is not None else acquire_sensevoice_session(vocabulary)
        if segmenter is None and pre_roll_ms is None and vad_threshold is None:
            segmenter = make_vad_segmenter(min_silence_duration)
        self.segmenter = segmenter or VadSegmenter(min_silence_duration, pre_roll_ms=pre_roll_ms, threshold=vad_threshold)
        self.finalized_ids: set[str] = set()
        self._segment_counter = 0

    def _recognize(self, audio: np.ndarray) -> tuple[str, str]:
        """Run SenseVoice on an audio segment, return (text, lang)."""
        raw_text, raw_lang = self.recognizer.recognize(audio)
        return normalize_text(raw_text), parse_sensevoice_lang(raw_lang)

    def _transcribe_segments(self, segments: list[VadSegment]) -> list[TranscriptChunk]:
        """Recognize completed VAD speech segments."""
        results: list[TranscriptChunk] = []
        for segment in segments:
            if segment.speech_samples < MIN_SPEECH_SAMPLES:
                continue

            text, lang = self._recognize(segment.samples)
            if not text or len(text.replace(" ", "")) < 2:
                continue

            self._segment_counter += 1
            results.append(TranscriptChunk(
                mode=_emit_context["mode"],
                session_id=_emit_context["sessionId"],
                segment_id=f"seg-{self._segment_counter}",
                source_text=text,
                started_at_ms=segment.start_ms,
                ended_at_ms=segment.end_ms,
                confidence=0.0,
                detected_lang=lang,
                audio=segment.samples,
            ))
        return results

    def feed_audio(self, samples: np.ndarray, base_time_ms: int) -> list[TranscriptChunk]:
        """Feed audio samples and return any completed speech segments."""
        if samples.size == 0:
            return []
        return self._transcribe_segments(self.segmenter.feed(samples, base_time_ms))

    def flush(self, base_time_ms: int) -> list[TranscriptChunk]:
        return self._transcribe_segments(self.segmenter.flush())

    def transcribe_buffer(self, audio: np.ndarray, base_time_ms: int) -> list[TranscriptChunk]:
        if audio.size < MIN_SPEECH_SAMPLES:
            return []
        text, lang = self._recognize(audio.astype(np.float32))
        if not text or len(text.replace(" ", "")) < 2:
            return []
        self._segment_counter += 1
        duration_ms = int(audio.size / SAMPLE_RATE * 1000)
        return [TranscriptChunk(
            mode=_emit_context["mode"],
            session_id=_emit_context["sessionId"],
            segment_id=f"seg-{self._segment_counter}",
            source_text=text,
            started_at_ms=base_time_ms,
            ended_at_ms=base_time_ms + duration_ms,
            confidence=0.0,
            detected_lang=lang,
        )]


# Shortest pause between two live previews; a slower engine waits as long as its last decode took, so it spends at
# most about half of the recording decoding previews.
DICTATION_PREVIEW_MIN_INTERVAL_SECONDS = 0.5


def join_preview_text(parts: list[str]) -> str:
    text = ""
    for part in (p.strip() for p in parts):
        if not part:
            continue
        if text and not (_is_cjk_char(text[-1]) or _is_cjk_char(part[0]) or text[-1] in "，。？！、"):
            text += " "
        text += part
    return text


class DictationPreview:
    """Live, rewritable text while a dictation is being recorded.

    The engines decode whole utterances only, so the speech still being said is decoded again every so often and shown
    after the finished segments. Nothing here reaches the result that is pasted: that is still built from the finished
    segments. Runs on the stream thread, so the engine's session is never used by two threads at once.
    """

    def __init__(self, transcriber: Any, convert: Any = None, clock: Any = time.monotonic) -> None:
        self._segmenter = getattr(transcriber, "segmenter", None)
        self._transcriber = transcriber
        self._convert = convert or (lambda text: text)
        self._clock = clock
        # Cloud and Apple engines have no local segmenter to read from: no preview for them. Breeze takes about a second
        # per decode, and one still running when the key is let go delayed the result by 0.4-0.8 s: none for it either.
        self.enabled = (callable(getattr(self._segmenter, "open_audio", None))
                        and not isinstance(getattr(transcriber, "recognizer", None), BreezeGgufSession))
        self._next_at = 0.0
        self._committed = 0
        self._shown = ""
        self._decoded_samples = 0
        self._open_text = ""

    def update(self, parts: list[str]) -> str | None:
        """The new preview text, or None when there is nothing new to show."""
        if not self.enabled:
            return None
        try:
            audio = self._segmenter.open_audio()
            if len(parts) != self._committed:  # a segment finished: its provisional words are now in parts
                self._committed = len(parts)
                self._open_text = ""
                self._decoded_samples = 0
            if audio is None:
                self._open_text = ""
                self._decoded_samples = 0
            elif (audio.size >= MIN_SPEECH_SAMPLES and audio.size != self._decoded_samples
                  and self._clock() >= self._next_at):
                started = self._clock()
                text, _lang = self._transcriber._recognize(audio)
                finished = self._clock()
                self._next_at = finished + max(DICTATION_PREVIEW_MIN_INTERVAL_SECONDS, finished - started)
                self._decoded_samples = audio.size
                self._open_text = text
            shown = join_preview_text([*parts, self._open_text])
            if shown:
                shown = self._convert(shown)
        except Exception as error:  # a preview must never cost the take
            self.enabled = False
            trace_debug(f"dictation preview disabled: {type(error).__name__}: {error}")
            return None
        if shown == self._shown:
            return None
        self._shown = shown
        return shown


def _recognizer_of(transcriber) -> dict[str, Any]:
    """Keyword arguments that carry a transcriber's recogniser into its replacement, so a segmentation change mid-meeting
    does not swap the chosen engine for SenseVoice."""
    recognizer = getattr(transcriber, "recognizer", None)
    return {"session": recognizer} if recognizer is not None else {}


def _is_cjk_char(char: str) -> bool:
    return "\u3400" <= char <= "\u9fff" or "\u3000" <= char <= "\u303f" or "\uff00" <= char <= "\uffef"


class AppleSttTranscriber:
    """Apple SFSpeechRecognizer via compiled Swift binary.

    Receives PCM float32 16 kHz mono from AudioCapture via stdin,
    outputs JSON lines on stdout matching the sidecar event protocol.
    """

    # Map source language codes to Apple locale identifiers
    LOCALE_MAP: dict[str, str] = {
        "en": "en-US", "zh": "zh-CN", "zh-TW": "zh-TW", "ja": "ja-JP",
        "ko": "ko-KR", "fr": "fr-FR", "de": "de-DE", "es": "es-ES",
        "it": "it-IT", "pt": "pt-BR", "ru": "ru-RU", "th": "th-TH",
        "vi": "vi-VN", "id": "id-ID", "ms": "ms-MY", "ar": "ar-SA",
        "hi": "hi-IN", "auto": "en-US",
    }

    # Minimum word count before a delta can be promoted to final.
    MIN_PROMOTE_WORDS = 7
    # CJK transcripts often arrive without spaces, so word count stays at 1.
    # Use a character threshold to allow live sentence breaks for Chinese/Japanese.
    MIN_PROMOTE_CJK_CHARS = 14
    # Short deltas (below MIN_PROMOTE_WORDS) wait this long instead.
    SHORT_DELTA_STABLE_MS = 900
    # Sentence-ending punctuation triggers immediate promote regardless of
    # word count (the speaker finished a thought).
    SENTENCE_END_RE = re.compile(r'[.!?。！？]$')
    # How many trailing words Apple is allowed to modify in-place.
    # Earlier words are "frozen" (we keep our longer version).
    UNLOCK_TAIL_WORDS = 3
    # Number of recent promoted texts to keep for deduplication.
    DEDUP_HISTORY = 10
    # Continuous speech never lets the partial settle, so waiting for stability would leave the live text unfinished for as
    # long as the person keeps talking. Past this much unpromoted text the older part is finished and the tail goes on.
    MAX_UNPROMOTED_CJK_CHARS = 36
    MAX_UNPROMOTED_WORDS = 24
    PROMOTE_KEEP_CJK_CHARS = 10  # the end of the text, which Apple is still revising, stays a live partial
    PROMOTE_KEEP_WORDS = 4

    def __init__(self, source_lang: str = "en", partial_stable_ms: int = 600, contextual_strings: list[str] | None = None) -> None:
        self.partial_stable_ms = partial_stable_ms
        # Dictation vocabulary handed to SFSpeechRecognizer as contextualStrings (bias hints, never commands).
        self.contextual_strings = [term for term in (contextual_strings or []) if term]
        self.locale = self.LOCALE_MAP.get(source_lang, source_lang)
        self.detected_lang = source_lang if source_lang != "auto" else "en"
        self.finalized_ids: set[str] = set()
        self._segment_counter = 0
        self._proc: subprocess.Popen | None = None
        self._stderr_thread: threading.Thread | None = None
        self._results: queue.Queue[dict[str, Any]] = queue.Queue()
        self._reader_thread: threading.Thread | None = None
        self._last_partial_text = ""
        self._last_partial_change_ms = 0
        # Promote offset — advances when chunks are promoted for save/translate.
        self._promoted_len = 0
        self._promoted_text = ""
        # Display offset — only resets on 55s task restart.  Keeps the
        # overlay showing continuous text independent of promote cycles.
        self._display_offset = 0
        self._display_offset_text = ""
        # Display stabilization: track the longest displayed delta so that
        # Apple's retroactive word deletions don't cause text to vanish.
        self._last_stable_display: str = ""
        # Recent promoted texts for deduplication (prevents re-emitting
        # already-promoted content when offset calculation drifts).
        self._recent_promoted: list[str] = []
        # In a meeting each source has its own transcriber; its live text says which one it belongs to.
        self.partial_source: str | None = None

    def _promote_head_of_long_partial(self, results: list[TranscriptChunk], full_text: str, offset: int, base_time_ms: int) -> None:
        """Finishes the older part of a long unpromoted partial and leaves its end as the live partial."""
        if any("\u3400" <= char <= "\u9fff" for char in full_text[offset:]):
            cut = len(full_text) - self.PROMOTE_KEEP_CJK_CHARS
        else:
            spaces = [index for index, char in enumerate(full_text) if char == " " and index > offset]
            if len(spaces) <= self.PROMOTE_KEEP_WORDS:
                return
            cut = spaces[-self.PROMOTE_KEEP_WORDS]
        head = self._clean_leading_fragment(full_text[offset:cut].lstrip())
        if cut <= offset or len(head.replace(" ", "")) < 2:
            return
        self._append_result_chunk(results, head, base_time_ms)
        self._promoted_len = cut
        self._promoted_text = full_text[:cut]
        self._display_offset = cut
        self._display_offset_text = full_text[:cut]
        self._reset_display_stable()
        # The partial itself carries on: its remaining tail is shown and may still become a final of its own.

    def _find_promoted_offset(self, cumulative: str, for_display: bool = False) -> int:
        """Find where new (unpromoted) text begins in the cumulative string.

        Apple's SFSpeechRecognizer retroactively edits earlier text (adding
        punctuation, correcting words), so a simple character offset drifts.
        We try the stored offset first, then fall back to finding the last
        few words of the promoted text in the cumulative string.

        The returned offset is always snapped to a word boundary (the next
        space character) so that delta text never starts mid-word.

        for_display: when True (overlay partial), prefer returning 0 on
            failure (show everything) rather than clamped offset (show nothing).
            For promote-to-final, we prefer the clamped offset to avoid
            duplicating already-promoted text.
        """
        if self._promoted_len == 0:
            return 0

        # If cumulative is much shorter than what we promoted, Apple likely
        # restarted its recognition task and the final event hasn't arrived
        # yet.  Treat this as a fresh start — show everything.
        if len(cumulative) < self._promoted_len * 0.5:
            return 0

        raw_offset = -1

        # Fast path: offset still valid (cumulative text wasn't retroactively edited)
        if self._promoted_len <= len(cumulative):
            prefix = cumulative[:self._promoted_len]
            if self._promoted_text and prefix.rstrip().endswith(self._promoted_text.rstrip()[-8:]):
                raw_offset = self._promoted_len
            elif self._promoted_text and cumulative.startswith(self._promoted_text):
                raw_offset = len(self._promoted_text)

        # Slow path: find the last few words of promoted text in cumulative
        if raw_offset < 0 and self._promoted_text:
            words = self._promoted_text.rstrip().split()
            for anchor_len in (3, 2, 1):
                if len(words) < anchor_len:
                    continue
                anchor = " ".join(words[-anchor_len:])
                idx = cumulative.rfind(anchor)
                if idx >= 0:
                    raw_offset = idx + len(anchor)
                    break

        if raw_offset < 0:
            # Anchor not found — promoted text was heavily rewritten.
            if for_display:
                return 0
            return min(self._promoted_len, len(cumulative))

        # Snap to word boundary: if we landed mid-word, scan forward to
        # the next whitespace so delta never starts with a partial word
        # like "rst" or "ersation".
        # Chinese has no spaces, so any offset is a word boundary: scanning on for a space would run to the end of the text
        # and leave nothing to promote until the recognition task restarts.
        if raw_offset < len(cumulative) and raw_offset > 0 and cumulative[raw_offset - 1] != ' ' \
                and not (_is_cjk_char(cumulative[raw_offset - 1]) or _is_cjk_char(cumulative[raw_offset])):
            # Check if the character at offset is not a space — we're mid-word
            if cumulative[raw_offset] not in (' ', ',', '.', '!', '?'):
                next_space = cumulative.find(' ', raw_offset)
                if next_space >= 0:
                    raw_offset = next_space + 1
                else:
                    raw_offset = len(cumulative)

        return raw_offset

    @staticmethod
    def _find_promoted_offset_with(cumulative: str, stored_offset: int, stored_text: str) -> int | None:
        """Re-align a stored offset against a (possibly edited) cumulative string.

        Returns the corrected offset, or None if alignment fails completely.
        """
        if stored_offset == 0:
            return 0
        if len(cumulative) < stored_offset * 0.5:
            return 0
        # Fast check
        if stored_offset <= len(cumulative):
            prefix = cumulative[:stored_offset]
            if stored_text and prefix.rstrip().endswith(stored_text.rstrip()[-8:]):
                return stored_offset
        # Anchor search
        if stored_text:
            words = stored_text.rstrip().split()
            for anchor_len in (3, 2, 1):
                if len(words) < anchor_len:
                    continue
                anchor = " ".join(words[-anchor_len:])
                idx = cumulative.rfind(anchor)
                if idx >= 0:
                    off = idx + len(anchor)
                    # Snap to word boundary
                    if off < len(cumulative) and off > 0 and cumulative[off - 1] != ' ' \
                            and not (_is_cjk_char(cumulative[off - 1]) or _is_cjk_char(cumulative[off])):
                        if cumulative[off] not in (' ', ',', '.', '!', '?'):
                            ns = cumulative.find(' ', off)
                            off = ns + 1 if ns >= 0 else len(cumulative)
                    return off
        return None

    def _is_duplicate(self, text: str) -> bool:
        """Text similarity cannot establish an audio/event duplicate.

        Cumulative replay is removed by promoted offsets. Distinct speech may
        repeat verbatim or differ only by a negation/number, so never discard
        it based on vocabulary overlap. Retain the method for legacy callers.
        """
        return False

    def _record_promoted(self, text: str) -> None:
        """Record promoted text for deduplication."""
        self._recent_promoted.append(text)
        if len(self._recent_promoted) > self.DEDUP_HISTORY:
            self._recent_promoted.pop(0)

    def _append_result_chunk(self, results: list[TranscriptChunk], text: str, base_time_ms: int, confidence: float = 0.0) -> None:
        normalized = normalize_text(text)
        if not normalized or len(normalized.replace(" ", "")) < 2:
            return
        if self._is_duplicate(normalized):
            return
        self._segment_counter += 1
        seg_id = f"apple-seg-{self._segment_counter}"
        results.append(TranscriptChunk(
            mode=_emit_context["mode"],
            session_id=_emit_context["sessionId"],
            segment_id=seg_id,
            source_text=normalized,
            started_at_ms=base_time_ms,
            ended_at_ms=now_ms(),
            confidence=confidence,
            detected_lang=self.detected_lang,
        ))
        self._record_promoted(normalized)

    def _build_residual_delta(self, cumulative_text: str) -> str:
        """Extract only the not-yet-promoted suffix from cumulative Apple text."""
        normalized = normalize_text(cumulative_text)
        if not normalized:
            return ""
        if self._promoted_text:
            promoted = normalize_text(self._promoted_text)
            if promoted and normalized.startswith(promoted):
                return self._clean_leading_fragment(normalized[len(promoted):].lstrip())
        offset = self._find_promoted_offset(normalized, for_display=False)
        delta = normalized[offset:].lstrip()
        return self._clean_leading_fragment(delta)

    @staticmethod
    def _clean_leading_fragment(delta: str) -> str:
        """Strip leading punctuation or partial-word fragments from delta.

        After word-boundary snapping, the main remaining issue is leading
        punctuation like ", but it's actually" — strip leading commas/periods
        that clearly belong to the previous promoted chunk.
        """
        if not delta:
            return delta
        # Strip leading punctuation + whitespace (e.g. ", but..." → "but...")
        cleaned = delta.lstrip(' ,;:')
        return cleaned if cleaned else delta

    def _stabilize_display_text(self, raw_delta: str) -> str:
        """Prevent Apple's retroactive edits from deleting displayed words.

        Strategy: words only accumulate, never disappear.  If Apple's new
        partial has fewer words than what we last displayed, keep the old
        (longer) prefix and only accept Apple's corrections on the last
        UNLOCK_TAIL_WORDS words.

        This mimics Apple Live Caption where words appear and stay put.
        """
        if not raw_delta:
            return self._last_stable_display or ""

        new_words = raw_delta.split()
        old_words = self._last_stable_display.split() if self._last_stable_display else []

        if len(new_words) >= len(old_words):
            # Same or more words — accept Apple's full version
            self._last_stable_display = raw_delta
        else:
            # Apple shortened text — keep our longer prefix, accept Apple's
            # corrections only on the trailing UNLOCK_TAIL_WORDS.
            keep = max(0, len(old_words) - self.UNLOCK_TAIL_WORDS)
            tail_from_apple = new_words[-self.UNLOCK_TAIL_WORDS:] if new_words else []
            stabilized = old_words[:keep] + tail_from_apple
            self._last_stable_display = " ".join(stabilized)

        return self._last_stable_display

    def _reset_display_stable(self) -> None:
        """Reset display stabilization (called on task restart or promote)."""
        self._last_stable_display = ""

    def start(self) -> None:
        if not os.path.isfile(APPLE_STT_BIN):
            raise RuntimeError(
                f"Apple STT binary not found at {APPLE_STT_BIN}. "
                "Run: bash scripts/build-apple-stt.sh"
            )
        helper_args = ["--locale", self.locale]
        if self.contextual_strings:
            helper_args += ["--contextual-strings-json", json.dumps(self.contextual_strings, ensure_ascii=False)]
        self._proc = launch_apple_helper(APPLE_STT_BIN, helper_args)
        self._reader_thread = threading.Thread(target=self._read_stdout, daemon=True)
        self._reader_thread.start()
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True)
        self._stderr_thread.start()
        # Wait for "ready" event (up to 5 seconds)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            try:
                event = self._results.get(timeout=0.1)
                if event.get("type") == "ready":
                    return
                if event.get("type") == "error":
                    self.stop()
                    raise RuntimeError(event.get("message", "Apple 語音辨識啟動失敗。"))
            except queue.Empty:
                pass
            if self._proc is not None and self._proc.poll() is not None:
                code = self._proc.poll()
                self.stop()
                raise RuntimeError(f"Apple 語音辨識程序在就緒前結束（{code}）。請檢查語音辨識授權。")
        self.stop()
        raise RuntimeError("Apple 語音辨識啟動逾時，尚未開始辨識。請檢查語音辨識授權。")

    def stop(self) -> None:
        proc = self._proc
        self._proc = None
        if proc and proc.poll() is None:
            # Close stdin to signal EOF and let apple-stt flush its final partial.
            if proc.stdin:
                try:
                    proc.stdin.close()
                except OSError:
                    pass
            try:
                proc.wait(timeout=1.2)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        if proc is not None and hasattr(proc, "cleanup"):
            for reader in (self._reader_thread, self._stderr_thread):
                if reader is not None and reader is not threading.current_thread():
                    reader.join(timeout=0.3)
            proc.cleanup()

    def flush(self, base_time_ms: int) -> list[TranscriptChunk]:
        return self.feed_audio(np.zeros(0, dtype=np.float32), base_time_ms)

    def drain_after_stop(self, base_time_ms: int, timeout_ms: int = 900) -> list[TranscriptChunk]:
        """Drain late final/partial events that arrive shortly after stdin closes."""
        results: list[TranscriptChunk] = []
        deadline = time.monotonic() + max(0, timeout_ms) / 1000.0
        consecutive_empty_polls = 0
        while time.monotonic() < deadline:
            batch = self.flush(base_time_ms)
            if batch:
                results.extend(batch)
                base_time_ms = now_ms()
                consecutive_empty_polls = 0
                continue
            consecutive_empty_polls += 1
            if consecutive_empty_polls >= 4:
                break
            time.sleep(0.05)
        return results

    def _read_stdout(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None
        for raw_line in self._proc.stdout:
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                event = json.loads(line)
                self._results.put(event)
            except json.JSONDecodeError:
                pass

    def _read_stderr(self) -> None:
        assert self._proc is not None and self._proc.stderr is not None
        for raw_line in self._proc.stderr:
            line = raw_line.decode("utf-8", errors="replace").strip()
            if line:
                emit({"type": "error", "code": "apple_stt_stderr", "message": line, "recoverable": True})

    def feed_audio(self, samples: np.ndarray, base_time_ms: int) -> list[TranscriptChunk]:
        """Feed PCM float32 audio to the binary's stdin and drain results."""
        if self._proc is not None and self._proc.stdin is not None and samples.size > 0:
            try:
                self._proc.stdin.write(samples.astype(np.float32).tobytes())
                self._proc.stdin.flush()
            except (OSError, BrokenPipeError):
                emit({"type": "error", "code": "apple_stt_pipe", "message": "Apple STT stdin pipe broken", "recoverable": False})

        # Drain results from stdout reader
        results: list[TranscriptChunk] = []
        latest_partial_text = ""
        is_dictation_mode = _emit_context["mode"] == "dictation"
        while True:
            try:
                event = self._results.get_nowait()
            except queue.Empty:
                break
            event_type = event.get("type", "")
            if event_type == "final":
                final_text = normalize_text(event.get("text", ""))
                trace_debug(
                    f"apple_stt_raw_final session={_emit_context['sessionId']} "
                    f"words={count_words(final_text)} text={private_text(final_text)}"
                )
                if is_dictation_mode and final_text and len(final_text.replace(" ", "")) >= 2:
                    delta = self._build_residual_delta(final_text)
                    if not delta:
                        delta = final_text
                    self._append_result_chunk(
                        results,
                        delta,
                        base_time_ms,
                        confidence=float(event.get("confidence", 0.0)),
                    )
                    self._last_partial_text = ""
                    self._last_partial_change_ms = 0
                # Binary restarted its recognition task (55s limit).
                # Don't use the binary's final text directly — it's the full
                # cumulative text which we've already promoted in pieces.
                # Instead, extract only the residual delta from the freshest
                # cumulative text we have, preferring Apple's final text over
                # the last queued partial.
                else:
                    cumulative_text = final_text or self._last_partial_text
                    delta = self._build_residual_delta(cumulative_text)
                    if delta and len(delta.replace(" ", "")) >= 2 and not self._is_duplicate(delta):
                        self._segment_counter += 1
                        seg_id = f"apple-seg-{self._segment_counter}"
                        results.append(TranscriptChunk(
                            mode=_emit_context["mode"],
                            session_id=_emit_context["sessionId"],
                            segment_id=seg_id,
                            source_text=delta,
                            started_at_ms=base_time_ms,
                            ended_at_ms=now_ms(),
                            confidence=float(event.get("confidence", 0.0)),
                            detected_lang=self.detected_lang,
                        ))
                        self._record_promoted(delta)
                # Reset for new recognition task (also clear dedup history
                # since the new task starts fresh cumulative text).
                self._promoted_len = 0
                self._promoted_text = ""
                self._display_offset = 0
                self._display_offset_text = ""
                self._reset_display_stable()
                self._recent_promoted.clear()
                self._last_partial_text = ""
                self._last_partial_change_ms = 0
                # Discard any partials from the OLD task that were queued
                # before this final — they'd replay with _promoted_len=0.
                latest_partial_text = ""
            elif event_type == "partial":
                latest_partial_text = normalize_text(event.get("text", ""))
                # One line per partial is too much for everyday use.
                if trace_content_enabled():
                    trace_debug(
                        f"apple_stt_raw_partial session={_emit_context['sessionId']} "
                        f"words={count_words(latest_partial_text)} text={private_text(latest_partial_text)}"
                    )
            elif event_type == "error":
                emit({
                    "type": "error",
                    "code": event.get("code", "apple_stt_error"),
                    "message": event.get("message", "Unknown Apple STT error"),
                    "recoverable": event.get("recoverable", True),
                })

        # Track partial text changes for stabilization.
        # SFSpeechRecognizer partials are cumulative — each partial contains
        # the full text from the start of the recognition task.
        if latest_partial_text:
            if latest_partial_text != self._last_partial_text:
                self._last_partial_text = latest_partial_text
                self._last_partial_change_ms = now_ms()
            if is_dictation_mode and self._proc is None:
                final_text = self._last_partial_text
                delta = self._build_residual_delta(final_text)
                if not delta:
                    delta = final_text
                self._append_result_chunk(results, delta, base_time_ms)
                self._last_partial_text = ""
                self._last_partial_change_ms = 0
                return results
            # Overlay uses _display_offset (not _promoted_len) so that promote
            # cycles don't cause the visible text to vanish.  Display offset
            # only resets on 55s task restart.
            display_off = self._display_offset
            if self._display_offset_text:
                # Re-align display offset if Apple retroactively edited text
                tmp = self._find_promoted_offset_with(
                    latest_partial_text, self._display_offset, self._display_offset_text)
                if tmp is not None:
                    display_off = tmp
            raw_delta = self._clean_leading_fragment(latest_partial_text[display_off:].lstrip())
            delta = self._stabilize_display_text(raw_delta)
            if delta and _emit_context["mode"] in {"subtitle", "meeting"}:
                next_id = f"apple-seg-{self._segment_counter + 1}"
                emit({
                    "type": "partial_caption",
                    "mode": _emit_context["mode"],
                    "sessionId": _emit_context["sessionId"],
                    "segmentId": next_id,
                    "sourceText": delta,
                    "startedAtMs": base_time_ms,
                    "updatedAtMs": now_ms(),
                    **({"source": self.partial_source} if self.partial_source else {}),
                })

        # Promote stable partial → final for translation.
        if self._last_partial_text and self._last_partial_change_ms > 0:
            full_text = self._last_partial_text
            offset = self._find_promoted_offset(full_text, for_display=False)
            delta = full_text[offset:].lstrip()
            delta = self._clean_leading_fragment(delta)
            delta_words = count_words(delta) if delta else 0
            delta_units = count_transcript_units(delta) if delta else 0
            stable_ms = now_ms() - self._last_partial_change_ms

            # Determine if we should promote now.
            # Three conditions can trigger promotion:
            # 1. Enough words (≥MIN_PROMOTE_WORDS) and stable long enough
            # 2. Sentence boundary detected (period/question mark) and stable
            # 3. Short fragment waited extra long (SHORT_DELTA_STABLE_MS)
            has_sentence_end = bool(self.SENTENCE_END_RE.search(delta)) if delta else False
            enough_words = delta_words >= self.MIN_PROMOTE_WORDS or delta_units >= self.MIN_PROMOTE_CJK_CHARS

            should_promote = False
            if enough_words and stable_ms >= self.partial_stable_ms:
                should_promote = True
            elif has_sentence_end and delta_words >= 2 and stable_ms >= self.partial_stable_ms:
                # Sentence boundary — promote even if below MIN_PROMOTE_WORDS
                should_promote = True
            elif stable_ms >= self.SHORT_DELTA_STABLE_MS and delta_words >= 1:
                # Long silence fallback — promote whatever we have
                should_promote = True

            if (not should_promote and delta and _emit_context["mode"] != "dictation"
                    and (delta_units >= self.MAX_UNPROMOTED_CJK_CHARS or delta_words >= self.MAX_UNPROMOTED_WORDS)):
                self._promote_head_of_long_partial(results, full_text, offset, base_time_ms)
            if should_promote and delta and len(delta.replace(" ", "")) >= 2:
                self._append_result_chunk(results, delta, base_time_ms)
                self._promoted_len = len(full_text)
                self._promoted_text = full_text
                self._display_offset = len(full_text)
                self._display_offset_text = full_text
                self._reset_display_stable()
                self._last_partial_text = ""
                self._last_partial_change_ms = 0

        return results


class SidecarApp:
    def __init__(self) -> None:
        self.active = False
        self.thread: threading.Thread | None = None
        self.stop_event = threading.Event()
        self.meeting_paused = False
        self.config: SessionConfig | None = None
        self.capture: AudioCapture | None = None
        self.transcriber: SenseVoiceTranscriber     | AppleSttTranscriber | None = None
        self.translator: TranslationProvider | None = None
        self.translator_sources: list[str] | None = None
        self.opencc_s2t = OpenCC("s2t")
        self.recognition_error_reported = False
        self.dictation_parts: list[str | DictationFragment] = []
        self.dictation_started_at_ms = 0
        self._dictation_final_session_id = ""
        self.dictation_last_update_ms = 0
        self.dictation_max_input_level = 0.0
        self.dictation_audio_buffer: list[np.ndarray] = []
        self.translation_queue: queue.Queue[tuple[TranscriptChunk | MeetingChunk, SessionConfig]] = queue.Queue()
        self.meeting_mic_transcriber: SenseVoiceTranscriber | AppleSttTranscriber | None = None
        self.meeting_system_transcriber: SenseVoiceTranscriber | AppleSttTranscriber | None = None
        self.meeting_samples_fed = {"microphone": 0, "system": 0}
        self.meeting_turn_counter = 0
        self.meeting_last_turn_id = ""
        self.meeting_last_turn_source = ""
        self.meeting_last_turn_speaker = ""
        self.meeting_last_turn_end_ms = 0
        self.meeting_clusterers: dict[str, SpeakerClusterer] = {}
        self.meeting_speaker_log: list[dict[str, Any]] = []  # one entry per emitted segment, for the end-of-meeting pass
        self.meeting_last_embedding: np.ndarray | None = None
        self.meeting_relabels: dict[str, dict[str, str]] = {}  # emitted segment id -> final speaker id, label and turn id
        self.meeting_embedder: SpeakerEmbedder | None = None
        self.meeting_embedder_path = ""
        self.meeting_embedder_failed = False
        self.meeting_local_speaker_reference: list[float] | None = None
        self.meeting_match_stats = MeetingSpeakerMatchStats()
        self.meeting_audio_writers: dict[str, wave.Wave_write] = {}
        self.meeting_audio_paths: dict[str, str] = {}
        self.meeting_audio_temp_paths: dict[str, str] = {}
        self.meeting_audio_started_at_ms = 0
        self.meeting_mix_pending_microphone: np.ndarray | None = None
        self.meeting_mix_pending_system: np.ndarray | None = None
        self.meeting_recent_system_chunks: list[tuple[int, str]] = []
        self._last_metrics_emitted_at_ms = 0
        self.translation_worker = threading.Thread(target=self._translation_loop, daemon=True)
        self.translation_worker.start()
        self._release_lock = threading.Lock()
        self._waiting_capture: tuple[threading.Event, AudioCapture] | None = None
        self._preload_lock = threading.Lock()
        self._preload_generation = 0

    def _close_meeting_audio_writers(self) -> None:
        for writer in self.meeting_audio_writers.values():
            try:
                writer.close()
            except Exception as error:
                trace_debug(f"meeting audio writer close failed error={error}")
        for source, temp_path in list(self.meeting_audio_temp_paths.items()):
            final_path = self.meeting_audio_paths.get(source, "")
            if not temp_path:
                continue
            if final_path and transcode_meeting_audio_to_m4a(temp_path, final_path):
                try:
                    os.unlink(temp_path)
                except OSError:
                    pass
                continue
            fallback_path = temp_path
            if final_path and final_path.endswith(".m4a"):
                fallback_path = final_path[:-4] + ".wav"
            if temp_path != fallback_path:
                try:
                    os.replace(temp_path, fallback_path)
                    self.meeting_audio_paths[source] = fallback_path
                except OSError as error:
                    trace_debug(
                        f"meeting audio fallback rename failed source={source} "
                        f"temp_path={temp_path} fallback_path={fallback_path} error={error}"
                    )
        self.meeting_audio_writers = {}
        self.meeting_audio_paths = {}
        self.meeting_audio_temp_paths = {}
        self.meeting_audio_started_at_ms = 0
        self.meeting_mix_pending_microphone = None
        self.meeting_mix_pending_system = None

    def _init_meeting_audio_writers(self) -> None:
        self._close_meeting_audio_writers()
        if self.config is None or self.config.mode != "meeting":
            return
        if not self.config.meeting_save_transcript or not self.config.meeting_transcript_directory:
            return
        try:
            os.makedirs(self.config.meeting_transcript_directory, exist_ok=True)
        except OSError as error:
            trace_debug(f"meeting audio directory create failed error={error}")
            return
        self.meeting_audio_started_at_ms = now_ms()
        for source in get_meeting_recording_sources(self.config.meeting_source_mode):
            final_path = build_meeting_audio_path(
                self.config.meeting_transcript_directory,
                self.meeting_audio_started_at_ms,
                source,
            )
            temp_path = build_meeting_audio_temp_path(
                self.config.meeting_transcript_directory,
                self.meeting_audio_started_at_ms,
                source,
            )
            try:
                writer = wave.open(temp_path, "wb")
                writer.setnchannels(CHANNELS)
                writer.setsampwidth(2)
                writer.setframerate(SAMPLE_RATE)
                self.meeting_audio_writers[source] = writer
                self.meeting_audio_paths[source] = final_path
                self.meeting_audio_temp_paths[source] = temp_path
            except Exception as error:
                trace_debug(
                    f"meeting audio writer init failed source={source} "
                    f"temp_path={temp_path} final_path={final_path} error={error}"
                )
        if self.meeting_audio_paths:
            trace_debug(f"meeting audio recording paths={self.meeting_audio_paths}")

    def _append_meeting_audio(self, source: str, audio: np.ndarray) -> None:
        writer = self.meeting_audio_writers.get(source)
        if writer is None or audio.size == 0:
            return
        try:
            pcm16 = np.clip(audio, -1.0, 1.0)
            pcm16 = (pcm16 * 32767).astype(np.int16)
            writer.writeframes(pcm16.tobytes())
        except Exception as error:
            trace_debug(f"meeting audio write failed source={source} error={error}")

    def _append_dual_meeting_audio(self, microphone: np.ndarray, system: np.ndarray) -> None:
        pending_microphone = self.meeting_mix_pending_microphone
        pending_system = self.meeting_mix_pending_system
        if pending_microphone is None:
            pending_microphone = np.copy(microphone[:0])
        if pending_system is None:
            pending_system = np.copy(system[:0])
        mixed, pending_microphone, pending_system = build_meeting_mix_chunk(
            pending_microphone,
            pending_system,
            microphone,
            system,
        )
        self.meeting_mix_pending_microphone = pending_microphone
        self.meeting_mix_pending_system = pending_system
        if mixed.size > 0:
            self._append_meeting_audio("mix", mixed)

    def _flush_dual_meeting_audio(self) -> None:
        if self.meeting_mix_pending_microphone is None and self.meeting_mix_pending_system is None:
            return
        pending_microphone = self.meeting_mix_pending_microphone
        pending_system = self.meeting_mix_pending_system
        if pending_microphone is None:
            pending_microphone = np.copy(pending_system[:0]) if pending_system is not None else np.zeros(0, dtype=np.float32)
        if pending_system is None:
            pending_system = np.copy(pending_microphone[:0])
        remainder = mix_meeting_audio_sources(
            pending_microphone,
            pending_system,
        )
        self.meeting_mix_pending_microphone = None
        self.meeting_mix_pending_system = None
        if remainder.size > 0:
            self._append_meeting_audio("mix", remainder)

    def _emit_metrics(self, *, processing_lag_ms: int = 0, force: bool = False) -> None:
        if self.capture is None:
            return
        now = now_ms()
        if not force and now - self._last_metrics_emitted_at_ms < METRICS_EMIT_INTERVAL_MS:
            return
        self._last_metrics_emitted_at_ms = now
        emit({
            "type": "metrics",
            "inputLevel": self.capture.level,
            "processingLagMs": processing_lag_ms,
            "queueDepth": self.capture.queue.qsize(),
        })

    def _read_commands(self, commands: queue.Queue) -> None:
        """Reads stdin on its own thread so that letting go of the key is noticed while a model is still loading.
        Every command is still carried out in order by the main thread; the only thing done here is to stop listening."""
        released: threading.Event | None = None
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    message = json.loads(line)
                except json.JSONDecodeError:
                    commands.put((None,))
                    continue
                if message.get("command") == "start_session":
                    released = threading.Event()
                    message.setdefault("payload", {})["releaseSignal"] = released
                elif message.get("command") == "stop_session" and released is not None:
                    released.set()
                    self._stop_listening(released)
                commands.put((message,))
        finally:
            commands.put(None)

    def _stop_listening(self, released: threading.Event) -> None:
        """Stops the dictation capture that is waiting for its recogniser; what it has heard so far stays queued."""
        with self._release_lock:
            if self._waiting_capture is None or self._waiting_capture[0] is not released:
                return
            capture, self._waiting_capture = self._waiting_capture[1], None
            try:
                capture.stop()
            except Exception as error:
                trace_debug(f"early capture stop failed error={error}")

    def run(self) -> int:
        emit({"type": "session_state", "state": "idle"})
        commands: queue.Queue = queue.Queue()
        threading.Thread(target=self._read_commands, args=(commands,), name="command-reader", daemon=True).start()
        while (entry := commands.get()) is not None:
            message = entry[0]
            if message is None:
                emit({"type": "error", "code": "invalid_json", "message": "Command must be valid JSON", "recoverable": True})
                continue

            command = message.get("command")
            payload = message.get("payload", {})
            if command == "start_session":
                self.start_session(payload)
            elif command == "update_session":
                self.update_session(payload)
            elif command == "pause_session":
                self.set_meeting_paused(True, payload)
            elif command == "resume_session":
                self.set_meeting_paused(False, payload)
            elif command == "stop_session":
                self.stop_session()
                setting = getattr(self, "warm_mic_setting", None)
                if setting is not None and not AUDIO_HUNG.is_set():
                    self.set_warm_mic(setting)  # the session may have closed it, or changed it
            elif command == "set_warm_mic":
                self.set_warm_mic(payload)
            elif command == "preload_model":
                self.preload_model(payload)
            elif command == "ping":
                emit({"type": "metrics", "inputLevel": 0, "processingLagMs": 0, "queueDepth": 0})
            else:
                emit({"type": "error", "code": "unknown_command", "message": f"Unsupported command: {command}", "recoverable": True})
            if AUDIO_HUNG.is_set():
                # Everything captured has been delivered. Only ending the process releases the microphone.
                sys.stdout.flush()
                os._exit(AUDIO_HUNG_EXIT_CODE)
        self.stop_session()
        preload = getattr(self, "preload_thread", None)
        if preload is not None:
            preload.join(timeout=30)  # exiting under a half-built native model can crash
        return 0

    def preload_model(self, payload: dict[str, Any]) -> None:
        """Loads the dictation model on its own thread, so the first press after app start does not wait for it.
        A press that arrives meanwhile waits on the same model lock, and the idle release applies as usual.
        Loads run one at a time, only the latest choice is loaded, and the models of other engines are let go first."""
        self.preload_thread = None
        self._preload_generation += 1
        generation = self._preload_generation
        stt_model = str(payload.get("sttModel", ""))
        if self.active or _dictation_model_to_load(stt_model) is None:
            return

        def load() -> None:
            started = now_ms()
            try:
                with self._preload_lock:
                    if generation != self._preload_generation:
                        return
                    release_other_dictation_models(stt_model)
                    model = _dictation_model_to_load(stt_model)
                    if model is None or model[0]:
                        return
                    model[1]()
                    trace_debug(f"preload done ms={now_ms() - started}")
            except Exception as error:  # the next press tries again and reports it
                trace_debug(f"preload failed error={error}")

        self.preload_thread = threading.Thread(target=load, name="model-preload", daemon=True)
        self.preload_thread.start()

    def set_warm_mic(self, payload: dict[str, Any]) -> None:
        """Turns the always-open dictation microphone on or off. A failure only means dictation opens the mic per press."""
        self.warm_mic_setting = payload
        WARM_MIC.wanted = bool(payload.get("enabled"))
        # Changing it re-initialises PortAudio, which would cut a running recording: applied when the session ends.
        # Only closing is safe meanwhile, unless a dictation is recording through this very stream; that one closes it
        # when it lets go (AudioCapture.stop).
        if self.active:
            if not payload.get("enabled") and not getattr(self.capture, "_warm_attached", False):
                WARM_MIC.stop()
            return
        try:
            if not payload.get("enabled"):
                WARM_MIC.stop()
                return
            device_id = str(payload.get("deviceId") or SYSTEM_DEFAULT_DEVICE_ID)
            WARM_MIC.start(None if device_id == DISABLED_DEVICE_ID else resolve_device(device_id, require_input=True),
                           device_id == SYSTEM_DEFAULT_DEVICE_ID)
        except Exception as error:
            WARM_MIC.stop()
            emit({"type": "info", "message": f"Warm microphone unavailable, dictation opens it on demand: {error}"})

    def start_session(self, payload: dict[str, Any]) -> None:
        trace_debug(f"start_session enter active={self.active} payload_session={payload.get('sessionId', '')}")
        if self.active:
            trace_debug("start_session detected existing active session; stopping first")
            self.stop_session()

        self.config = SessionConfig(
            mode=str(payload.get("mode", "subtitle")),
            session_id=str(payload.get("sessionId", f"session-{now_ms()}")),
            device_id=str(payload.get("deviceId", "")),
            output_device_id=str(payload.get("outputDeviceId", "")),
            source_lang=str(payload.get("sourceLang", "auto")),
            target_lang=str(payload.get("targetLang", "zh-TW")),
            stt_model=str(payload.get("sttModel", "sensevoice")),
            translate_model=str(payload.get("translateModel", "apple-translation")),
            chunk_ms=int(payload.get("chunkMs", 400)),
            partial_stable_ms=int(payload.get("partialStableMs", 500)),
            dictation_rewrite_mode=str(payload.get("dictationRewriteMode", "disabled")),
            dictation_cloud_enhancement_enabled=bool(payload.get("dictationCloudEnhancementEnabled", False)),
            dictation_output_style=str(payload.get("dictationOutputStyle", "literal")),
            dictation_initial_prompt_text=str(payload.get("dictationInitialPromptText", "")),
            dictation_dictionary_text=str(payload.get("dictationDictionaryText", "")),
            dictation_hotwords=str(payload.get("dictationHotwords", "")),
            dictation_vocabulary_context=str(payload.get("dictationVocabularyContext", "")),
            dictation_proper_noun_correction_enabled=bool(payload.get("dictationProperNounCorrectionEnabled", True)),
            dictation_personal_glossary=str(payload.get("dictationPersonalGlossary", "")),
            dictation_cloud_api_key=str(payload.get("dictationCloudApiKey", "")),
            dictation_cloud_model=str(payload.get("dictationCloudModel", "")),
            dictation_cloud_llm_prompt=str(payload.get("dictationCloudLlmPrompt", "")),
            dictation_max_rewrite_expansion_ratio=float(payload.get("dictationMaxRewriteExpansionRatio", 1.3)),
            dictation_local_llm_model=str(payload.get("dictationLocalLlmModel", "")),
            dictation_local_llm_runner=str(payload.get("dictationLocalLlmRunner", "")),
            dictation_local_llm_prompt=str(payload.get("dictationLocalLlmPrompt", "")),
            meeting_source_mode=str(payload.get("meetingSourceMode", "dual")),
            meeting_speaker_labels_enabled=bool(payload.get("meetingSpeakerLabelsEnabled", True)),
            meeting_microphone_label=str(payload.get("meetingMicrophoneLabel", "我方")),
            meeting_system_label=str(payload.get("meetingSystemLabel", "遠端")),
            meeting_local_speaker_verification_enabled=bool(payload.get("meetingLocalSpeakerVerificationEnabled", False)),
            meeting_local_speaker_profile_id=str(payload.get("meetingLocalSpeakerProfileId", "")),
            meeting_local_speaker_fingerprint=str(payload.get("meetingLocalSpeakerFingerprint", "")),
            meeting_dictionary_text=str(payload.get("meetingDictionaryText", "") or ""),
            meeting_diarization_enabled=bool(payload.get("meetingDiarizationEnabled", False)),
            meeting_speaker_model_path=str(payload.get("meetingSpeakerModelPath", "") or ""),
            meeting_diarization_threshold=float(payload.get("meetingDiarizationThreshold", MEETING_SPEAKER_THRESHOLD) or MEETING_SPEAKER_THRESHOLD),
            meeting_expected_speakers=max(0, min(MEETING_SPEAKER_MAX_SPEAKERS, int(payload.get("meetingExpectedSpeakers") or 0))),
            meeting_notes_prompt=str(payload.get("meetingNotesPrompt", "")),
            meeting_save_transcript=bool(payload.get("meetingSaveTranscript", True)),
            meeting_transcript_directory=str(payload.get("meetingTranscriptDirectory", "")),
        )
        set_emit_context(self.config.mode, self.config.session_id)
        if self.config.mode == "dictation":
            self.dictation_parts = []
            self.dictation_started_at_ms = now_ms()
            self.dictation_last_update_ms = self.dictation_started_at_ms
            self.dictation_max_input_level = 0.0
            self.dictation_audio_buffer = []
            # "recording" is announced after the microphone has actually opened (below): opening a Bluetooth mic such
            # as AirPods can take seconds, and saying "recording" earlier made the user speak into nothing.
            trace_debug(f"dictation starting session={self.config.session_id}")
        if self.config.mode == "meeting":
            self.meeting_samples_fed = {"microphone": 0, "system": 0}
            self.meeting_turn_counter = 0
            self.meeting_last_turn_id = ""
            self.meeting_last_turn_source = ""
            self.meeting_last_turn_speaker = ""
            self.meeting_last_turn_end_ms = 0
            self.meeting_clusterers = {}
            self.meeting_speaker_log = []
            self.meeting_last_embedding = None
            self.meeting_relabels = {}
            self.meeting_paused = False
            trace_debug(
                f"meeting diarization enabled={self.config.meeting_diarization_enabled} "
                f"model={os.path.basename(self.config.meeting_speaker_model_path) or 'none'} "
                f"threshold={self.config.meeting_diarization_threshold:.2f}")
            self.meeting_recent_system_chunks = []
            self.meeting_local_speaker_reference = parse_speaker_fingerprint(self.config.meeting_local_speaker_fingerprint)
            self.meeting_match_stats = MeetingSpeakerMatchStats()
            self._init_meeting_audio_writers()
        self.stop_event.clear()
        self.active = True
        emit({"type": "session_state", "state": "connecting", "detail": "Connecting to " + ("the system default input" if self.config.device_id == SYSTEM_DEFAULT_DEVICE_ID else str(self.config.device_id))})
        trace_debug(f"output_device_id={self.config.output_device_id!r} sck_check={self.config.output_device_id == SCREENCAPTUREKIT_DEVICE_ID}")

        try:
            sck_pipe = str(payload.get("sckPipePath", "")) or None
            sck_sr = int(payload.get("sckSampleRate", 48000))
            self.capture = AudioCapture(self.config.device_id, self.config.chunk_ms, self.config.output_device_id,
                                        sck_pipe_path=sck_pipe, sck_sample_rate=sck_sr,
                                        use_warm_mic=self.config.mode == "dictation")
            self.capture.start()
            released = payload.get("releaseSignal")
            if self.config.mode == "dictation" and released is not None:
                with self._release_lock:
                    self._waiting_capture = (released, self.capture)
                if released.is_set():  # let go while the microphone was still opening
                    self._stop_listening(released)
            if self.config.mode == "dictation":
                model = _dictation_model_to_load(self.config.stt_model)
                loading = model is not None and not model[0]
                emit(build_dictation_state_event("recording", "model_loading" if loading else "Dictation session started"))
                trace_debug(f"dictation recording session={self.config.session_id}")
            if self.config.mode == "meeting":
                self.transcriber = None
                if self.config.meeting_source_mode in {"microphone", "dual"}:
                    self.meeting_mic_transcriber = get_streaming_transcriber(self.config, announce=False)
                    if isinstance(self.meeting_mic_transcriber, AppleSttTranscriber):
                        self.meeting_mic_transcriber.partial_source = "microphone"
                if self.config.meeting_source_mode in {"system-audio", "dual"}:
                    self.meeting_system_transcriber = get_streaming_transcriber(self.config, announce=False)
                    if isinstance(self.meeting_system_transcriber, AppleSttTranscriber):
                        self.meeting_system_transcriber.partial_source = "system"
            else:
                self.transcriber = get_streaming_transcriber(self.config)
            self._remember_scripts()
            self._sync_translator()
            with self._release_lock:  # from here on stop_session is handled promptly and stops the capture itself
                self._waiting_capture = None
        except Exception as error:
            with self._release_lock:
                self._waiting_capture = None
            trace_debug(f"session_start_failed\n{traceback.format_exc()}")
            emit({"type": "error", "code": "session_start_failed", "message": str(error), "recoverable": True})
            self.active = False
            if self.capture is not None:
                self.capture.stop()
            self.capture = None
            self.transcriber = None
            self.meeting_mic_transcriber = None
            self.meeting_system_transcriber = None
            self.translator = None
            self._close_meeting_audio_writers()
            emit({"type": "session_state", "state": "error", "detail": str(error)})
            return

        self.thread = threading.Thread(target=self._stream_loop, daemon=True)
        self.thread.start()
        trace_debug(f"start_session exit session={self.config.session_id} mode={self.config.mode}")

    def set_meeting_paused(self, paused: bool, payload: dict[str, Any] | None = None) -> None:
        """Stop or resume listening while the meeting stays open. Audio keeps being read but is replaced by silence, so the
        recognizers and the recording keep a real timeline and any speech in progress is closed by the silence."""
        config = self.config
        if not self.active or config is None or config.mode != "meeting":
            return
        if paused and any(isinstance(item, AppleSttTranscriber) for item in (self.meeting_mic_transcriber, self.meeting_system_transcriber)):
            emit({"type": "error", "code": "meeting_pause_unsupported", "message": "SFSpeechRecognizer 不支援停止收音。", "recoverable": True})
            return
        if self.meeting_paused == paused:
            return
        self.meeting_paused = paused
        trace_debug(f"meeting {'paused' if paused else 'resumed'} session={config.session_id}")
        emit({"type": "session_state", "mode": "meeting", "sessionId": config.session_id,
              "state": "paused" if paused else "streaming", "detail": "Listening stopped" if paused else "Listening resumed"})

    def _sync_translator(self) -> None:
        """Make the translator match config.translate_model; called at start and whenever the setting changes mid-session."""
        if self.config is None:
            return
        if self.config.translate_model in {"disabled", "off", "none"}:
            self.translator = None
            return
        sources = ["en", "zh-Hant", "zh-Hans"] if zh_en_only(self.config) else None
        # The translator outlives a session, so one prepared for another engine's languages is replaced.
        if self.translator is not None and self.translator_sources == sources:
            return
        try:
            self.translator = AppleTranslationProvider(source_languages=sources)
            self.translator_sources = sources
        except Exception as error:
            emit({"type": "error", "code": "translation_failed", "message": str(error), "recoverable": True})
            self.translator = None

    def update_session(self, payload: dict[str, Any]) -> None:
        if not self.active or self.config is None:
            return
        mode = str(payload.get("mode", self.config.mode))
        if mode != self.config.mode:
            return
        if "sourceLang" in payload:
            self.config.source_lang = str(payload.get("sourceLang", self.config.source_lang))
        if "targetLang" in payload:
            self.config.target_lang = str(payload.get("targetLang", self.config.target_lang))
        if "translateModel" in payload:
            self.config.translate_model = str(payload.get("translateModel", self.config.translate_model))
            self._sync_translator()
        if "meetingSpeakerLabelsEnabled" in payload:
            self.config.meeting_speaker_labels_enabled = bool(payload.get("meetingSpeakerLabelsEnabled"))
        if "partialStableMs" in payload:
            self.config.partial_stable_ms = int(payload.get("partialStableMs", self.config.partial_stable_ms))
            if self.config.mode == "meeting":
                if isinstance(self.meeting_mic_transcriber, SenseVoiceTranscriber):
                    next_transcriber = SenseVoiceTranscriber(
                        min_silence_duration=self.config.partial_stable_ms / 1000.0,
                        **_recognizer_of(self.meeting_mic_transcriber))
                    next_transcriber._segment_counter = self.meeting_mic_transcriber._segment_counter
                    self.meeting_mic_transcriber = next_transcriber
                if isinstance(self.meeting_system_transcriber, SenseVoiceTranscriber):
                    next_transcriber = SenseVoiceTranscriber(
                        min_silence_duration=self.config.partial_stable_ms / 1000.0,
                        **_recognizer_of(self.meeting_system_transcriber))
                    next_transcriber._segment_counter = self.meeting_system_transcriber._segment_counter
                    self.meeting_system_transcriber = next_transcriber
        emit({
            "type": "session_state",
            "mode": self.config.mode,
            "sessionId": self.config.session_id,
            "state": "paused" if self.meeting_paused else "streaming",
            "detail": "Session settings updated",
        })

    def _abandon_stop_after_consumer_timeout(self) -> None:
        """The consumer is still feeding audio after the extended join. Do not emit a result and do not release
        the capture or transcriber under it: report the failure, finish the session state, and let a watcher
        thread release the resources once the consumer really ends."""
        config = self.config
        thread = self.thread
        trace_debug(f"stop_session consumer timeout session={config.session_id if config else 'none'}")
        emit({"type": "error", "code": "stop_consumer_timeout", "message": "停止錄音時辨識仍在處理，這次結果已放棄。", "recoverable": True})
        capture, transcriber = self.capture, self.transcriber
        self.capture = None
        self.transcriber = None
        self.thread = None
        self.dictation_audio_buffer = []
        self.dictation_parts = []

        def release_later() -> None:
            if thread is not None:
                thread.join()
            for resource in (capture, transcriber):
                stop = getattr(resource, "stop", None)
                if callable(stop):
                    try:
                        stop()
                    except Exception as error:
                        trace_debug(f"deferred release failed error={error}")

        threading.Thread(target=release_later, daemon=True).start()
        if config is not None and config.mode == "dictation":
            emit(build_dictation_state_event("stopped", "Dictation stop timed out"))
        if self.active:
            self.active = False
            emit({"type": "session_state", "state": "stopped"})
        emit({"type": "session_stopped_ack"})

    def stop_session(self) -> None:
        trace_debug(f"stop_session enter active={self.active} session={self.config.session_id if self.config else 'none'}")
        stream_mode = self.config is not None and self.config.mode != "meeting"
        if stream_mode and self.capture is not None:
            # Stop the producer first; the consumer then drains the queued tail before it exits.
            try:
                self.capture.stop()
            except Exception as error:
                trace_debug(f"stop_session capture stop failed error={error}")
            # The app's short deadline is for the microphone only; recognising a long take may follow.
            emit({"type": "capture_stopped"})
        self.stop_event.set()
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=STOP_CONSUMER_JOIN_SECONDS if stream_mode else 1.5)
        if self.thread and self.thread.is_alive():
            self._abandon_stop_after_consumer_timeout()
            return
        self.thread = None

        if self.config is not None and self.config.mode == "meeting":
            self._flush_meeting_transcribers()
        elif self.config is not None and self.config.mode != "dictation" and self.transcriber is not None:
            flush = getattr(self.transcriber, "flush", None)
            if callable(flush):
                try:
                    for chunk in flush(now_ms()):
                        self._emit_final_chunk(chunk)
                except Exception as error:
                    trace_debug(f"stream flush failed error={error}")

        # Dictation mode special handling
        if self.config is not None and self.config.mode == "dictation" and self.transcriber is not None:
            if isinstance(self.transcriber, AppleSttTranscriber):
                self.transcriber.stop()
                try:
                    for chunk in self.transcriber.drain_after_stop(self.dictation_last_update_ms or now_ms()):
                        self._emit_final_chunk(chunk)
                except Exception as error:
                    trace_debug(f"dictation apple-stt drain failed error={error}")
                    emit({"type": "error", "code": "dictation_flush_failed", "message": f"語音辨識收尾失敗，句尾可能不完整：{error}", "recoverable": True})
            else:
                # Flush streaming transcriber
                flush = getattr(self.transcriber, "flush", None)
                if callable(flush):
                    try:
                        for chunk in flush(self.dictation_last_update_ms or now_ms()):
                            self._emit_final_chunk(chunk)
                    except Exception as error:
                        trace_debug(f"dictation flush failed error={error}")
                        emit({"type": "error", "code": "dictation_flush_failed", "message": f"語音辨識收尾失敗，句尾可能不完整：{error}", "recoverable": True})

            # MLX Batch Fallback - Wrap in try/except to prevent breaking other models
            try:
                buffered_audio = None
                if self.dictation_audio_buffer:
                    buffered_audio = np.concatenate(self.dictation_audio_buffer).astype(np.float32)
                
                should_attempt_batch = should_attempt_dictation_batch_fallback(
                    self.config.stt_model,
                    self.dictation_parts,
                    self.dictation_max_input_level,
                    0 if buffered_audio is None else buffered_audio.size,
                )
                
                if should_attempt_batch:
                    transcribe_buffer = getattr(self.transcriber, "transcribe_buffer", None)
                    if callable(transcribe_buffer) and buffered_audio is not None:
                        batch_detail = "Running batch transcription..."
                        if self.config.stt_model == "groq-whisper":
                            batch_detail = "Running Groq Whisper cloud transcription..."
                        emit(build_dictation_state_event("processing", batch_detail))
                        fallback_chunks = transcribe_buffer(buffered_audio, self.dictation_started_at_ms or now_ms())
                        for chunk in fallback_chunks:
                            self._emit_final_chunk(chunk)
            except Exception as batch_error:
                trace_debug(f"batch fallback fatal error: {batch_error}")

            if self.dictation_audio_buffer:
                captured = sum(block.size for block in self.dictation_audio_buffer)
                trace_debug(f"dictation captured_ms={captured * 1000 // SAMPLE_RATE}")  # length only, to check where listening ended
                maybe_save_dictation_debug_audio(
                    self.config.session_id,
                    np.concatenate(self.dictation_audio_buffer).astype(np.float32),
                    " ".join(_get_dictation_fragment_text(part) for part in self.dictation_parts),
                )

            # Finalize event emission
            self.dictation_last_update_ms = max(self.dictation_last_update_ms, now_ms())
            emit(build_dictation_state_event("processing", "Finalizing dictation output"))
            emit(build_dictation_state_event("stopped", "Dictation session stopped"))
            final_event = (
                build_dictation_final_event(
                    self.config.session_id,
                    self.dictation_parts,
                    self.dictation_started_at_ms or self.dictation_last_update_ms,
                    self.dictation_last_update_ms,
                    convert_s2t=contains_cjk(
                        " ".join(_get_dictation_fragment_text(part) for part in self.dictation_parts)
                    ) and (
                        self.config.source_lang.lower() in {"zh-tw", "zh-hant"}
                        or self.config.target_lang.lower() in {"zh-tw", "zh-hant"}
                    ),
                    opencc_s2t=types.SimpleNamespace(convert=self._convert_s2t),
                    rewrite_mode=self.config.dictation_rewrite_mode,
                    source_lang=self.config.source_lang,
                    output_style=self.config.dictation_output_style,
                    initial_prompt_text=self.config.dictation_initial_prompt_text,
                    vocabulary_context=self.config.dictation_vocabulary_context,
                    proper_noun_correction_enabled=self.config.dictation_proper_noun_correction_enabled,
                    personal_glossary=self.config.dictation_personal_glossary,
                    cloud_api_key=self.config.dictation_cloud_api_key,
                    cloud_model=self.config.dictation_cloud_model,
                    cloud_prompt=self.config.dictation_cloud_llm_prompt,
                    max_rewrite_expansion_ratio=self.config.dictation_max_rewrite_expansion_ratio,
                    local_llm_model=self.config.dictation_local_llm_model,
                    local_llm_runner=self.config.dictation_local_llm_runner,
                    local_llm_prompt=self.config.dictation_local_llm_prompt,
                    dictionary_text=self.config.dictation_dictionary_text,
                )
            )
            if self._dictation_final_session_id != self.config.session_id:
                self._dictation_final_session_id = self.config.session_id
                emit(final_event)

        # Cleanup capture and state
        if self.capture is not None:
            self.capture.stop()
            self.capture = None

        
        # Stop remaining transcribers
        if self.transcriber is not None:
            if hasattr(self.transcriber, "stop") and callable(self.transcriber.stop):
                try: self.transcriber.stop()
                except: pass
            self.transcriber = None

        self._stop_transcriber(self.meeting_mic_transcriber)
        self._stop_transcriber(self.meeting_system_transcriber)
        self.meeting_mic_transcriber = None
        self.meeting_system_transcriber = None
        self._close_meeting_audio_writers()
        self._finalize_meeting_speakers()

        if self.active:
            self.active = False
            emit({"type": "session_state", "state": "stopped"})
        
        emit({"type": "session_stopped_ack"})
        trace_debug(f"stop_session exit session={self.config.session_id if self.config else 'none'}")

    def _finalize_meeting_speakers(self) -> None:
        """After the meeting: cluster each source's clips again with everything in view and tell the app the final labels."""
        config = self.config
        log = self.meeting_speaker_log
        if config is None or getattr(config, "mode", "meeting") != "meeting" or not log or not getattr(config, "meeting_diarization_enabled", False):
            return
        try:
            expected = int(getattr(config, "meeting_expected_speakers", 0) or 0)
            threshold = float(getattr(config, "meeting_diarization_threshold", MEETING_SPEAKER_THRESHOLD))
            final_index: dict[str, tuple[int, int]] = {}  # segment id -> (speaker id number, rank by first appearance)
            for source in sorted({item["source"] for item in log}):
                items = sorted((item for item in log if item["source"] == source), key=lambda item: item["start_ms"])
                steps: list[str] = []
                final = recluster_meeting_speakers([(item["vector"], item["seconds"]) for item in items], threshold, expected, steps)
                for step in steps:
                    trace_debug(f"meeting recluster source={source} {step}")
                numbered = stable_speaker_numbers([item["live_index"] for item in items], final, [item["seconds"] for item in items])
                live_count = len({item["live_index"] for item in items})
                trace_debug(f"meeting recluster source={source} clips={len(items)} live_speakers={live_count} final_speakers={len(set(numbered))}")
                for item, number, rank in zip(items, numbered, final):
                    final_index[item["segment_id"]] = (number, rank)
            entries: list[dict[str, str]] = []
            last_turn_id, last_source, last_speaker, last_end_ms, counter = "", "", "", 0, 0
            for item in sorted(log, key=lambda item: item["start_ms"]):
                speaker_id, speaker_label = self._build_meeting_label(item["source"])
                number, rank = final_index.get(item["segment_id"], (0, 0))
                # The id keeps the live number the voice already had (typed names hang on it); the label counts the final speakers.
                if number > 0:
                    speaker_id = f"{item['source']}-{number + 1}"
                if rank > 0:
                    speaker_label = f"{speaker_label} {rank + 1}"
                if last_turn_id and last_source == item["source"] and last_speaker == speaker_id and item["start_ms"] - last_end_ms <= 1800:
                    last_end_ms = max(last_end_ms, item["end_ms"])
                else:
                    counter += 1
                    last_turn_id = f"turn-r{counter}"
                    last_source, last_speaker, last_end_ms = item["source"], speaker_id, item["end_ms"]
                entry = {"segmentId": item["segment_id"], "speakerId": speaker_id, "speakerLabel": speaker_label, "turnId": last_turn_id}
                self.meeting_relabels[item["segment_id"]] = {key: entry[key] for key in ("speakerId", "speakerLabel", "turnId")}
                entries.append(entry)
            self._dump_meeting_speaker_vectors(final_index)
            emit({"type": "meeting_speakers_relabeled", "mode": "meeting", "sessionId": config.session_id, "entries": entries})
        except Exception as error:
            trace_debug(f"meeting recluster failed: {error}")

    def _dump_meeting_speaker_vectors(self, final_index: dict[str, tuple[int, int]]) -> None:
        """Opt-in (BICAPTION_DEBUG_SPEAKER_VECTORS=1, local .debug folder only): keep the voiceprints so the grouping can be replayed."""
        if os.environ.get("BICAPTION_DEBUG_SPEAKER_VECTORS", "").strip() != "1" or not TRACE_PATH:
            return
        try:
            out_dir = os.path.join(os.path.dirname(TRACE_PATH), "speaker-vectors")
            os.makedirs(out_dir, exist_ok=True)
            path = os.path.join(out_dir, f"{time.strftime('%Y%m%d-%H%M%S')}.json")
            rows = [{
                "segment": item["segment_id"], "source": item["source"], "startMs": item["start_ms"], "seconds": item["seconds"],
                "live": item["live_index"], "final": final_index.get(item["segment_id"], (0, 0))[1],
                "vector": None if item["vector"] is None else [round(float(v), 4) for v in item["vector"]],
            } for item in self.meeting_speaker_log]
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(rows, handle)
            trace_debug(f"meeting speaker vectors saved path={path}")
        except Exception as error:
            trace_debug(f"saving meeting speaker vectors failed: {error}")

    def _should_translate(self, chunk: TranscriptChunk) -> bool:
        if self.translator is None or self.config is None:
            return False
        if self.config.translate_model in {"disabled", "off", "none"}:
            return False
        return True

    def _remember_scripts(self) -> None:
        """Which script each source's recogniser writes, taken while it exists: text can still be converted after the
        recognisers have been released."""
        transcribers = [
            (source, transcriber)
            for source, transcriber in (("", self.transcriber), ("microphone", self.meeting_mic_transcriber),
                                        ("system", self.meeting_system_transcriber))
            if transcriber is not None
        ]
        self._writes_simplified = {source: not recognizer_writes_traditional(t) for source, t in transcribers}
        # TEA-ASR converts inside its own session, whatever the language settings are.
        self._already_converted = {
            source for source, t in transcribers if isinstance(getattr(t, "recognizer", None), TeaAsrSession)
        }

    def _convert_s2t(self, text: str, source: str = "") -> str:
        if source in getattr(self, "_already_converted", set()):
            return text
        simplified = getattr(self, "_writes_simplified", {}).get(source, True)
        return convert_recognized(text, simplified_source=simplified, legacy=self.opencc_s2t)

    def _display_text(self, chunk: TranscriptChunk, source: str = "") -> str:
        """The chunk's text converted to Traditional if the language settings ask for it. Done once: later emissions of
        the same chunk (with its translation) repeat what was shown, whatever is running by then."""
        if chunk.display_text is None:
            text = chunk.source_text
            if self.config is not None and contains_cjk(text) and wants_traditional(
                    self.config.source_lang, self.config.target_lang):
                text = self._convert_s2t(text, source)
            chunk.display_text = text
        return chunk.display_text








    def _stop_transcriber(self, transcriber: Any) -> None:
        if transcriber is None:
            return
        stop = getattr(transcriber, "stop", None)
        if callable(stop):
            try:
                stop()
            except Exception as error:
                trace_debug(f"transcriber stop failed error={error}")

    def _build_meeting_label(self, source: str) -> tuple[str, str]:
        microphone_label = "我方"
        system_label = "遠端"
        if self.config is not None:
            microphone_label = (
                getattr(self.config, "meeting_microphone_label", "")
                or getattr(self.config, "meetingMicrophoneLabel", "")
                or microphone_label
            )
            system_label = (
                getattr(self.config, "meeting_system_label", "")
                or getattr(self.config, "meetingSystemLabel", "")
                or system_label
            )
        if source == "microphone":
            return "microphone", microphone_label
        return "system", system_label

    def _record_recent_meeting_system_chunk(self, chunk: TranscriptChunk) -> None:
        normalized = normalize_text(chunk.source_text).lower()
        if not normalized:
            return
        self.meeting_recent_system_chunks.append((chunk.ended_at_ms, normalized))
        self._prune_recent_meeting_system_chunks(chunk.ended_at_ms)
        if len(self.meeting_recent_system_chunks) > 64:
            self.meeting_recent_system_chunks = self.meeting_recent_system_chunks[-64:]

    def _prune_recent_meeting_system_chunks(self, reference_ms: int) -> list[tuple[int, str]]:
        kept = [
            (ended_at_ms, recent_text)
            for ended_at_ms, recent_text in self.meeting_recent_system_chunks
            if reference_ms - ended_at_ms <= MEETING_SYSTEM_HISTORY_WINDOW_MS
        ]
        self.meeting_recent_system_chunks = kept
        return kept

    def _build_recent_meeting_system_candidates(
        self,
        chunk: TranscriptChunk,
    ) -> tuple[list[tuple[int, str]], list[str]]:
        kept = self._prune_recent_meeting_system_chunks(chunk.started_at_ms)
        short_window_texts: list[str] = []
        texts: list[str] = []
        for ended_at_ms, recent_text in kept:
            texts.append(recent_text)
            age_ms = chunk.started_at_ms - ended_at_ms
            if age_ms > MEETING_DUPLICATE_WINDOW_MS:
                continue
            short_window_texts.append(recent_text)

        candidates: list[str] = list(short_window_texts)
        if texts:
            history_joined = " ".join(texts)
            candidates.append(history_joined)
        if len(short_window_texts) >= 2:
            joined = " ".join(short_window_texts)
            candidates.append(joined)
            max_words = max(1, len(joined.split()))
            for start in range(len(short_window_texts)):
                rolling: list[str] = []
                for end in range(start, len(short_window_texts)):
                    rolling.append(short_window_texts[end])
                    combined = " ".join(rolling)
                    word_count = len(combined.split())
                    if word_count >= MEETING_DUPLICATE_MIN_WORDS:
                        candidates.append(combined)
                    if word_count >= max_words:
                        break
        return kept, candidates

    def _measure_meeting_history_coverage(self, normalized: str, candidates: list[str]) -> float:
        source_tokens = [token for token in normalized.split() if token]
        if not source_tokens:
            return 0.0
        history_tokens = set()
        for candidate in candidates:
            history_tokens.update(token for token in candidate.split() if token)
        if not history_tokens:
            return 0.0
        matched = sum(1 for token in source_tokens if token in history_tokens)
        return matched / len(source_tokens)

    def _should_skip_meeting_microphone_duplicate(self, chunk: TranscriptChunk, speaker_kind: str) -> bool:
        if speaker_kind == "verified-local":
            return False
        normalized = normalize_text(chunk.source_text).lower()
        if not normalized:
            return False
        words = normalized.split()
        if len(words) < MEETING_DUPLICATE_MIN_WORDS:
            return False
        new_words = set(words)
        if not new_words:
            return False

        kept, candidates = self._build_recent_meeting_system_candidates(chunk)
        duplicate = False
        history_coverage = self._measure_meeting_history_coverage(normalized, candidates)
        if history_coverage >= MEETING_DUPLICATE_HISTORY_COVERAGE:
            duplicate = True
        for recent_text in candidates:
            recent_words = set(recent_text.split())
            if not recent_words:
                continue
            overlap = len(new_words & recent_words)
            similarity = difflib.SequenceMatcher(None, normalized, recent_text).ratio()
            if (
                similarity >= MEETING_DUPLICATE_TEXT_SIMILARITY
                or (
                    overlap / len(new_words) >= MEETING_DUPLICATE_OVERLAP_RATIO
                    and overlap / len(recent_words) >= 0.6
                )
            ):
                duplicate = True
        self.meeting_recent_system_chunks = kept
        return duplicate

    def _record_meeting_match_skip(self, reason: str) -> None:
        if reason == "low_quality":
            self.meeting_match_stats.skipped_low_quality += 1
        elif reason == "fingerprint_unavailable":
            self.meeting_match_stats.skipped_fingerprint_unavailable += 1
        elif reason == "no_reference":
            self.meeting_match_stats.skipped_no_reference += 1

    def _record_meeting_match_result(self, confidence: float, verified: bool) -> None:
        self.meeting_match_stats.attempted += 1
        self.meeting_match_stats.confidence_sum += confidence
        self.meeting_match_stats.confidence_max = max(self.meeting_match_stats.confidence_max, confidence)
        if verified:
            self.meeting_match_stats.verified += 1
        else:
            self.meeting_match_stats.unverified += 1

    def _classify_meeting_speaker(self, source: str, audio: np.ndarray) -> tuple[str, str, float]:
        if self.config is None or source != "microphone":
            return "remote-default" if source == "system" else "source-default", "", 0.0
        if not self.config.meeting_local_speaker_verification_enabled:
            return "source-default", "", 0.0
        reference = self.meeting_local_speaker_reference
        if reference is None:
            self._record_meeting_match_skip("no_reference")
            return "unverified-local", "", 0.0
        quality = assess_speaker_audio(audio, min_speech_ratio=LOCAL_SPEAKER_MIN_RUNTIME_SPEECH_RATIO)
        if not quality.valid:
            self._record_meeting_match_skip("low_quality")
            trace_debug(
                f"meeting speaker match skipped session={self.config.session_id} "
                f"reason=low_speech_quality speech_ratio={quality.speech_ratio:.2f} "
                f"rms={quality.rms_level:.4f} peak={quality.peak_level:.4f}"
            )
            return "source-default", self.config.meeting_local_speaker_profile_id, 0.0
        candidate = build_speaker_fingerprint(audio, min_speech_ratio=LOCAL_SPEAKER_MIN_RUNTIME_SPEECH_RATIO)
        if candidate is None:
            self._record_meeting_match_skip("fingerprint_unavailable")
            trace_debug(f"meeting speaker match skipped session={self.config.session_id} reason=fingerprint_unavailable")
            return "source-default", self.config.meeting_local_speaker_profile_id, 0.0
        confidence = compare_speaker_fingerprints(reference, candidate)
        verified = confidence >= LOCAL_SPEAKER_MATCH_THRESHOLD
        self._record_meeting_match_result(confidence, verified)
        trace_debug(
            f"meeting speaker match session={self.config.session_id} confidence={confidence:.3f} "
            f"threshold={LOCAL_SPEAKER_MATCH_THRESHOLD:.2f} speech_ratio={quality.speech_ratio:.2f}"
        )
        if verified:
            return "verified-local", self.config.meeting_local_speaker_profile_id, confidence
        return "unverified-local", self.config.meeting_local_speaker_profile_id, confidence

    def _meeting_speaker_embedder(self) -> SpeakerEmbedder | None:
        """Loaded on first use. A model that cannot load turns the feature off for the session instead of breaking it."""
        config = self.config
        path = getattr(config, "meeting_speaker_model_path", "") if config is not None else ""
        if not path or self.meeting_embedder_failed:
            return None
        if self.meeting_embedder is None or self.meeting_embedder_path != path:
            try:
                self.meeting_embedder = SpeakerEmbedder(path)
                self.meeting_embedder_path = path
            except Exception as error:
                self.meeting_embedder_failed = True
                trace_debug(f"meeting speaker embedder unavailable: {error}")
                emit({
                    "type": "error",
                    "code": "meeting_speaker_model_unavailable",
                    "message": "發言者區分的模型無法載入，這次會議只標示我方與遠端。",
                    "recoverable": True,
                })
                return None
        return self.meeting_embedder

    def _meeting_speaker_index(self, source: str, chunk: TranscriptChunk) -> int:
        """0-based speaker number inside this source; 0 when the feature is off or the clip is too short to tell."""
        config = self.config
        if config is None or not getattr(config, "meeting_diarization_enabled", False):
            return 0
        if source not in self.meeting_clusterers:
            expected = int(getattr(config, "meeting_expected_speakers", 0) or 0)
            self.meeting_clusterers[source] = SpeakerClusterer(
                threshold=float(getattr(config, "meeting_diarization_threshold", MEETING_SPEAKER_THRESHOLD)),
                max_speakers=expected if expected > 0 else MEETING_SPEAKER_MAX_SPEAKERS)
        clusterer = self.meeting_clusterers[source]
        self.meeting_last_embedding = None
        audio = getattr(chunk, "audio", None)
        samples = getattr(audio, "size", 0)
        if audio is None or samples < MEETING_SPEAKER_SHORT_MIN_SAMPLES:
            trace_debug(
                f"meeting speaker source={source} too_short samples={samples} -> keep speaker {clusterer.last_index + 1}")
            return clusterer.last_index
        embedder = self._meeting_speaker_embedder()
        if embedder is None:
            return 0
        try:
            vector = embedder.embed(audio)
            self.meeting_last_embedding = vector
            short = samples < MEETING_SPEAKER_MIN_SAMPLES
            before = clusterer.last_index
            index = clusterer.assign_short(vector) if short else clusterer.assign(vector, samples / SAMPLE_RATE)
            similarity = "first" if clusterer.last_similarity is None else f"{clusterer.last_similarity:.2f}"
            trace_debug(
                f"meeting speaker source={source} dur={samples / SAMPLE_RATE:.1f}s{' short' if short else ''} best_sim={similarity} "
                f"threshold={clusterer.threshold:.2f} -> speaker {index + 1} of {len(clusterer.centroids)}"
                f"{' (new)' if clusterer.last_created and clusterer.last_similarity is not None else ''}"
                f"{' (switched)' if index != before and not clusterer.last_created else ''}")
            return index
        except Exception as error:
            trace_debug(f"meeting speaker embedding failed: {error}")
            return clusterer.last_index

    def _assign_meeting_turn_id(self, source: str, chunk: TranscriptChunk, speaker_id: str = "") -> str:
        same_source = self.meeting_last_turn_source == source and self.meeting_last_turn_speaker == (speaker_id or source)
        close_enough = (chunk.started_at_ms - self.meeting_last_turn_end_ms) <= 1800
        if self.meeting_last_turn_id and same_source and close_enough:
            self.meeting_last_turn_end_ms = max(self.meeting_last_turn_end_ms, chunk.ended_at_ms)
            return self.meeting_last_turn_id
        self.meeting_turn_counter += 1
        next_turn_id = f"turn-{self.meeting_turn_counter}"
        self.meeting_last_turn_id = next_turn_id
        self.meeting_last_turn_source = source
        self.meeting_last_turn_speaker = speaker_id or source
        self.meeting_last_turn_end_ms = chunk.ended_at_ms
        return next_turn_id

    def _emit_meeting_chunk(self, meeting_chunk: MeetingChunk, translated_text: str = "") -> None:
        emitted_segment_id = make_meeting_segment_id(meeting_chunk.source, meeting_chunk.chunk.segment_id)
        source_text = self._display_text(meeting_chunk.chunk, meeting_chunk.source)
        if translated_text and self.config is not None and self.config.target_lang.lower() in {"zh-tw", "zh-hant"}:
            # The translator, not the recogniser, wrote this.
            translated_text = convert_recognized(translated_text, simplified_source=False, legacy=self.opencc_s2t)
        relabel = self.meeting_relabels.get(emitted_segment_id)
        emit({
            "type": "meeting_caption",
            "segmentId": emitted_segment_id,
            "turnId": relabel["turnId"] if relabel else meeting_chunk.turn_id,
            "speakerId": relabel["speakerId"] if relabel else meeting_chunk.speaker_id,
            "speakerLabel": (relabel["speakerLabel"] if relabel else meeting_chunk.speaker_label) if self.config and self.config.meeting_speaker_labels_enabled else "",
            "speakerKind": meeting_chunk.speaker_kind,
            "speakerProfileId": meeting_chunk.speaker_profile_id,
            "speakerMatchConfidence": meeting_chunk.speaker_match_confidence,
            "source": meeting_chunk.source,
            "sourceLang": meeting_chunk.chunk.detected_lang,
            "targetLang": self.config.target_lang if self.config is not None else "",
            "text": source_text,
            "translatedText": translated_text,
            "tsStartMs": meeting_chunk.chunk.started_at_ms,
            "tsEndMs": meeting_chunk.chunk.ended_at_ms,
        })

    def _meeting_dictionary(self) -> list[DictationDictionaryEntry]:
        """Parsed from the session's meeting dictionary and cached by its text."""
        text = getattr(self.config, "meeting_dictionary_text", "") if self.config is not None else ""
        if text != getattr(self, "_meeting_dictionary_source", None):
            self._meeting_dictionary_source = text
            self._meeting_dictionary_cache = meeting_dictionary_entries(text)
        return self._meeting_dictionary_cache

    def _correct_meeting_chunk(self, chunk: TranscriptChunk, source: str = "") -> TranscriptChunk:
        """Apply the personal dictionary to meeting text. It runs after the Simplified-to-Traditional conversion because the
        entries are written in Traditional Chinese, and before the echo check, translation, saving and insights. What an
        entry writes is the user's own spelling, so corrected text is not converted again."""
        entries = self._meeting_dictionary()
        if not entries or not chunk.source_text:
            return chunk
        corrected, matched = apply_dictation_dictionary(self._display_text(chunk, source), entries)
        if not matched or not corrected:
            return chunk
        trace_debug(f"meeting dictionary corrections={private_texts(matched)}")
        return dataclasses.replace(chunk, source_text=corrected, display_text=corrected)

    def _emit_chunk_from_source(self, chunk: TranscriptChunk, source: str, audio: np.ndarray | None = None) -> None:
        # Both sources are corrected before the echo-duplicate check so microphone and system text stay comparable.
        chunk = self._correct_meeting_chunk(chunk, source)
        speaker_id, speaker_label = self._build_meeting_label(source)
        speaker_index = self._meeting_speaker_index(source, chunk)
        if speaker_index > 0:
            speaker_id = f"{source}-{speaker_index + 1}"
            speaker_label = f"{speaker_label} {speaker_index + 1}"
        turn_id = self._assign_meeting_turn_id(source, chunk, speaker_id)
        speaker_kind = "remote-default"
        speaker_profile_id = ""
        speaker_match_confidence = 0.0
        if source == "microphone":
            speaker_kind, speaker_profile_id, speaker_match_confidence = self._classify_meeting_speaker(
                source,
                audio if audio is not None else np.zeros(0, dtype=np.float32),
            )
            if self._should_skip_meeting_microphone_duplicate(chunk, speaker_kind):
                trace_debug(
                    f"meeting duplicate microphone chunk skipped session={self.config.session_id if self.config else 'none'} "
                    f"speaker_kind={speaker_kind} text={private_text(normalize_text(chunk.source_text))}"
                )
                return
        meeting_chunk = MeetingChunk(
            chunk=chunk,
            source=source,
            turn_id=turn_id,
            speaker_id=speaker_id,
            speaker_label=speaker_label,
            speaker_kind=speaker_kind,
            speaker_profile_id=speaker_profile_id,
            speaker_match_confidence=speaker_match_confidence,
        )
        if self.config is not None and getattr(self.config, "meeting_diarization_enabled", False):
            self.meeting_speaker_log.append({
                "segment_id": make_meeting_segment_id(source, chunk.segment_id),
                "source": source,
                "start_ms": chunk.started_at_ms,
                "end_ms": chunk.ended_at_ms,
                # The clip's audio length is what the live pass judged by; the timestamps are only a fallback.
                "seconds": (getattr(chunk.audio, "size", 0) / SAMPLE_RATE) if getattr(chunk.audio, "size", 0) else max(0.0, (chunk.ended_at_ms - chunk.started_at_ms) / 1000.0),
                "vector": self.meeting_last_embedding,
                "live_index": speaker_index,
            })
        self._emit_meeting_chunk(meeting_chunk)
        if source == "system":
            self._record_recent_meeting_system_chunk(chunk)
        if self._should_translate(chunk) and self.config is not None:
            self.translation_queue.put((meeting_chunk, self.config))

    def _feed_meeting_transcriber(
        self,
        source: str,
        incoming: np.ndarray,
        transcriber: Any,
        session_start_ms: int,
    ) -> None:
        if transcriber is None:
            return
        base_time_ms = session_start_ms + int(self.meeting_samples_fed[source] / SAMPLE_RATE * 1000)
        if incoming.size > 0:
            self.meeting_samples_fed[source] += incoming.size
        elif not isinstance(transcriber, AppleSttTranscriber):
            return
        started_at = now_ms()
        chunks = self._feed_audio_reporting_errors(transcriber, incoming, base_time_ms)
        inference_ms = now_ms() - started_at
        for chunk in chunks:
            self._emit_chunk_from_source(chunk, source, incoming if incoming.size > 0 else None)
        if inference_ms > 0:
            self._emit_metrics(processing_lag_ms=inference_ms, force=True)

    def _flush_meeting_transcribers(self) -> None:
        if self.config is not None and self.config.meeting_source_mode == "dual":
            self._flush_dual_meeting_audio()
        for source, transcriber in (("microphone", self.meeting_mic_transcriber), ("system", self.meeting_system_transcriber)):
            if transcriber is None:
                continue
            if isinstance(transcriber, AppleSttTranscriber):
                try:
                    transcriber.stop()
                    base_time_ms = now_ms()
                    for chunk in transcriber.drain_after_stop(base_time_ms):
                        self._emit_chunk_from_source(chunk, source)
                except Exception as error:
                    trace_debug(f"meeting apple-stt drain failed source={source} session={self.config.session_id if self.config else 'none'} error={error}")
                continue
            flush = getattr(transcriber, "flush", None)
            if not callable(flush):
                continue
            try:
                base_time_ms = now_ms()
                for chunk in flush(base_time_ms):
                    self._emit_chunk_from_source(chunk, source)
            except Exception as error:
                trace_debug(f"meeting flush failed source={source} session={self.config.session_id if self.config else 'none'} error={error}")

    def _emit_final_chunk(self, chunk: TranscriptChunk) -> None:
        if self.transcriber is not None:
            self.transcriber.finalized_ids.add(chunk.segment_id)
        if self.config is not None and self.config.mode == "dictation":
            normalized = normalize_text(chunk.source_text)
            if normalized:
                append_dictation_fragment(
                    self.dictation_parts,
                    normalized,
                    started_at_ms=chunk.started_at_ms,
                    ended_at_ms=chunk.ended_at_ms,
                )
                self.dictation_last_update_ms = now_ms()
                emit(build_dictation_state_event("capturing", f"Buffered {chunk.segment_id}"))
            return
        source_text = self._display_text(chunk)
        print(f"[sidecar] final_caption id={chunk.segment_id} lang={chunk.detected_lang} text={private_text(source_text, 60)}", file=sys.stderr)
        emit({
            "type": "final_caption",
            "mode": chunk.mode,
            "sessionId": chunk.session_id,
            "segmentId": chunk.segment_id,
            "sourceText": source_text,
            "translatedText": "",
            "startedAtMs": chunk.started_at_ms,
            "endedAtMs": chunk.ended_at_ms,
            "latencyMs": now_ms() - chunk.started_at_ms,
            "confidence": chunk.confidence,
            "detectedLang": chunk.detected_lang,
        })
        should = self._should_translate(chunk)
        print(f"[sidecar] should_translate={should} translator={self.translator is not None} translate_model={self.config.translate_model if self.config else 'N/A'}", file=sys.stderr)
        if should:
            self.translation_queue.put((chunk, self.config))

    def _run_meeting_stream_loop(self) -> None:
        emit({"type": "session_state", "state": "streaming"})
        assert self.config is not None
        assert self.capture is not None

        session_start_ms = now_ms()

        while not self.stop_event.is_set():
            time.sleep(0.025)
            incoming_mic = self.capture.drain_primary() if self.config.meeting_source_mode in {"microphone", "dual"} else np.zeros(0, dtype=np.float32)
            incoming_system = self.capture.drain_output() if self.config.meeting_source_mode == "dual" else np.zeros(0, dtype=np.float32)
            if self.config.meeting_source_mode == "system-audio":
                incoming_system = self.capture.drain_output() if getattr(self.capture, '_use_sck', False) else self.capture.drain_primary()

            if self.meeting_paused:
                incoming_mic = np.zeros_like(incoming_mic)
                incoming_system = np.zeros_like(incoming_system)

            if self.config.meeting_source_mode == "dual":
                self._append_dual_meeting_audio(incoming_mic, incoming_system)
            else:
                self._append_meeting_audio("microphone", incoming_mic)
                self._append_meeting_audio("system", incoming_system)

            self._emit_metrics()

            for source, incoming, transcriber in (
                ("microphone", incoming_mic, self.meeting_mic_transcriber),
                ("system", incoming_system, self.meeting_system_transcriber),
            ):
                self._feed_meeting_transcriber(source, incoming, transcriber, session_start_ms)


    def _feed_audio_reporting_errors(self, transcriber: Any, incoming: np.ndarray, base_time_ms: int) -> list:
        """An unexpected failure (running out of memory, say) used to end the stream thread without a word. Keep the
        thread and tell the user once per session; a broken pipeline would otherwise report every 25 ms."""
        try:
            return transcriber.feed_audio(incoming, base_time_ms)
        except Exception as error:
            if not self.recognition_error_reported:
                self.recognition_error_reported = True
                trace_debug(f"recognition_failed\n{traceback.format_exc()}")
                # MemoryError and friends carry no text, so the class name always goes in.
                detail = f"{type(error).__name__}: {error}" if str(error) else type(error).__name__
                summary = ("有一段語音沒有辨識到，文字可能不完整" if self.config is not None and self.config.mode == "dictation"
                           else "語音辨識出錯")
                emit({"type": "error", "code": "recognition_failed", "message": f"{summary}（{detail}）", "recoverable": True})
            return []

    def _convert_preview(self, text: str) -> str:
        """Live words in the same script as the result (see the dictation_final build in stop_session)."""
        config = self.config
        if config is None or not contains_cjk(text) or not wants_traditional(config.source_lang, config.target_lang):
            return text
        return self._convert_s2t(text)

    def _stream_loop(self) -> None:
        assert self.config is not None
        self.recognition_error_reported = False
        if self.config.mode == "meeting":
            self._run_meeting_stream_loop()
            return

        emit({"type": "session_state", "state": "streaming"})
        assert self.capture is not None
        assert self.transcriber is not None
        # Bound locally: stop_session may detach these from self (timeout path) while this thread is still running.
        capture = self.capture
        transcriber = self.transcriber

        session_start_ms = now_ms()
        total_samples_fed = 0
        preview = None
        if self.config.mode == "dictation":
            preview = DictationPreview(transcriber, convert=self._convert_preview)

        def feed_block(incoming: np.ndarray) -> None:
            nonlocal total_samples_fed
            if self.config.mode == "dictation":
                self.dictation_audio_buffer.append(np.copy(incoming))

            # Calculate base time from total samples fed
            base_time_ms = session_start_ms + int(total_samples_fed / SAMPLE_RATE * 1000)
            total_samples_fed += incoming.size

            # Feed audio to VAD + STT (or pipe to Apple STT subprocess)
            started_at = now_ms()
            chunks = self._feed_audio_reporting_errors(transcriber, incoming, base_time_ms)
            inference_ms = now_ms() - started_at

            for chunk in chunks:
                self._emit_final_chunk(chunk)

            if inference_ms > 0:
                self._emit_metrics(processing_lag_ms=inference_ms, force=True)

        while not self.stop_event.is_set():
            time.sleep(0.025)  # 25ms poll interval for lower latency
            incoming = capture.drain()

            self._emit_metrics()
            if self.config.mode == "dictation":
                self.dictation_max_input_level = max(self.dictation_max_input_level, capture.level)

            if incoming.size == 0:
                continue
            feed_block(incoming)

            # After the key is let go nothing more is decoded for show: the final result must not wait.
            if preview is not None and not self.stop_event.is_set():
                text = preview.update([_get_dictation_fragment_text(part) for part in self.dictation_parts])
                if text is not None and not self.stop_event.is_set():
                    emit({"type": "dictation_partial", "mode": "dictation", "sessionId": self.config.session_id, "text": text})

        # stop_session stops the producer before setting stop_event, so whatever is still queued is the complete
        # tail of the recording. Feed it before the thread ends so the recogniser flush sees every sample.
        while True:
            tail = capture.drain()
            if tail.size == 0:
                break
            feed_block(tail)

    def _translation_loop(self) -> None:
        while True:
            chunk, config = self.translation_queue.get()
            if self.translator is None:
                continue
            try:
                batch = [(chunk, config)]
                batch_started_at = time.monotonic()
                while len(batch) < 3:
                    wait_seconds = TRANSLATION_BATCH_WINDOW_MS / 1000
                    last_chunk = batch[-1][0].chunk if isinstance(batch[-1][0], MeetingChunk) else batch[-1][0]
                    if batch and count_words(last_chunk.source_text) <= SHORT_SEGMENT_WORDS:
                        wait_seconds = 0.34
                    remaining = wait_seconds - (time.monotonic() - batch_started_at)
                    if remaining <= 0:
                        break
                    try:
                        next_chunk, next_config = self.translation_queue.get(timeout=remaining)
                    except queue.Empty:
                        break
                    current_chunk = next_chunk.chunk if isinstance(next_chunk, MeetingChunk) else next_chunk
                    batch_last_chunk = batch[-1][0].chunk if isinstance(batch[-1][0], MeetingChunk) else batch[-1][0]
                    same_langs = (
                        next_config.source_lang == config.source_lang
                        and next_config.target_lang == config.target_lang
                    )
                    nearby = current_chunk.started_at_ms - batch_last_chunk.ended_at_ms <= 1400
                    if same_langs and nearby:
                        batch.append((next_chunk, next_config))
                        continue
                    self.translation_queue.put((next_chunk, next_config))
                    break

                # Use detected language from transcription when available,
                # so Apple STT (detected_lang="en") translates en→zh-TW
                # even when config.source_lang is "zh" (default).
                first_chunk = batch[0][0].chunk if isinstance(batch[0][0], MeetingChunk) else batch[0][0]
                effective_source = "auto" if zh_en_only(config) else first_chunk.detected_lang or config.source_lang
                if effective_source in {"", "auto"}:
                    effective_source = "auto"
                texts = [(item[0].chunk if isinstance(item[0], MeetingChunk) else item[0]).source_text for item in batch]
                print(f"[translate] {effective_source}→{config.target_lang} texts={private_texts(texts)}", file=sys.stderr)
                translated_items = self.translator.translate_many(
                    texts,
                    effective_source,
                    config.target_lang,
                )
                print(f"[translate] results={private_texts(translated_items)}", file=sys.stderr)
                for index, (translated_chunk, _) in enumerate(batch):
                    translated = translated_items[index] if index < len(translated_items) else ""
                    if isinstance(translated_chunk, MeetingChunk):
                        self._emit_meeting_chunk(translated_chunk, translated)
                    else:
                        emit({
                            "type": "final_caption",
                            "mode": translated_chunk.mode,
                            "sessionId": translated_chunk.session_id,
                            "segmentId": translated_chunk.segment_id,
                            "sourceText": (translated_chunk.source_text if translated_chunk.display_text is None
                                           else translated_chunk.display_text),
                            "translatedText": translated,
                            "startedAtMs": translated_chunk.started_at_ms,
                            "endedAtMs": translated_chunk.ended_at_ms,
                            "latencyMs": now_ms() - translated_chunk.started_at_ms,
                            "confidence": translated_chunk.confidence,
                        })
            except Exception as error:
                trace_debug(f"translation_failed\n{traceback.format_exc()}")
                emit({
                    "type": "error",
                    "mode": config.mode,
                    "sessionId": config.session_id,
                    "code": "translation_failed",
                    "message": str(error),
                    "recoverable": True,
                })


def _apply_model_dir(model_dir: str) -> None:
    global MODEL_BASE_DIR, SENSEVOICE_MODEL_DIR, SILERO_VAD_MODEL
    MODEL_BASE_DIR = model_dir
    SENSEVOICE_MODEL_DIR = os.path.join(model_dir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17")
    SILERO_VAD_MODEL = os.path.join(model_dir, "silero_vad.onnx")



def split_long_vad_segment(segment: "VadSegment", max_seconds: float, search_seconds: float = 6.0) -> list["VadSegment"]:
    """Cuts a segment longer than the recognizer reads well (Whisper-family: 30 s a window) at its quietest moment.

    The sherpa-onnx detector lets a segment run past its limit (a continuous 65 s speaker came back whole), and the cut
    is looked for in the last `search_seconds` before the limit so it lands in a pause instead of in a word.
    """
    limit = int(max_seconds * SAMPLE_RATE)
    total = segment.samples.size
    if total <= limit + 4 * SAMPLE_RATE:
        return [segment]
    pre_roll = max(0, total - segment.speech_samples)
    frame = SAMPLE_RATE // 10
    pieces: list[VadSegment] = []
    position = 0
    while total - position > limit + 4 * SAMPLE_RATE:
        low = position + limit - int(search_seconds * SAMPLE_RATE)
        high = position + limit
        window = segment.samples[low:high]
        frames = window[: (window.size // frame) * frame].reshape(-1, frame)
        energy = np.sqrt(np.mean(np.square(frames.astype(np.float64)), axis=1)) if frames.size else np.zeros(1)
        cut = low + int(np.argmin(energy)) * frame + frame // 2
        pieces.append(_vad_piece(segment, position, cut, pre_roll, first=not pieces))
        position = cut
    pieces.append(_vad_piece(segment, position, total, pre_roll, first=not pieces))
    return pieces


def _vad_piece(segment: "VadSegment", begin: int, end: int, pre_roll: int, first: bool) -> "VadSegment":
    start_ms = segment.start_ms if first else segment.start_ms + int((begin - pre_roll) * 1000 / SAMPLE_RATE)
    stop_ms = segment.end_ms if end >= segment.samples.size else segment.start_ms + int((end - pre_roll) * 1000 / SAMPLE_RATE)
    speech = end - begin - (pre_roll if first else 0)
    return VadSegment(samples=segment.samples[begin:end], speech_samples=max(0, speech), start_ms=start_ms, end_ms=stop_ms)


class CapSegmentLength:
    """Wraps a segmenter so no segment it hands on is longer than `max_seconds` (plus a short tail)."""

    def __init__(self, inner, max_seconds: float) -> None:
        self.inner = inner
        self.max_seconds = max_seconds

    def _cap(self, segments: list["VadSegment"]) -> list["VadSegment"]:
        return [piece for segment in segments for piece in split_long_vad_segment(segment, self.max_seconds)]

    def feed(self, samples: np.ndarray, base_time_ms: int) -> list["VadSegment"]:
        return self._cap(self.inner.feed(samples, base_time_ms))

    def flush(self) -> list["VadSegment"]:
        return self._cap(self.inner.flush())


def load_audio_16k(path: str) -> np.ndarray:
    """A saved meeting recording (wav or m4a) as 16 kHz mono float32. ffmpeg when present, else macOS afconvert."""
    ffmpeg = shutil.which("ffmpeg") or next((c for c in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg") if os.path.exists(c)), None)
    if ffmpeg:
        result = subprocess.run([ffmpeg, "-v", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", str(SAMPLE_RATE), "-"], capture_output=True)
        if result.returncode != 0:
            raise RuntimeError(f"ffmpeg could not read {path}: {result.stderr.decode('utf-8', 'replace')[-300:]}")
        return np.frombuffer(result.stdout, dtype=np.float32).copy()
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        target = os.path.join(tmp, "audio.wav")
        result = subprocess.run(["/usr/bin/afconvert", "-f", "WAVE", "-d", f"LEI16@{SAMPLE_RATE}", "-c", "1", path, target], capture_output=True)
        if result.returncode != 0:
            raise RuntimeError(f"afconvert could not read {path}: {result.stderr.decode('utf-8', 'replace')[-300:]}")
        with wave.open(target, "rb") as reader:
            frames = reader.readframes(reader.getnframes())
        return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0


def run_retranscribe(audio_path: str, out_path: str, max_speech_seconds: float = 24.0, min_silence_seconds: float = 0.6,
                     source_lang: str = "", target_lang: str = "", engine: str = "tea-asr") -> int:
    """Offline pass over a saved meeting recording with TEA-ASR or Breeze (both Chinese and English only).

    Writes one JSON line per segment (startMs/endMs are positions in the audio, 0 = its first sample) to OUT.partial and
    renames it to OUT only when every segment is done, so an interrupted run never leaves a file that looks finished.
    Meant to run as its own process: the live session keeps its own model and queue.
    """
    global MAX_SPEECH_SECONDS
    import resource
    started = time.time()
    partial_path = out_path + ".partial"
    try:
        load_model = {"tea-asr": get_tea_asr_model, "breeze-gguf": get_breeze_gguf_model}.get(engine)
        if load_model is None:
            raise RuntimeError(f"不支援的重轉引擎：{engine}")
        audio = load_audio_16k(audio_path)
        if audio.size < MIN_SPEECH_SAMPLES:
            raise RuntimeError("音檔是空的或太短，沒有可重轉的內容")
        # Offline there is no latency to protect, so long speech is cut later than live (Breeze, a Whisper model, reads 30 s a window).
        limit = max(5.0, min(28.0, float(max_speech_seconds)))
        try:
            segmenter: VadSegmenter = ProbVadSegmenter(min_silence_seconds, end_pad_ms=VAD_END_PAD_MS, max_speech_seconds=limit)
        except Exception as error:  # same fallback as make_vad_segmenter, with the limit set explicitly
            trace_debug(f"Silero probability VAD unavailable for retranscribe, using sherpa-onnx VAD: {error}")
            MAX_SPEECH_SECONDS = limit  # VadSegmenter reads the module value when it is built
            segmenter = VadSegmenter(min_silence_seconds)
        transcriber = SenseVoiceTranscriber(min_silence_duration=min_silence_seconds, session=load_model().new_session(None), segmenter=CapSegmentLength(segmenter, limit))
        total = audio.size
        count = 0
        step = SAMPLE_RATE  # one second at a time
        unconverted = types.SimpleNamespace(convert=lambda text: text)  # this pass converted nothing before
        last_report = 0.0
        with open(partial_path, "w", encoding="utf-8") as handle:
            def write(chunks: list[TranscriptChunk]) -> None:
                nonlocal count
                for chunk in chunks:
                    text = normalize_text(chunk.source_text)
                    if engine != "tea-asr" and wants_traditional(source_lang, target_lang):
                        text = convert_recognized(text, simplified_source=False, legacy=unconverted)
                    if not text:
                        continue
                    handle.write(json.dumps({"startMs": int(chunk.started_at_ms), "endMs": int(chunk.ended_at_ms), "text": text, "lang": chunk.detected_lang}, ensure_ascii=False) + "\n")
                    count += 1
                handle.flush()
            for offset in range(0, total, step):
                write(transcriber.feed_audio(audio[offset:offset + step], int(offset * 1000 / SAMPLE_RATE)))
                done = min(1.0, (offset + step) / max(1, total))
                if done - last_report >= 0.02:
                    sys.stderr.write(json.dumps({"progress": round(done, 3)}) + "\n"); sys.stderr.flush(); last_report = done
            # A recording stops mid-sentence as often as not, and flush() alone adds too little silence to close a pause
            # this long: without it the last sentence was lost.
            tail = np.zeros(int((min_silence_seconds + 0.5) * SAMPLE_RATE), dtype=np.float32)
            write(transcriber.feed_audio(tail, int(total * 1000 / SAMPLE_RATE)))
            write(transcriber.flush(int(total * 1000 / SAMPLE_RATE)))
        if count == 0:
            raise RuntimeError("沒有辨識出任何語音")
        os.replace(partial_path, out_path)
        peak_mb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024 * 1024)  # bytes on macOS
        sys.stdout.write(json.dumps({"segments": count, "audioSeconds": round(total / SAMPLE_RATE, 1), "elapsedSeconds": round(time.time() - started, 1), "peakRssMb": round(peak_mb), "maxSpeechSeconds": limit, "segmenter": type(segmenter).__name__}) + "\n")
        sys.stdout.flush()
        return 0
    except Exception as error:
        try:
            os.unlink(partial_path)
        except OSError:
            pass
        sys.stderr.write(f"RETRANSCRIBE_FAILED: {error}\n")
        return 1


def meeting_dictionary_entries(dictionary_text: str) -> list[DictationDictionaryEntry]:
    """Personal dictionary entries usable on meeting text. One-character Chinese variants are dropped: without word
    boundaries they would rewrite characters inside unrelated words."""
    entries: list[DictationDictionaryEntry] = []
    for entry in parse_dictation_dictionary(dictionary_text or ""):
        variants = [variant for variant in entry.error_variants if len(variant) >= 2 or not contains_cjk(variant)]
        if variants:
            entries.append(DictationDictionaryEntry(canonical=entry.canonical, error_variants=variants, context_block=entry.context_block))
    return entries


def cli() -> int:
    multiprocessing.freeze_support()
    
    # --- HOT-PATH INTERCEPTION ---
    # Allow the Electron main process to run bundled Python scripts (e.g.
    # local-llm-rewrite.py) using the sidecar's frozen Python environment.
    if "--run-script" in sys.argv:
        idx = sys.argv.index("--run-script")
        if idx + 1 < len(sys.argv):
            script_path = sys.argv[idx + 1]
            import runpy
            sys.argv = [script_path] + sys.argv[idx + 2:]
            try:
                runpy.run_path(script_path, run_name="__main__")
            except SystemExit as e:
                return e.code if isinstance(e.code, int) else 0
            return 0
        sys.stderr.write("ERROR: --run-script requires a script path\n")
        return 1

    if "--retranscribe" in sys.argv:
        values = {name: sys.argv[i + 1] for i, name in enumerate(sys.argv[:-1]) if name in ("--audio-path", "--out", "--max-speech-seconds", "--min-silence-seconds",
                                                                           "--source-lang", "--target-lang", "--engine")}
        if not values.get("--audio-path") or not values.get("--out"):
            sys.stderr.write("ERROR: --retranscribe needs --audio-path and --out\n")
            return 1
        return run_retranscribe(values["--audio-path"], values["--out"], float(values.get("--max-speech-seconds", 24.0)), float(values.get("--min-silence-seconds", 0.6)),
                                values.get("--source-lang", ""), values.get("--target-lang", ""), values.get("--engine", "tea-asr"))

    # -----------------------------------------------------------------------------

    parser = argparse.ArgumentParser()
    parser.add_argument("--list-devices", action="store_true")
    parser.add_argument("--enroll-speaker", action="store_true")
    parser.add_argument("--transcribe-probe", action="store_true")
    parser.add_argument("--transcribe-model", type=str, default="")
    parser.add_argument("--audio-path", type=str, default="")
    parser.add_argument("--source-lang", type=str, default="")
    parser.add_argument("--initial-prompt", type=str, default="")
    parser.add_argument("--device-id", type=str, default="")
    parser.add_argument("--duration-sec", type=float, default=8.0)
    parser.add_argument("--model-dir", type=str, default=None)
    args = parser.parse_args()

    if args.model_dir:
        _apply_model_dir(args.model_dir)

    if args.list_devices:
        sys.stdout.write(json.dumps(list_audio_devices(), ensure_ascii=False) + "\n")
        return 0

    if args.transcribe_probe:
        result = run_transcribe_probe(args.transcribe_model, args.audio_path)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        return 0 if result.get("ok") else 1

    if args.enroll_speaker:
        if not args.device_id:
            raise RuntimeError("--device-id is required for --enroll-speaker")
        result = enroll_local_speaker(args.device_id, args.duration_sec)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        return 0

    return SidecarApp().run()


if __name__ == "__main__":
    start_sensevoice_idle_watchdog()
    raise SystemExit(cli())
