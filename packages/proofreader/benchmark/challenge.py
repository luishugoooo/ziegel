# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb==1.4.4"]
# ///
"""Paired, multilingual evaluation. Only the original sentence reaches the checker."""

import argparse
import csv
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parent
CACHE = ROOT.parent / "target/challenge"
LANG = {"en": "en-US", "de": "de-DE", "fr": "fr-FR"}
HASHES = {
    "git.parquet": "4ff2fccd363f519a11447e079513b4c51b6275a6a17b6b483f81e078c6f0a9fe",
    "en.conllu": "8c23ea47522ca67cca7d1783e536aaa11e01a4b28465b9c40b7d222bf64863d2",
    "de.conllu": "0a53a894ef8fb28b9f34598d546a5a495ff3db54f01d7198444c22bd3fbaf958",
    "fr.conllu": "d305b524a3f14c5f7e397ab0e2e3dca351acf5bb2f4233d721040cf4b28fc03c",
    "pairs.parquet": "eddfa760c48d4c248709a6e7e842eb87d1fee426956c50baf4c56912be10029b",
    "fr.csv": "067226b5f75a0d3bf9e7c454ae75fe67523253723c1d3854bdd57dd2af57b5bc",
}
WORD = re.compile(r"[^\W\d_]+")


def digest(s):
    return hashlib.sha256(s.encode()).digest()


def data(name, url):
    path = CACHE / name
    if not path.exists():
        tmp = path.with_suffix(path.suffix + ".partial")
        args = (
            ["--range", "0-8388607", "--max-filesize", "8500000"]
            if name == "fr.csv"
            else []
        )
        subprocess.run(
            ["curl", "-fsSL", "--retry", "3", *args, url, "-o", tmp], check=True
        )
        tmp.replace(path)
    if hashlib.sha256(path.read_bytes()).hexdigest() != HASHES[name]:
        raise ValueError(f"Bad checksum for {path}")
    return path


def dev(s):
    return digest(s)[0] < 100


def revisions(lang):
    if lang == "fr":
        path = data(
            "fr.csv",
            "https://huggingface.co/datasets/FrancophonIA/French_GEC/resolve/50bcd9b97d14e99bfabde4f6cb0bee2672bfcaa1/dataset_chunk_0.csv",
        )
        rows = list(
            csv.DictReader(io.StringIO(path.read_bytes().decode("utf8", "ignore")))
        )
        return [(r["X"], r["y"]) for r in rows[:-1]]
    path = data(
        "pairs.parquet",
        "https://huggingface.co/datasets/lang-uk/WikiEdits-MultiGEC/resolve/e97c87e8caa49c12999cdf498252406a2115eae2/wikiedits_multi_gec.parquet",
    )
    return duckdb.execute(
        "SELECT text, correction FROM read_parquet(?) WHERE language=?",
        [str(path), {"en": "english", "de": "german"}[lang]],
    ).fetchall()


def norm(s):
    return " ".join(unicodedata.normalize("NFC", s.replace("’", "'")).split())


def close(a, b):
    if abs(len(a) - len(b)) > 2:
        return False
    row = list(range(len(b) + 1))
    for c in a:
        nxt = [row[0] + 1]
        for j, d in enumerate(b):
            nxt.append(min(row[j + 1] + 1, nxt[-1] + 1, row[j] + (c != d)))
        row = nxt
    return row[-1] <= 2


def github(lang):
    path = data(
        "git.parquet",
        "https://huggingface.co/datasets/chirunder/github_typo_corrections/resolve/57d581ff2bb13cec9c7d56d71f27d40319446c59/data/train-00000-of-00001-aeb59e07ad0a4436.parquet",
    )
    # The mirror omits language labels. Require two distinct function words,
    # and exclude comments containing inline code or markup.
    anchors = {
        "en": "the this that is are which with from have for you can your and into",
        "fr": "les des le une dans du et pour est qui cette vous sur avec aux par pas que",
        "de": "und der die das den dem des ein eine einer ist auch nicht für mit bei wird oder sich von zu auf",
    }
    words = set(anchors[lang].split())
    query = "SELECT text, correction FROM read_parquet(?) WHERE length(text) BETWEEN 20 AND 400 AND regexp_matches(lower(text), ?)"
    for a, b in duckdb.execute(
        query, [str(path), r"\b(" + "|".join(words) + r")\b"]
    ).fetchall():
        if not b:
            continue
        tokens = set(WORD.findall(a.lower()))
        hits = len(words & tokens)
        if hits < 2 or any(
            len(tokens.intersection(values.split())) >= hits
            for other, values in anchors.items()
            if other != lang
        ):
            continue
        a, b = (line.strip().lstrip("/*#- ").strip() for line in (a, b))
        if re.search(r"[\\_*=;@#$%^~`]", a) or not a[:1].isalpha():
            continue
        yield a, b


