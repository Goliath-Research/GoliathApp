# Enterprise security groundwork plan

**Status:** Implemented across Phases 0–4 (`W3–W19` plus generic cloud-storage access auditing in `portal.storage_access_audit`; `W1` partial and `W2` CSP report-only — see Section 6 Rollout status). Section 1 preserves the original baseline assessment at `383b469`; Section 6 records the owner decisions and rollout status.
**Written:** 2026-12-07 (UTC), against `main` at `383b469`. Every citation below was re-checked against
that commit.

GoliathApp is the platform that every child application inherits. This plan lists the security
groundwork the platform should ship so that **any** child app *could* later meet the technical
safeguards of the HIPAA Security Rule (45 CFR 164.312) and common enterprise expectations, without
re-architecting.

**What this plan does not decide.** Whether any child app will ever store protected health information
(PHI) is an open owner decision (see [Owner decisions](#6-owner-decisions-and-implementation-status)). Every work item
below is useful either way: for a child app that never holds PHI it is ordinary enterprise hardening; for
one that does, it is the platform half of the safeguards. The plan stays generic: it names no child app,
no domain tables and no domain data.

## Ground rules

These rules apply to every work item.

- **Everything is a Meta class or object; actions are class methods.** New capabilities are described as
  classes (with fields), objects (instances) and methods on those classes (`"Meta"."Methods"`, with
  `ImplKind` `sql`, `action` or `python`; `workflow_engine/sql_pg/meta_model_phase_a.sql:237-253`).
  Ledger rows stay ledger rows, as today's audit ledgers do; a class may expose a ledger read-only.
- **`platform/*` is God Architect-only.** Classes, fields and methods under `platform/*` are added or
  changed only by the God Architect (user 1), with the `god_architect` active role and
  `platform.model.architect` ([God Architect role](../platform-god-architect.md)). Child apps subclass
  in their own namespaces and never get platform schema write access.
- **No JSON typing.** No new screen may require an operator to type or paste JSON. Configuration uses the
  generated typed object editors (text, number, boolean, enum, reference pickers, date-time fields).
- **UTC everywhere.** Every new timestamp column is `timestamptz` with an `*_at_utc` / `*AtUtc` name
  ([History and audit](../history-and-audit.md#timestamps-are-stored-as-utc)).
- **No secrets in code, docs or logs.** No connection strings, keys, tenant ids or identity-provider
  subjects in the repository.
- **Official scripts only.** Database changes ship as idempotent files in `workflow_engine/sql_pg/`
  applied by `apply_schema.sh`, and platform data ships through the existing seed scripts
  ([Database population](../database-population.md)).
- **Out of scope:** upgrading Next.js (stays on the version pinned in `apps/platform-host/package.json`),
  and any change to repositories other than GoliathApp.

## 1. Current state

### 1.1 Mapping to 45 CFR 164.312 technical safeguards

R = required implementation specification, A = addressable. HHS proposed in January 2025 to make most
addressable specifications (including encryption and multi-factor authentication) required; check the
status of that rulemaking when the PHI decision is made. This plan treats MFA and encryption as required
either way.

| Safeguard | Implemented in GoliathApp today | Gap |
|-----------|---------------------------------|-----|
| **(a)(1) Access control** | Layered RBAC: object deny/allow, class rules walking ancestors, then global role permissions (`docs/platform-layered-security.md:5-12`, `workflow_engine/sql_pg/portal_layered_security_enforcement.sql`). Single active role per session; `platform/*` reserved to God Architect. Database roles `goliath_portal` / `goliath_gateway` are execute-only (`workflow_engine/sql_pg/database_gateway_roles.sql`). Workers never connect to PostgreSQL (`docs/database-population.md:5`). | No read-access audit; no sensitivity designation on fields. |
| (a)(2)(i) Unique user identification — R | `platform/User` bound to an external identity by issuer + subject; existing identities are never re-bound to a different subject; mismatches rejected with GS403; links recorded in `portal.external_identity_link_audit` (`docs/platform-layered-security.md:20-27`). | — |
| (a)(2)(ii) Emergency access procedure — R | None. | No break-glass role. |
| (a)(2)(iii) Automatic logoff — A | Portal sessions: idle 1800 s, absolute 43200 s (`workflow_engine/sql_pg/rbac_session_tokens.sql:57-58`, `workflow_engine/sql_pg/portal_session_api.sql:19,29`); sliding cookie refresh (`apps/platform-host/src/middleware.ts:14-37`). | — |
| (a)(2)(iv) Encryption and decryption — A | None at field level. `pgcrypto` is installed (`workflow_engine/sql_pg/meta_model_phase_b.sql:4`) but used only for `digest()` hashing (`workflow_engine/sql_pg/portal_study_ops_api.sql:183`), not encryption. Stored credentials are plaintext `jsonb` (`workflow_engine/sql_pg/cfg_registry_tables.sql:73-86`). | Field-level encryption and a key provider. |
| **(b) Audit controls** — R | Append-only, hash-chained ledgers for every platform audit table and the event plane (`workflow_engine/sql_pg/platform_history_ledger.sql:1-17,144-176,334-345,381-402`); every Meta object, value, link and scope change in `"Meta"."ObjValuesHistory"` (`workflow_engine/sql_pg/meta_objvalues_history.sql:1-18`); run transitions and worker leases in `wf.run_history` (`workflow_engine/sql_pg/wf_run_history_retention.sql:1-16`). | Writes only: reads are not recorded. No incident log. |
| **(c)(1) Integrity** | Ledger guards refuse UPDATE, TRUNCATE and unauthorized DELETE; authorized purges leave tombstones so the chain still verifies (`workflow_engine/sql_pg/platform_history_ledger.sql:5-8,41-58,144-176`). `portal.fn_ledger_verify` / `fn_ledger_verify_all` recompute chains. | A database owner can disable triggers. The threat model already says to store `fn_ledger_checkpoint()` output outside the database (`docs/history-and-audit.md:95-99`), but nothing automates it. |
| (c)(2) Mechanism to authenticate ePHI — A | Hash chains per ledger; `platform/ElectronicSignature` binds signer, meaning, time and a SHA-256 content hash to a record, requires re-authentication within 300 s, and signed records cannot be deleted or purged (`workflow_engine/sql_pg/platform_electronic_signatures.sql:1-15,312`). | Portal signing screens not built (`docs/history-and-audit.md:260-261`). |
| **(d) Person or entity authentication** — R | OIDC authorization code with PKCE S256, state and nonce (`apps/platform-host/src/server/auth/oidc.ts:11-21,31-36`). Portal and worker tokens are stored as SHA-256 hashes (`workflow_engine/sql_pg/portal_session_api.sql:97-102`, `workflow_engine/sql_pg/wf_worker_session_api.sql:186-187`). Workers: enrollment token + bearer session + enrolled source IP, locked after 3 failures (`workflow_engine/sql_pg/wf_worker_session_api.sql:189-210,287-297`, `workflow_engine/sql_pg/rbac_session_tokens.sql:61`). Dev login refused in production unless the E2E flag is set (`apps/platform-host/src/server/portal/env.ts:20-32`). | No MFA assurance: `amr` / `acr` are neither read nor stored (`apps/platform-host/src/server/auth/oidc.ts:37-58`). No step-up except the signature re-auth window. |
| **(e)(1) Transmission security** | Every Python database client requires `sslmode=verify-full` or `verify-ca` and refuses anything weaker (`goliath_worker/pg_tls.py:10-49`, `workflow_engine/rest/connection.py:44-75`, `docs/platform.md:43-45`); CI runs PostgreSQL with TLS and clients on `verify-full` (`.github/workflows/pr.yml`). Session cookie is `HttpOnly`, `SameSite=Lax`, `Secure` in production (`apps/platform-host/src/server/session/cookies.ts:11-32`). | Updated for `322e95d`: the platform host now defaults to `sslmode=verify-full` and refuses weaker modes, including in override URLs (`apps/platform-host/src/server/product/pg-tls.ts`); the worker client requires `https://` except loopback with `GOLIATH_ALLOW_INSECURE_LOOPBACK_API=1` (`goliath_worker/platform_env.py`); HSTS is sent in production (`apps/platform-host/src/server/http/security-headers.ts`). Still open: the gateway serves plain HTTP on loopback, and the TLS terminator expected in front of it is not documented. |
| (e)(2)(i) Integrity controls — A | TLS where used; hash chains for stored history. | Same as (e)(1). |
| (e)(2)(ii) Encryption — A | As (e)(1). | Same as (e)(1). |

### 1.2 Enterprise basics

| Area | State |
|------|-------|
| Least privilege in the database | Execute-only gateway and portal roles; semantic registration revoked from `goliath_portal` (`docs/database-population.md:103-108`). |
| Separation of platform authority | God Architect role, last-grant protection, `portal.god_architect_audit` ledger ([God Architect role](../platform-god-architect.md)). |
| Secrets in worker payloads | `azure_key_vault` and `encrypted_file` credentials travel as references only; every other auth mode is copied into task JSON (`workflow_engine/cfg/storage_expand.py:45-67`). `cfg.credential` is deliberately not mirrored into Meta, so its secrets never reach `"Meta"."ObjValuesHistory"` (`workflow_engine/sql_pg/wf_cfg_catalog_meta.sql:4`). |
| Retention | Generic authorized-purge mechanism with tombstones in the ledger core; one policy class, `platform/RetentionPolicy` with `RetentionDays`, `LegalHold` and method `PurgeExpiredRuns`, covering workflow runs only (`workflow_engine/sql_pg/wf_run_history_retention.sql:222-256`). |
| HTTP security headers | None: `apps/platform-host/next.config.ts` sets no `headers()`, and `apps/platform-host/src/middleware.ts` only manages the product header and session cookie. |
| Gateway listener | Plain HTTP on `127.0.0.1:8080` by default (`docs/platform.md:47`); TLS termination is left to the deployment and not documented. |
| CI security scanning | None. `.github/` holds only `pages.yml`, `pr.yml` and a Mosquitto config: no CodeQL, Dependabot, secret scanning, `pip-audit`, `npm audit` or SBOM. |
| Backup and restore | Only "take a provider backup branch before migrating" steps (`docs/deploy-nav-tree-migration.md:21-30`, `docs/platform-security-meta.md:31`); no restore runbook, no restore drill. |

### 1.3 Corrections to the input audit

The input audit (read-only, 2026-12-07, same commit) was checked claim by claim. Most claims hold. These
did not, or needed narrowing:

| Audit claim | What the code shows |
|-------------|---------------------|
| No retention for ledgers | The ledger core already supports authorized purges with tombstones for **every** ledger (`workflow_engine/sql_pg/platform_history_ledger.sql:5-8,41-58`). What is missing is a policy and method for anything other than workflow runs, and crypto-shredding. |
| Platform DB `sslmode=prefer` (implying the stack) | Only the Next.js platform host. The Python gateway and clients already refuse unverified TLS (`goliath_worker/pg_tls.py:10-49`). The host also passes a full override URL through without checking its `sslmode` (`apps/platform-host/src/server/product/portal-db.ts:22-25`). |
| `GATEWAY_REQUIRE_ENTRA` does not gate worker routes | It gates **nothing**: it is parsed (`workflow_engine/rest/auth.py:42,57`) but never read by `authorize_request` (`workflow_engine/rest/auth.py:233-283`). |
| IP-bind / attestation flags default `False` | True for the gateway cluster checks (`workflow_engine/rest/auth.py:45-46,60-61`), and even when enabled they pass when the cluster has no CIDRs or Arc id (`workflow_engine/rest/auth.py:187-203,222-227`). Per-token enrolled-IP binding in SQL is **always on** (`workflow_engine/sql_pg/wf_worker_session_api.sql:203-210`). |
| Worker failure path `runner.py:262-270` submits `str(exc)`; output schemas allow `stdout_tail` and `domainSample: Any` | Not in GoliathApp: neither `runner.py` here is longer than 130 lines, and neither name occurs in this repository. These are child-app findings. The platform-level equivalents: `GoliathClient.fail_task` forwards any free-text `error_message` (`goliath_worker/client.py:374-389`); it is stored on the node execution and copied into the append-only `wf.run_history` (`workflow_engine/sql_pg/02_repository_api.sql:142-153`, `workflow_engine/sql_pg/wf_run_history_retention.sql:33`); the gateway returns raw exception text to callers on errors (`workflow_engine/rest/asgi.py:120-132`); `schemas/actions/platform_catalog.json` contains ten `additionalProperties: true` entries. |
| `pgcrypto` unused | Installed and used for hashing; not used for encryption (see 1.1). |
| Credentials expanded into task payloads | True only for non-vault auth modes (see 1.2). |
| No external anchoring | Not automated, but already documented as an operator practice (`docs/history-and-audit.md:95-99`). |

## 2. Gaps ranked by risk

Ranked by likelihood × impact for a child app that holds sensitive data, and by how hard the gap is to
fix after such data exists. **Ordering note:** `"Meta"."ObjValuesHistory"` keeps every value ever written,
append-only. Any sensitive value stored in plaintext before field-level encryption lands can only be
removed by purging history, so G2 must precede any sensitive data.

| # | Gap | Risk | Why |
|---|-----|------|-----|
| G1 | No MFA assurance (`amr` / `acr`) and no step-up | High | Account takeover with a password alone; required by the 2025 proposal and by most enterprise customers. |
| G2 | No field-level encryption; stored credentials plaintext and copied into task JSON | High | Database or backup exposure discloses everything; plaintext in history is permanent. |
| G3 | No read-access audit | High | 164.312(b) expects activity review; breach scoping is impossible without knowing who saw what. |
| G4 | Free-text error strings into an append-only ledger; raw exception text in gateway responses | High | Workers can leak data into history that cannot be redacted; internals leak to callers. |
| G5 | Platform host connects to PostgreSQL with `sslmode=prefer` | High | Silent downgrade or MITM on the portal's database path. |
| G6 | Worker client accepts `http://` gateway URLs; gateway TLS termination undocumented | Medium | Worker tokens and task payloads in cleartext on misconfiguration. |
| G7 | No HTTP security headers (HSTS, CSP, frame, referrer, content type) | Medium | Downgrade, clickjacking, script-injection blast radius. |
| G8 | `GATEWAY_REQUIRE_ENTRA` inert; cluster checks pass when unconfigured | Medium | Operators believe a control is on when it is not. |
| G9 | No break-glass access | Medium | Required (a)(2)(ii); without it, emergencies are handled with ad-hoc superuser access. |
| G10 | No incident / breach log | Medium | Breach assessment and notification deadlines cannot be evidenced. |
| G11 | No CI security scanning or SBOM | Medium | Vulnerable dependencies and committed secrets go unnoticed. |
| G12 | No tested backup and restore | Medium | Availability and integrity after loss are unproven. |
| G13 | Retention covers workflow runs only; no crypto-shredding | Medium | Cannot honour deletion obligations without breaking append-only history. |
| G14 | Ledger checkpoints not anchored externally | Low–Medium | An owner-level rewrite of a whole chain is detectable only if checkpoints exist elsewhere. |
| G15 | Signing screens not built | Low | Signatures exist in SQL; operators cannot use them yet. |

## 3. Phased implementation plan

Sizes: **S** = one SQL file or one module plus tests; **M** = a SQL file plus host or gateway changes and
end-to-end tests; **L** = cross-cutting (SQL, host, gateway, worker client), a migration on existing data,
and new verification functions. Every item ships its tests in CI and updates the relevant docs page.
"GA" marks items that add or change `platform/*` classes, which the God Architect (user 1) authors.

```mermaid
flowchart LR
  subgraph P0["Phase 0 - hygiene"]
    W1["W1 CI scanning"]
    W2["W2 Security headers"]
    W3["W3 Host DB verify-full"]
    W4["W4 HTTPS-only workers"]
    W5["W5 Gateway flag truth"]
  end
  subgraph P1["Phase 1 - identity and audit"]
    W6["W6 MFA assurance"]
    W7["W7 Step-up"]
    W8["W8 Read-access ledger"]
    W9["W9 Break-glass"]
    W10["W10 Incident log"]
  end
  subgraph P2["Phase 2 - data protection"]
    W11["W11 Key provider"]
    W12["W12 Field encryption"]
    W13["W13 Credential encryption"]
    W14["W14 Retention and shredding"]
    W15["W15 Ledger anchoring"]
  end
  subgraph P3["Phase 3 - workers"]
    W16["W16 Sanitized errors"]
    W17["W17 Structured outputs"]
    W18["W18 Worker binding defaults"]
  end
  subgraph P4["Phase 4 - operations"]
    W19["W19 Backup and restore"]
  end
  W6 --> W7
  W7 --> W9
  W8 --> W9
  W8 --> W10
  W11 --> W12
  W11 --> W13
  W12 --> W14
  W15 --> W19
  W14 --> W19
  W4 --> W18
  W5 --> W18
  W16 --> W17
```

### Phase 0 — hygiene (no data-model change)

**W1. CI security scanning** — size S. Depends on: nothing.

- Scope: add CodeQL (Python, JavaScript/TypeScript), Dependabot for pip, npm and GitHub Actions, GitHub
  secret scanning with push protection (repository setting, plus a documented check), `pip-audit` on
  `workflow_engine/pyproject.toml` dependencies, `npm audit --omit=dev` on the workspace, and a CycloneDX
  SBOM artifact per release. Dependabot must not propose a Next.js major upgrade (ignore rule).
- Acceptance: the PR workflow fails on a high or critical finding with no recorded exception; exceptions
  live in a reviewed allow-list file with an expiry date (UTC) per entry; the SBOM is attached to each
  release; a seeded test secret is blocked by push protection.

**W2. HTTP security headers** — size S. Depends on: nothing.

- Scope: `headers()` in `apps/platform-host/next.config.ts` (or the existing middleware) emitting
  `Strict-Transport-Security` (production only, `max-age` ≥ 1 year, `includeSubDomains`),
  `Content-Security-Policy` (nonce-based scripts, `frame-ancestors 'none'`, `object-src 'none'`, start in
  report-only for one release), `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  strict-origin-when-cross-origin`, `Permissions-Policy` denying unused features, and `Cache-Control:
  no-store` on `/app` and `/api` responses.
- Acceptance: a Playwright test asserts each header on `/login`, `/app` and one `/api` route; the
  existing E2E suite passes with CSP enforced; no Next.js version change.

**W3. Verified TLS from the platform host to PostgreSQL** — size S. Depends on: nothing.

- Scope: default `sslmode` to `verify-full` in `apps/platform-host/src/server/product/portal-db.ts`, refuse
  `disable`, `allow`, `prefer` and `require` (mirroring `goliath_worker/pg_tls.py`), apply the same check
  to override URLs, and support a CA bundle path setting. Applies to every registered product database.
- Acceptance: unit tests mirror `workflow_engine/tests/test_portal_db_tls.py`; host start-up fails with a
  clear message on a weaker mode; CI E2E runs against the TLS-enabled PostgreSQL service.

**W4. HTTPS-only worker gateway URLs** — size S. Depends on: nothing.

- Scope: `goliath_worker/platform_env.py` and `GoliathClient` reject non-`https` base URLs, except
  loopback hosts when an explicit development flag is set; document the expected TLS terminator in front
  of the gateway (it binds to loopback by default).
- Acceptance: tests cover `https` accepted, `http` to a non-loopback host refused, loopback allowed only
  with the flag; the worker protocol doc states the rule.

**W5. Gateway flags tell the truth** — size S. Depends on: nothing.

- Scope: either implement `GATEWAY_REQUIRE_ENTRA` (validate an Entra-issued token on the routes it is
  meant to protect) or remove it and log a start-up error when it is set (owner decision D7). When
  `GATEWAY_WORKER_IP_BIND` or `GATEWAY_REQUIRE_ARC_ATTEST` is on, a cluster with no CIDRs or Arc id is
  refused instead of passed.
- Acceptance: tests in `workflow_engine/tests/test_gateway_auth.py` cover each flag on and off, including
  the unconfigured-cluster case.

### Phase 1 — identity and audit

**W6. MFA assurance from the identity provider** — size M. GA. Depends on: nothing.

- Meta: add fields to the identity provider record (`RBAC.IdentityProviders`, modelled as a `platform/*`
  class if it is not already): `RequiredAmr` (text list, for example `mfa`), `RequiredAcr` (text list),
  `MaxAuthAgeSeconds`, `AssuranceMode` (enum: `token_claims`, `idp_policy_attested`, `none`). Each scope's
  provider link uses these fields.
- Scope: `exchangeOidcCallback` reads `amr`, `acr` and `auth_time`, stores them in the auth snapshot and
  on the session, and refuses the sign-in when the provider requires claims that are missing. Some
  identity providers do not put MFA evidence in the ID token; `idp_policy_attested` records that MFA is
  enforced by the provider's own policy, and is shown as weaker in the security panel.
- Acceptance: E2E tests with a mock OIDC provider cover accepted, missing-claim refused, and
  `auth_time` too old; the session row carries the assurance values; `portal.security_admin_audit` records
  changes to the policy fields.

**W7. Step-up for sensitive methods** — size M. GA. Depends on: W6.

- Meta: a boolean `RequiresStepUp` and an integer `StepUpMaxAgeSeconds` on method metadata (`"Meta"."Methods"`),
  so any class method (for example `platform/RoleGrant.Grant`, `platform/RetentionPolicy.PurgeExpiredRuns`,
  break-glass activation, key destruction) can demand a fresh, MFA-asserted sign-in. Reuse the signature
  re-auth pattern (`RBAC.Sessions.AuthenticatedAtUtc`, `portal_signature_reauth_seconds`).
- Scope: the session method dispatcher checks the flag; the host sends the user through OIDC with
  `prompt=login` / `max_age` and the required `acr_values`, then retries the call.
- Acceptance: a flagged method fails with a distinct error code without fresh authentication and succeeds
  after it; the step-up event is recorded in the active-role or security ledger.

**W8. Read-access audit ledger** — size L. GA. Depends on: nothing (W12 later reuses the sensitivity field).

- Meta: a `Sensitivity` attribute on class fields (`"Meta"."Fields"`; enum `none`, `internal`, `sensitive`,
  `restricted`) and an `AuditReads` boolean on classes, inherited by subclasses. A read-only class
  `platform/AccessAuditEntry` exposes the ledger in the generic grid.
- Scope: a new ledger `portal.access_audit` registered with `portal.sp_ledger_register`. The portal's
  session read functions (object detail, grids, exports, point-in-time history reads, semantic requests)
  append one row per call: actor user, session, active role, scope, class, object ids (an array for grid
  pages), method or route, break-glass grant id if any, and time (UTC). No field values. Child apps
  inherit this by setting `AuditReads` on their classes.
- Acceptance: reading an audited object writes exactly one entry; a grid page writes one entry listing
  the ids shown; non-audited classes write none; the ledger verifies with `portal.fn_ledger_verify`; a
  load test bounds the overhead; a filtered "who accessed this object" view exists for security admins.

**W9. Break-glass access** — size M. GA. Depends on: W7, W8.

- Meta: `platform/BreakGlassGrant` with fields `Grantee`, `Scope`, `Justification` (required text),
  `StartsAtUtc`, `ExpiresAtUtc` (capped by policy), `ReviewOutcome` (enum), `Reviewer`, `ReviewedAtUtc`.
  Methods: `Activate` (requires step-up and a justification of minimum length), `Revoke`, `Review`, and
  `ExpireDue` (scheduled). A role `break_glass` with a narrow permission set; it never includes
  `platform.model.architect`.
- Scope: activation creates a time-boxed grant, notifies security admins (in-portal queue; outbound
  notification optional), and tags every read and write in the window with the grant id. Unreviewed
  grants older than a policy period appear in an overdue list.
- Acceptance: no access after expiry; every action in the window carries the grant id in the audit
  ledgers; review is mandatory and the reviewer cannot be the grantee; all of it is visible through typed
  forms.

**W10. Incident and breach log** — size M. GA. Depends on: W8.

- Meta: `platform/SecurityIncident` with `DiscoveredAtUtc`, `ReportedBy`, `Category` (enum), `Severity`,
  `AffectedClasses`, `AffectedObjectCount`, `RiskAssessment` (text, following the four-factor breach
  assessment), `IsReportableBreach`, `NotificationDeadlineUtc` (computed from discovery), `Status`.
  Methods: `Open`, `Triage`, `AttachAccessEvidence` (pulls the matching `portal.access_audit` rows by
  object and time window), `RecordNotification`, `Close`. History comes from `"Meta"."ObjValuesHistory"`.
- Acceptance: incidents cannot be deleted; status changes are attributed; the overdue-notification list
  is driven by `NotificationDeadlineUtc`; evidence attachment is reproducible from the ledger.

### Phase 2 — data protection

**W11. Pluggable key provider** — size L. GA. Depends on: nothing.

- Meta: abstract `platform/KeyProvider` with abstract methods `WrapKey`, `UnwrapKey`, `RotateKek` and
  `DestroyKey`, implemented by subclasses through `ImplKind = python`. Concrete providers ship as
  subclasses: a local provider for development and CI (key-encryption key from a mounted file, refused in
  production), and an adapter for the Azure Key Vault path the code already references
  (`workflow_engine/cfg/storage_expand.py:50-65`). This plan does not create any cloud resources; other
  key management services are further subclasses. `platform/DataKey` objects hold only the wrapped data
  key, provider reference, purpose, status and timestamps.
- Scope: envelope encryption: data keys never leave the application process unwrapped; the database
  never sees a key-encryption key; provider choice is a typed reference field, not configuration JSON.
- Acceptance: provider contract tests run against the local provider in CI; rotating the key-encryption
  key re-wraps data keys without re-encrypting data; a destroyed key cannot be unwrapped.

**W12. Field-level encryption for designated Meta properties** — size L. GA. Depends on: W11, W8's
`Sensitivity` field.

- Scope: fields marked `restricted` are encrypted before they reach `"Meta"."ObjValues"`, so
  `"Meta"."ObjValuesHistory"`, backups and replicas hold ciphertext only. Ciphertext carries the data-key
  id and algorithm (AES-256-GCM). Decryption happens only in authorized session read functions after the
  layered security check, and each decryption is a W8 audit event. Restricted fields are excluded from
  semantic search, sorting and class views, or served through a keyed blind index where equality lookup is
  needed. A migration encrypts existing values of newly designated fields and lists the plaintext history
  rows that remain (see the ordering note in section 2).
- Acceptance: a test asserts no plaintext of a restricted field appears in any table or ledger; ledgers
  still verify; generic editors work unchanged for authorized users and show a masked value otherwise.

**W13. Encrypted stored credentials** — size M. Depends on: W11.

- Scope: `cfg.credential.secret_json` is replaced by ciphertext plus a data-key reference; the expansion
  in `workflow_engine/cfg/storage_expand.py` stops copying concrete secrets into task JSON and issues
  short-lived, task-scoped credentials or references that workers resolve locally. Credentials stay out of
  Meta history; if `cfg.credential` becomes a catalog kind, only ciphertext fields are mirrored.
- Acceptance: no plaintext secret in the database, task payloads or run history (test scans claimed
  `input_json`); existing reference modes keep working; rotation is a method on the credential class.

**W14. Retention and crypto-shredding alongside append-only ledgers** — size L. GA. Depends on: W12.

- Meta: extend `platform/RetentionPolicy` with `AppliesToClass`, `Basis` (enum: age since creation, age
  since last change, end of relationship) and methods `PurgeExpiredObjects` and `ShredSubject`. Keep
  `LegalHold` and the electronic-signature block.
- Design: data keys are scoped per subject (or per object, per owner decision D4). **Purging** removes
  object rows through the existing authorized-purge path; ledgers keep tombstones, so chains verify.
  **Shredding** destroys the subject's data key: history rows are never modified, so every hash still
  verifies, but restricted values in history, replicas and backups become unreadable. Each shred is
  appended to a `portal.shred_ledger` (key id, policy, actor, time; no personal data). Because a backup
  restored from before the shred still holds the wrapped key, the restore runbook replays the shred ledger
  before the database is opened (W19).

```mermaid
flowchart LR
  A["Restricted field value"] -->|encrypt with data key| B["ObjValues ciphertext"]
  B --> C["ObjValuesHistory ciphertext - hash chained"]
  K["KeyProvider KEK"] -->|wraps| D["DataKey object"]
  D -.->|unwrap on authorized read| B
  S["ShredSubject method"] -->|DestroyKey| D
  S --> L["shred ledger entry"]
  C --> V["fn_ledger_verify still passes"]
```

- Acceptance: after `ShredSubject`, an authorized read returns "shredded" and `fn_ledger_verify_all`
  reports no problems; `PurgeExpiredObjects` respects `LegalHold` and signatures; a restore test proves
  replay re-destroys shredded keys.

**W15. External anchoring of ledger checkpoints** — size M. GA. Depends on: nothing.

- Meta: `platform/LedgerAnchorTarget` (kind enum: object storage with retention lock, signed timestamp
  authority, git repository; plus a reference to a stored credential) and `platform/LedgerAnchor`
  (checkpoint hash over all `fn_ledger_checkpoint()` rows, `TakenAtUtc`, target, receipt). Methods:
  `LedgerAnchorTarget.Anchor` (scheduled) and `LedgerAnchor.Compare` (verifies the current chains against
  a past anchor).
- Acceptance: a scheduled job anchors at least daily; `Compare` detects a rewritten chain in a test that
  disables triggers as the owner; missed anchors raise a W10 incident candidate.

### Phase 3 — worker hardening

**W16. Sanitized error strings** — size S. Depends on: nothing.

- Scope: `fail_task` sends an error code from a registered catalog (Meta `platform/wf/ErrorCode` objects:
  code, severity, fixed message) plus an optional message limited to a short, character-restricted length;
  the gateway rejects anything else. Gateway HTTP responses return fixed messages and a correlation id
  instead of `str(exc)` (`workflow_engine/rest/asgi.py:120-132`); details go to the server log only.
- Acceptance: tests show an exception containing arbitrary text never reaches `wf.run_history` or an
  HTTP response body; the error code catalog is editable through typed forms.

**W17. Structured outputs without free text** — size M. GA for platform action types. Depends on: W16.

- Scope: action output types must be closed (`additionalProperties: false`) and text fields must declare
  an enum, pattern or maximum length; `wf.sp_worker_submit_result` validates output against the action's
  output type and refuses unknown fields. Platform schemas that currently allow additional properties are
  tightened or marked exempt with a reason.
- Acceptance: the schema export check fails on an open schema without a recorded exemption; a submit
  with an extra field is refused.

**W18. Secure worker binding defaults** — size S. Depends on: W4, W5.

- Scope: gateway cluster IP-binding on by default (opt-out recorded on the cluster object, `wf.cluster`);
  attestation on by default for clusters that declare an attestation kind; enrollment tokens single-use
  with a short expiry; document key rotation for worker sessions.
- Acceptance: a fresh install refuses a worker outside its cluster CIDRs; opting out is audited.

### Phase 4 — operations

**W19. Tested backup and restore runbook** — size M. Depends on: W14 (shred replay), W15 (anchor
comparison).

- Scope: a new docs page with the runbook, plus a CI job that runs the "rebuild and restore" path against
  a disposable PostgreSQL. Backups: the hosting provider's point-in-time recovery as primary, plus a
  scheduled logical dump stored encrypted with retention lock as secondary; recovery-point and
  recovery-time objectives are owner decision D6.
- **Repopulating PostgreSQL uses only the official scripts.** For the App database, and for each child
  database (a child database starts from the same platform apply path):
  1. `bash workflow_engine/sql_pg/apply_schema.sh` (DDL; `ON_ERROR_STOP`; runs `validate_contract.py`).
  2. `python3 workflow_engine/sql_pg/seed_semantic_catalog.py`.
  3. `python3 workflow_engine/sql_pg/seed_action_catalog.py --use-db`.
  4. `psql -v ON_ERROR_STOP=1 -f workflow_engine/sql_pg/seed_platform_nav_tree.sql`.
  5. Child databases only: the child app's own official apply and seed scripts, in the order its
     repository documents, on top of steps 1–4.
  6. Restore tenant data from backup; organizations and RBAC come back with the data, or are
     bootstrapped through `portal.sp_organization_*` for a clean environment.
  7. Replay the shred ledger (W14), then run `portal.fn_ledger_verify_all()`, compare
     `portal.fn_ledger_checkpoint()` with the latest external anchor (W15), and run
     `portal.sp_security_meta_verify_production()`.
  No hand-written SQL is part of the path; anything a restore needs that the scripts do not provide is a
  bug in the scripts.
- Meta: `platform/RestoreDrill` (`PerformedAtUtc`, `BackupTakenAtUtc`, measured recovery time, result,
  findings) with method `Record`.
- Acceptance: a quarterly restore drill is recorded as a `platform/RestoreDrill` object with timings
  against the objectives; the CI job passes on every release.

## 4. What a child app adds itself

GoliathApp provides the mechanisms; a child app that handles sensitive data decides what is sensitive and
adds its own controls in its own namespace:

- **Designate sensitivity.** Mark its fields `sensitive` or `restricted` and set `AuditReads` on its
  classes (W8, W12).
- **Identity vault.** Keep direct identifiers in a separate class (or database) with restricted fields,
  linked to working records only through a random pseudonym; working classes never hold identifiers.
- **De-identification gate before workers.** A class method that every task input passes through before
  a worker sees it: it removes or pseudonymises identifiers, refuses inputs that still contain them, and
  records what it did. Workers only ever receive gated data.
- **Output allow-lists.** Closed output types (W17) listing exactly the fields a worker may return, so
  results cannot carry identifiers or free text back.
- **External processors.** Every storage or compute vendor that receives gated or raw data is listed with
  its contract status (see section 5).
- **Retention policies** per class and a deletion procedure using `PurgeExpiredObjects` or
  `ShredSubject` (W14).

## 5. Requirements code cannot satisfy

Code can supply safeguards; compliance also needs these, owned by people:

- A documented **risk analysis and risk management plan** (164.308(a)(1)), repeated on major change.
- **Policies and procedures**: access, sanctions, incident response, contingency, device and media,
  retained for six years.
- A named **security officer** (and a privacy officer for PHI).
- **Workforce training** with records.
- **Business associate agreements** with every vendor that would create, receive, maintain or transmit
  PHI, before any PHI reaches them.

Vendor BAA availability, as reported by the input audit from the vendors' official pages,
**checked 2026-12-07 (UTC)**. Re-check before signing; this is not legal advice.

| Vendor | BAA availability (checked 2026-12-07) |
|--------|----------------------------------------|
| Neon | Scale plan only |
| Vultr | Offered |
| RunPod | At a spend of at least USD 3,000 per month |
| Cloudflare | Enterprise plan only |
| Backblaze B2 | Offered to covered entities |
| QNAP | Unverified |

## 6. Owner decisions and implementation status

| # | Decision | Resolution / Status | Affects |
|---|----------|---------------------|---------|
| D1 | **PHI scope for child apps.** Will any child app hold PHI, and if so which, and in which environments? | **Open (owner chose to decide later).** Options: `(a)` no child app holds PHI (phases 0–1 and W19 as enterprise hardening); `(b)` one or more will (all phases before any PHI, plus sections 4–5); `(c)` decide later (design phase 2 so it can land before the first PHI). Platform groundwork W1–W19 and `portal.storage_access_audit` are implemented (`W1` partial, `W2` CSP report-only). | Order and scope of W1–W19 |
| D2 | MFA assurance mode per identity provider | **Open.** Options: token claims only / allow provider-policy attestation. Mechanism implemented (`W6`) supporting `token_claims`, `idp_policy_attested`, and `none`. | W6 |
| D3 | Break-glass maximum duration and review period | **Mechanism implemented (W9):** configurable per deployment (for example 4 h max duration / 24 h review period). | W9 |
| D4 | Data-key granularity | **Open.** Options: per subject / per object / per tenant. Mechanism implemented (`W12`, `W14`) with `platform/DataKey`. | W12, W14 |
| D5 | Key provider for production | **Decided: OpenBao (self-hosted), GP-32.** `platform/OpenBaoKeyProvider` (Transit) and `platform/OpenBaoSecretProvider` (KV v2, database secrets engine) are the defaults; `LocalKeyProvider` stays dev/CI only and is refused in production; Azure Key Vault is an optional plugin. Kinds are a registry (`portal.key_provider_kind`, entry points `goliath.key_providers` / `goliath.secret_providers`), so a later vault is added without changing the platform. See [OpenBao runbook](openbao-runbook.md). | W11 |
| D6 | Recovery-point and recovery-time objectives; backup retention period | **Mechanism implemented (W14, W19):** configurable per deployment in the restore runbook and retention policies. | W19, W14 |
| D7 | `GATEWAY_REQUIRE_ENTRA` | **Implemented in `322e95d` (W5), pending owner confirmation.** Original options: implement / remove; removed and fails closed at startup if set. | W5 |
| D8 | External anchor target | **Mechanism implemented (W15):** target type configured per deployment via `platform/LedgerAnchorTarget` (retention-locked object storage, timestamp authority, or git). | W15 |
| D9 | Read-audit volume trade-off | **Open.** Options: every read / sensitive classes only. Mechanism implemented (`W8`, `W13`) supporting per-class `AuditReads` (`portal.access_audit`) plus generic cloud-storage auditing (`portal.storage_access_audit`). | W8, W13 |

### Rollout status

- **Phase 0 (W1–W5), `322e95d`:** W2–W5 implemented; W1 partial.
  - **W1:** `.github/dependabot.yml`, `.github/security-exceptions.json`, `scripts/ci/security_audit.py`, and `.github/workflows/security.yml` validate time-bounded UTC exceptions and enforce pip/npm vulnerability checks.
    **Partial.** Still missing: CodeQL, a CycloneDX SBOM per release, a Dependabot ignore rule for Next.js major upgrades, and an audit on every PR (on pull requests the audit runs only when dependency files change; it also runs weekly and on demand). `npm audit` runs with `--omit=dev`.
  - **W2:** `apps/platform-host` emits baseline security headers, per-request nonce CSP (report-only by default, `GOLIATH_PLATFORM_HOST_CSP_ENFORCE=1` opt-in), HSTS in production, and `no-store` cache headers on `/app`, `/api`, and `/login`.
    CSP is still report-only (W2 asks for enforcement after one release, with the E2E suite passing under it), and the E2E header checks cover only `/api/health`, not `/login` or `/app`.
  - **W3:** `apps/platform-host` PostgreSQL connections default to `sslmode=verify-full`, refuse unverified modes (`disable`, `allow`, `prefer`, `require`), and wire `PGSSLROOTCERT` / `sslrootcert` CA bundles into `pg.Pool`.
  - **W4:** `goliath_worker` defaults `resolve_api_base` to `https://localhost:8080/v1` and rejects non-HTTPS gateway URLs unless loopback `http://` is explicitly enabled via `GOLIATH_ALLOW_INSECURE_LOOPBACK_API=1`.
  - **W5:** `workflow_engine/rest/auth.py` removes `GATEWAY_REQUIRE_ENTRA` (failing closed at startup if set) and fails closed when `GATEWAY_WORKER_IP_BIND` or `GATEWAY_REQUIRE_ARC_ATTEST` is enabled without populated cluster security metadata.
- **Phase 1 (W6–W10 + cloud-storage access auditing) implemented:**
  - **W6:** `workflow_engine/sql_pg/platform_mfa_assurance.sql` + `apps/platform-host/src/server/auth/assurance.ts` add IdP assurance policy (`token_claims`, `idp_policy_attested`, `none`), required AMR/ACR/`MaxAuthAgeSeconds`, `platform/IdentityProvider` Meta class, and OIDC callback/session claim recording and rejection.
  - **W7:** `workflow_engine/sql_pg/platform_step_up_auth.sql` adds `RequiresStepUp` / `StepUpMaxAgeSeconds` to `"Meta"."Methods"`, enforces fresh MFA authentication (`GS428` / HTTP `428` `STEP_UP_REQUIRED`), and supports OIDC `prompt=login` / `max_age` / `acr_values` re-authentication via `start` (`?step_up=1`) and `callback`.
  - **W8 & cloud-storage auditing:** `workflow_engine/sql_pg/platform_access_audit.sql` adds field `Sensitivity` and inherited class `AuditReads`, registers append-only `portal.access_audit` and `portal.storage_access_audit` ledgers plus `platform/AccessAuditEntry` and `platform/StorageAccessAuditEntry`, audits all `sp_session_meta_obj_get`, `sp_session_meta_obj_list`, `sp_session_meta_obj_history`, and `sp_run_semantic_request` reads, and records every worker and portal cloud-storage access (`POST /v1/workers/storage/audit` -> `wf.sp_worker_record_storage_access`, and `portal.sp_session_storage_access_record`).
  - **W9:** `workflow_engine/sql_pg/platform_break_glass.sql` seeds the restricted `break_glass` role (trigger-protected against privilege escalation), models `platform/BreakGlassGrant`, enforces step-up + justification length + max duration, tags reads and Meta history writes with `BreakGlassGrantID`, excludes expired grants immediately from selectable roles, and enforces non-self admin review.
  - **W10:** `workflow_engine/sql_pg/platform_security_incident.sql` models non-deletable `platform/SecurityIncident`, computes breach notification deadlines, attaches `portal.access_audit` and `portal.storage_access_audit` evidence, and lists overdue reportable breach notifications.
- **Phase 2 (W11–W15) implemented:**
  - **W11:** `workflow_engine/sql_pg/platform_key_management.sql`, `goliath_app/security/key_providers.py`, and `apps/platform-host/src/server/crypto/key-provider.ts` define abstract `platform/KeyProvider` plus `LocalKeyProvider` (dev/CI file-backed KEK, refused in production) and `AzureKeyVaultKeyProvider` along with `platform/DataKey` lifecycle (`WrapKey`, `UnwrapKey`, `RotateKek`, `DestroyKey`).
  - **W12 (`G1` live path):** Enforces AES-256-GCM `$goliath_enc=v1` ciphertext envelopes for `restricted` Meta fields via trigger on `"Meta"."ObjValues"`, wires live write encryption and authorized read decryption into `apps/platform-host` (`meta-restricted-fields.ts` + `bridge.ts`) and Python (`goliath_app/security/meta_fields.py` + `PortalClient`) gated by `meta.restricted.read` (`portal.sp_session_can_decrypt_restricted`, fail-closed `[REDACTED]`/`[SHREDDED]`/HTTP `503`), audits every restricted-class read in `portal.access_audit`, provides keyed blind indexes in `portal.restricted_blind_index`, and supports migration detection of plaintext rows (`sp_session_find_unencrypted_restricted_rows`).
  - **W13 (`G2` / `G3` storage protection):** `cfg.credential` ciphertext columns (`secret_ciphertext_json`, `data_key_id`), step-up credential rotation (`sp_session_credential_rotate`), secret-free `workflow_engine/cfg/storage_expand.py` output (`credential_ref` + `auditRequired: true`), lease-bound storage credential issuance (`wf.sp_worker_storage_credential_issue`), and **`G3` `storage_object` data keys & lease-bound key release** (`portal.data_key` `purpose = 'storage_object'`, `portal.storage_object_data_key` scope bindings, `wf.sp_worker_storage_data_key_*` + `POST /v1/workers/storage/data-keys/{issue,release}`, `portal.sp_session_storage_data_key_{register,release}` + `storage_data_key.{issue,release}` in `platform-host`, `goliath_app/security/storage_object_keys.py` + `WorkflowRestClient.{issue,release}_storage_data_key`, AAD-bound AES-256-GCM envelopes, KEK rotation and `ShredSubject` compatibility, and `data_key_issue` / `data_key_release` auditing in `portal.storage_access_audit`).
  - **W14:** `workflow_engine/sql_pg/platform_retention_shredding.sql` adds `PurgeExpiredObjects` and `ShredSubject`, registered append-only `portal.shred_ledger`, and `sp_replay_shred_ledger()` for backup restores without breaking ledger hash chains.
  - **W15:** `workflow_engine/sql_pg/platform_ledger_anchors.sql` and `goliath_app/security/anchoring.py` model `platform/LedgerAnchorTarget` / `platform/LedgerAnchor`, compute SHA-256 ledger checkpoints, detect chain rewrites against stored anchors, and flag overdue anchor cadences. The `portal.sp_session_ledger_anchor_*` procs are schema owner only (revoked from `goliath_portal` and `PUBLIC` in `database_gateway_roles.sql`), so anchoring runs as an operator task; the web portal has no anchor action.
- **Phase 3 (W16–W18) implemented:**
  - **W16:** `workflow_engine/sql_pg/platform_worker_hardening.sql` adds `wf.error_code_catalog` / `platform/wf/ErrorCode` and `wf.fn_sanitize_worker_error` in `wf.sp_worker_fail_task`; `workflow_engine/rest/gateway.py` validates optional detail length/characters; `workflow_engine/rest/asgi.py` replaces raw exception strings with fixed messages and per-request correlation ids.
  - **W17:** `goliath_app/actions/output_schema_policy.py` and `schemas/actions/output_schema_exemptions.json` enforce `additionalProperties: false` and bounded string fields in `goliath-export-action-schemas --check`, while `wf.fn_validate_worker_output_json` rejects undeclared or unbounded worker outputs at `wf.sp_worker_submit_result`.
  - **W18:** `workflow_engine/rest/auth.py` enables `worker_ip_bind` by default with step-up audited cluster opt-out (`portal.sp_session_set_cluster_ip_bind_opt_out`), enforces Arc attestation automatically when `cluster.attestation_kind = 'azure_arc'`, and `wf.sp_worker_enroll` enforces single-use expiring enrollments.
- **Phase 4 (W19) implemented:**
  - **W19:** Added [backup-and-restore-runbook.md](backup-and-restore-runbook.md), `platform/RestoreDrill` / `portal.sp_session_restore_drill_record` (`workflow_engine/sql_pg/platform_restore_drill.sql`), automated verifier `scripts/ci/restore_drill_verify.py`, and CI job `.github/workflows/restore-drill.yml`.

## Related docs

- [History and audit](../history-and-audit.md) — ledgers, object history, retention, signatures
- [Platform layered security](../platform-layered-security.md) — RBAC resolution order
- [God Architect role](../platform-god-architect.md) — who may change `platform/*`
- [Database population](../database-population.md) — official apply and seed scripts
- [Workers](../workers.md) — enrollment and worker sessions
