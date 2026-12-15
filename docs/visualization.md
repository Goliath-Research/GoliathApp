# Platform visualization (frontend)

GoliathApp ships shared UI packages for descendant operator applications. Backend contracts (`portal.sp_*`, Meta JSON Schema, semantic registry) live in PostgreSQL; this tree adds **typed presentation** (icons, badges, shell primitives) without browser database credentials.

## Packages (P0 implemented)

| Package | Status | Role |
|---------|--------|------|
| `@goliath/ui` | **P0** | Allowlisted Lucide icons, kind defaults, class override resolution, `ObjectBadge`, theme CSS |
| `@goliath/client` | **P1** | `GoliathUiManifest`, `createPlatformBffClient`, session/nav types |
| `@goliath/platform-ui` | **P0** | Fixture demo table/tree using shared badges (not descendant product screens) |
| `@goliath/platform-host` (`apps/platform-host`) | **P0–P2+ host** | Public `/`, `/fixture`; signed-in **operator portal** at `/app` — [deploy/platform-host.md](deploy/platform-host.md), [operator portal plan](deploy/platform-host-operator-portal.md), [end-user guide](operator-portal-guide.md) |

Install path for child repos: depend on **published semver tarballs** (`npm pack` / future registry). In this monorepo, `npm ci` + workspace builds apply. Run `npm run verify:consumer` to simulate an external child install.

### Icon contract

- Every `PlatformObjectKind` (see `packages/ui/src/kinds.ts`) has a deterministic default icon key; `platform_generic` is the final fallback.
- Icons are **allowlisted keys** → Lucide components (`packages/ui/src/icons/allowlist.ts`). No SVG/JS/CSS from the database.
- Class-specific icons: child **build-time manifest** maps Meta class FQN → allowlisted key. Resolution order: explicit key → exact class → nearest ancestor → kind default → generic (`packages/ui/src/icons/resolve.ts`).
- Invalid keys and ancestry cycles produce diagnostics and safe fallbacks (`platform:unknown` / kind default).

### Child extension (no Python→React loading)

```typescript
// child: ui-manifest.ts (bundled at build time)
export const goliathUiManifest = {
  appId: "my_app",
  classIconOverrides: {
    "my_app/StudyCase": "platform:collection",
  },
  editorComponents: {
  ...
```

Validate overrides with `diagnoseUiManifest` from `@goliath/client` in CI. Editor React components are registered only in the child bundle; keys must stay stable across releases.

### Licensing

`@goliath/ui` renders icons via **lucide-react** (ISC). See `packages/ui/NOTICE`.

## Phased roadmap

| Phase | Scope | Status |
|-------|--------|--------|
| **P0** | Workspace, `@goliath/ui` icons/badges/tokens, fixture demo, tests, consumer pack verify | **Current product** |
| **P1** | BFF + `portal.sp_session_*` + scoped nav + OIDC methods | **Current product** |
| **P2** | Meta hierarchy browser, typed property grid, record grids (Add / View / Edit), generic tree editor | **Current product** — editors are driven by Meta schemas; no JSON typing; inherited by every child app |
| **P3** | Workflow designer/monitor (DomainPrograms, defs, runs) | **Current product** — versioned graph editor, class-method action parameters, domain-program compile and publish, run inspector; inherited by every child app |
| **P4** | Semantic + admin + config screens | **Current product** — property-grid create/edit/retire, typed config documents (child-registered types), organizations, roles |
| **P5** | Views/dashboards — define views, arrange dashboards (semantic + Meta); dashboard **layout trees** (`layoutVersion: 2`) with view-referencing widgets | **Current product** — see [generic-tree-editor.md](generic-tree-editor.md) (dashboard trees, phase E) |
| **P6** | Multi-child adoption on the shared platform host | **In progress** — [multi-product platform host](deploy/multi-product-platform-host.md); live hosts are listed at [www.goliathresearch.com/apps/](https://www.goliathresearch.com/apps/) |
| **Docs** | **End-user operator portal guide (required deliverable)** | [operator-portal-guide.md](operator-portal-guide.md) |

## Seeds and apply order

Platform population order is documented in [database-population.md](database-population.md): DDL (`apply_schema.sh`), Python catalog seeds, then **`seed_platform_nav_tree.sql`** for the inherited `/app` NavTree and `organization_admin` grants. The signed-in host renders that tree with `node_path` routing. Operators follow [operator-portal-guide.md](operator-portal-guide.md); engineers follow [deploy/platform-host-operator-portal.md](deploy/platform-host-operator-portal.md).

## Commands

```bash
npm ci
npm run build
npm test
npm run verify:consumer
```

MkDocs: this page is linked from [architecture.md](architecture.md).