def edits(lang, is_dev, source):
    pairs = {}
    for a, b in sorted(
        revisions(lang) if source == "wiki" else github(lang),
        key=lambda p: digest(str(p)),
    ):
        if not a or not b or len(a) > 400 or re.search(r"[{}|\[\]<>]|https?://", a):
            continue
        a, b = norm(a), norm(b)
        x, y = list(WORD.finditer(a)), WORD.findall(b)
        if not 6 <= len(x) <= 50 or len(x) != len(y):
            continue
        changes = [(m, w) for m, w in zip(x, y) if m[0] != w]
        if len(changes) != 1:
            continue
        m, w = changes[0]
        old = m[0]
        if (
            a[: m.start()] + w + a[m.end() :] != b
            or old.lower() == w.lower()
            or old[0].isupper() != w[0].isupper()
        ):
            continue
        if not close(old, w):
            continue
        key = " ".join(sorted((old.lower(), w.lower())))
        if dev(key) == is_dev:
            pairs.setdefault(key, (source, a, b, m.start(), old, w))
    if source == "reserve":
        # No shared correction pair with either of the main edit suites.
        wiki = edits(lang, is_dev, "wiki")
        seen = {" ".join(sorted((a.lower(), b.lower()))) for *_, a, b in wiki}
        return [v for k, v in list(pairs.items())[300:] if k not in seen][:600]
    return list(pairs.values())[:300]


def pud(lang, is_dev):
    label = {"en": "English", "de": "German", "fr": "French"}[lang]
    path = data(
        lang + ".conllu",
        f"https://raw.githubusercontent.com/UniversalDependencies/UD_{label}-PUD/r2.16/{lang}_pud-ud-test.conllu",
    )
    for block in path.read_text().strip().split("\n\n"):
        if doc := re.search(r"^# newdoc id = (.+)", block, re.MULTILINE):
            active = dev(doc[1]) == is_dev
        if not active:
            continue
        text = re.search(r"^# text = (.+)", block, re.MULTILINE)[1]
        yield ("pud", text, text, 0, "", "")
        # Exclude names using the human annotations only when generating artificial typos.
        words = {
            f[1]
            for line in block.splitlines()
            if not line.startswith("#")
            and (f := line.split("\t"))[3]
            in {"NOUN", "VERB", "ADJ", "ADV", "AUX", "DET", "PRON"}
        }
        for m in sorted(
            WORD.finditer(text), key=lambda m: digest(text + str(m.start()))
        ):
            w = m[0]
            if w not in words or len(w) < 5 or not (w.islower() or w.istitle()):
                continue
            h = digest(text + w)
            i = 1 + h[0] % (len(w) - 3)
            bad = w[:i] + (w[i + 1] + w[i] if h[1] % 2 else w[i + 1]) + w[i + 2 :]
            if bad == w:
                continue
            yield (
                "title" if w.istitle() else "lower",
                text[: m.start()] + bad + text[m.end() :],
                text,
                m.start(),
                bad,
                w,
            )
            break


def academic_typos(text):
    """One edit per 24-word window. Keep rare words and real-word collisions."""
    tokens = list(re.finditer(r"\S+", text))
    for offset in range(0, len(tokens), 24):
        window = tokens[offset : offset + 24]
        if len(window) < 8:
            continue
        context = text[window[0].start() : window[-1].end()]
        choices = []
        for token in window[2:-2]:
            match = WORD.fullmatch(token[0])
            if (
                not match
                or len(token[0]) < 6
                or not (token[0].islower() or token[0].istitle())
            ):
                continue
            choices.append(token)
        if not choices:
            continue
        token = min(choices, key=lambda m: digest(context + str(m.start())))
        word = token[0]
        i = token.start() - window[0].start()
        h = digest(word + context)
        j = 1 + h[0] % (len(word) - 3)
        # One of four deterministic single edits, including repeated
        # letters and keyboard substitutions absent from the PUD suite.
        keyboard = "qwertyuiopasdfghjklzxcvbnm"
        neighbour = keyboard[(keyboard.find(word[j]) + 1) % len(keyboard)]
        alternatives = (
            word[:j] + word[j + 1 :],
            word[:j] + word[j] * 2 + word[j + 1 :],
            word[:j] + word[j + 1] + word[j] + word[j + 2 :],
            word[:j] + neighbour + word[j + 1 :],
        )
        bad = alternatives[h[1] % 4]
        if bad != word:
            yield (
                "long" if len(word) >= 10 else "short",
                context[:i] + bad + context[i + len(word) :],
                context,
                i,
                bad,
                word,
            )


