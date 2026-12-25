"""Recogniser output to Taiwan Traditional Chinese without damaging text that is already Traditional.

OpenCC's Simplified-to-Traditional table lists several readings for characters that are also ordinary Traditional
characters (干 → 幹 乾 干, 台 → 臺 檯 颱 台, 吃 → 喫 吃) and always takes the first when no phrase matches, so running
it over Traditional text turns 干擾 into 幹擾 and 吃 into 喫. Here the text is judged clause by clause:

- a clause holding a character that only exists in Traditional Chinese reads as Traditional: what is valid Traditional is
  kept. If it also holds a Simplified-only character the two scripts are mixed, and `_in_context` converts it;
- any other clause gets the full conversion (phrases, then Taiwan variant forms) if the recogniser writes Simplified or
  the clause holds a Simplified-only character;
- anything else is left alone, apart from what OpenCC's phrase table matches.

台 is written 台, not 臺.
"""

from __future__ import annotations

from functools import lru_cache
import os
import re

import opencc

# Environment variable which, set to "s2t", brings back the conversion the app used before.
LEGACY_ENV = "BICAPTION_ZH_CONVERSION"
_CLAUSE_BREAK = re.compile(r"([\s,.!?;:，。！？；：、…「」『』（）()《》〈〉“”‘’\"'\-—]+)")


def _table(name: str) -> dict[str, list[str]]:
    path = os.path.join(os.path.dirname(opencc.__file__), "dictionary", name)
    with open(path, encoding="utf-8") as handle:
        return {key: value.split() for key, value in (line.rstrip("\n").split("\t") for line in handle if "\t" in line)}


@lru_cache(maxsize=1)
def _character_sets() -> tuple[frozenset[str], frozenset[str], frozenset[str]]:
    """(valid Traditional although also a Simplified form, Simplified only, Traditional only)."""
    to_traditional = _table("STCharacters.txt")
    to_simplified = _table("TSCharacters.txt")
    taiwan_forms = {value for values in _table("TWVariants.txt").values() for value in values}
    valid = frozenset(key for key, values in to_traditional.items() if key in values) | taiwan_forms
    simplified_only = frozenset(to_traditional) - valid
    traditional_only = frozenset(key for key, values in to_simplified.items() if key not in values) - valid
    return valid, simplified_only, traditional_only


@lru_cache(maxsize=1)
def _default_is_itself() -> frozenset[str]:
    """Characters OpenCC leaves alone on their own, so it only changes them when a phrase matched (周末 → 週末)."""
    return frozenset(key for key, values in _table("STCharacters.txt").items() if values[0] == key)


@lru_cache(maxsize=1)
def _taiwan():
    return opencc.OpenCC("s2tw")


def convert_fully(text: str) -> str:
    """Simplified to Taiwan Traditional, for text known to be Simplified."""
    return _taiwan().convert(text).replace("臺", "台")


def convert_protecting(text: str) -> str:
    """Convert only what cannot be Traditional.

    A character that is valid Traditional stays as it was, unless OpenCC changed it on the evidence of a phrase.
    """
    converted = convert_fully(text)
    if len(converted) != len(text):  # every table entry keeps the length; never guess if one stops doing so
        return text
    keep = _character_sets()[0] - _default_is_itself()
    return "".join(before if before in keep else after for before, after in zip(text, converted))


@lru_cache(maxsize=1)
def _to_simplified():
    return opencc.OpenCC("t2s")


def _in_context(clause: str, converted: str, replaceable: frozenset[str]) -> str:
    """For a clause mixing both scripts.

    OpenCC's phrases are keyed on Simplified text, so 頭发 and 干部與 match none. Converting the all-Simplified form of the
    clause supplies the context; only the `replaceable` characters are taken from it, the rest of `converted` stays.
    """
    context = convert_fully(_to_simplified().convert(clause))
    if not len(context) == len(clause) == len(converted):
        return converted
    return "".join(new if old in replaceable else kept for old, kept, new in zip(clause, converted, context))


def convert_recognized(text: str, *, simplified_source: bool, legacy) -> str:
    """The one conversion the app applies to recogniser and translator output. `legacy` is an OpenCC s2t converter."""
    if os.environ.get(LEGACY_ENV, "").strip().lower() == "s2t":
        return legacy.convert(text)
    return to_taiwan_traditional(text, simplified_source=simplified_source)


# Spellings that differ between the two conversions only where a phrase decides the reading, so converting characters
# one at a time does not find them. test_zh_convert.py derives them again from OpenCC's phrase table.
# One derived pair is left out, 乾/幹: it comes only from a few odd mixed-script strings, and pairing it would let 乾爹
# match 幹爹.
_PHRASE_VARIANTS = ("並併", "乾干", "台檯", "台颱", "嘗嚐", "囌蘇", "壇罈", "寀采", "干榦", "戏戲", "沖衝", "焕煥",
                    "熏薰", "發髮", "簽籤", "馬马")


def spelling_differences(text: str, old_converter) -> set[tuple[str, str]]:
    """(old, new) characters where the previous conversion (`old_converter`, OpenCC s2t) and this one disagree."""
    old = old_converter.convert(text)
    pairs: set[tuple[str, str]] = set()
    for simplified_source in (False, True):
        new = to_taiwan_traditional(text, simplified_source=simplified_source)
        if len(new) == len(old):
            pairs.update((before, after) for before, after in zip(old, new) if before != after)
    return pairs


@lru_cache(maxsize=1)
def variant_partners() -> dict[str, str]:
    """For each character, the other spellings the two conversions can have written for it (臺 ↔ 台, 汙 ↔ 污).

    Partners are direct only: 干 matches 幹 and 乾, but 幹 and 乾 do not match each other.
    """
    old_converter = opencc.OpenCC("s2t")
    characters = {value for name in ("STCharacters.txt", "TSCharacters.txt", "TWVariants.txt")
                  for key, values in _table(name).items() for value in (key, *values) if len(value) == 1}
    pairs = {(group[0], group[1]) for group in _PHRASE_VARIANTS}
    for character in characters:
        pairs |= spelling_differences(character, old_converter)
    partners: dict[str, set[str]] = {}
    for first, second in pairs:
        partners.setdefault(first, set()).add(second)
        partners.setdefault(second, set()).add(first)
    return {character: "".join(sorted(others)) for character, others in partners.items()}


def to_taiwan_traditional(text: str, *, simplified_source: bool = False) -> str:
    valid, simplified_only, traditional_only = _character_sets()
    ambiguous = valid - _default_is_itself()
    pieces = _CLAUSE_BREAK.split(text)
    for index in range(0, len(pieces), 2):
        clause = pieces[index]
        if not clause:
            continue
        traditional = any(char in traditional_only for char in clause)
        simplified = any(char in simplified_only for char in clause)
        if traditional and simplified:
            replaceable = simplified_only | ambiguous if simplified_source else simplified_only
            pieces[index] = _in_context(clause, convert_protecting(clause), replaceable)
        elif not traditional and (simplified or simplified_source):
            pieces[index] = convert_fully(clause)
        else:
            pieces[index] = convert_protecting(clause)
    return "".join(pieces)
