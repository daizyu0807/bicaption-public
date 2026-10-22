"""Usage: .venv/bin/python python/speaker-regroup-benchmark.py [output-dir]   (macOS only: uses the built-in `say` voices)

Synthetic meeting benchmark: macOS voices read a scripted conversation; the real VAD+SenseVoice chunker, CAM++ embeddings,
the live speaker pass and the end-of-meeting regrouping are run, and both are scored against who really spoke each line."""
import tempfile, zlib, json, os, random, subprocess, sys, types, wave
from unittest.mock import patch
import numpy as np
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT + "/python"); os.environ["BICAPTION_TRACE_PATH"] = ""
import sidecar
MODEL = ROOT + "/python/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
sidecar._apply_model_dir(ROOT + "/python")
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(tempfile.gettempdir(), "bicaption-regroup-benchmark")
ZH = ["各位早安，我們先來檢討這季的專案預算。", "這筆預算需要在月底前完成簽核。", "發布日期預計下週四，測試組明天會收到更新的數字。",
      "我這邊可以負責整理會議紀錄，下班前寄給大家。", "回滾計畫還沒有決定，需要有人負責。", "那我們下次會議再確認這件事情。",
      "客戶昨天來信說介面的載入速度太慢。", "我建議先把效能問題排在新功能前面處理。", "資料庫的備份排程需要重新調整。",
      "上個月的轉換率比預期高出百分之十二。", "這個風險我們在上次評審時已經提過。", "請大家在週五之前更新自己的進度。",
      "我覺得時程有點緊，可能需要多一位工程師。", "預算如果不夠，就要減少第二階段的範圍。", "供應商說零件最快要三週才能到貨。",
      "測試環境昨晚當機了兩次，原因還在查。"]
ZH_SHORT = ["對。", "好的。", "嗯，我知道。", "沒問題。", "可以。", "了解。"]
EN = ["Good morning everyone, let's start with this quarter's project budget.", "The budget needs to be signed off before the end of the month.",
      "The release is planned for next Thursday and the test team gets the new numbers tomorrow.", "I can take the meeting notes and send them out before the end of the day.",
      "Nobody owns the rollback plan yet, so we need to decide that.", "Let's confirm that at the next meeting then.",
      "A customer wrote yesterday that the interface loads too slowly.", "I suggest we handle the performance issues before new features.",
      "The database backup schedule needs to be adjusted again.", "Last month's conversion rate was twelve percent higher than expected.",
      "We already raised that risk in the previous review.", "Please update your progress before Friday."]