def academic_split(docs, is_dev):
    # Existing caches can repeat an abstract. Give development priority
    # so material already seen during tuning cannot earn test credit.
    seen = set() if is_dev else {doc["text"] for doc in docs[::2]}
    for doc in docs[int(not is_dev) :: 2]:
        text = doc["text"]
        if text not in seen:
            seen.add(text)
            yield text


def academic(lang, is_dev):
    # Use the sources and ordering of eval-independent.ts.
    sources = {
        "en": ["arxiv-en", "wiki-v2-en"],
        "de": ["wiki-v2-de", "hal-v2-de"],
        "fr": ["hal-v2-fr", "wiki-v2-fr"],
    }
    docs = []
    for source in sources[lang]:
        path = CACHE.parent / "eval-corpora" / (source + ".json")
        if not path.exists():
            raise ValueError(
                "Run bun eval-independent.ts --test to cache the academic corpora"
            )
        docs.extend(json.loads(path.read_text()))
    if not docs:
        raise ValueError("Empty academic corpus")
    for text in academic_split(docs, is_dev):
        yield ("academic", text, text, 0, "", "")
        yield from academic_typos(text)


def units(s):
    return len(s.encode("utf-16-le")) // 2


def score(rows, results):
    summary = {}
    for group in dict.fromkeys(r[0] for r in rows):
        group_rows = [r for r in rows if r[0] == group]
        counts = {"n": len(group_rows)}
        if group in ("pud", "academic"):
            counts.update(
                words=sum(len(WORD.findall(r[1])) for r in group_rows),
                flagged=sum(bool(results[r[1]]) for r in group_rows),
                alerts=sum(len(results[r[1]]) for r in group_rows),
            )
        else:
            detection = first = top5 = control = selective = 0
            for _, a, b, i, old, w in group_rows:
                start = units(a[:i])
                hits = [
                    d
                    for d in results[a]
                    if d["from"] < start + units(old) and d["to"] > start
                ]
                detection += bool(hits)
                flagged_reference = any(
                    d["from"] < start + units(w) and d["to"] > start for d in results[b]
                )
                control += flagged_reference
                selective += bool(hits) and not flagged_reference
                raw = a.encode("utf-16-le")
                ranks = [
                    rank
                    for d in hits
                    for rank, suggestion in enumerate(d["suggestions"][:5], 1)
                    if raw[: 2 * d["from"]]
                    + suggestion.encode("utf-16-le")
                    + raw[2 * d["to"] :]
                    == b.encode("utf-16-le")
                ]
                first += 1 in ranks
                top5 += bool(ranks)
            counts.update(
                detected=detection,
                selective=selective,
                first=first,
                top5=top5,
                control=control,
            )
        summary[group] = counts
    return summary


