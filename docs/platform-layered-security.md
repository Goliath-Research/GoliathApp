# Platform layered security

GoliathApp combines **global role permissions**, **class-level Meta grants**, and **per-object ACLs** so child applications inherit a uniform model.

## Resolution order

1. **Object deny** for the user or any effective role → **denied**
2. **Object allow** for the user or any effective role → **allowed** (for that action)
3. **Class rule** per role: walk from the concrete class up ancestors; the **most specific** rule for each role wins (`allow` / `deny` / inherit global)
4. **Global** `RBAC.Role_Permissions` (for example `meta.object.read`) when no class rule applies for that role

A user is allowed when **any** scoped role succeeds. **Deny** on a class applies to that class and subclasses until a more specific subclass rule overrides it.

## Administration

Operators with `platform.security.admin` and NavTree entitlements use:

- `/app/admin/users` — users, invitations, scoped role grants (roles column + per-grant revoke in active scope)

### Invitations and first sign-in (Entra / OIDC)

- **Record invitation** picks the scope’s identity provider (or asks you to choose when several are linked). Invitations store `ExpectedProviderID`; pending duplicates for the same email return **GS409**.
- **No invitation email** is sent from the platform host unless you add outbound email. Use **Copy sign-in link** (`/login`) so the user opens the correct OIDC provider.
- On **first sign-in**, the host passes verified `email` / `preferred_username` claims in the auth snapshot. The portal:
  1. Accepts a matching **pending invitation** (creates/links user, grants default role, marks `ACCEPTED`), or
  2. Links an **admin-pre-created** active user when email matches, the user belongs to the organization scope, and they have **no** external identity for that provider yet.
- Existing `ExternalIdentities` are never re-bound to a different subject. Mismatched issuer/tenant or duplicate subjects are rejected (**GS403**). Every new link is recorded in `portal.external_identity_link_audit`.
- `/app/admin/roles` — create roles, toggle permissions
- `/app/admin/permissions` — permission catalog
- Meta workbench **Security** tab — class grants and effective-permission checker
- Object editor — **Object ACL** after an instance is created

Session APIs live in `portal_session_security_admin_api.sql`; enforcement is in `portal_layered_security_enforcement.sql`.

## Production apply

After `apply_schema.sh` (includes layered security SQL) and `seed_platform_nav_tree.sql`, `organization_admin` receives `platform.security.admin` alongside existing meta permissions. **`god_architect`** receives the same operator permission and NavTree grant set, plus `platform.model.architect`, via `portal.sp_sync_god_architect_operator_entitlements()`.

## Enterprise & HIPAA technical safeguards (W6–W10)

GoliathApp ships core platform safeguards in `workflow_engine/sql_pg/` and `apps/platform-host/` so descendant applications inherit them automatically:

- **MFA assurance (`platform_mfa_assurance.sql`):** `platform/IdentityProvider` defines authentication policy (`token_claims`, `idp_policy_attested`, or `none`), required `amr` / `acr` values, and `MaxAuthAgeSeconds`, evaluated at session open (`sp_session_open_for_scope_identity`).
- **Step-up re-authentication (`platform_step_up_auth.sql`):** `"Meta"."Methods"` carries `RequiresStepUp` and `StepUpMaxAgeSeconds`; calling a protected method without recent MFA re-authentication raises `GS428` (mapped by `platform-host` to HTTP `428` `STEP_UP_REQUIRED`).
- **Read & cloud-storage access auditing (`platform_access_audit.sql`):** `"Meta"."Fields"` supports field-level `Sensitivity` (`none`, `internal`, `sensitive`, `restricted`; default `none`), `"Meta"."Classes"` supports inherited `AuditReads`, and all Meta/semantic reads (including every read of a class with `restricted` fields) plus portal and worker cloud-storage operations (`POST /v1/workers/storage/audit`) append to hash-chained `portal.access_audit` and `portal.storage_access_audit` ledgers.
- **Restricted Meta field encryption (`platform_key_management.sql`, `G1`):** Values written to `restricted` Meta fields are encrypted into AES-256-GCM `$goliath_enc=v1` envelopes before reaching `"Meta"."ObjValues"`. Decryption on read requires `meta.restricted.read` on the session's active role (granted to `organization_admin`, `god_architect`, and `break_glass`; evaluated fail-closed by `portal.sp_session_can_decrypt_restricted`). Readers with `meta.object.read` but without `meta.restricted.read` receive `[REDACTED]`; readers without object read access receive `GS403`.
- **Storage-object data keys and lease-bound key release (`platform_key_management.sql`, `platform_vault_providers.sql`, `G3`):** `portal.data_key` supports `purpose = 'storage_object'` paired with `portal.storage_object_data_key` endpoint/object/workflow/study/site bindings. Worker issuance and release (`POST /v1/workers/storage/data-keys/{issue,release}` -> `wf.sp_worker_storage_data_key_*`) require an active, non-expired task lease, G2 endpoint authorization, object-prefix validation, and matching workflow/study/site scope; portal release (`portal.sp_session_storage_data_key_release`) requires `meta.restricted.read` or `platform.security.admin` in the active role. Shredded keys, expired leases, and scope mismatches fail closed and append `data_key_issue` / `data_key_release` rows to `portal.storage_access_audit`.
- **Break-glass emergency access (`platform_break_glass.sql`):** A trigger-protected `break_glass` role and `platform/BreakGlassGrant` require step-up auth, structured justification, and a bounded duration; expired grants are immediately excluded from selectable roles, reads and `"Meta"."ObjValuesHistory"` tag `BreakGlassGrantID`, and non-self admin review is enforced.
- **Security incident workflow (`platform_security_incident.sql`):** Non-deletable `platform/SecurityIncident` tracks incident status, calculates breach notification deadlines, attaches audit evidence from `portal.access_audit` and `portal.storage_access_audit`, and reports overdue notifications.

See [Security groundwork plan](security/enterprise-security-groundwork-plan.md) and [History and audit](history-and-audit.md) for the full design and ledger schemas.
