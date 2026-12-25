# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb==1.4.4"]
# ///
"""Measure exact single-edit recovery on Boyd's German Falko-MERLIN splits."""

import argparse
import collections
import hashlib
import json
import re
import subprocess
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CACHE = ROOT.parent / "target/recall"
URL = "https://github.com/adrianeboyd/boyd-wnut2018/releases/download/wnut2018/data.tar.gz"
SHA = "55210ac71a939d61bea61713bc256c84b4574be7ecce4e64ac3da105968a61bc"


def corpus(split):
    path = CACHE / "fm.tar.gz"
    if not path.exists():
        download = path.with_suffix(".part")
        subprocess.run(
            ["curl", "-fsSL", "--retry", "3", URL, "-o", download], check=True
        )
        download.replace(path)
    with path.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
    if checksum != SHA:
        raise ValueError(f"Bad checksum for {path}")
    additional = split in ("reserve", "followup")
    splits = ["train", "dev", "test"] if additional else [split]
    # Stream once so scoring the extra sample does not decompress the
    # whole archive three times.
    files = {}
    with tarfile.open(path, mode="r|gz") as archive:
        for member in archive:
            if member.name in {f"data/fm-{s}.m2" for s in splits}:
                files[member.name] = archive.extractfile(member).read().decode("utf8")
                if len(files) == len(splits):
                    break
    if not additional:
        return list(pairs(files[f"data/fm-{split}.m2"]))
    seen = {
        text
        for s in ("dev", "test")
        for row in pairs(files[f"data/fm-{s}.m2"])
        for text in row[:2]
    }
    # Freeze the original reserve. The next 2,500 disjoint pairs provide
    # a separate check after reviewing the main and reserve results.
    start, stop = (0, 1250) if split == "reserve" else (1250, 3750)
    return reserve(pairs(files["data/fm-train.m2"]), seen, stop)[start:]


def reserve(candidates, excluded, limit):
    """Sample by source hash. Never reuse either side of an earlier pair."""
    seen = set(excluded)
    sample = []
    for row in sorted(
        candidates, key=lambda row: hashlib.sha256(row[0].encode()).digest()
    ):
        if seen.intersection(row[:2]):
            continue
        seen.update(row[:2])
        sample.append(row)
        if len(sample) == limit:
            break
    return sample


def prose(words):
    s = " ".join(words)
    s = re.sub(r" +([,.;:!?%)\]])", r"\1", s)
    return re.sub(r"([(\[]) +", r"\1", s)


def apply(tokens, edits):
    result = tokens.copy()
    for start, end, kind, fix in reversed(edits):
        result[start:end] = fix
    return prose(result)


def pairs(data):
    for block in data.strip().split("\n\n"):
        line, *annotations = block.splitlines()
        if not line.startswith("S "):
            raise ValueError("Invalid M2 sentence")
        words = line[2:].split()
        edits = []
        for a in annotations:
            offsets, kind, fix, *rest = a.split("|||")
            if kind == "noop":
                continue
            i, j = map(int, offsets.split()[1:])
            if (
                not 0 <= i <= j <= len(words)
                or rest[-1] != "0"
                or (edits and i < edits[-1][1])
            ):
                raise ValueError(
                    "Expected sorted, non-overlapping edits from annotator zero"
                )
            edits.append((i, j, kind, fix.split()))
        yield (
            prose(words),
            apply(words, edits),
            [(e[2], apply(words, [e])) for e in edits],
        )


def run(rows, name, binary, engine="ziegel", reuse=False):
    cases = list(dict.fromkeys(t for row in rows for t in row[:2]))
    src = CACHE / (name + ".input")
    dest = CACHE / (name + ".out")
    dataset = {
        "cases": cases,
        "language": "de-DE",
        "rounds": 0,
        "document": "",
        "edits": [],
    }
    print(name, len(rows), len(cases), flush=True)
    if reuse:
        if json.loads(src.read_text()) != dataset:
            raise ValueError("Stale benchmark inputs")
    else:
        src.write_text(json.dumps(dataset))
        if engine == "electron":
            from challenge import CACHE as profiles
            from challenge import electron

            profiles.mkdir(parents=True, exist_ok=True)
            electron("de", src, dest)
        else:
            subprocess.run(
                [binary.resolve(), "ziegel", src, dest], check=True, cwd=ROOT
            )
    output = json.loads(dest.read_text())
    if output["engine"] != engine:
        raise ValueError(f"Expected {engine} results for {name}")
    return dict(zip(cases, output["results"], strict=True))


