#!/usr/bin/env python3
"""Writes the licenses of everything that the app is made of into one file.

usage: notices.py <folder with more licenses> <output>
"""

import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
TARGET = "aarch64-apple-darwin"
NAMES = ("license", "licence", "copying", "notice", "copyright", "unlicense")


def cargo_metadata():
    command = ["cargo", "metadata", "--format-version", "1", "--locked"]
    command += ["--filter-platform", TARGET]
    return json.loads(subprocess.check_output(command, cwd=ROOT))


def shipped(metadata):
    """Everything the app needs to run, and not what only builds or tests it."""
    nodes = {n["id"]: n for n in metadata["resolve"]["nodes"]}
    packages = {p["id"]: p for p in metadata["packages"]}
    waiting = [i for i, p in packages.items() if p["name"] == "ave-app"]
    seen = set()
    while waiting:
        this = waiting.pop()
        if this in seen:
            continue
        seen.add(this)
        for dep in nodes[this]["deps"]:
            if any(kind["kind"] is None for kind in dep["dep_kinds"]):
                waiting.append(dep["pkg"])
    ours = set(metadata["workspace_members"])
    return sorted((packages[i] for i in seen - ours), key=lambda p: (p["name"], p["version"]))


def texts(package):
    folder = pathlib.Path(package["manifest_path"]).parent
    files = {f for f in folder.iterdir() if f.is_file() and f.name.lower().startswith(NAMES)}
    if package["license_file"]:
        files.add(folder / package["license_file"])
    return [f.read_text(errors="replace").strip() for f in sorted(files) if f.is_file()]


def main():
    more, output = map(pathlib.Path, sys.argv[1:])
    by_text, without = {}, []
    for package in shipped(cargo_metadata()):
        name = f"{package['name']} {package['version']}"
        found = texts(package)
        for text in found:
            by_text.setdefault(text, []).append(name)
        if not found:
            without.append(f"{name}: {package['license']}, {package['repository']}")
    parts = [(ROOT / "packaging/notices.txt").read_text().strip()]
    for file in sorted(more.glob("*.txt")):
        parts.append(f"{file.stem}\n\n{file.read_text(errors='replace').strip()}")
    for text, names in sorted(by_text.items(), key=lambda t: t[1]):
        parts.append(f"{', '.join(names)}\n\n{text}")
    if without:
        parts.append("These name their license without its text:\n\n" + "\n".join(without))
    line = "\n\n" + "=" * 78 + "\n\n"
    output.write_text(line.join(parts) + "\n")
    print(f"{sum(map(len, by_text.values()))} licenses, {len(without)} without a text")


main()
