"""Platform reference-selection mechanics: application resolvers own pin meaning."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict

import pytest

import cfg.reference_selection as rs
from cfg.site_assets import plan_site_asset_links


def _demo_apply(site_doc: Dict[str, Any], *, inventory_root: Path, overwrite: bool) -> Dict[str, Any]:
    pin = site_doc["reference_selection"].get("demo_table")
    block = dict(site_doc.get("demo") or {})
    if pin and (overwrite or not block.get("table")):
        block["table"] = str(inventory_root / pin / "table.tsv")
    site_doc["demo"] = block
    return site_doc


def _demo_required(site_doc: Any, resolved: Any) -> list[Path]:
    table = (resolved.get("demo") or {}).get("table")
    return [Path(table), Path(table + ".idx")] if table else []


DEMO = rs.SimpleReferenceSelectionResolver(
    name="demo",
    selection_keys=("demo_table", "demo_notes"),
    asset_roles={"demo_table": "other"},
    apply_fn=_demo_apply,
    required_paths_fn=_demo_required,
)


@pytest.fixture(autouse=True)
def _isolated_registry(monkeypatch: pytest.MonkeyPatch):
    rs.clear_registered_resolvers()
    monkeypatch.setattr(
        "domain.application_extension.get_application_profiles_module",
        lambda: object(),
    )
    yield
    rs.clear_registered_resolvers()


def test_no_pins_is_a_noop_without_resolvers(tmp_path: Path) -> None:
    doc = {"reference_selection": {}, "x": 1}
    assert rs.apply_reference_selection(doc, work_root=tmp_path) == doc
    assert rs.verify_selected_paths(doc, work_root=tmp_path)["ok"] is True


def test_unclaimed_pin_fails_loudly(tmp_path: Path) -> None:
    doc = {"reference_selection": {"linear": "x/y"}}
    with pytest.raises(rs.UnclaimedReferenceSelectionError, match="linear"):
        rs.apply_reference_selection(doc, work_root=tmp_path)
    with pytest.raises(rs.UnclaimedReferenceSelectionError):
        rs.verify_selected_paths(doc, work_root=tmp_path)
    with pytest.raises(rs.UnclaimedReferenceSelectionError):
        rs.selected_asset_names(doc, {})


def test_registered_resolver_fills_and_verifies(tmp_path: Path) -> None:
    rs.register_reference_selection_resolver(DEMO)
    doc = {"reference_selection": {"demo_table": "tables/v1"}}
    resolved = rs.apply_reference_selection(doc, work_root=tmp_path)
    table = tmp_path / "genomes" / "tables" / "v1" / "table.tsv"
    assert resolved["demo"]["table"] == str(table)
    assert "demo" not in doc, "input document must not be mutated"
    report = rs.verify_selected_paths(doc, work_root=tmp_path)
    assert report["ok"] is False and str(table) in report["missing"]
    table.parent.mkdir(parents=True)
    table.write_text("t")
    Path(str(table) + ".idx").write_text("i")
    report = rs.verify_selected_paths(doc, work_root=tmp_path)
    assert report["ok"] is True and len(report["present"]) == 2


def test_application_extension_resolvers_are_used(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    class App:
        REFERENCE_SELECTION_RESOLVERS = (DEMO,)

    monkeypatch.setattr("domain.application_extension.get_application_profiles_module", lambda: App())
    assert rs.selection_keys() == ["demo_table", "demo_notes"]
    assert rs.selection_asset_roles() == {"demo_table": "other"}


def test_two_resolvers_cannot_claim_one_key() -> None:
    rs.register_reference_selection_resolver(DEMO)
    rs.register_reference_selection_resolver(
        rs.SimpleReferenceSelectionResolver(name="other", selection_keys=("demo_table",))
    )
    with pytest.raises(ValueError, match="claimed by both"):
        rs.reference_selection_resolvers()


def test_rejects_non_resolver() -> None:
    with pytest.raises(TypeError):
        rs.register_reference_selection_resolver(object())  # type: ignore[arg-type]


def test_site_asset_plan_uses_resolver_roles() -> None:
    rs.register_reference_selection_resolver(DEMO)
    published = {
        "demo-table-v1": {"inventoryPrefix": "tables/v1", "version": "3"},
        "demo-notes-v1": {"inventoryPrefix": "notes/v1"},
    }
    doc = {"reference_selection": {"demo_table": "tables/v1", "demo_notes": "notes/v1"}}
    plan = plan_site_asset_links(doc, published)
    assert [row["asset_role"] for row in plan["linked"]] == ["other"]
    assert plan["linked"][0]["asset_name"] == "demo-table-v1"
    assert plan["skipped"][0]["selection_key"] == "demo_notes"


def test_pin_without_published_asset_raises() -> None:
    rs.register_reference_selection_resolver(DEMO)
    with pytest.raises(ValueError, match="does not match any published"):
        rs.selected_asset_names({"reference_selection": {"demo_table": "missing/v9"}}, {})


def test_inventory_prefix_helpers() -> None:
    assert rs.normalize_inventory_prefix("/a/b/") == "a/b"
    doc = {"recipe": {"steps": [{"op": "download", "key": "a/b/file.gz"}]}}
    assert rs.asset_inventory_prefix(doc) == "a/b"
    with pytest.raises(ValueError, match="multiple"):
        rs.resolve_asset_name_for_prefix("p", {"x": {"inventoryPrefix": "p"}, "y": {"inventoryPrefix": "p"}})
