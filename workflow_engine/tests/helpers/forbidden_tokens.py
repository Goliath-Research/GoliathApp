"""Child-application tokens the platform must never contain.

This is the single, reviewed place that spells them out. It is excluded from the
token guard scan (``test_goliathapp_no_child_app_tokens.py``) so other tests can
import the names instead of hiding them with string concatenation, which the
guard now detects and rejects.
"""

from __future__ import annotations

# Former child-application package prefixes (import roots).
CHILD_APP_PACKAGE_PREFIXES: tuple[str, ...] = (
    "methyl_worker",
    "methyl_domain",
    "methyl_utils",
    "methyl_enricher",
)

# Application-domain keys that platform pipeline modules must not name.
APPLICATION_DOMAIN_KEYS: tuple[str, ...] = (
    "modality_aliases",
    "kallisto",
    "pangenome",
    "featurecuts",
    "samd",
    "dmp",
    "meth",
)

# Storage keys that belong to a child application's study document.
APPLICATION_STORAGE_KEYS: tuple[str, ...] = ("fastq", "h5", "sampleDestination", "sampleStorage")
