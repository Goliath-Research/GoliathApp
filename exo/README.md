# GoliathApp Exograph project (catalog-driven GraphQL & MCP façade)

Catalog-driven GraphQL and MCP façade over the `portal` semantic registry (`portal.semantic_namespace`, `portal.semantic_entity`, `portal.semantic_attribute`, `portal.semantic_relation`, `portal.semantic_request`) and session-authenticated `portal.sp_*` procedures.

`src/index.exo` and `src/semantic.ts` are **generated** by `goliath-exograph-gen` from `schemas/semantic/catalog.json` (and, in descendant applications, from merged platform + child catalog JSON files). Do not edit them by hand.

## Regenerating and drift check

```bash
# Regenerate from GoliathApp's semantic catalog
goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo

# Verify committed exo/ matches the catalog (enforced in CI)
goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo --check
```

Descendant apps pass multiple `--catalog` flags (platform catalog + child catalog) to emit their domain entity types, relation traversal queries, and Meta-backed mutations alongside the core platform schema.

## Security & G1 parity

- Connect as `goliath_portal` through `EXO_POSTGRES_URL` with `sslmode=verify-full` in production.
- Do **not** set `EXO_POSTGRES_READ_WRITE` (the `@postgres` module stays read-only).
- Align `EXO_JWT_SECRET` (and `GOLIATH_EXOGRAPH_JWT_SECRET` in `apps/platform-host`) with portal session JWT signing. Every `SemanticRuntime` query and mutation enforces `@access(PortalAuthContext.session_token != "")` and forwards `session_token` to `portal.sp_run_semantic_request`, `portal.sp_session_list_semantic_relations`, or `portal.sp_session_meta_obj_*`.
- Attributes marked `sensitivity = "restricted"` (G1) are emitted with `@access(false)` on Exograph DTO fields, stripped from runtime query responses, and rejected on plaintext mutations so ciphertext never leaks and step-up/vault boundaries stay intact.

Example:

```bash
export EXO_POSTGRES_URL='postgres://goliath_portal:SECRET@db.example.com:5432/goliath?sslmode=verify-full&sslrootcert=/etc/ssl/certs/ca.pem'
export EXO_JWT_SECRET='…'
third_party/vendor/exograph/0.29.1/linux-x86_64/exo-server
```

MCP profile `semantic_read` is defined in `exo.toml` (`execute_query_semantic_read`, read-only with mutations excluded).

## Build / test

```bash
python3 scripts/fetch_third_party.py
goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo --check
(cd exo && ../third_party/vendor/exograph/0.29.1/linux-x86_64/exo build)
```

## Connecting `apps/platform-host`

Set `GOLIATH_EXOGRAPH_URL` (`https://...`, or loopback `http://localhost:...`) and `GOLIATH_EXOGRAPH_JWT_SECRET` in `apps/platform-host` to route `/api/portal/semantic/run` and `/api/portal/semantic/relations` through Exograph. When `GOLIATH_EXOGRAPH_URL` is unset, `apps/platform-host` falls back cleanly to direct `portal.sp_*` calls over PostgreSQL. See [docs/semantic-extensions.md](../docs/semantic-extensions.md) for full details.
