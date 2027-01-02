#!/usr/bin/env python3
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASELINE = "380ea172afdf96dfe177e55949f2961fbeb9fa0c"
BASELINE_FILES = 145
BASELINE_LOC = 79_928
STATUSES = ("remaining", "shadow-only", "retired", "blocked")
CLI = "services/neuratrade-cli-ts/"


def git(*args):
    return subprocess.check_output(("git", *args), cwd=ROOT)


def runtime_path(path):
    return (
        path == CLI + "index.ts"
        or (
            path.startswith(CLI + "src/")
            and path.endswith(".ts")
            and not path.endswith(".test.ts")
        )
        or re.fullmatch(r"crates/[^/]+/src/.+\.rs", path) is not None
    )


def runtime_paths(ref):
    return {
        path
        for path in git("ls-tree", "-rz", "--name-only", ref).decode().split("\0")
        if runtime_path(path)
    }


def source_lines(ref, path):
    return git("show", f"{ref}:{path}").splitlines()


def nonblank(lines):
    return sum(bool(line.strip()) for line in lines)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate(manifest):
    majority = BASELINE_LOC // 2 + 1
    require(manifest["baseline_commit"] == BASELINE, "unexpected baseline commit")
    for key, expected in (
        ("baseline_files", BASELINE_FILES),
        ("baseline_loc", BASELINE_LOC),
        ("majority_loc", majority),
    ):
        require(type(manifest[key]) is int and manifest[key] == expected, f"invalid {key}")

    files = manifest["files"]
    require(isinstance(files, list) and len(files) == BASELINE_FILES, "invalid file list")
    paths = [entry["path"] for entry in files]
    require(set(paths) == runtime_paths(BASELINE), "paths do not match the frozen runtime")

    for entry in files:
        path = entry["path"]
        lines = source_lines(BASELINE, path)
        loc = nonblank(lines)
        require(type(entry["loc"]) is int and entry["loc"] == loc, f"{path}: invalid LOC")
        if "slices" not in entry:
            require(loc <= 1500, f"{path}: large file needs slices")
            require(entry["status"] in STATUSES, f"{path}: invalid status")
            continue

        slices = entry["slices"]
        require("status" not in entry, f"{path}: set status on slices, not the parent")
        require(isinstance(slices, list) and len(slices) >= 2, f"{path}: invalid slices")
        next_line, total, names = 1, 0, set()
        for unit in slices:
            name = unit["name"]
            label = f"{path}:{name}"
            require(isinstance(name, str) and name.strip() and name not in names,
                    f"{label}: missing or duplicate slice name")
            names.add(name)
            start, end = unit["start_line"], unit["end_line"]
            require(type(start) is int and type(end) is int and next_line == start <= end <= len(lines),
                    f"{label}: invalid slice range")
            unit_loc = nonblank(lines[start - 1:end])
            require(type(unit["loc"]) is int and unit["loc"] == unit_loc > 0,
                    f"{label}: invalid slice LOC")
            require(unit["status"] in STATUSES, f"{label}: invalid status")
            next_line, total = end + 1, total + unit_loc
        require(next_line == len(lines) + 1 and total == loc, f"{path}: incomplete slices")

    require(sum(entry["loc"] for entry in files) == BASELINE_LOC, "invalid baseline LOC total")


def count_units(files, statuses):
    counts = {"files": 0, "slices": 0, "loc": 0}
    for entry in files:
        matching = [unit for unit in entry.get("slices", [entry]) if unit["status"] in statuses]
        counts["files"] += bool(matching)
        counts["slices"] += len(matching)
        counts["loc"] += sum(unit["loc"] for unit in matching)
    return counts


