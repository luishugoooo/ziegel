"""Build and smoke-test paired proofreader data and source release archives."""

import argparse
import gzip
import hashlib
import json
import platform
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
TARGET = ROOT / "target"
SMOKE = {
    "en-US": ("The colour changed.", "color"),
    "en-GB": ("The color changed.", "colour"),
    "de-DE": ("Ich ist hier.", "bin"),
    "fr-FR": ("Je suis aller au cinéma.", "allé"),
}
NOTICES = ("README.md", "GPL-2", "GPL-3", "LGPL-2.1", "MPL-2.0")


def run(*args, cwd=ROOT, **kwargs):
    return subprocess.run(args, cwd=cwd, check=True, **kwargs)


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def archive(folder, dest):
    """Stable order, timestamps, modes and ownership for the same inputs."""
    with (
        dest.open("wb") as file,
        gzip.GzipFile(
            fileobj=file, mode="wb", filename="", mtime=0, compresslevel=6
        ) as compressed,
        tarfile.open(fileobj=compressed, mode="w|") as tar,
    ):
        for path in sorted(folder.rglob("*")):
            if path.is_file():
                info = tarfile.TarInfo(path.relative_to(folder.parent).as_posix())
                info.size = path.stat().st_size
                with path.open("rb") as stream:
                    tar.addfile(info, stream)


def unpack(path, dest):
    with tarfile.open(path) as tar:
        tar.extractall(dest, filter="data")


def copy_notices(dest):
    dest.mkdir()
    for name in NOTICES:
        shutil.copyfile(ROOT / "notices" / name, dest / name)


def package(work):
    source = work / "sources"
    source.mkdir()
    copy_notices(source / "notices")
    shutil.copyfile(ROOT / "setup.ts", source / "setup.ts")
    run("bun", "setup.ts", "--offline", "--export-inputs", source / "inputs")
    version = run("bun", "--version", capture_output=True, text=True).stdout.strip()
    (source / "README.md").write_text(f"""# Ziegel proofreader language sources

To rebuild the language data offline, run `bun setup.ts --offline` in this directory.
Use Bun {version}, unzip and GNU tar. The script verifies each archive against a
pinned SHA-256 digest and replaces the local `data/` directory.
See [language credits](notices/README.md) for the provenance and license texts.
The original spell dictionaries, affix rules and licenses are in the dictionary
tarballs under `inputs/`. The remaining inputs are the upstream archives.
""")
    # Use only the contents of the actual source archive to generate runtime
    # files. A separate working directory keeps the developer's data intact.
    artifacts = work / "artifacts"
    artifacts.mkdir()
    sources = artifacts / "proofreader-sources.tar.gz"
    archive(source, sources)
    unpack(sources, work / "build")
    build = work / "build" / "sources"
    run("bun", "setup.ts", "--offline", cwd=build)
    data = work / "data"
    data.mkdir()
    copy_notices(data / "notices")
    for lang in ("en", "en-gb", "de", "fr"):
        (data / lang).mkdir()
        files = ["index.dic", "index.aff", "license"]
        if lang != "en-gb":
            files.append("lexicon.zlex.gz")
        for file in files:
            shutil.copyfile(build / "data" / lang / file, data / lang / file)
    (data / "SOURCES.txt").write_text(
        f"The matching {sources.name} is available alongside this release at:\n"
        "https://github.com/luishugoooo/ziegel/releases\n"
        f"SHA-256 {sha(sources)}\nSee notices/README.md for language data credits.\n"
    )
    runtime = artifacts / "proofreader-data.tar.gz"
    archive(data, runtime)
    unpack(runtime, work / "smoke")
    run(
        "cargo",
        "build",
        "--offline",
        "--locked",
        "--release",
        "--example",
        "proofread",
        "--target-dir",
        TARGET,
    )
    binary = (
        TARGET
        / "release"
        / "examples"
        / ("proofread.exe" if platform.system() == "Windows" else "proofread")
    )
    for tag, (text, expected) in SMOKE.items():
        result = run(
            binary,
            tag,
            work / "smoke" / "data",
            input=text,
            text=True,
            capture_output=True,
            cwd=work / "smoke",
        )
        if not any(
            d["suggestions"][:1] == [expected] for d in json.loads(result.stdout)
        ):
            raise ValueError(f"{tag} failed release smoke test: {result.stdout}")
    (artifacts / "SHA256SUMS").write_text(
        "".join(f"{sha(p)}  {p.name}\n" for p in (runtime, sources))
    )
    return artifacts


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out", type=Path, help="New directory for the two archives and SHA256SUMS"
    )
    args = parser.parse_args()
    TARGET.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=TARGET) as tmp:
        artifacts = package(Path(tmp))
        dest = args.out or TARGET / "packages" / sha(artifacts / "SHA256SUMS")[:16]
        if dest.exists():
            if any(
                not (dest / p.name).is_file() or sha(dest / p.name) != sha(p)
                for p in artifacts.iterdir()
            ):
                parser.error(f"Refusing to overwrite {dest}")
        else:
            shutil.copytree(artifacts, dest)
        print(dest)
