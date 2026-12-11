"""GoliathApp must not reference child apps or standalone utilities (Phase D guard).

Scans repository sources for forbidden tokens (methyl, omics, crop, factory, realty,
groundstation, goliathalign, goliathextractor, common Goliath* product spellings, and
child-application domain vocabulary such as sequencing file formats, aligners and
reference builds). See ``docs/decoupling-plan.md`` for the phased removal plan.

Phase D10: no grandfather allowlist — any hit outside carved-out plan/test paths fails CI.

Evasion: a token split across string literals (``"me" + "thyl"``, ``'me' || 'thyl'``,
implicit literal concatenation, or across lines) is detected by scanning a copy of
each file with the concatenation glue between literals removed. Spelling a token
in a test needs ``tests/helpers/forbidden_tokens.py`` (the one reviewed exclusion).
The SQL-specific extension-domain guard remains in ``test_goliathapp_sql_no_extension_domain.py``.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

SCAN_EXTENSIONS = frozenset(
    {
        ".py",
        ".sql",
        ".md",
        ".pas",
        ".sh",
        ".ts",
        ".tsx",
        ".js",
        ".mjs",
        ".dbd",
        ".json",
        ".yaml",
        ".yml",
        ".toml",
        ".dfm",
        ".dpr",
        ".dproj",
        ".design",
        ".dcomp",
    }
)

SKIP_DIR_NAMES = frozenset(
    {".git", "third_party", "node_modules", ".venv", "__pycache__", ".pytest_cache"}
)

# Paths excluded from scanning (document the migration or implement the guard).
EXCLUDE_REL_PATHS = frozenset(
    {
        "docs/decoupling-plan.md",
        "workflow_engine/tests/test_goliathapp_no_child_app_tokens.py",
        "workflow_engine/tests/helpers/forbidden_tokens.py",
        # Generated lockfile: integrity hashes are random base64.
        "package-lock.json",
    }
)

# Case-insensitive child-app / utility tokens.
_COMPOUND_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("methyl", re.compile(r"methyl", re.I)),
    ("omics", re.compile(r"omics", re.I)),
    ("goliathalign", re.compile(r"goliath\s*align|goliathalign", re.I)),
    ("goliathextractor", re.compile(r"goliath\s*extractor|goliathextractor", re.I)),
    (
        "groundstation",
        re.compile(r"ground\s*station|groundstation|goliathgroundstation", re.I),
    ),
    ("goliathcrop", re.compile(r"goliath\s*crop|goliathcrop", re.I)),
    ("goliathfactory", re.compile(r"goliath\s*factory|goliathfactory", re.I)),
    ("goliathrealty", re.compile(r"goliath\s*realty|goliathrealty", re.I)),
    ("goliathomics", re.compile(r"goliath\s*omics|goliathomics", re.I)),
    # Child-application domain vocabulary (sequencing / reference genomics).
    ("fastq", re.compile(r"fastq", re.I)),
    ("wgbs", re.compile(r"wgbs", re.I)),
    ("bisulfite", re.compile(r"bisulfite", re.I)),
    ("grch38", re.compile(r"grch3[78]|hg38|hg19", re.I)),
    ("pangenome", re.compile(r"pangenome", re.I)),
    ("hprc", re.compile(r"hprc", re.I)),
    ("houseman", re.compile(r"houseman", re.I)),
    ("hitimed", re.compile(r"hitimed", re.I)),
    ("parabricks", re.compile(r"parabricks", re.I)),
    ("fq2bam", re.compile(r"fq2bam", re.I)),
    ("bwameth", re.compile(r"bwa[-_.]?meth", re.I)),
    ("giraffe", re.compile(r"giraffe", re.I)),
    ("kallisto", re.compile(r"kallisto", re.I)),
    ("mojo_linear", re.compile(r"mojo[_ ]?linear", re.I)),
)

_SHORT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("crop", re.compile(r"\bcrop\b", re.I)),
    ("factory", re.compile(r"\bfactory\b", re.I)),
    ("realty", re.compile(r"\brealty\b", re.I)),
)

# Python / Delphi / platform false positives for the word "factory".
_FACTORY_LINE_ALLOW = re.compile(
    r"default_factory|row_factory|dict_factory|TMVCServerFactory|"
    r"MVCFramework\.Server\.Factory|\.Server\.Factory|backend factory|"
    r"Rollouts\s*/\s*Factory",
    re.I,
)


def _iter_scan_files() -> list[Path]:
    files: list[Path] = []
    for path in REPO_ROOT.rglob("*"):
        if not path.is_file():
            continue
        if any(part in SKIP_DIR_NAMES for part in path.parts):
            continue
        if path.suffix.lower() not in SCAN_EXTENSIONS:
            continue
        rel = path.relative_to(REPO_ROOT).as_posix()
        if rel in EXCLUDE_REL_PATHS:
            continue
        files.append(path)
    return files


def _line_has_forbidden_token(line: str) -> str | None:
    for name, pattern in _COMPOUND_PATTERNS:
        if pattern.search(line):
            return name
    for name, pattern in _SHORT_PATTERNS:
        if pattern.search(line):
            if name == "factory" and _FACTORY_LINE_ALLOW.search(line):
                continue
            return name
    return None


# Glue between two string literals: optional closing paren, a concatenation
# operator (Python/JS ``+``, SQL ``||``) or nothing (implicit concatenation), an
# optional opening paren, across whitespace and newlines.
_LITERAL_GLUE = re.compile(r"""(["'`])\)?\s*(?:\+|\|\|)?\s*\(?\s*(["'`])""")


def _collapse_literal_concatenation(text: str) -> str:
    previous = None
    while previous != text:
        previous = text
        text = _LITERAL_GLUE.sub("", text)
    return text


def _compound_counts(text: str) -> dict[str, int]:
    return {name: len(pattern.findall(text)) for name, pattern in _COMPOUND_PATTERNS}


def _scan_file(path: Path) -> list[tuple[int, str, str]]:
    hits: list[tuple[int, str, str]] = []
    text = path.read_text(encoding="utf-8", errors="replace")
    for lineno, line in enumerate(text.splitlines(), start=1):
        token = _line_has_forbidden_token(line)
        if token:
            hits.append((lineno, token, line.strip()))
    raw = _compound_counts(text)
    collapsed = _compound_counts(_collapse_literal_concatenation(text))
    for name, count in collapsed.items():
        if count > raw[name]:
            hits.append((0, f"{name} (split across string literals)", "concatenated literal"))
    return hits


def test_no_child_app_token_references() -> None:
    offenders: list[str] = []
    for path in _iter_scan_files():
        rel = path.relative_to(REPO_ROOT).as_posix()
        hits = _scan_file(path)
        if not hits:
            continue
        for lineno, token, snippet in hits[:5]:
            where = f"{rel}:{lineno}" if lineno else rel
            offenders.append(f"{where} [{token}] {snippet[:120]}")
        if len(hits) > 5:
            offenders.append(f"{rel}: … +{len(hits) - 5} more lines")
    assert not offenders, (
        "Child-app or utility tokens in GoliathApp "
        "(see docs/decoupling-plan.md; only decoupling-plan.md is excluded):\n"
        + "\n".join(offenders)
    )


def test_guard_detects_split_tokens() -> None:
    """String splitting must not evade the guard (regression for the split-string escape)."""
    joined = "me" "thyl"
    samples = (
        '_X = "me" + "thyl_site.json"',
        "('sample.' || 'me' || 'thyl_qc')",
        'k = "/etc/" + ("m" + "ethyl") + "/arc.env"',
        'name = ("me"\n    "thyl")',
        "python3 -c \"k='M'+'ETHYL_WORK_ROOT'\"",
        "x = 'fa' + 'stq'",
    )
    for sample in samples:
        collapsed = _compound_counts(_collapse_literal_concatenation(sample))
        assert sum(collapsed.values()) > sum(_compound_counts(sample).values()), sample
    assert _line_has_forbidden_token(joined) == "methyl"
    for clean in ('print("a", "b")', "x = 'it''s'", 'f"{a}" + "b"'):
        assert sum(_compound_counts(_collapse_literal_concatenation(clean)).values()) == 0