def tracked_runtime(files):
    head = git("rev-parse", "HEAD").decode().strip()
    before = {entry["path"]: entry["loc"] for entry in files}
    current = {path: nonblank(source_lines(head, path)) for path in sorted(runtime_paths(head))}
    added, missing = current.keys() - before.keys(), before.keys() - current.keys()
    moved = []
    changes = iter(git("diff", "--no-ext-diff", "--name-status", "-z", "-M", "--diff-filter=R",
                       BASELINE, head, "--", CLI, "crates/").decode().rstrip("\0").split("\0"))
    for code in changes:
        if code:
            old, new = next(changes), next(changes)
            if old in missing and new in added:
                moved.append({"from": old, "to": new, "baseline_loc": before[old], "loc": current[new]})
                missing.remove(old)
                added.remove(new)

    total = sum(current.values())
    return {
        "commit": head,
        "files": len(current),
        "loc": total,
        "net_loc": total - BASELINE_LOC,
        "added_paths": [{"path": path, "loc": current[path]} for path in sorted(added)],
        "moved_paths": moved,
        "missing_paths": [{"path": path, "baseline_loc": before[path]} for path in sorted(missing)],
        "changed_paths": [
            {"path": path, "baseline_loc": before[path], "loc": current[path]}
            for path in sorted(current.keys() & before.keys())
            if current[path] != before[path]
        ],
    }


def report(manifest):
    files = manifest["files"]
    majority = manifest["majority_loc"]
    statuses = {status: count_units(files, (status,)) for status in STATUSES}
    retired = statuses["retired"]["loc"]
    return {
        "baseline_commit": BASELINE,
        "baseline": count_units(files, STATUSES),
        "retired": statuses["retired"],
        "remaining": count_units(files, ("remaining", "shadow-only", "blocked")),
        "remaining_status": statuses["remaining"],
        "shadow-only": statuses["shadow-only"],
        "blocked": statuses["blocked"],
        "majority": {
            "target_loc": majority,
            "retired_loc": retired,
            "loc_to_target": max(0, majority - retired),
            "percent_of_target": round(100 * retired / majority, 2),
        },
        "current_tracked_runtime": tracked_runtime(files),
    }


def print_text(result):
    print(f"Frozen baseline: {result['baseline_commit']}")
    for label in ("baseline", "retired", "remaining", "remaining_status", "shadow-only", "blocked"):
        counts = result[label]
        print(f"{label}: {counts['loc']:,} LOC / {counts['files']} files / {counts['slices']} slices")
    majority = result["majority"]
    print(f"majority: {majority['retired_loc']:,} / {majority['target_loc']:,} LOC retired "
          f"({majority['percent_of_target']:.2f}% of target; {majority['loc_to_target']:,} LOC to go)")
    tracked = result["current_tracked_runtime"]
    print(f"Current tracked runtime ({tracked['commit']}): "
          f"{tracked['loc']:,} LOC / {tracked['files']} files ({tracked['net_loc']:+,} LOC vs baseline)")
    for kind in ("added", "moved", "missing", "changed"):
        paths = tracked[f"{kind}_paths"]
        print(f"  {kind} paths: {len(paths)}")
        for path in paths:
            if kind == "moved":
                print(f"    {path['from']} -> {path['to']} ({path['baseline_loc']:,} -> {path['loc']:,} LOC)")
            elif kind == "missing":
                print(f"    {path['path']} ({path['baseline_loc']:,} baseline LOC)")
            elif kind == "changed":
                print(f"    {path['path']} ({path['baseline_loc']:,} -> {path['loc']:,} LOC)")
            else:
                print(f"    {path['path']} ({path['loc']:,} LOC)")


def main():
    parser = argparse.ArgumentParser(description="Validate and report the frozen Blood migration baseline.")
    parser.add_argument("--json", action="store_true", help="emit machine-readable status")
    args = parser.parse_args()
    try:
        manifest = json.loads((ROOT / "migration/blood-baseline.json").read_text(encoding="utf-8"))
        validate(manifest)
        result = report(manifest)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        print(f"Migration counter: {error}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print_text(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
