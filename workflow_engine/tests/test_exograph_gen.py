"""Tests for the catalog-driven Exograph (.exo + Deno/TS) generator."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from goliath_app.semantic.exograph_gen import (
    generate_exograph_files,
    main,
    merge_catalog_documents,
    render_index_exo,
    render_semantic_ts,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
PLATFORM_CATALOG = REPO_ROOT / "schemas" / "semantic" / "catalog.json"
EXO_DIR = REPO_ROOT / "exo"
VENDOR_EXO = (
    REPO_ROOT / "third_party" / "vendor" / "exograph" / "0.29.1" / "linux-x86_64" / "exo"
)


def _synthetic_child_catalog() -> dict:
    """Generic synthetic child-app catalog (child-agnostic test fixture)."""
    return {
        "entities": {
            "demo_ext.assembly": {
                "namespace": "demo_ext",
                "code": "assembly",
                "display_name": "Assembly",
                "description": "Generic assembly record",
                "meta_class_name": "demo_ext/Assembly",
                "row_schema": {
                    "type": "object",
                    "required": ["id", "name"],
                    "properties": {
                        "id": {"type": "integer"},
                        "name": {"type": "string"},
                        "organization_id": {"type": "integer"},
                        "vault_secret_note": {
                            "type": "string",
                            "x-goliath-sensitivity": "restricted",
                        },
                    },
                },
                "attributes": [
                    {
                        "code": "id",
                        "column_name": "id",
                        "json_type": "integer",
                        "role": "id",
                        "filterable_ops": ["eq"],
                        "sensitivity": "none",
                    },
                    {
                        "code": "name",
                        "column_name": "name",
                        "json_type": "string",
                        "role": "display",
                        "filterable_ops": ["eq", "contains"],
                        "sensitivity": "none",
                    },
                    {
                        "code": "organization_id",
                        "column_name": "organization_id",
                        "json_type": "integer",
                        "role": "filter",
                        "filterable_ops": ["eq"],
                        "sensitivity": "none",
                    },
                    {
                        "code": "vault_secret_note",
                        "column_name": "vault_secret_note",
                        "json_type": "string",
                        "role": "display",
                        "filterable_ops": [],
                        "sensitivity": "restricted",
                    },
                ],
            },
            "demo_ext.component": {
                "namespace": "demo_ext",
                "code": "component",
                "display_name": "Component",
                "description": "Generic component record",
                "meta_class_name": None,
                "row_schema": {
                    "type": "object",
                    "required": ["id", "assembly_id", "part_code"],
                    "properties": {
                        "id": {"type": "integer"},
                        "assembly_id": {"type": "integer"},
                        "part_code": {"type": "string"},
                    },
                },
                "attributes": [
                    {
                        "code": "id",
                        "column_name": "id",
                        "json_type": "integer",
                        "role": "id",
                        "filterable_ops": ["eq"],
                        "sensitivity": "none",
                    },
                    {
                        "code": "assembly_id",
                        "column_name": "assembly_id",
                        "json_type": "integer",
                        "role": "filter",
                        "filterable_ops": ["eq"],
                        "sensitivity": "none",
                    },
                    {
                        "code": "part_code",
                        "column_name": "part_code",
                        "json_type": "string",
                        "role": "display",
                        "filterable_ops": ["eq"],
                        "sensitivity": "none",
                    },
                ],
            },
        },
        "relations": {
            "demo_ext.assembly.components": {
                "namespace": "demo_ext",
                "source_entity": "demo_ext.assembly",
                "target_entity": "demo_ext.component",
                "code": "components",
                "display_name": "Components",
                "description": "Components belonging to an assembly",
                "inverse_code": "assembly",
                "cardinality": "one_to_many",
                "min_card": 0,
                "max_card": None,
                "is_hierarchical": True,
                "source_attribute_code": "id",
                "target_attribute_code": "assembly_id",
                "navigation_role": "child",
                "allowed_transitions": ["draft->released"],
            },
            "demo_ext.component.assembly": {
                "namespace": "demo_ext",
                "source_entity": "demo_ext.component",
                "target_entity": "demo_ext.assembly",
                "code": "assembly",
                "display_name": "Assembly",
                "description": "Owning assembly",
                "inverse_code": "components",
                "cardinality": "many_to_one",
                "min_card": 1,
                "max_card": 1,
                "is_hierarchical": False,
                "source_attribute_code": "assembly_id",
                "target_attribute_code": "id",
                "navigation_role": "parent",
                "allowed_transitions": [],
            },
            "demo_ext.assembly.organization": {
                "namespace": "demo_ext",
                "source_entity": "demo_ext.assembly",
                "target_entity": "core.organization",
                "code": "organization",
                "display_name": "Organization",
                "description": "Owning organization",
                "inverse_code": None,
                "cardinality": "many_to_one",
                "min_card": 1,
                "max_card": 1,
                "is_hierarchical": False,
                "source_attribute_code": "organization_id",
                "target_attribute_code": "organization_id",
                "navigation_role": "parent",
                "allowed_transitions": [],
            },
        },
        "requests": {
            "demo_ext.assembly.list": {
                "request_code": "demo_ext.assembly.list",
                "version": "1",
                "namespace": "demo_ext",
                "entity_code": "assembly",
                "params_schema": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer"},
                        "limit": {"type": "integer"},
                    },
                },
            },
            "demo_ext.component.list": {
                "request_code": "demo_ext.component.list",
                "version": "1",
                "namespace": "demo_ext",
                "entity_code": "component",
                "params_schema": {
                    "type": "object",
                    "properties": {
                        "assembly_id": {"type": "integer"},
                        "limit": {"type": "integer"},
                    },
                },
            },
        },
    }


def test_committed_exo_matches_generator_and_check_detects_drift(tmp_path: Path) -> None:
    assert main(["--catalog", str(PLATFORM_CATALOG), "--out", str(EXO_DIR), "--check"]) == 0

    out = tmp_path / "exo_copy"
    assert main(["--catalog", str(PLATFORM_CATALOG), "--out", str(out)]) == 0
    assert main(["--catalog", str(PLATFORM_CATALOG), "--out", str(out), "--check"]) == 0

    # Mutating a single byte must cause --check to fail.
    idx = out / "src" / "index.exo"
    idx.write_text(idx.read_text(encoding="utf-8") + "\n// drift\n", encoding="utf-8")
    assert main(["--catalog", str(PLATFORM_CATALOG), "--out", str(out), "--check"]) == 1


def test_platform_exo_preserves_compatibility_and_relations() -> None:
    catalog = json.loads(PLATFORM_CATALOG.read_text(encoding="utf-8"))
    index_exo = render_index_exo(catalog)
    semantic_ts = render_semantic_ts(catalog)

    # Compatibility registry types & runtime operations preserved.
    for symbol in (
        "context PortalAuthContext",
        "@jwt session_token: String",
        "type SemanticNamespace",
        "type SemanticEntity",
        "type SemanticAttribute",
        "type SemanticRelation",
        "type SemanticRequest",
        "query runSemanticRequest(",
        "query semanticCatalog(",
        "query semanticRelations(",
        "query traverseSemanticRelation(",
        "mutation saveMetaEntityObject(",
    ):
        assert symbol in index_exo, f"missing {symbol!r} in generated index.exo"

    # Per-entity DTOs and relation traversal fields present.
    assert "type CoreOrganizationEntity" in index_exo
    assert "type InvItemEntity" in index_exo
    assert "stockLots: Vector<InvStockLotEntity>?" in index_exo
    assert "organization: CoreOrganizationEntity?" in index_exo
    assert "query invItemStockLots(" in index_exo
    assert "query coreListOrganizations(" in index_exo

    # All runtime operations require non-empty session_token JWT claim.
    assert '@access(PortalAuthContext.session_token != "")' in index_exo
    assert "portal.sp_run_semantic_request" in semantic_ts
    assert "portal.sp_session_list_semantic_relations" in semantic_ts
    assert "portal.sp_session_meta_obj_insert" in semantic_ts
    assert "portal.sp_session_meta_obj_update" in semantic_ts


def test_generator_supports_child_app_catalog_and_restricted_guards(tmp_path: Path) -> None:
    platform_doc = json.loads(PLATFORM_CATALOG.read_text(encoding="utf-8"))
    child_doc = _synthetic_child_catalog()
    merged = merge_catalog_documents([platform_doc, child_doc])

    files = generate_exograph_files(merged)
    index_exo = files["src/index.exo"]
    semantic_ts = files["src/semantic.ts"]

    # Determinism check.
    assert files == generate_exograph_files(merged)

    # Child app entities, cross-namespace relations, and Meta mutations emitted.
    assert "type DemoExtAssemblyEntity" in index_exo
    assert "type DemoExtComponentEntity" in index_exo
    assert "components: Vector<DemoExtComponentEntity>?" in index_exo
    assert "assembly: DemoExtAssemblyEntity?" in index_exo
    assert "organization: CoreOrganizationEntity?" in index_exo
    assert "query demoExtAssemblyComponents(" in index_exo
    assert "mutation createDemoExtAssembly(" in index_exo
    assert "mutation updateDemoExtAssembly(" in index_exo

    # G1 restricted sensitivity field guarded in BOTH .exo and semantic.ts.
    assert "@access(false) vaultSecretNote: String?" in index_exo
    assert '"demo_ext.assembly": [\n    "vault_secret_note"\n  ]' in semantic_ts
    assert '"demo_ext/Assembly": [\n    "vault_secret_note"\n  ]' in semantic_ts
    # Restricted field must NOT appear in projected output map.
    assert '"vault_secret_note": "vaultSecretNote"' not in semantic_ts

    # Verify CLI merges multiple --catalog arguments cleanly.
    child_path = tmp_path / "child_catalog.json"
    child_path.write_text(json.dumps(child_doc), encoding="utf-8")
    out_dir = tmp_path / "child_exo"
    assert (
        main(
            [
                "--catalog",
                str(PLATFORM_CATALOG),
                "--catalog",
                str(child_path),
                "--out",
                str(out_dir),
            ]
        )
        == 0
    )
    assert (
        main(
            [
                "--catalog",
                str(PLATFORM_CATALOG),
                "--catalog",
                str(child_path),
                "--out",
                str(out_dir),
                "--check",
            ]
        )
        == 0
    )

    # When pinned vendor exo binary is present, compile the merged child-app Exograph project.
    if VENDOR_EXO.is_file():
        (out_dir / "exo.toml").write_text(
            (EXO_DIR / "exo.toml").read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        proc = subprocess.run(
            [str(VENDOR_EXO), "build"],
            cwd=str(out_dir),
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, f"exo build failed for child catalog:\n{proc.stdout}\n{proc.stderr}"
