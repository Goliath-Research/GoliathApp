# GoliathApp

GoliathApp is the general-purpose enterprise platform. Role-based access control and a database workflow engine are the core. User-defined actions implement workflows. A REST gateway enrolls distributed workers and hands them those actions.

Specialized applications extend it with their own actions, profiles, and worker handlers. This repository is the platform those applications build on. It does not depend on them.

## Start here

**Operators (signed-in portal):**

The live GoliathApp platform host is [https://app.goliathresearch.com](https://app.goliathresearch.com) (signed-in routes under `/app`). Live application hosts for descendant products are listed on the company site at [https://www.goliathresearch.com/apps/](https://www.goliathresearch.com/apps/).

- [Operator portal guide](operator-portal-guide.md) — two starting paths (extend in place vs duplicate as your base), generic grids and tree editor, typed config documents, workflow designer, and domain-program compile/publish

**Engineers (adopters):**

- [Adopter guide](adopter-guide.md) — when to extend the platform vs ship a standalone tool, entry points, enrollment, schema apply, neutral examples  
- [Database population](database-population.md) — `psql` apply, seeds, bootstrap vs descendant registrations, worker vs DBA boundaries  
- [Architecture](architecture.md) — diagrams: platform vs descendant vs utility; semantic reads vs worker claims; Meta; NavTree  
- [Feature catalog](feature-catalog.md) — every major capability with links into the deeper guides below  

## In this site

- [Platform](platform.md) — schemas, processes, and what this tree contains
- [Workflow compiler](workflow-compiler.md) — DomainProgram JSON lowered to a workflow graph
- [Workflow engine](workflow-engine.md) — PostgreSQL runtime
- [Actions](actions.md) — user-defined actions and data types
- [Workers](workers.md) — enrollment, claim, and fleet control
- [RBAC](rbac.md) — users, roles, scopes, and the portal façade
- [Security groundwork plan](security/enterprise-security-groundwork-plan.md) — HIPAA 45 CFR 164.312 technical safeguards and enterprise hardening (Phases 0–4, `W1–W19`, plus cloud-storage access auditing) implemented for every child app
- [OpenBao runbook](security/openbao-runbook.md) — Raft Vault setup, AppRole, dynamic PostgreSQL credentials, and Transit KEKs
- [Layered security model](platform-layered-security.md) — platform defense-in-depth, G1–G8, and Row-Level Security
- [Training course (Goliath Research Academy)](https://goliath-research.github.io/GoliathApp-Enterprise-Concepts/) — self-paced 14-module course and local PostgreSQL 19 lab
- [Backup and restore runbook](security/backup-and-restore-runbook.md) — disaster recovery procedure, shred-ledger replay, ledger verification, and automated restore drills (`platform/RestoreDrill`)
- [Meta model](meta-model.md) — inheritance, links, JSON Schema, trees
- [Catalogs as Meta classes](meta-catalogs.md) — semantic, workflow and cfg catalogs as Meta objects (Meta authoritative, tables as the read surface)
- [Semantic layer](semantic-layer.md) — portal registry, runner, and Python client
- [Semantic extensions](semantic-extensions.md) — namespaces, overrides, and auth for descendant apps
- [Deployment](deployment.md) — `goliath-exo` PostgreSQL + Exograph/MCP target
- [Pipeline profiles](pipeline-profiles.md) — generic profile hook, site documents, and merge precedence
- [Schema apply](schema-apply.md) — ordered, re-runnable `sql_pg` apply
- [Repository layout](workspace-index.md) — directories in this tree

The GitHub README is the short entry point. This site is built with MkDocs Material from `docs/` and published from `main`.
