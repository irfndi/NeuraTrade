#!/usr/bin/env python3
"""Enforce that production CLI runtime modules do not import the Blood bridge except through
explicitly cut-over adapters and the CLI startup readiness check.

Detected forms: static `import`/`export ... from` (including type-only imports
and comments interspersed between tokens), bare side-effect imports, dynamic
`import(...)`, and CommonJS `require(...)`/`require.resolve(...)`, all with
literal string specifiers.

Residual limits: this is a source-level literal-specifier guard, not a module
resolver. Indirect resolution is out of scope and not detected, including
`createRequire`, computed specifiers (`require(name)`), `eval`, Bun plugins,
tsconfig path aliases, package.json imports maps, and barrels outside the
runtime tree that re-export `src/blood`. Runtime behavior is separately
bounded by the compile-time plugin boundary, the `bun:ffi` library loading
path, and the production Docker image that ships the pinned Blood library with the
compiled CLI.
"""

import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SERVICE = ROOT / "services" / "neuratrade-cli-ts"
BLOOD_DIR = SERVICE / "src" / "blood"
SOURCE_SUFFIXES = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
ALLOWED_RUNTIME_IMPORTS = {
    SERVICE / "index.ts": {"./src/blood/bridge.ts"},
    SERVICE / "src" / "scalping" / "deflated-sharpe.ts": {"../blood/research-math.js"},
    SERVICE / "src" / "scalping" / "performance-metrics.ts": {"../blood/research-math.js"},
    SERVICE / "src" / "risk" / "guards.ts": {"../blood/risk-guard.js"},
    SERVICE / "src" / "scalping" / "market-filter.ts": {"../blood/scalping.js"},
    SERVICE / "src" / "scalping" / "exit-engine.ts": {"../blood/scalping.js"},
}
STATIC_FROM_RE = re.compile(
    r"\b(?:import|export)\b(?:\s+type\b)?[^;\"']*?\bfrom\s*[\"']([^\"']+)[\"']"
)
BARE_IMPORT_RE = re.compile(r"\bimport\s*[\"']([^\"']+)[\"']")
DYNAMIC_IMPORT_RE = re.compile(r"\bimport\s*\(\s*[\"']([^\"']+)[\"']")
REQUIRE_RE = re.compile(
    r"\brequire\s*(?:\.\s*resolve\s*)?\(\s*[\"']([^\"']+)[\"']"
)


def strip_comments(text: str) -> str:
    """Replace comments with whitespace while preserving strings and newlines."""
    out: list[str] = []
    index = 0
    length = len(text)
    quote: str | None = None
    while index < length:
        char = text[index]
        next_char = text[index + 1] if index + 1 < length else ""
        if quote is not None:
            out.append(char)
            if char == "\\" and index + 1 < length:
                out.append(next_char)
                index += 2
                continue
            if char == quote:
                quote = None
            index += 1
            continue
        if char in "'\"`":
            quote = char
            out.append(char)
            index += 1
            continue
        if char == "/" and next_char == "/":
            while index < length and text[index] != "\n":
                index += 1
            out.append(" ")
            continue
        if char == "/" and next_char == "*":
            index += 2
            while index + 1 < length and not (
                text[index] == "*" and text[index + 1] == "/"
            ):
                if text[index] == "\n":
                    out.append("\n")
                index += 1
            index += 2
            out.append(" ")
            continue
        out.append(char)
        index += 1
    return "".join(out)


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
    patterns = (
        STATIC_FROM_RE,
        BARE_IMPORT_RE,
        DYNAMIC_IMPORT_RE,
        REQUIRE_RE,
    )
    for source_file in files:
        text = strip_comments(source_file.read_text(encoding="utf-8"))
        seen: set[tuple[int, str]] = set()
        for pattern in patterns:
            for match in pattern.finditer(text):
                specifier = match.group(1)
                if not targets_blood(specifier, source_file):
                    continue
                if specifier in ALLOWED_RUNTIME_IMPORTS.get(source_file, set()):
                    continue
                line = text.count("\n", 0, match.start(1)) + 1
                key = (line, specifier)
                if key in seen:
                    continue
                seen.add(key)
                violations.append(
                    f"{source_file.relative_to(ROOT)}:{line}: imports {specifier}"
                )
    if violations:
        print(
            "blood import boundary violated; only explicitly cut-over adapters and the CLI startup check may import src/blood:",
            file=sys.stderr,
        )
        for violation in violations:
            print(f"  {violation}", file=sys.stderr)
        return 1
    print(
        f"blood import boundary: {len(files)} runtime files clean "
        "(direct literal import/export/require specifiers only; indirect resolution is not detected)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
