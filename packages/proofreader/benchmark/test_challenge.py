"""Small scorer and split tests. No network or dictionaries required."""

import unittest
from unittest.mock import patch

from challenge import academic_split, academic_typos, edits, score


class ChallengeTests(unittest.TestCase):
    def test_repeated_abstracts_are_disjoint_across_splits(self):
        docs = [{"text": t} for t in ["a", "a", "b", "c", "a", "c", "b", "b"]]
        self.assertEqual(list(academic_split(docs, True)), ["a", "b"])
        self.assertEqual(list(academic_split(docs, False)), ["c"])

    def test_academic_windows_are_disjoint_and_repairable(self):
        passage = " ".join(
            ["🙂 Many multilingual publications require careful review today."] * 6
        )
        rows = list(academic_typos(passage))
        self.assertEqual(rows, list(academic_typos(passage)))
        self.assertEqual(len(rows), 2)
        for group, source, target, at, bad, good in rows:
            self.assertEqual(source[at : at + len(bad)], bad)
            self.assertEqual(source[:at] + good + source[at + len(bad) :], target)
            self.assertNotEqual(bad, good)
            self.assertEqual(group, "long" if len(good) >= 10 else "short")
        self.assertFalse(list(academic_typos("Tiny fragment.")))

    def test_utf16_and_exact_repair(self):
        a, b = "🙂 l'ecole", "🙂 l'école"
        rows = [("wiki", a, b, 4, "ecole", "école")]
        results = {
            a: [
                {"from": 0, "to": 5, "suggestions": ["never counts"]},
                {"from": 3, "to": 10, "suggestions": ["école", "l'école"]},
            ],
            b: [{"from": 3, "to": 5, "suggestions": []}],
        }
        self.assertEqual(
            score(rows, results)["wiki"],
            {
                "n": 1,
                "detected": 1,
                "selective": 1,
                "first": 0,
                "top5": 1,
                "control": 0,
            },
        )

    def test_off_target_and_control(self):
        a, b = "Else teh", "Else the"
        rows = [("github", a, b, 5, "teh", "the")]
        results = {
            a: [{"from": 0, "to": 4, "suggestions": ["the"]}],
            b: [{"from": 5, "to": 8, "suggestions": []}],
        }
        self.assertEqual(
            score(rows, results)["github"],
            {
                "n": 1,
                "detected": 0,
                "selective": 0,
                "first": 0,
                "top5": 0,
                "control": 1,
            },
        )

    def test_both_spellings_flagged(self):
        a, b = "An exmple", "An example"
        rows = [("wiki", a, b, 3, "exmple", "example")]
        results = {
            s: [{"from": 3, "to": len(s), "suggestions": ["example"]}] for s in (a, b)
        }
        scored = score(rows, results)["wiki"]
        self.assertEqual(scored["detected"], 1)
        self.assertEqual(scored["selective"], 0)
        self.assertEqual(scored["control"], 1)

    def test_pair_is_unique_across_documents_and_directions(self):
        a, b = "One of teh first six words.", "One of the first six words."
        with patch(
            "challenge.revisions",
            return_value=[
                (a, b),
                (b, a),
                ("Here is " + a, "Here is " + b),
                (a, b + "!"),
                (a, "Two of the first six words."),
            ],
        ):
            pairs = edits("en", True, "wiki") + edits("en", False, "wiki")
        self.assertEqual(len(pairs), 1)
        self.assertEqual(set(pairs[0][-2:]), {"teh", "the"})

    def test_alerts_and_affected_sentences_are_distinct(self):
        rows = [("pud", a, a, 0, "", "") for a in ["Résumé écrit.", "Autre."]]
        self.assertEqual(
            score(rows, {"Résumé écrit.": [{}, {}], "Autre.": []})["pud"],
            {"n": 2, "words": 3, "flagged": 1, "alerts": 2},
        )