def electron(lang, inp, out):
    # Use the same pinned runtime, renderer and isolated profile as run.ts.
    target = CACHE.parent / "comparison"
    target.mkdir(exist_ok=True)
    renderer = target / "renderer.js"
    subprocess.run(
        [
            "bun",
            "build",
            "renderer.ts",
            "--format=iife",
            "--target=browser",
            "--outfile",
            renderer,
        ],
        cwd=ROOT,
        check=True,
    )
    binary = subprocess.check_output(
        ["bun", "-e", "console.log(require('electron'))"],
        cwd=ROOT / "../../../apps/desktop",
        text=True,
    ).strip()
    env = os.environ.copy()
    env.pop("ELECTRON_RUN_AS_NODE", None)
    display = (
        ["xvfb-run", "-a"]
        if not env.get("DISPLAY") and shutil.which("xvfb-run")
        else []
    )
    # Native suggestion requests for unfamiliar words can take minutes on
    # large corpora. Give each renderer a private profile and restore input
    # order after checking disjoint batches.
    dataset = json.loads(inp.read_text())
    cases = dataset["cases"]

    def batch(index):
        profile = CACHE / f"profile-{lang}-{index}"
        dictionaries = target / f"profile-{LANG[lang]}" / "Dictionaries"
        if dictionaries.exists():
            shutil.copytree(dictionaries, profile / "Dictionaries", dirs_exist_ok=True)
        chunk = inp.with_suffix(f".{index}.input")
        result = out.with_suffix(f".{index}.out")
        chunk.write_text(
            json.dumps({**dataset, "cases": cases[index * 300 : (index + 1) * 300]})
        )
        subprocess.run(
            [
                *display,
                binary,
                f"--user-data-dir={profile}",
                ROOT / "electron.cjs",
                chunk,
                result,
                renderer,
            ],
            cwd=ROOT,
            env=env,
            check=True,
        )
        return json.loads(result.read_text())

    with ThreadPoolExecutor(max_workers=3) as pool:
        parts = list(pool.map(batch, range((len(cases) + 299) // 300)))
    if not parts or any(
        part["version"] != parts[0]["version"]
        or part["dictionaries"] != parts[0]["dictionaries"]
        for part in parts
    ):
        raise ValueError(
            "Expected the same Electron version and dictionaries for every batch"
        )
    out.write_text(
        json.dumps(
            {**parts[0], "results": [row for part in parts for row in part["results"]]}
        )
    )


def run(lang, args):
    is_dev = args.split == "dev"
    rows = (
        list(academic(lang, is_dev))
        if args.suite == "academic"
        else edits(lang, is_dev, args.suite)
    )
    if args.suite == "wiki":
        rows = list(pud(lang, is_dev)) + rows
    cases = list(dict.fromkeys(t for row in rows for t in row[1:3]))
    run_name = {"github": "git", "reserve": "extra", "wiki": "", "academic": "papers-"}[
        args.suite
    ] + args.name
    prefix = CACHE / f"{run_name}-{args.split}-{lang}"
    print(prefix, len(cases), len([r for r in rows if r[0] == args.suite]), flush=True)
    inp = prefix.with_suffix(".input")
    inp.write_text(
        json.dumps(
            {
                "language": LANG[lang],
                "cases": cases,
                "document": "",
                "rounds": 0,
                "edits": [],
            }
        )
    )
    prefix.with_suffix(".rows").write_text(json.dumps(rows, ensure_ascii=False))
    out = prefix.with_suffix(".out")
    if args.engine == "electron":
        electron(lang, inp, out)
    else:
        subprocess.run([args.binary, args.engine, inp, out], cwd=ROOT, check=True)
    report = json.loads(out.read_text())
    stats = score(rows, dict(zip(cases, report["results"], strict=True)))
    print(lang, args.engine, stats, flush=True)
    prefix.with_suffix(".json").write_text(json.dumps(stats, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("name")
    parser.add_argument("--language", choices=list(LANG))
    parser.add_argument(
        "--suite",
        choices=["wiki", "github", "reserve", "academic", "all"],
        default="all",
    )
    parser.add_argument("split", choices=["dev", "test"])
    parser.add_argument(
        "--binary", type=Path, default=CACHE.parent / "release/proofreader-benchmark"
    )
    parser.add_argument(
        "--engine", choices=["ziegel", "harper", "electron"], default="ziegel"
    )
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", args.name):
        parser.error(
            "Use a simple alphanumeric run name with optional hyphens or underscores"
        )
    args.binary = args.binary.resolve()
    CACHE.mkdir(parents=True, exist_ok=True)
    if args.engine == "harper" and args.language not in (None, "en"):
        parser.error("Harper supports English only")
    if args.suite == "reserve":
        if args.split != "test" or args.language not in (None, "en"):
            parser.error("The additional GitHub holdout is English test only")
        args.language = "en"
    languages = ["en"] if args.engine == "harper" else list(LANG)
    suites = ["wiki", "github"] if args.suite == "all" else [args.suite]
    for suite in suites:
        for lang in [args.language] if args.language else languages:
            run(lang, argparse.Namespace(**{**vars(args), "suite": suite}))
