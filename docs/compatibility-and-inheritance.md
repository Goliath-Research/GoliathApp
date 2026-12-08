# Compatibility and inheritance policy

GoliathApp is the platform that every Goliath child application inherits. This page states what a child application gets, how it can
follow GoliathApp without pinning a commit, and the rules GoliathApp follows so
that following it is safe.

## What a child application inherits

Everything in the platform schema and packages, including every control listed in the
[security contract](#security-contract): MFA assurance, step-up, field
sensitivity, audited reads, the access, storage, deletion and history ledgers,
break-glass, incidents, error codes, closed output schemas, worker IP binding,
single-use enrollments, the restore drill, CSP, verify-full TLS, credential
references, retention, ledger anchors, least-privilege role grants and UTC
timestamps. A child application cannot switch these off. It can extend them, for
example by setting `AuditReads` on its own classes or registering its own ledgers
with `portal.sp_ledger_register`.

Opt-in features are switched on by the child application through the extension
surface below (its own action catalogs, Meta classes, semantic entities, registries
and hooks).

## Following GoliathApp without pinning a commit

A child application may track `main` or a release line. It should assert
**capabilities** instead of pinning a commit:

1. Depend on the `goliath-gateway` package by version range, for example
   `goliath-gateway>=1.0,<2`, or track `main` in CI.
2. Assert the security contract in CI against the database it deploys, choosing a
   minimum contract version and the features it relies on:

   ```python
   from goliath_app.security.contract import assert_security_contract

   assert_security_contract(run_sql, min_version="1.0.0",
                            required_features=["audit_reads", "access_ledger", "role_grants"])
   ```

   or in SQL (for example at the end of the child's schema apply):

   ```sql
   SELECT portal.fn_security_contract_assert('1.0.0', ARRAY['audit_reads', 'access_ledger']);
   ```

   `run_sql` runs one statement and returns its value as text (`psql -At` style).
   The Python helper also runs every database check of the requested features.
3. Use only the stable extension surface. Anything else is internal and may change
   in a minor release.

A child that still pins a commit (for example in
`.goliath/goliathapp_portal_baseline.ref`) is not broken by changes on `main` until
it moves the pin. When it moves the pin, its CI runs the contract assertion above.

## Versioning

GoliathApp follows semantic versioning for two things: the package and the security
contract.

| Change | Package | Security contract |
|--------|---------|-------------------|
| New feature, new check, new extension point | minor | minor |
| Bug fix, documentation | patch | patch (or none) |
| Removing or changing the meaning of an extension point | major | — |
| Removing or weakening a security check | major | major, with an approved `changes` entry |

## Deprecation rules

- A deprecated extension point keeps working for at least one minor release and logs
  a deprecation warning that names its replacement.
- Removal happens only in a major release and is listed in the release notes with the
  replacement and the date.
- Security controls are never deprecated silently. Retiring one is a major contract
  change (below).
- Application-specific names never enter the platform. Where an application needs a
  name, the platform provides a registry or a hook (see below) and the application
  registers the name.

## Stable extension surface

### Python entry points

| Group | Purpose |
|-------|---------|
| `goliath.action_catalogs` | Typed action catalogs (`ActionSpec`) |
| `goliath.application_profiles` | One application module; the attributes it may define are listed in `domain.application_extension.EXTENSION_ATTRIBUTES` |
| `goliath.auth_providers` | Identity provider resolution |
| `goliath.execution_scope_hooks` | Execution-scope enrichment |
| `goliath.foreach_bundle` | FOREACH content-addressed reuse bundles |
| `goliath.key_providers` | Extra or replacement field-encryption key providers (`platform/KeyProvider` subclasses) |
| `goliath.secret_providers` | Extra or replacement secret providers (`platform/SecretProvider` subclasses) |

`EXTENSION_ATTRIBUTES` includes the profile hooks (`load_profile`,
`seed_pipeline_scope_flags`, `context_modality`, ...), `REFERENCE_SELECTION_RESOLVERS`
(objects implementing `cfg.reference_selection.ReferenceSelectionResolver`),
`LIBRARY_PRESET_REGISTRY`, `IMPORT_PATHS`, `ACTION_OUTPUT_DIR_RULES`,
`verify_site_bake`, `DEFAULT_VERIFY_PROCEDURE` and `DEFAULT_SITE_EXAMPLE`. Reading
any other attribute through `application_extension_attr` raises, so the list is the
contract.

### Database registries an application seeds

| Registry | What the application registers |
|----------|--------------------------------|
| `cfg.reference_asset_role` | Site reference-asset roles (FK from `cfg.site_reference_asset.asset_role`) |
| `"Contract"."ProcessPackModalities"` | Process-pack modalities it sells, name patterns, an optional default. Inference returns NULL when nothing matches, and start-run entitlement fails closed |
| `portal.guardrail_required_path` | The guardrail paths a site must carry. With none registered the site guardrail editor refuses to publish |
| `wf.pipeline_stage_map` | Stage rows for its action-name prefixes |
| `portal.ledger_registry` (via `portal.sp_ledger_register`) | Its own append-only ledgers |
| `cfg.storage_endpoint`, `cfg.credential`, `cfg.storage_profile`, `portal.resource_profile` | Its sites' storage. The platform seeds none |
| `portal.key_provider_kind` | Extra key provider kinds and whether each may run in production (`local` never may). FK from `portal.data_key.provider_kind` |
| `portal.ledger_anchor_target_kind` | Extra external anchor targets. FK from `portal.ledger_anchor.target_kind` |

Seeds are idempotent (`INSERT ... ON CONFLICT DO NOTHING` or `DO UPDATE`) and run
after the platform schema apply.

### Neutral data keys

- Study storage: `cfg.study.document_json.storage.inputSourceEndpointId` and
  `sampleDestinationEndpointId`, read and written through `portal.sp_get_study_storage`
  and `portal.sp_set_study_storage` (`input_source_*` columns).
- Storage profiles: any `<role>StorageEndpoint` key expands to `<role>Storage` in
  `cfg.storage_expand.expand_storage_profile`.
- Node input display URI: `portal.fn_node_input_source_uri` picks the first
  `<role>Storage` or `<role>Source` object with a `uri`, then `sourceUri`, then `uri`.

### Environment

The platform reads `GOLIATH_*` variables only. A deployment that still uses an older
prefix opts in with `GOLIATH_LEGACY_ENV_PREFIXES=ACME` (then `ACME_WORK_ROOT`,
`/etc/acme/arc.env`, `site/acme_site.json` and `default_acme_site.json` are accepted
with a deprecation warning) or with explicit pairs in
`GOLIATH_LEGACY_ENV_ALIASES="GOLIATH_DATABASE_URL=ACMEPIPELINE_DB"`.
`GOLIATH_SITE_CONFIG` names an explicit site manifest and
`GOLIATH_DEFAULT_SITE_TEMPLATE` an application default site template for
`scripts/init_work_layout.sh`.

Vault selection is environment only: `GOLIATH_KEY_PROVIDER` and
`GOLIATH_SECRET_PROVIDER` (default `openbao`), the `GOLIATH_OPENBAO_*` settings, and
`GOLIATH_DB_CREDENTIAL_ROLE` for issued database logins. See
[OpenBao runbook](security/openbao-runbook.md).

## Security contract

The contract lives in `goliath_app/security/contract/contract.json`. Each feature
lists typed checks:

| Check type | Proves |
|------------|--------|
| `sql_object`, `sql_column` | A function, procedure, table or column exists |
| `ledger` | A table is a registered hash-chained ledger with insert, update/delete and truncate guards |
| `no_execute`, `no_public_execute` | A role (or PUBLIC) cannot execute matching functions |
| `prosrc_contains`, `sql_true` | A function body or a query still enforces a rule |
| `source_contains`, `file_exists` | A source invariant (CSP header, verify-full default, ...) |
| `test_exists` | The guarding test still exists (every feature needs one) |

`contract.lock.json` stores a fingerprint of every check. CI
(`workflow_engine/tests/test_security_contract.py`) fails when:

- any check fails against a freshly applied database or the repository;
- the lock is stale (run `goliath-security-contract --write-lock`);
- compared with the pull request's base branch, a check was removed or changed
  without a `changes` entry (feature, check, kind, contract version, reason,
  `approved_by`, `approval_ref`) and a major version bump;
- checks were added without at least a minor version bump;
- `platform_security_contract.sql` publishes a different version or feature list.

The contract files are owned in `.github/CODEOWNERS`, so a contract change needs the
owner's review.

### Adding a feature

1. Add the feature to `contract.json` with `description`, `since`, its checks and at
   least one `test_exists` check.
2. Bump the minor version, add the feature to `platform_security_contract.sql`, and
   run `goliath-security-contract --write-lock`.

### Retiring or weakening a check

Only with the security owner's approval: remove or change the check, add a `changes`
entry, bump the major version, update the SQL file and rewrite the lock. Child
applications that assert the old major version then fail loudly, never silently.
