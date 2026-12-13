"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import {
  SemanticMethodActionBar,
  SemanticMethodInvocationModal,
  type SemanticEntityMeta,
  type SemanticMethodInvokeResult,
  type SemanticMethodMeta,
  type SemanticNamespaceMeta,
  type SemanticNavBindingMeta,
} from "@goliath/platform-ui";

export type SemanticEntityCatalogViewProps = {
  mode: "admin" | "entities";
  title: string;
  description: string;
  source: "exograph" | "postgres";
  namespaces: SemanticNamespaceMeta[];
  entities: SemanticEntityMeta[];
  navBindings: SemanticNavBindingMeta[];
  globalMethods?: SemanticMethodMeta[];
  quickLinks?: Array<{ href: string; label: string }>;
};

export function SemanticEntityCatalogView({
  mode,
  title,
  description,
  source,
  namespaces,
  entities,
  navBindings,
  globalMethods = [],
  quickLinks = [],
}: SemanticEntityCatalogViewProps) {
  const [search, setSearch] = useState("");
  const [activeMethod, setActiveMethod] = useState<SemanticMethodMeta | null>(null);

  const basePath = mode === "admin" ? "/app/admin" : "/app/entities";

  const filteredEntities = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return entities;
    return entities.filter(
      (e) =>
        e.namespace.toLowerCase().includes(needle) ||
        e.code.toLowerCase().includes(needle) ||
        e.displayName.toLowerCase().includes(needle) ||
        (e.metaClassName ?? "").toLowerCase().includes(needle),
    );
  }, [entities, search]);

  const groupedByNamespace = useMemo(() => {
    const nsMap = new Map<string, SemanticNamespaceMeta>();
    for (const ns of namespaces) nsMap.set(ns.code, ns);
    const groups = new Map<string, SemanticEntityMeta[]>();
    for (const ent of filteredEntities) {
      const list = groups.get(ent.namespace) ?? [];
      list.push(ent);
      groups.set(ent.namespace, list);
    }
    return [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([nsCode, ents]) => ({
        namespace: nsMap.get(nsCode) ?? { code: nsCode, displayName: nsCode, ownerApp: "" },
        entities: ents.sort((a, b) => a.code.localeCompare(b.code)),
      }));
  }, [namespaces, filteredEntities]);

  async function handleInvokeMethod(input: {
    actionName: string;
    entityId: number | null;
    recordId: string | null;
    params: Record<string, unknown>;
  }): Promise<SemanticMethodInvokeResult> {
    const response = await fetch("/api/portal/semantic/methods/invoke", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...input,
        namespace: activeMethod?.entityNamespace ?? null,
      }),
    });
    const payload = (await response.json()) as {
      result?: SemanticMethodInvokeResult;
      error?: string;
    };
    if (!response.ok || !payload.result) {
      throw new Error(payload.error ?? `Method invocation failed (HTTP ${response.status})`);
    }
    return payload.result;
  }

  return (
    <div className="g-portal-stage" data-testid={`semantic-catalog-${mode}`}>
      <header className="g-semantic-header">
        <div>
          <h2>{title}</h2>
          <p className="g-host-home__lead">{description}</p>
        </div>
        <span className="g-semantic-badge" data-testid="semantic-backend-source">
          Backend: {source}
        </span>
      </header>

      {quickLinks.length > 0 ? (
        <nav className="g-semantic-quick-links" aria-label="Administration shortcuts">
          {quickLinks.map((link) => (
            <Link key={link.href} href={link.href} className="g-host-button g-host-button--ghost">
              {link.label}
            </Link>
          ))}
        </nav>
      ) : null}

      {navBindings.length > 0 ? (
        <section className="g-semantic-nav-bindings" data-testid="semantic-nav-bindings">
          <h3>Bound navigation entries</h3>
          <div className="g-semantic-quick-links">
            {navBindings.map((binding) => {
              const href =
                binding.namespace && binding.entityCode
                  ? `${basePath}/${encodeURIComponent(binding.namespace)}/${encodeURIComponent(binding.entityCode)}`
                  : (binding.nodePath ?? basePath);
              return (
                <Link key={binding.id} href={href} className="g-host-button">
                  {binding.caption || binding.entityDisplayName || binding.requestCode}
                </Link>
              );
            })}
          </div>
        </section>
      ) : null}

      <SemanticMethodActionBar
        methods={globalMethods}
        title="Global actions (Meta.Methods)"
        onSelectMethod={setActiveMethod}
        testId="semantic-global-methods"
      />

      <div className="g-semantic-toolbar">
        <input
          type="search"
          className="g-host-input"
          aria-label="Filter semantic entities"
          placeholder="Search namespaces or entities…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <span className="g-record-grid__count">
          {filteredEntities.length} entit{filteredEntities.length === 1 ? "y" : "ies"} across{" "}
          {groupedByNamespace.length} namespace{groupedByNamespace.length === 1 ? "" : "s"}
        </span>
      </div>

      {groupedByNamespace.length === 0 ? (
        <p className="g-host-home__lead" data-testid="semantic-catalog-empty">
          No semantic entities discovered for this scope.
        </p>
      ) : (
        <div className="g-semantic-namespace-groups">
          {groupedByNamespace.map(({ namespace, entities: nsEntities }) => (
            <section
              key={namespace.code}
              className="g-semantic-namespace-card"
              data-testid={`semantic-ns-${namespace.code}`}
            >
              <header className="g-semantic-namespace-card__header">
                <h3>
                  {namespace.displayName} <code>{namespace.code}</code>
                </h3>
                {namespace.ownerApp ? (
                  <span className="g-semantic-badge">{namespace.ownerApp}</span>
                ) : null}
              </header>
              <div className="g-semantic-entity-grid">
                {nsEntities.map((ent) => {
                  const href = `${basePath}/${encodeURIComponent(ent.namespace)}/${encodeURIComponent(ent.code)}`;
                  return (
                    <article
                      key={ent.id}
                      className="g-semantic-entity-card"
                      data-testid={`semantic-entity-card-${ent.namespace}.${ent.code}`}
                    >
                      <h4>
                        <Link href={href} className="g-host-link">
                          {ent.displayName}
                        </Link>
                      </h4>
                      <p className="g-semantic-form__help">
                        <code>
                          {ent.namespace}.{ent.code}
                        </code>{" "}
                        · v{ent.schemaVersion}
                        {ent.metaClassName ? (
                          <>
                            {" "}
                            · Meta <code>{ent.metaClassName}</code>
                          </>
                        ) : null}
                      </p>
                      <div className="g-semantic-entity-card__footer">
                        <Link href={href} className="g-host-button">
                          Open records →
                        </Link>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      <SemanticMethodInvocationModal
        method={activeMethod}
        entityId={activeMethod?.entityId ?? null}
        onClose={() => setActiveMethod(null)}
        onInvoke={handleInvokeMethod}
      />
    </div>
  );
}
