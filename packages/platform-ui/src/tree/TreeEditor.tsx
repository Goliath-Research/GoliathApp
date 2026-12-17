"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RecordDialog } from "../shell/RecordGrid.js";
import { SchemaPropertyGrid } from "../meta/SchemaPropertyGrid.js";
import type { HierarchyPresentationRegistry } from "../meta/metaHierarchyResolver.js";
import type { MetaCatalogResolver } from "../meta/metaCatalogResolver.js";
import { buildTreeIndex, subtreeKeys } from "../shell/RecordTree.js";
import { TreeContextMenu, buildTreeContextMenuItems, openTreeContextMenuFromKeyboard } from "./TreeContextMenu.js";
import { TreeDiagram } from "./TreeDiagram.js";
import type { TreeDescriptor, TreeEditorNode, TreeNodeTypeOption, TreeParamSchema } from "./types.js";
import { normalizeAllowedChildren } from "./types.js";

export type TreeEditorProps<N extends TreeEditorNode = TreeEditorNode> = {
  descriptor: TreeDescriptor<N>;
  registry?: HierarchyPresentationRegistry;
  catalogResolver?: MetaCatalogResolver;
  /** When set, diagram view uses this instead of the default TreeDiagram. */
  renderDiagram?: (args: {
    nodes: N[];
    selectedKey: string | null;
    onSelectNode: (key: string) => void;
    testId: string;
  }) => ReactNode;
  testId?: string;
  dialogTestId?: string;
  statusTestId?: string;
  createSubmitLabel?: string;
  editSubmitLabel?: string;
  formatUpdateStatus?: (node: N) => string;
  /** Custom create/edit param UI when descriptor.paramSchema sets `paramFormKey`. */
  renderParamForm?: (args: {
    paramSchema: TreeParamSchema;
    mode: "create" | "edit" | "view";
    document: Record<string, unknown>;
    submitLabel: string;
    onSubmit: (document: Record<string, unknown>) => void | Promise<void>;
  }) => ReactNode | null;
};


type DialogMode<N extends TreeEditorNode> =
  | { kind: "create"; parent: N | null; childType: TreeNodeTypeOption; position: number | null }
  | { kind: "edit" | "view"; node: N };

