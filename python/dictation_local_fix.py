"""Local, non-generative corrections for dictation that was not polished: punctuation and number formatting."""
from __future__ import annotations

import os
import re
from typing import Any, Callable

PUNCT_MODEL_PATH = os.path.join("sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8", "model.int8.onnx")

_MARKS = "，。？！、：；"
_ASCII_MARKS = {"，": ",", "。": ".", "？": "?", "！": "!", "：": ":", "；": ";", "、": ","}

_punctuators: dict[str, Callable[[str], str]] = {}


def load_punctuator(model_dir: str) -> Callable[[str], str] | None:
    """The CT-Transformer punctuator from model_dir, or None when the model is not there or cannot load."""
    path = os.path.join(model_dir, PUNCT_MODEL_PATH)
    if path not in _punctuators:
        if not os.path.isfile(path):
            return None
        try:
            import sherpa_onnx

            model = sherpa_onnx.OfflinePunctuationModelConfig(ct_transformer=path, num_threads=1)
            _punctuators[path] = sherpa_onnx.OfflinePunctuation(
                sherpa_onnx.OfflinePunctuationConfig(model=model)
            ).add_punctuation
        except Exception:
            return None
    return _punctuators[path]


def punctuate(text: str, punctuator: Callable[[str], str], to_simplified: Callable[[str], str]) -> str:
    """Insert the model's marks into text. Nothing already there changes; on any misalignment text is returned as is."""
    # The model was trained on simplified Chinese. Converting per character keeps both sides the same length.
    chars: list[str] = []
    marks_after: dict[int, str] = {}
    spaced: dict[int, str] = {}
    for char in text:
        if char.isspace():
            if chars:
                spaced[len(chars) - 1] = spaced.get(len(chars) - 1, "") + char
        elif char in _MARKS and chars:
            # Marks already in the text stay: they can carry content ("301。5樓").
            marks_after[len(chars) - 1] = marks_after.get(len(chars) - 1, "") + char
        else:
            chars.append(char)
    if not chars:
        return text
    simplified = []
    for char in chars:
        converted = to_simplified(char)
        simplified.append(converted if len(converted) == 1 else char)
    model_input = "".join(s + (" " if i in spaced else "") for i, s in enumerate(simplified))
    output = punctuator(model_input)

    index = 0
    model_marks: dict[int, str] = {}
    for char in output:
        if char.isspace():
            continue
        if index < len(simplified) and char == simplified[index]:
            index += 1
        elif char in _MARKS or char in ",.?!":
            if index:
                model_marks.setdefault(index - 1, char)
        else:
            return text
    if index != len(simplified):
        return text

    result = ""
    last = len(chars) - 1
    for i, char in enumerate(chars):
        next_char = chars[i + 1] if i < last else ""
        mark = marks_after.get(i)
        added = None if mark else model_marks.get(i)
        # No mark next to existing punctuation, none inside "3.5" or "example.com", and no added final period or comma.
        if added and (
            (not char.isalnum() or (next_char and not next_char.isalnum()))
            or (char.isascii() and next_char and next_char.isascii() and i not in spaced)
            or (i == last and added not in "？！?!")
        ):
            added = None
        result += char + (mark or "")
        gap = spaced.get(i, "") if i < last else ""
        if added and char.isascii() and (not next_char or next_char.isascii()):
            result += _ASCII_MARKS.get(added, added)
            gap = gap or (" " if next_char else "")
        elif added:
            result += added
            gap = gap if "\n" in gap else ""
        result += gap
    return result


