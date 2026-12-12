import re
import sys
from pathlib import Path


README = Path(__file__).resolve().parents[2] / "README.md"
ENTRY_PATTERN = re.compile(r"^- \[([^\]]+)\]\(https?://[^)]+\) - ")


def report_order(section: str, names: list[str]) -> list[str]:
    errors = []
    expected = sorted(names, key=str.casefold)
    if names != expected:
        errors.append(
            f"{section}: entries are not alphabetical "
            f"(found: {', '.join(names)}; expected: {', '.join(expected)})"
        )
    if len(names) != len(set(names)):
        errors.append(f"{section}: duplicate tracker names found")
    return errors


def main() -> int:
    errors = []
    section = None
    names = []

    for line in README.read_text(encoding="utf-8").splitlines():
        heading = re.match(r"^## (.+)$", line)
        if heading:
            if section is not None and names:
                errors.extend(report_order(section, names))
            section = heading.group(1)
            names = []
            continue

        if section is not None:
            entry = ENTRY_PATTERN.match(line)
            if entry:
                names.append(entry.group(1))

    if section is not None and names:
        errors.extend(report_order(section, names))

    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1

    print("Tracker entries are alphabetized within each category.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
