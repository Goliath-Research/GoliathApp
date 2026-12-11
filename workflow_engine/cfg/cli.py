"""goliath-cfg: configuration registry CLI (import / upsert / materialize / publish)."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any, Optional

_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from goliath_worker.platform_env import env_first, resolve_site_manifest, resolve_work_root  # noqa: E402


def _repo_root() -> Path:
    return _REPO_ROOT


def _ensure_import_paths() -> None:
    root = _repo_root()
    we = root / "workflow_engine"
    for p in (str(root), str(we)):
        if p not in sys.path:
            sys.path.insert(0, p)


def _default_store_dir() -> Path:
    explicit = env_first("GOLIATH_CFG_STORE")
    if explicit:
        return Path(explicit)
    return resolve_work_root() / "goliath" / "cfg-store"


def _open_store(store_dir: Optional[str] = None):
    from cfg.store import FileConfigStore

    return FileConfigStore(store_dir or _default_store_dir())


def _cmd_import_fs(args: argparse.Namespace) -> int:
    from cfg.import_fs import import_filesystem

    store = _open_store(args.store_dir)
    result = import_filesystem(
        store,
        repo_root=args.repo_root or _repo_root(),
        work_root=args.work_root,
        publish=not args.draft,
    )
    print(json.dumps(result, indent=2))
    return 0


def _cmd_link_site_assets(args: argparse.Namespace) -> int:
    from cfg.site_assets import link_site_assets

    store = _open_store(args.store_dir)
    db = None
    if args.deploy_db:
        from rest.connection import resolve_connection_config
        from rest.db import open_gateway_db

        db = open_gateway_db(resolve_connection_config())
    try:
        result = link_site_assets(
            store,
            site_name=args.site,
            site_version=args.version,
            db=db,
        )
    finally:
        if db is not None:
            db.close()
    print(json.dumps(result, indent=2, default=str))
    return 0


def _cmd_upsert(args: argparse.Namespace) -> int:
    store = _open_store(args.store_dir)
    doc = json.loads(Path(args.file).read_text(encoding="utf-8"))
    # Resolve the name before a credential document is reduced to its public shape.
    doc_name = doc.get("name") or doc.get("pipelineProfile")
    secret = None
    extra = {}
    if args.kind == "credential":
        secret = doc
        extra = {
            "provider": args.provider or doc.get("provider") or "unknown",
        }
        doc = {
            "provider": extra["provider"],
            "authMode": doc.get("authMode", "unknown"),
        }
    if args.kind == "storage_endpoint" and args.credential_name:
        extra["credentialName"] = args.credential_name
        extra["provider"] = args.provider or doc.get("type") or "unknown"
    if args.kind == "study" and args.study_id:
        from cfg.safe_paths import safe_segment

        extra["studyId"] = safe_segment(args.study_id, what="studyId")
    name = args.name or doc_name or Path(args.file).stem
    rec = store.upsert(
        args.kind,
        name,
        doc,
        version=args.version,
        status="draft" if args.draft else "published",
        secret=secret,
        extra=extra or None,
    )
    if args.publish:
        rec = store.publish(args.kind, rec.name, rec.version)
    print(
        json.dumps(
            {
                "kind": rec.kind,
                "name": rec.name,
                "version": rec.version,
                "status": rec.status,
                "content_hash": rec.content_hash,
            },
            indent=2,
        )
    )
    return 0


def _cmd_materialize(args: argparse.Namespace) -> int:
    from cfg.materialize import materialize_store

    store = _open_store(args.store_dir)
    result = materialize_store(
        store,
        args.work_root,
        runtime_bundle_domain=args.runtime_bundle_domain,
        site_name=args.site_name,
    )
    print(json.dumps(result, indent=2))
    return 0


def _cmd_publish_program(args: argparse.Namespace) -> int:
    from cfg.publish_program import publish_program

    store = _open_store(args.store_dir)
    db = None
    if args.deploy_db:
        from rest.db import open_gateway_db

        db = open_gateway_db()
    try:
        result = publish_program(
            store,
            args.name,
            version=args.version,
            repo_root=args.repo_root or _repo_root(),
            work_root=args.work_root,
            deploy_db=args.deploy_db,
            db=db,
        )
    finally:
        if db is not None:
            db.close()
    print(json.dumps(result, indent=2, default=str))
    return 0


def _cmd_sync_actions(args: argparse.Namespace) -> int:
    from cfg.sync_actions import seed_wf_from_catalog

    # cfg.action_definition retired — always seed wf.workflow_action + wf.data_type.
    # Compat flags --from-json / --seed-wf / --draft are ignored.
    _ = (args.from_json, args.draft, args.seed_wf)
    repo = args.repo_root or _repo_root()
    result = seed_wf_from_catalog(repo_root=repo, use_db=True)
    print(json.dumps(result, indent=2))
    return 0 if int(result.get("returncode") or 0) == 0 else 1


def _cmd_sync_library_presets(args: argparse.Namespace) -> int:
    from cfg.sync_library_presets import sync_library_presets_from_registry

    store = _open_store(args.store_dir)
    repo = args.repo_root or _repo_root()
    result = sync_library_presets_from_registry(store, repo_root=repo, publish=not args.draft)
    print(json.dumps(result, indent=2))
    return 0


def _cmd_scaffold_action(args: argparse.Namespace) -> int:
    from cfg.scaffold import define_scaffold_action, scaffold_action

    document = None
    if args.define:
        document = define_scaffold_action(
            action_name=args.name,
            capability=args.capability or args.name.split(".")[0],
        )
    result = scaffold_action(
        None,
        args.name,
        repo_root=args.repo_root or _repo_root(),
        version=args.version,
        force=args.force,
        emit_pydantic=not args.no_pydantic,
        emit_program_snippet=not args.no_program_snippet,
        document=document,
    )
    print(json.dumps(result, indent=2))
    return 0


def _cmd_verify_workflow(args: argparse.Namespace) -> int:
    from cfg.verify_workflow_cmd import run_verify_workflow

    repo = Path(args.repo_root or _repo_root())
    program = Path(args.program)
    if not program.is_file():
        program = repo / args.program
    site = Path(args.site) if args.site else resolve_site_manifest()
    if args.procedure:
        procedure = Path(args.procedure)
    else:
        from domain.application_extension import application_extension_attr

        default_rel = application_extension_attr("DEFAULT_VERIFY_PROCEDURE")
        procedure = repo / str(default_rel) if default_rel else Path("")
    result = run_verify_workflow(
        program=program,
        site_path=site if site.is_file() else None,
        procedure_path=procedure if procedure.is_file() else None,
        check_db=args.check_db,
        workflow_name=args.workflow_name,
    )
    print(json.dumps(result, indent=2))
    return 0 if result.get("ok") else 1


def _cmd_provision(args: argparse.Namespace) -> int:
    from cfg.provision import (
        provision_all_published,
        provision_asset,
        provision_selected_from_site,
    )

    store = _open_store(args.store_dir)
    if args.selected_only:
        result = provision_selected_from_site(
            store,
            work_root=args.work_root,
            site_name=args.site,
            dry_run=args.dry_run,
        )
    elif args.name:
        result = provision_asset(
            store,
            args.name,
            work_root=args.work_root,
            version=args.version,
            dry_run=args.dry_run,
        )
    else:
        result = provision_all_published(store, args.work_root, dry_run=args.dry_run)
    print(json.dumps(result, indent=2))
    return 0


def _cmd_expand_endpoint(args: argparse.Namespace) -> int:
    from cfg.storage_expand import expand_storage_endpoint

    store = _open_store(args.store_dir)
    result = expand_storage_endpoint(
        store, args.name, prefix=args.prefix
    )
    print(json.dumps(result, indent=2))
    return 0


def _cmd_list(args: argparse.Namespace) -> int:
    store = _open_store(args.store_dir)
    rows = store.list(args.kind, published_only=args.published_only)
    print(
        json.dumps(
            [
                {
                    "name": r.name,
                    "version": r.version,
                    "status": r.status,
                    "content_hash": r.content_hash,
                }
                for r in rows
            ],
            indent=2,
        )
    )
    return 0


def _cmd_get(args: argparse.Namespace) -> int:
    store = _open_store(args.store_dir)
    rec = store.get(
        args.kind,
        args.name,
        version=args.version,
        include_secret=args.include_secret,
    )
    if rec is None:
        print(f"not found: {args.kind}/{args.name}", file=sys.stderr)
        return 1
    payload: dict[str, Any] = {
        "kind": rec.kind,
        "name": rec.name,
        "version": rec.version,
        "status": rec.status,
        "content_hash": rec.content_hash,
        "document": rec.document,
        "extra": rec.extra,
    }
    if args.include_secret and rec.secret is not None:
        payload["secret"] = rec.secret
    print(json.dumps(payload, indent=2))
    return 0


def _cmd_set_study_group(args: argparse.Namespace) -> int:
    from cfg.study_membership import set_study_group

    store = _open_store(args.store_dir)
    result = set_study_group(
        store,
        args.study,
        role=args.role,
        label=args.label,
        list_filename=args.list_filename,
        version=args.version,
    )
    print(json.dumps(result, indent=2))
    return 0


def _cmd_set_study_group_members(args: argparse.Namespace) -> int:
    from cfg.study_membership import set_study_group_members

    store = _open_store(args.store_dir)
    members = json.loads(Path(args.file).read_text(encoding="utf-8"))
    if isinstance(members, dict):
        members = members.get("members") or members.get("items") or []
    result = set_study_group_members(
        store,
        args.study,
        role=args.role,
        label=args.label,
        members=members,
        version=args.version,
    )
    print(json.dumps(result, indent=2))
    return 0


def _cmd_list_study_groups(args: argparse.Namespace) -> int:
    from cfg.study_membership import list_study_groups

    store = _open_store(args.store_dir)
    print(json.dumps(list_study_groups(store, args.study, version=args.version), indent=2))
    return 0


def _cmd_list_study_group_members(args: argparse.Namespace) -> int:
    from cfg.study_membership import list_study_group_members

    store = _open_store(args.store_dir)
    print(
        json.dumps(
            list_study_group_members(
                store,
                args.study,
                role=args.role,
                label=args.label,
                version=args.version,
            ),
            indent=2,
        )
    )
    return 0


def _cmd_materialize_study_lists(args: argparse.Namespace) -> int:
    from cfg.study_membership import materialize_study_membership

    store = _open_store(args.store_dir)
    result = materialize_study_membership(
        store, args.work_root, study_name=args.study
    )
    print(json.dumps(result, indent=2))
    return 0


def _cmd_render_mermaid(args: argparse.Namespace) -> int:
    from domain.mermaid import run_cli

    return run_cli(args)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="goliath-cfg", description="Configuration registry CLI")
    p.add_argument(
        "--store-dir",
        default=None,
        help="File-backed cfg store (default: $GOLIATH_CFG_STORE or /work/goliath/cfg-store)",
    )
    sub = p.add_subparsers(dest="command", required=True)

    s = sub.add_parser("import-fs", help="Import repo/work artifacts into cfg store")
    s.add_argument("--repo-root", default=None)
    s.add_argument("--work-root", default="/work")
    s.add_argument("--draft", action="store_true")
    s.set_defaults(func=_cmd_import_fs)

    s = sub.add_parser("upsert", help="Upsert a JSON document into cfg")
    s.add_argument("kind")
    s.add_argument("--file", required=True)
    s.add_argument("--name", default=None)
    s.add_argument("--version", default="1")
    s.add_argument("--draft", action="store_true")
    s.add_argument("--publish", action="store_true")
    s.add_argument("--credential-name", default=None)
    s.add_argument("--provider", default=None)
    s.add_argument("--study-id", default=None)
    s.set_defaults(func=_cmd_upsert)

    s = sub.add_parser("materialize", help="Write published cfg objects onto /work")
    s.add_argument("--work-root", default="/work")
    s.add_argument("--runtime-bundle-domain", default=None)
    s.add_argument("--site-name", default=None)
    s.set_defaults(func=_cmd_materialize)

    s = sub.add_parser("publish-program", help="Compile DomainProgram and materialize")
    s.add_argument("name")
    s.add_argument("--version", default="1")
    s.add_argument("--repo-root", default=None)
    s.add_argument("--work-root", default="/work")
    s.add_argument("--deploy-db", action="store_true")
    s.set_defaults(func=_cmd_publish_program)

    s = sub.add_parser(
        "sync-actions",
        help="Seed wf.workflow_action + wf.data_type from the action catalog (cfg.action_definition retired)",
    )
    s.add_argument("--repo-root", default=None)
    s.add_argument("--from-json", action="store_true", help="Ignored (compat); always seeds wf")
    s.add_argument("--seed-wf", action="store_true", help="Ignored (compat); always seeds wf")
    s.add_argument("--draft", action="store_true", help="Ignored (compat)")
    s.set_defaults(func=_cmd_sync_actions)

    s = sub.add_parser(
        "sync-library-presets",
        help="Sync enrichment library presets from the committed registry into cfg",
    )
    s.add_argument("--repo-root", default=None)
    s.add_argument("--draft", action="store_true")
    s.set_defaults(func=_cmd_sync_library_presets)

    s = sub.add_parser(
        "scaffold-action",
        help="Scaffold client stubs from git catalog (or --define); seed wf via sync-actions",
    )
    s.add_argument("name")
    s.add_argument("--version", default="1")
    s.add_argument("--repo-root", default=None)
    s.add_argument(
        "--define",
        action="store_true",
        help="Scaffold without requiring a catalog entry (in-memory stub only)",
    )
    s.add_argument("--capability", default=None)
    s.add_argument("--force", action="store_true")
    s.add_argument("--draft", action="store_true", help="Ignored (compat)")
    s.add_argument(
        "--no-pydantic",
        action="store_true",
        help="Skip generating task_models Pydantic stub",
    )
    s.add_argument(
        "--no-program-snippet",
        action="store_true",
        help="Skip DomainProgram step snippet",
    )
    s.set_defaults(func=_cmd_scaffold_action)

    s = sub.add_parser(
        "verify-workflow",
        help="Verify DomainProgram graph (IF/orphans/catalog) + optional site bake/DB",
    )
    s.add_argument(
        "--program",
        default="workflow_engine/domain/fixtures/sample_prep.program.json",
        help="DomainProgram JSON path",
    )
    s.add_argument("--repo-root", default=None)
    s.add_argument(
        "--site",
        default=None,
        help="Site manifest for reference bake check (default: /work/site/site.json)",
    )
    s.add_argument(
        "--procedure",
        default=None,
        help="Procedure JSON whose actionConfig overlays site (default: application DEFAULT_VERIFY_PROCEDURE)",
    )
    s.add_argument(
        "--check-db",
        action="store_true",
        help="Compare compiled ACTION nodes to active PostgreSQL wf.workflow_version",
    )
    s.add_argument(
        "--workflow-name",
        default=None,
        help="wf.workflow_def.name for --check-db (default: compiled name)",
    )
    s.set_defaults(func=_cmd_verify_workflow)

    s = sub.add_parser(
        "link-site-assets",
        help="Bind site reference_selection pins via cfg.cfg_repo_link_site_asset",
    )
    s.add_argument("--site", default="default")
    s.add_argument("--version", default=None, help="Site version (default: store record)")
    s.add_argument(
        "--deploy-db",
        action="store_true",
        help="Call cfg.cfg_repo_link_site_asset on the gateway database (required to fill the SQL grid)",
    )
    s.set_defaults(func=_cmd_link_site_assets)

    s = sub.add_parser("provision-assets", help="Run reference_asset provision recipes")
    s.add_argument("--name", default=None, help="Asset name (omit to provision all published)")
    s.add_argument("--version", default=None, help="Asset version (with --name)")
    s.add_argument(
        "--selected-only",
        action="store_true",
        help="Provision assets pinned by site reference_selection only",
    )
    s.add_argument("--site", default="default", help="Site name for --selected-only")
    s.add_argument("--work-root", default="/work")
    s.add_argument("--dry-run", action="store_true")
    s.set_defaults(func=_cmd_provision)

    s = sub.add_parser("expand-endpoint", help="Expand storage endpoint + credential to wire JSON")
    s.add_argument("name")
    s.add_argument("--prefix", default=None)
    s.set_defaults(func=_cmd_expand_endpoint)

    s = sub.add_parser("list", help="List cfg objects of a kind")
    s.add_argument("kind")
    s.add_argument("--published-only", action="store_true")
    s.set_defaults(func=_cmd_list)

    s = sub.add_parser("get", help="Get one cfg object")
    s.add_argument("kind")
    s.add_argument("name")
    s.add_argument("--version", default=None)
    s.add_argument("--include-secret", action="store_true")
    s.set_defaults(func=_cmd_get)

    s = sub.add_parser(
        "set-study-group",
        help="Define a study analysis group (control/disease) and CSV list filename",
    )
    s.add_argument("study", help="cfg.study name")
    s.add_argument("--role", required=True, choices=["control", "disease"])
    s.add_argument("--label", required=True)
    s.add_argument("--list-filename", required=True, help="e.g. healthy_b.csv")
    s.add_argument("--version", default=None)
    s.set_defaults(func=_cmd_set_study_group)

    s = sub.add_parser(
        "set-study-group-members",
        help="Replace group members from portal.Samples (JSON array)",
    )
    s.add_argument("study")
    s.add_argument("--role", required=True, choices=["control", "disease"])
    s.add_argument("--label", required=True)
    s.add_argument(
        "--file",
        required=True,
        help='JSON array of {portalSampleId, labSampleId?, processingSampleKey?, ...}',
    )
    s.add_argument("--version", default=None)
    s.set_defaults(func=_cmd_set_study_group_members)

    s = sub.add_parser("list-study-groups", help="List analysis groups for a study")
    s.add_argument("study")
    s.add_argument("--version", default=None)
    s.set_defaults(func=_cmd_list_study_groups)

    s = sub.add_parser("list-study-group-members", help="List enrolled samples in a group")
    s.add_argument("study")
    s.add_argument("--role", required=True, choices=["control", "disease"])
    s.add_argument("--label", required=True)
    s.add_argument("--version", default=None)
    s.set_defaults(func=_cmd_list_study_group_members)

    s = sub.add_parser(
        "materialize-study-lists",
        help="Write membership CSVs and sync study sample_paths under /work",
    )
    s.add_argument("--work-root", default="/work")
    s.add_argument("--study", default=None, help="Limit to one study name")
    s.set_defaults(func=_cmd_materialize_study_lists)

    from domain.mermaid import add_cli_arguments as add_mermaid_cli_arguments

    s = sub.add_parser(
        "render-mermaid",
        help="Render DomainProgram JSON fixtures as Mermaid flowcharts or Markdown catalogs",
    )
    add_mermaid_cli_arguments(s)
    s.set_defaults(func=_cmd_render_mermaid)

    return p


def main(argv: Optional[list[str]] = None) -> int:
    _ensure_import_paths()
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