EN_SHORT = ["Right.", "Okay.", "Sure, I know.", "No problem.", "Sounds good.", "Got it."]
SCENARIOS = {
  "zh-2 (Meijia, Eddy)": (["Meijia", "Eddy (中文（台灣）)"], ZH, ZH_SHORT),
  "zh-3 (Meijia, Eddy, Flo)": (["Meijia", "Eddy (中文（台灣）)", "Flo (中文（台灣）)"], ZH, ZH_SHORT),
  "zh-2b similar men (Eddy, Reed)": (["Eddy (中文（台灣）)", "Reed (中文（台灣）)"], ZH, ZH_SHORT),
  "en-2 (Samantha, Daniel)": (["Samantha", "Daniel"], EN, EN_SHORT),
  "en-3 (Samantha, Daniel, Karen)": (["Samantha", "Daniel", "Karen"], EN, EN_SHORT),
}
def say(voice, text, path):
    a = path + ".aiff"
    subprocess.run(["say", "-v", voice, "-o", a, text], check=True)
    subprocess.run(["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", a, path], check=True)
    with wave.open(path, "rb") as f:
        return np.frombuffer(f.readframes(f.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
def build(voices, pool, short, n_lines, seed):
    rng = random.Random(seed); lines = []; last = -1
    while len(lines) < n_lines:
        speaker = rng.choice([i for i in range(len(voices)) if i != last]); last = speaker
        for _ in range(rng.choice([1, 1, 2, 3])):
            text = rng.choice(short) if rng.random() < 0.2 else rng.choice(pool)
            lines.append((speaker, text))
    return lines[:n_lines]
def pair_scores(truth, pred):
    n = len(truth); tp = fp = fn = 0
    for i in range(n):
        for j in range(i + 1, n):
            same_t, same_p = truth[i] == truth[j], pred[i] == pred[j]
            tp += same_t and same_p; fp += (not same_t) and same_p; fn += same_t and (not same_p)
    p = tp / (tp + fp) if tp + fp else 1.0; r = tp / (tp + fn) if tp + fn else 1.0
    return round(2 * p * r / (p + r), 3) if p + r else 0.0
def run(name, voices, pool, short, seed, expected=0, silence=0.3):
    cache = {}
    lines = build(voices, pool, short, 30, seed); rng = random.Random(seed + 1)
    audio_parts, spans, t = [], [], 0
    for k, (speaker, text) in enumerate(lines):
        key = (speaker, text)
        if key not in cache: cache[key] = say(voices[speaker], text, f"{OUT}/{zlib.crc32(repr(key).encode())}.wav")
        a = cache[key]; gap = np.zeros(int(16000 * rng.uniform(0.5, 1.4)), dtype=np.float32)
        spans.append((t, t + a.size, speaker)); audio_parts += [a, gap]; t += a.size + gap.size
    audio = np.concatenate(audio_parts)
    sidecar._emit_context.update(mode="meeting", sessionId="m1")
    tr = sidecar.SenseVoiceTranscriber(min_silence_duration=silence)
    chunks = []
    for off in range(0, audio.size, 1600):
        chunks += tr.feed_audio(audio[off:off + 1600], int(off * 1000 / 16000))
    chunks += tr.flush(int(audio.size * 1000 / 16000))
    app = sidecar.SidecarApp()
    app.config = types.SimpleNamespace(
        meeting_dictionary_text="", meeting_diarization_enabled=True, meeting_speaker_model_path=MODEL, meeting_speaker_labels_enabled=True,
        meeting_microphone_label="我方", meeting_system_label="遠端", meeting_local_speaker_verification_enabled=False,
        meeting_local_speaker_profile_id="", source_lang="zh-TW", target_lang="zh-TW", translate_model="disabled", session_id="m1",
        meeting_diarization_threshold=0.6, meeting_expected_speakers=expected, mode="meeting")
    events = []
    with patch.object(sidecar, "emit", side_effect=events.append):
        for c in chunks: app._emit_chunk_from_source(c, "system")
        app._finalize_meeting_speakers()
    caps = [e for e in events if e.get("type") == "meeting_caption"]
    relabel = {e["segmentId"]: e for e in [x for x in events if x.get("type") == "meeting_speakers_relabeled"][0]["entries"]}
    truth, live, final = [], [], []
    for c, cap in zip(chunks, caps):
        mid = (c.started_at_ms + c.ended_at_ms) / 2 / 1000 * 16000 if False else None
        # the chunk's audio is a slice of the stream; locate it by its start time (base_time_ms) inside the scripted lines
        start = c.started_at_ms / 1000 * 16000; end = start + c.audio.size
        best = max(spans, key=lambda s: max(0, min(end, s[1]) - max(start, s[0])))
        truth.append(best[2]); live.append(cap["speakerId"]); final.append(relabel[cap["segmentId"]]["speakerId"])
    dump = [{"truth": int(tr_), "seconds": float(c.audio.size / 16000), "live": lv, "final": fn,
             "vector": [round(float(v), 4) for v in app.meeting_speaker_log[i]["vector"]] if app.meeting_speaker_log[i]["vector"] is not None else None}
            for i, (tr_, c, lv, fn) in enumerate(zip(truth, chunks, live, final))]
    json.dump(dump, open(f"{OUT}/dump-{name.split()[0]}-{seed}-{len(voices)}.json", "w"))
    return {"scenario": name, "expected": expected or "-", "lines": len(lines), "chunks": len(chunks), "true_speakers": len(set(truth)),
            "live_speakers": len(set(live)), "final_speakers": len(set(final)), "live_F1": pair_scores(truth, live), "final_F1": pair_scores(truth, final)}
if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True); rows = []
    for name, (voices, pool, short) in SCENARIOS.items():
        for seed in (1, 2):
            r = run(name, voices, pool, short, seed); rows.append(r); print(json.dumps(r, ensure_ascii=False), flush=True)
    json.dump(rows, open(f"{OUT}/results.json", "w"), ensure_ascii=False, indent=1)
