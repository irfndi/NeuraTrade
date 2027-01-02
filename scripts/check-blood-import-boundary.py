#!/usr/bin/env python3
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SERVICE = ROOT / "services" / "neuratrade-cli-ts"
BLOOD_DIR = SERVICE / "src" / "blood"
SOURCE_SUFFIXES = {".ts", ".tsx", ".js", ".jsx"}
IMPORT_RE = re.compile(
    r"(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[^'\";]*?\s+from\s+)?[\"']([^\"']+)[\"']",
    re.MULTILINE,
)
DYNAMIC_IMPORT_RE = re.compile(r"\bimport\s*\(\s*[\"']([^\"']+)[\"']")


def is_within(path: Path, directory: Path) -> bool:
    try:
        path.relative_to(directory)
        return True
    except ValueError:
        return False


def targets_blood(specifier: str, source_file: Path) -> bool:
    if specifier.startswith("."):
        target = Path(os.path.normpath(source_file.parent / specifier))
        return is_within(target, BLOOD_DIR)
    return (
        specifier == "blood"
        or specifier.startswith("blood/")
        or "src/blood" in specifier
    )


def runtime_files() -> list[Path]:
    files = [SERVICE / "index.ts", SERVICE / "alchemy.run.ts"]
    for path in sorted((SERVICE / "src").rglob("*")):
        if path.suffix not in SOURCE_SUFFIXES or not path.is_file():
            continue
        if is_within(path, BLOOD_DIR):
            continue
        if ".test." in path.name or ".spec." in path.name:
            continue
        files.append(path)
    return files


def main() -> int:
    violations: list[str] = []
    files = runtime_files()
    for source_file in files:
        text = source_file.read_text(encoding="utf-8")
        matches = list(IMPORT_RE.finditer(text)) + list(
            DYNAMIC_IMPORT_RE.finditer(text)
        )
        for match in matches:
            specifier = match.group(1)
            if not targets_blood(specifier, source_file):
                continue
            line = text.count("\n", 0, match.start(1)) + 1
            violations.append(
                f"{source_file.relative_to(ROOT)}:{line}: imports {specifier}"
            )
    if violations:
        print(
            "blood import boundary violated; production runtime modules must not import src/blood before cutover:",
            file=sys.stderr,
        )
        for violation in violations:
            print(f"  {violation}", file=sys.stderr)
        return 1
    print(f"blood import boundary: {len(files)} runtime files clean")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
