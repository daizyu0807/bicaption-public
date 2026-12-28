import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from dictation_local_fix import load_punctuator, local_dictation_text, normalize_numbers, punctuate  # noqa: E402

SIMPLIFY = str.maketrans("會討論這個進", "会讨论这个进")


def to_simplified(text: str) -> str:
    return text.translate(SIMPLIFY)


class PunctuateTest(unittest.TestCase):
    def test_marks_come_back_onto_the_traditional_text(self):
        result = punctuate("會後討論 這個進度", lambda _: "会后讨论，这个进度。", lambda c: {"後": "后"}.get(c, to_simplified(c)))
        self.assertEqual(result, "會後討論，這個進度")

    def test_marks_already_there_are_never_removed_or_doubled(self):
        for text in ("版本 3。5", "房號是301。5樓見", "密碼是12，34", "蘋果。香蕉", "好，的？我，知道"):
            self.assertEqual(punctuate(text, lambda x: x, to_simplified), text)
        self.assertEqual(punctuate("好嗎? 可以", lambda _: "好嗎？?。可以", to_simplified), "好嗎? 可以")
        self.assertEqual(punctuate("甲\n乙", lambda _: "甲，乙", to_simplified), "甲，\n乙")

    def test_a_reply_that_changes_the_words_is_ignored(self):
        self.assertEqual(punctuate("好的", lambda _: "好吧。", to_simplified), "好的")
        self.assertEqual(punctuate("好的", lambda _: "好。", to_simplified), "好的")

    def test_an_address_is_not_split(self):
        self.assertEqual(punctuate("example.com", lambda _: "example.。com", to_simplified), "example.com")

    def test_without_the_model_only_numbers_change(self):
        self.assertIsNone(load_punctuator("/nonexistent"))
        self.assertEqual(local_dictation_text("有二十三個人", "/nonexistent", to_simplified), ("有23個人", False))


class NumbersTest(unittest.TestCase):
    def test_numbers_with_a_clear_reading_are_rewritten(self):
        for source, expected in {
            "百分之二十五": "25%",
            "百分之三點五": "3.5%",
            "二零二六年三月五號": "2026年3月5號",
            "下午三點半": "下午3點半",
            "早上十點十五分": "早上10點15分",
            "兩百毫秒": "200毫秒",
            "兩百萬元": "200萬元",
            "三點五公里": "3.5公里",
            "一百零五人": "105人",
            "第二十個": "第20個",
        }.items():
            self.assertEqual(normalize_numbers(source), expected, source)

    def test_idioms_vague_amounts_and_prose_stay(self):
        for text in (
            "百分之百", "千萬不要", "十分確定", "三心二意", "一個就好", "兩三百人", "三五十個", "幾十個", "數百人",
            "一百多元", "十幾個", "差一點兩個人", "差一點三分鐘", "貴一點五塊", "多一點五公分", "三點兩個人", "百分之十幾",
            "百分之五十幾", "下午一點點", "晚上一點都不冷", "八百年沒見", "一百個不願意", "七十二變", "八千里路", "五十步笑百步", "一百五元", "三點意見", "百年好合", "成千上萬",
        ):
            self.assertEqual(normalize_numbers(text), text)


if __name__ == "__main__":
    unittest.main()
