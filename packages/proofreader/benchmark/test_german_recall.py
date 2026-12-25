"""Scorer tests with synthetic M2 examples. No network or dictionaries required."""

import unittest

from german_recall import pairs, reserve, score


class RecallTests(unittest.TestCase):
    def test_multiple_independent_edits_and_unicode(self):
        rows = list(
            pairs("""S 🙂 Ich bin hier weil du geht .
A 4 4|||M:PUNCT|||,|||REQUIRED|||-NONE-|||0
A 6 7|||R:VERB:FORM|||gehst|||REQUIRED|||-NONE-|||0""")
        )
        s, t, edits = rows[0]
        self.assertEqual(t, "🙂 Ich bin hier, weil du gehst.")
        self.assertEqual(
            edits,
            [
                ("M:PUNCT", "🙂 Ich bin hier, weil du geht."),
                ("R:VERB:FORM", "🙂 Ich bin hier weil du gehst."),
            ],
        )
        result = score(
            rows,
            {
                s: [
                    {
                        "from": 11,
                        "to": 15,
                        "rule": "de.clause-comma",
                        "suggestions": ["hier,"],
                    },
                    {
                        "from": 24,
                        "to": 28,
                        "rule": "de.subject-verb",
                        "suggestions": ["gehen", "gehst"],
                    },
                ],
                t: [],
            },
            previous={
                s: [
                    {
                        "from": 24,
                        "to": 28,
                        "rule": "de.subject-verb",
                        "suggestions": ["gehst"],
                    }
                ],
                t: [{"rule": "de.article"}],
            },
        )
        self.assertEqual(result["edits_gained"], 1)
        self.assertEqual(result["edits_lost"], 1)
        self.assertEqual(result["control_cleared"], 1)
        self.assertEqual(result["edits_first"], 1)
        self.assertEqual(result["edits_top5"], 2)
        self.assertEqual(result["inflection_first"], 0)
        self.assertEqual(result["grammar_top5"], 1)
        self.assertEqual(result["missing_punctuation_first"], 1)
        self.assertEqual(result["control_flags"], 0)

    def test_noop_and_deletion(self):
        rows = list(
            pairs("""S Ein Test .
A -1 -1|||noop|||-NONE-|||REQUIRED|||-NONE-|||0

S Ein ein Test .
A 1 2|||U:DET||||||REQUIRED|||-NONE-|||0""")
        )
        s, t, _ = rows[-1]
        result = score(
            rows,
            {
                t: [{"rule": "de.article", "from": 0, "to": 3, "suggestions": []}],
                s: [{"rule": "repeat", "from": 0, "to": 7, "suggestions": ["Ein"]}],
            },
        )
        self.assertEqual(result["edits_first"], 1)
        self.assertEqual(result["unchanged"], 1)
        self.assertEqual(result["unchanged_grammar"], 1)
        self.assertEqual(result["control_flags"], 2)

    def test_reserve_excludes_repeated_sources_and_controls(self):
        rows = [
            ("a", "b", []),
            ("c", "a", []),
            ("d", "e", []),
            ("e", "f", []),
            ("g", "g", []),
        ]
        sample = reserve(rows, {"a"}, 10)
        self.assertEqual(len(sample), 2)
        self.assertIn(rows[-1], sample)
        self.assertEqual(sample, reserve(reversed(rows), {"a"}, 10))
        self.assertEqual(sample[:1], reserve(rows, {"a"}, 1))

    def test_reject_overlap(self):
        with self.assertRaises(ValueError):
            list(
                pairs("""S Ein Test .
A 0 2|||R:OTHER|||Test|||REQUIRED|||-NONE-|||0
A 1 2|||U:NOUN||||||REQUIRED|||-NONE-|||0""")
            )