def repairs(text, issues):
    raw = text.encode("utf-16-le")
    for issue in issues:
        for rank, fix in enumerate(issue["suggestions"][:5], 1):
            changed = (
                raw[: 2 * issue["from"]]
                + fix.encode("utf-16-le")
                + raw[2 * issue["to"] :]
            )
            yield changed.decode("utf-16-le"), rank


def grammar(issues):
    return [
        d for d in issues if d["rule"].startswith("de.") and d["rule"] != "de.noun-case"
    ]


def score(rows, results, previous=None):
    """Count corpus edits once, regardless of how many diagnostics reproduce them.

    Single-edit references leave other errors in the same sentence untouched.
    Controls apply all annotated changes at once, including deletions.
    """
    totals = collections.Counter()
    for source, corrected, edits in rows:
        if previous is not None:
            old_first = {
                text for text, rank in repairs(source, previous[source]) if rank == 1
            }
        ranks = {}
        for changed, rank in repairs(source, results[source]):
            ranks[changed] = min(rank, ranks.get(changed, 6))
        for kind, ref in edits:
            if ref == source:
                continue
            keys = ["edits"]
            if kind.endswith(":FORM"):
                keys += ["inflection", kind]
            if kind == "M:PUNCT":
                keys.append("missing_punctuation")
            if kind not in {"R:SPELL", "R:ORTH"} and not kind.endswith(":PUNCT"):
                keys.append("grammar")
            for k in keys:
                totals[k] += 1
                totals[k + "_first"] += ranks.get(ref) == 1
                totals[k + "_top5"] += ref in ranks
                if previous is not None:
                    totals[k + "_gained"] += (
                        ranks.get(ref) == 1 and ref not in old_first
                    )
                    totals[k + "_lost"] += ranks.get(ref) != 1 and ref in old_first
        controls = results[corrected]
        totals["controls"] += 1
        totals["control_flags"] += len(controls)
        totals["control_flagged"] += bool(controls)
        if previous is not None:
            totals["control_newly_flagged"] += (
                bool(controls) and not previous[corrected]
            )
            totals["control_cleared"] += not controls and bool(previous[corrected])
        totals["control_grammar_flagged"] += bool(grammar(controls))
        totals["control_grammar"] += len(grammar(controls))
        if not edits:
            totals["unchanged"] += 1
            totals["unchanged_flagged"] += bool(controls)
            totals["unchanged_grammar"] += len(grammar(controls))
    return dict(sorted(totals.items()))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("label")
    parser.add_argument(
        "--binary", type=Path, default=CACHE.parent / "release/proofreader-benchmark"
    )
    parser.add_argument(
        "--split", choices=["dev", "test", "reserve", "followup"], default="dev"
    )
    parser.add_argument("--engine", choices=["ziegel", "electron"], default="ziegel")
    parser.add_argument(
        "--score-only",
        action="store_true",
        help="Re-score cached outputs for this label and split",
    )
    parser.add_argument(
        "--compare", help="Label of a cached Ziegel run on the same split"
    )
    args = parser.parse_args()
    if any(
        not re.fullmatch(r"[a-zA-Z0-9_-]+", label)
        for label in (args.label, args.compare)
        if label is not None
    ):
        parser.error(
            "Use only letters, numbers, underscores and hyphens in a run label"
        )
    CACHE.mkdir(parents=True, exist_ok=True)
    rows = corpus(args.split)
    name = args.label + "-" + args.split
    previous = None
    if args.compare:
        if args.compare == args.label:
            parser.error("Use a separate label for each revision")
        previous = run(rows, args.compare + "-" + args.split, args.binary, reuse=True)
    results = run(rows, name, args.binary, args.engine, args.score_only)
    report = score(rows, results, previous)
    if args.engine != "ziegel":
        report = {k: v for k, v in report.items() if "_grammar" not in k}
    output = json.dumps(report, indent=2)
    (CACHE / (name + ".json")).write_text(output + "\n")
    print(output)
