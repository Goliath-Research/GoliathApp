"""Import filesystem / repo artifacts into a ConfigStore."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from goliath_worker.platform_env import resolve_site_manifest  # noqa: E402

from .store import ConfigStore


def _load_json(path: Path) -> Dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def import_filesystem(
    store: ConfigStore,
    *,
    repo_root: Path | str,
    work_root: Optional[Path | str] = None,
    publish: bool = True,
    include_programs: bool = True,
    include_profiles: bool = True,
    include_site: bool = True,
    include_studies: bool = True,
    include_reference_assets: bool = True,
) -> Dict[str, Any]:
    repo_root = Path(repo_root)
    # Repo checkouts keep fixtures under workflow_engine/domain; promoted release
    # runtime-bundles (build_release.sh) flatten that to <bundle>/domain.
    domain_root = repo_root / "workflow_engine" / "domain"
    if not domain_root.is_dir() and (repo_root / "domain").is_dir():
        domain_root = repo_root / "domain"
    work_root_p = Path(work_root) if work_root else None
    imported: List[str] = []
    status = "published" if publish else "draft"

    if include_reference_assets:
        endpoints_dir = (
            domain_root / "fixtures" / "storage_endpoints"
        )
        if endpoints_dir.is_dir():
            for path in sorted(endpoints_dir.glob("*.json")):
                doc = _load_json(path)
                name = str(doc.get("name") or path.stem)
                version = str(doc.get("version") or "1")
                body = {
                    k: v
                    for k, v in doc.items()
                    if k not in ("name", "version", "status", "credentialName")
                }
                store.upsert(
                    "storage_endpoint",
                    name,
                    body,
                    status=status,
                    version=version,
                    extra={
                        "provider": body.get("type") or "s3",
                        "credentialName": doc.get("credentialName"),
                    },
                )
                imported.append(f"storage_endpoint:{name}@{version}")

        profiles_dir = (
            domain_root / "fixtures" / "storage_profiles"
        )
        if profiles_dir.is_dir():
            for path in sorted(profiles_dir.glob("*.json")):
                doc = _load_json(path)
                name = str(doc.get("name") or path.stem)
                version = str(doc.get("version") or "1")
                body = {
                    k: v
                    for k, v in doc.items()
                    if k not in ("name", "version", "status")
                }
                store.upsert(
                    "storage_profile",
                    name,
                    body,
                    status=status,
                    version=version,
                )
                imported.append(f"storage_profile:{name}@{version}")

        assets_dir = (
            domain_root / "fixtures" / "reference_assets"
        )
        if assets_dir.is_dir():
            for path in sorted(assets_dir.glob("*.json")):
                doc = _load_json(path)
                name = str(doc.get("name") or path.stem)
                version = str(doc.get("version") or "1")
                # Store document without name/version wrapper keys if present
                body = {
                    k: v
                    for k, v in doc.items()
                    if k not in ("name", "version", "status")
                }
                store.upsert(
                    "reference_asset",
                    name,
                    body,
                    status=status,
                    version=version,
                )
                imported.append(f"reference_asset:{name}@{version}")

    if include_profiles:
        from cfg.process_pack_catalog import cfg_status_for_catalog

        profiles_dir = domain_root / "profiles"
        if profiles_dir.is_dir():
            for path in sorted(profiles_dir.glob("*.profile.json")):
                doc = _load_json(path)
                name = str(doc.get("pipelineProfile") or path.name.replace(".profile.json", ""))
                row_status = cfg_status_for_catalog(doc.get("catalog"))
                if row_status is None:
                    continue
                store.upsert("pipeline_profile", name, doc, status=row_status)
                imported.append(f"pipeline_profile:{name}")
            # modes/*.mode.json are overlays only — never cfg.pipeline_profile rows
            procedures_dir = profiles_dir / "procedures"
            if procedures_dir.is_dir():
                for path in sorted(procedures_dir.glob("*.procedure.json")):
                    doc = _load_json(path)
                    name = str(
                        doc.get("pipelineProcedure")
                        or path.name.replace(".procedure.json", "")
                    )
                    row_status = cfg_status_for_catalog(doc.get("catalog"))
                    if row_status is None:
                        continue
                    store.upsert("assay_procedure", name, doc, status=row_status)
                    imported.append(f"assay_procedure:{name}")

        analytes_dir = domain_root / "analytes"
        if analytes_dir.is_dir():
            for path in sorted(analytes_dir.glob("*.analyte.json")):
                doc = _load_json(path)
                name = str(doc.get("name") or path.name.replace(".analyte.json", ""))
                version = str(doc.get("version") or "1")
                row_status = cfg_status_for_catalog(doc.get("catalog"))
                if row_status is None:
                    continue
                store.upsert(
                    "analyte", name, doc, status=row_status, version=version
                )
                imported.append(f"analyte:{name}@{version}")

    if include_programs:
        fixtures = domain_root / "fixtures"
        if fixtures.is_dir():
            for path in sorted(fixtures.glob("*.program.json")):
                doc = _load_json(path)
                name = str(doc.get("name") or path.name.replace(".program.json", ""))
                store.upsert("domain_program", name, doc, status=status)
                imported.append(f"domain_program:{name}")

    if include_site and work_root_p is not None:
        site_path = resolve_site_manifest(work_root_p)
        if site_path.is_file():
            doc = _load_json(site_path)
            store.upsert("site", "default", doc, status=status)
            imported.append("site:default")
        else:
            from domain.application_extension import application_extension_attr

            example_rel = application_extension_attr("DEFAULT_SITE_EXAMPLE")
            example = repo_root / str(example_rel) if example_rel else None
            if example is not None and example.is_file():
                store.upsert("site", "default", _load_json(example), status=status)
                imported.append("site:default(example)")
        site_rec = store.get("site", "default", published_only=False)
        assets_present = bool(
            store.list("reference_asset", published_only=True)
            or store.list("reference_asset", published_only=False)
        )
        if site_rec is not None and assets_present:
            from cfg.site_assets import link_site_assets_in_store

            try:
                plan = link_site_assets_in_store(store, site_name="default")
                imported.append(
                    "site_reference_asset:"
                    + ",".join(row["asset_role"] for row in plan.get("linked") or [])
                )
            except ValueError as exc:
                imported.append(f"site_reference_asset:skipped:{exc}")

    if include_studies and work_root_p is not None:
        projects = work_root_p / "projects"
        if projects.is_dir():
            for study_dir in sorted(p for p in projects.iterdir() if p.is_dir()):
                cfg_dir = study_dir / "configs"
                if not cfg_dir.is_dir():
                    continue
                for path in sorted(cfg_dir.glob("project_*.json")):
                    doc = _load_json(path)
                    name = path.stem.replace("project_", "", 1)
                    store.upsert(
                        "study",
                        name,
                        doc,
                        status=status,
                        extra={"studyId": study_dir.name},
                    )
                    imported.append(f"study:{name}")

    return {"imported": imported, "count": len(imported)}