export function TreeEditor<N extends TreeEditorNode>({
  descriptor,
  registry,
  catalogResolver,
  testId = "tree-editor",
  dialogTestId,
  statusTestId,
  createSubmitLabel = "Create",
  editSubmitLabel = "Save changes",
  formatUpdateStatus,
  renderDiagram,
  renderParamForm,
}: TreeEditorProps<N>) {
  const noun = descriptor.noun ?? "node";
  const [nodes, setNodes] = useState<N[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [view, setView] = useState<"tree" | "diagram">("tree");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [movingKey, setMovingKey] = useState<string | null>(null);
  const [moveTarget, setMoveTarget] = useState("");
  const [menu, setMenu] = useState<{ node: N | null; x: number; y: number } | null>(null);
  const [menuChildTypes, setMenuChildTypes] = useState<TreeNodeTypeOption[]>([]);
  const [menuAddChildEmptyReason, setMenuAddChildEmptyReason] = useState<string | undefined>(undefined);
  const [dialog, setDialog] = useState<DialogMode<N> | null>(null);
  const [paramSchema, setParamSchema] = useState<TreeParamSchema | null>(null);
  const [editorDocument, setEditorDocument] = useState<Record<string, unknown> | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [formSession, setFormSession] = useState(0);
  const returnFocusRef = useRef<HTMLButtonElement>(null);

  const index = useMemo(() => buildTreeIndex(nodes), [nodes]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setNodes(await descriptor.load());
    } catch (e) {
      setError(e instanceof Error ? e.message : "failed to load tree");
    } finally {
      setLoading(false);
    }
  }, [descriptor]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const needle = filter.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!needle) return null;
    const keep = new Set<string>();
    for (const n of nodes) {
      if (`${n.label} ${n.detail ?? ""} ${n.typeKey}`.toLowerCase().includes(needle)) {
        let cur: N | undefined = n;
        while (cur && !keep.has(cur.key)) {
          keep.add(cur.key);
          cur = cur.parentKey != null ? (index.byKey.get(cur.parentKey) as N | undefined) : undefined;
        }
      }
    }
    return keep;
  }, [needle, nodes, index]);

  const openMenu = useCallback(async (node: N | null, coords: { x: number; y: number }) => {
    try {
      const allowed = normalizeAllowedChildren(await descriptor.allowedChildren(node));
      setMenuChildTypes(allowed.types);
      setMenuAddChildEmptyReason(allowed.emptyReason);
      setMenu({ node, ...coords });
    } catch (e) {
      setError(e instanceof Error ? e.message : "failed to load child types");
    }
  }, [descriptor]);

  const closeDialog = () => {
    setDialog(null);
    setParamSchema(null);
    setEditorDocument(null);
    setDialogError(null);
  };

  const openCreate = async (parent: N | null, childType: TreeNodeTypeOption, position: number | null) => {
    setDialog({ kind: "create", parent, childType, position });
    setDialogError(null);
    setParamSchema(null);
    setEditorDocument(null);
    setFormSession((s) => s + 1);
    try {
      const schema = await descriptor.paramSchema(parent, childType.typeKey);
      setParamSchema(schema);
      setEditorDocument(schema.initialDocument ?? {});
    } catch (e) {
      setDialogError(e instanceof Error ? e.message : "failed to load form");
    }
  };

  const startRootAdd = async () => {
    try {
      const allowed = normalizeAllowedChildren(await descriptor.allowedChildren(null));
      if (allowed.types.length === 1) {
        void openCreate(null, allowed.types[0]!, null);
        return;
      }
      setMenuChildTypes(allowed.types);
      setMenuAddChildEmptyReason(allowed.emptyReason);
      setMenu({ node: null, x: 240, y: 160 });
    } catch (e) {
      setError(e instanceof Error ? e.message : "failed to load child types");
    }
  };

  const openEdit = async (node: N, mode: "edit" | "view") => {
    setDialog({ kind: mode, node });
    setDialogError(null);
    setFormSession((s) => s + 1);
    try {
      const schema = await descriptor.paramSchema(node);
      setParamSchema(schema);
      setEditorDocument(schema.initialDocument ?? {});
    } catch (e) {
      setParamSchema(null);
      setEditorDocument(null);
      setDialogError(e instanceof Error ? e.message : "failed to load object");
    }
  };

  const drop = (target: N | null) => {
    if (!dragKey) return;
    const node = index.byKey.get(dragKey) as N | undefined;
    setDragKey(null);
    if (!node) return;
    if (target && subtreeKeys(index, node.key).has(target.key)) return;
    void (async () => {
      setError(null);
      try {
        await descriptor.move(node, target?.key ?? null, null);
        setStatus(`Moved ${node.label}.`);
        await refresh();
      } catch (e) {
        setError(e instanceof Error ? e.message : "move failed");
      }
    })();
  };

  const renderLevel = (parentKey: string | null, depth: number) => {
    const list = (index.children.get(parentKey) ?? []).filter((n) => !matches || matches.has(n.key));
    if (list.length === 0) return null;
    return (
      <ul role={depth === 0 ? "tree" : "group"} className="g-record-tree__level" aria-label={depth === 0 ? descriptor.title : undefined}>
        {list.map((node) => {
          const typed = node as N;
          const kids = index.children.get(node.key) ?? [];
          const open = !collapsed.has(node.key) || Boolean(matches);
          const active = selectedKey === node.key;
          return (
            <li
              key={node.key}
              role="treeitem"
              aria-expanded={kids.length ? open : undefined}
              aria-selected={active}
              aria-level={depth + 1}
              data-testid={`${testId}-node-${node.key}`}
            >
              <div
                className={`g-record-tree__row${active ? " is-selected" : ""}${dragKey === node.key ? " is-dragging" : ""}`}
                draggable
                onDragStart={(e) => {
                  setDragKey(node.key);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => setDragKey(null)}
                onDragOver={(e) => {
                  if (dragKey && !subtreeKeys(index, dragKey).has(node.key)) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  drop(typed);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setSelectedKey(node.key);
                  void openMenu(typed, { x: e.clientX, y: e.clientY });
                }}
              >
                {kids.length ? (
                  <button
                    type="button"
                    className="g-record-tree__toggle"
                    aria-label={`${open ? "Collapse" : "Expand"} ${node.label}`}
                    onClick={() =>
                      setCollapsed((prev) => {
                        const next = new Set(prev);
                        if (next.has(node.key)) next.delete(node.key);
                        else next.add(node.key);
                        return next;
                      })
                    }
                  >
                    {open ? "▾" : "▸"}
                  </button>
                ) : (
                  <span className="g-record-tree__toggle" aria-hidden="true" />
                )}
                <span className="g-record-tree__label">{node.label}</span>
                {node.detail ? <span className="g-record-tree__detail">{node.detail}</span> : null}
                <span className="g-record-tree__actions">
                  <button
                    type="button"
                    className="g-tree-row-add"
                    aria-label={`Add child under ${node.label}`}
                    data-testid={`${testId}-add-child-${node.key}`}
                    onClick={(e) => {
                      const r = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                      setSelectedKey(node.key);
                      void openMenu(typed, { x: r.left, y: r.bottom + 4 });
                    }}
                  >
                    +
                  </button>
                  <button
                    ref={active ? returnFocusRef : undefined}
                    type="button"
                    className="g-tree-row-menu"
                    aria-label={`Actions for ${node.label}`}
                    aria-haspopup="menu"
                    data-testid={`${testId}-menu-${node.key}`}
                    onClick={(e) => {
                      const r = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                      setSelectedKey(node.key);
                      void openMenu(typed, { x: r.left, y: r.bottom + 4 });
                    }}
                    onKeyDown={(e) =>
                      openTreeContextMenuFromKeyboard(e, () => {
                        const r = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                        setSelectedKey(node.key);
                        void openMenu(typed, { x: r.left, y: r.bottom + 4 });
                      })
                    }
                  >
                    …
                  </button>
                </span>
              </div>
              {movingKey === node.key ? (
                <form
                  className="g-record-tree__move"
                  onSubmit={(e) => {
                    e.preventDefault();
                    setMovingKey(null);
                    void (async () => {
                      try {
                        await descriptor.move(typed, moveTarget === "" ? null : moveTarget, null);
                        setStatus(`Moved ${node.label}.`);
                        await refresh();
                      } catch (err) {
                        setError(err instanceof Error ? err.message : "move failed");
                      }
                    })();
                  }}
                >
                  <label>
                    New parent{" "}
                    <select value={moveTarget} onChange={(e) => setMoveTarget(e.target.value)}>
                      <option value="">(top level)</option>
                      {nodes
                        .filter((n) => !subtreeKeys(index, node.key).has(n.key))
                        .map((n) => (
                          <option key={n.key} value={n.key}>
                            {n.label}
                            {n.detail ? ` — ${n.detail}` : ""}
                          </option>
                        ))}
                    </select>
                  </label>
                  <button type="submit">Move</button>
                  <button type="button" onClick={() => setMovingKey(null)}>
                    Cancel
                  </button>
                </form>
              ) : null}
              {kids.length && open ? renderLevel(node.key, depth + 1) : null}
            </li>
          );
        })}
      </ul>
    );
  };

  const menuNode = menu?.node ?? null;
  const menuParentKey = menuNode?.parentKey ?? null;
  const siblings = menuNode ? (index.children.get(menuParentKey) ?? []) : [];
  const sibIndex = menuNode ? siblings.findIndex((n) => n.key === menuNode.key) : -1;

  const menuItems = buildTreeContextMenuItems({
    node: menuNode,
    childTypes: menuChildTypes,
    addChildEmptyReason: menuAddChildEmptyReason,
    canMoveUp: sibIndex > 0,
    canMoveDown: sibIndex >= 0 && sibIndex < siblings.length - 1,
    canDelete: menuNode ? (descriptor.canDelete ? descriptor.canDelete(menuNode, (index.children.get(menuNode.key) ?? []).length) : (index.children.get(menuNode.key) ?? []).length === 0) : false,
    onAddChild: (type) => void openCreate(menuNode, type, null),
    onEdit: () => menuNode && void openEdit(menuNode, "edit"),
    onAddSibling: () => {
      if (!menuNode) return;
      const parent = menuNode.parentKey ? (index.byKey.get(menuNode.parentKey) as N) : null;
      const pos = sibIndex + 1;
      void openCreate(parent, { typeKey: menuNode.typeKey, label: menuNode.typeKey }, pos);
    },
    onMoveUp: () => {
      if (!menuNode || sibIndex <= 0) return;
      void descriptor.move(menuNode, menuParentKey, sibIndex - 1).then(refresh);
    },
    onMoveDown: () => {
      if (!menuNode || sibIndex < 0 || sibIndex >= siblings.length - 1) return;
      void descriptor.move(menuNode, menuParentKey, sibIndex + 1).then(refresh);
    },
    onMoveTo: () => menuNode && setMovingKey(menuNode.key),
    onDelete: () => {
      if (!menuNode) return;
      if (!window.confirm(`Delete ${menuNode.label}?`)) return;
      void descriptor.delete(menuNode).then(() => {
        setStatus(`Deleted ${menuNode.label}.`);
        return refresh();
      });
    },
  });

  return (
    <section className="g-record-tree g-tree-editor" data-testid={testId} aria-label={`${descriptor.title} editor`}>
      <header className="g-record-grid__toolbar">
        <h3 className="g-record-grid__title">{descriptor.title}</h3>
        <div className="g-tree-editor__view-toggle" role="group" aria-label="View mode">
          <button
            type="button"
            className={`g-host-button${view === "tree" ? " is-active" : ""}`}
            aria-pressed={view === "tree"}
            onClick={() => setView("tree")}
            data-testid={`${testId}-view-tree`}
          >
            Tree
          </button>
          <button
            type="button"
            className={`g-host-button${view === "diagram" ? " is-active" : ""}`}
            aria-pressed={view === "diagram"}
            onClick={() => setView("diagram")}
            data-testid={`${testId}-view-diagram`}
          >
            Diagram
          </button>
        </div>
        <input
          type="search"
          className="g-record-grid__filter"
          placeholder="Filter…"
          aria-label={`Filter ${descriptor.title}`}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <span className="g-record-grid__count" role="status">
          {nodes.length} {nodes.length === 1 ? noun : `${noun}s`}
        </span>
        <button type="button" className="g-host-button" onClick={() => setCollapsed(new Set())}>
          Expand all
        </button>
        <button
          type="button"
          className="g-host-button"
          onClick={() => setCollapsed(new Set(nodes.filter((n) => index.children.has(n.key)).map((n) => n.key)))}
        >
          Collapse all
        </button>
        <button type="button" className="g-host-button" onClick={() => void refresh()} disabled={loading}>
          {loading ? "Loading…" : "Refresh"}
        </button>
        <button
          type="button"
          className="g-host-button g-host-button--primary"
          data-testid={testId ? `${testId}-add` : undefined}
          onClick={() => void startRootAdd()}
        >
          Add {noun}
        </button>
      </header>
      {error ? (
        <p role="alert" className="g-meta-workbench__error">
          {error}
        </p>
      ) : null}
      {status ? (
        <p role="status" data-testid={statusTestId}>
          {status}
        </p>
      ) : null}
      {nodes.length === 0 ? (
        <p role="status">{loading ? "Loading…" : `No ${noun}s yet.`}</p>
      ) : view === "diagram" ? (
        renderDiagram ? (
          renderDiagram({
            nodes,
            selectedKey,
            onSelectNode: (key) => {
              setSelectedKey(key);
              setView("tree");
            },
            testId: `${testId}-diagram`,
          })
        ) : (
          <TreeDiagram
            nodes={descriptor.diagramData(nodes)}
            selectedKey={selectedKey}
            onSelectNode={(key) => {
              setSelectedKey(key);
              setView("tree");
            }}
            testId={`${testId}-diagram`}
          />
        )
      ) : (
        renderLevel(null, 0)
      )}
      {dragKey ? (
        <div
          className="g-record-tree__root-drop"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            drop(null);
          }}
        >
          Drop here to move to the top level
        </div>
      ) : null}
      <TreeContextMenu
        open={menu != null}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        items={menuItems}
        onClose={() => setMenu(null)}
        returnFocusRef={returnFocusRef}
        testId={`${testId}-context-menu`}
      />
      <RecordDialog
        open={dialog != null}
        title={
          dialog?.kind === "create"
            ? `New ${dialog.childType.label}`
            : dialog?.kind === "edit"
              ? `Edit ${dialog.node.label}`
              : dialog?.node.label ?? ""
        }
        onClose={closeDialog}
        testId={dialogTestId ?? `${testId}-dialog`}
      >
        {dialogError ? <p role="alert">{dialogError}</p> : null}
        {paramSchema && editorDocument ? (
          (() => {
            const custom =
              paramSchema.paramFormKey && renderParamForm
                ? renderParamForm({
                    paramSchema,
                    mode: dialog?.kind === "create" ? "create" : dialog?.kind === "view" ? "view" : "edit",
                    document: editorDocument,
                    submitLabel: dialog?.kind === "edit" ? editSubmitLabel : createSubmitLabel,
                    onSubmit:
                      dialog?.kind === "view"
                        ? async () => {}
                        : async (document) => {
                            setDialogError(null);
                            try {
                              if (dialog?.kind === "create") {
                                await descriptor.add(dialog.parent, dialog.childType, dialog.position, document);
                                setStatus(`Created ${dialog.childType.label}.`);
                              } else if (dialog?.kind === "edit") {
                                await descriptor.update(dialog.node, document);
                                setStatus(formatUpdateStatus?.(dialog.node) ?? `Updated ${dialog.node.label}.`);
                              }
                              closeDialog();
                              await refresh();
                            } catch (e) {
                              setDialogError(e instanceof Error ? e.message : "save failed");
                            }
                          },
                  })
                : null;
            if (custom) return custom;
            return (
              <SchemaPropertyGrid
                key={`${paramSchema.typeKey}:${formSession}`}
                fields={paramSchema.fields}
                flattenedSchema={paramSchema.flattenedSchema}
                bundledSchema={paramSchema.bundledSchema}
                lineage={paramSchema.lineage}
                registry={registry}
                catalogResolver={catalogResolver}
                documentClassFqn={paramSchema.typeKey}
                initialDocument={editorDocument}
                disabled={dialog?.kind === "view"}
                onSubmit={
                  dialog?.kind === "view"
                    ? undefined
                    : async (document) => {
                        setDialogError(null);
                        try {
                          if (dialog?.kind === "create") {
                            await descriptor.add(dialog.parent, dialog.childType, dialog.position, document);
                            setStatus(`Created ${dialog.childType.label}.`);
                          } else if (dialog?.kind === "edit") {
                            await descriptor.update(dialog.node, document);
                            setStatus(formatUpdateStatus?.(dialog.node) ?? `Updated ${dialog.node.label}.`);
                          }
                          closeDialog();
                          await refresh();
                        } catch (e) {
                          setDialogError(e instanceof Error ? e.message : "save failed");
                        }
                      }
                }
                submitLabel={dialog?.kind === "edit" ? editSubmitLabel : createSubmitLabel}
              />
            );
          })()
        ) : dialogError ? null : (
          <p role="status">Loading…</p>
        )}
      </RecordDialog>
    </section>
  );
}