_DIGITS = {"零": 0, "〇": 0, "一": 1, "二": 2, "兩": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
_SMALL = {"十": 10, "百": 100, "千": 1000}
_NUM = "零〇一二兩三四五六七八九十百千"
_UNITS = "元|塊|個|人|次|天|分鐘|小時|秒|毫秒|公里|公尺|公分|公斤|歲|台|張|件|筆|頁|名|位|年|週"
_MEASURES = frozenset("元 塊 公里 公尺 公分 公斤 秒 毫秒 小時 天 週 年 歲".split())
# "幾十個" and "三五百" are approximations; a match must not start inside one.
_NOT_AFTER = f"(?<![{_NUM}萬億幾數])"


def parse_number(text: str) -> int | None:
    """A well-formed Chinese integer below 10000, else None ("兩三百", "一百五" and "百" are left alone)."""
    if len(text) == 1:
        return _DIGITS.get(text, 10 if text == "十" else None)
    total, digit, unit_limit, after_zero = 0, None, 10000, False
    for i, char in enumerate(text):
        if char in "零〇":
            if digit is not None or i == 0:
                return None
            after_zero = True
        elif char in _DIGITS:
            if digit is not None:
                return None
            digit = _DIGITS[char]
        elif char in _SMALL:
            unit = _SMALL[char]
            if unit >= unit_limit or (digit is None and not (char == "十" and i == 0)):
                return None
            total += (1 if digit is None else digit) * unit
            digit, unit_limit, after_zero = None, unit, False
        else:
            return None
    if digit is not None:
        if unit_limit > 10 and not after_zero:
            return None
        total += digit
    return total


def _decimal(whole: str, fraction: str | None) -> str | None:
    value = parse_number(whole)
    if value is None:
        return None
    if not fraction:
        return str(value)
    return f"{value}." + "".join(str(_DIGITS[c]) for c in fraction)


def normalize_numbers(text: str) -> str:
    """Write percentages, dates, clock hours and unit quantities with digits. Idioms and vague amounts stay."""
    decimal = f"([{_NUM}]+)(?:點([零〇一二三四五六七八九]+))?"

    def percent(match: re.Match[str]) -> str:
        if match.group(1) == "百":  # 百分之百 is a fixed phrase
            return match.group(0)
        value = _decimal(match.group(1), match.group(2))
        return match.group(0) if value is None else f"{value}%"

    text = re.sub(f"百分之{decimal}(?![{_NUM}幾多來])", percent, text)
    text = re.sub(
        r"(?<![零〇一二三四五六七八九十])([一二][零〇一二三四五六七八九]{3})年",
        lambda m: "".join(str(_DIGITS[c]) for c in m.group(1)) + "年",
        text,
    )

    def month_day(match: re.Match[str]) -> str:
        month, day = parse_number(match.group(1)), parse_number(match.group(2))
        if month is None or day is None or not (1 <= month <= 12 and 1 <= day <= 31):
            return match.group(0)
        return f"{month}月{day}{match.group(3)}"

    text = re.sub(f"{_NOT_AFTER}([一二三四五六七八九十]+)月([一二三四五六七八九十]+)([日號])", month_day, text)

    def clock(match: re.Match[str]) -> str:
        hour = parse_number(match.group(2))
        minute = parse_number(match.group(4)) if match.group(4) else None
        if hour is None or hour > 24 or (match.group(4) and (minute is None or minute > 59)):
            return match.group(0)
        tail = f"{minute}分" if match.group(4) else match.group(3) or ""
        return f"{match.group(1)}{hour}點{tail}"

    text = re.sub(
        f"(上午|下午|晚上|早上|凌晨|中午)([一二兩三四五六七八九十]+)點(?![點都也兒])(半|([{_NUM}]+)分(?!鐘))?", clock, text
    )

    def quantity(match: re.Match[str]) -> str:
        whole, fraction, big, unit = match.group(1), match.group(2), match.group(3) or "", match.group(4)
        # A single numeral is ordinary prose ("一個", "十分"); only compound ones or decimals are rewritten.
        if len(whole) < 2 and not fraction and not (big and whole == "十"):
            return match.group(0)
        if whole[0] in "百千" or (len(whole) < 2 and not fraction) or (whole == "八百" and unit == "年"):
            return match.group(0)
        # "差一點三分鐘" and "三點兩個" are not decimals: only measures take one, and never after a bare "一".
        if fraction and (whole == "一" or (not big and unit not in _MEASURES)):
            return match.group(0)
        value = _decimal(whole, fraction)
        return match.group(0) if value is None else f"{value}{big}{unit}"

    return re.sub(f"{_NOT_AFTER}{decimal}([萬億]?)({_UNITS})(?!不)", quantity, text)


def local_dictation_text(text: str, model_dir: str, to_simplified: Callable[[str], Any]) -> tuple[str, bool]:
    """The corrected text and whether the punctuation model was used."""
    result, used = text, False
    punctuator = load_punctuator(model_dir)
    if punctuator is not None:
        try:
            result, used = punctuate(text, punctuator, to_simplified), True
        except Exception:
            result = text
    return normalize_numbers(result), used
