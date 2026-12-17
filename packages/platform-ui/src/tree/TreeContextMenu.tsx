"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { TreeEditorNode, TreeNodeTypeOption } from "./types.js";

export type TreeContextMenuItem =
  | { kind: "action"; id: string; label: string; disabled?: boolean; disabledHint?: string; onSelect: () => void }
  | {
      kind: "submenu";
      id: string;
      label: string;
      disabled?: boolean;
      disabledHint?: string;
      options: TreeNodeTypeOption[];
      onSelect: (opt: TreeNodeTypeOption) => void;
    };

const MENU_MARGIN = 8;

function clampMenuPosition(
  el: HTMLElement,
  preferredLeft: number,
  preferredTop: number,
): { left: number; top: number } {
  const rect = el.getBoundingClientRect();
  const width = rect.width || el.offsetWidth;
  const height = rect.height || el.offsetHeight;
  const maxLeft = Math.max(MENU_MARGIN, window.innerWidth - width - MENU_MARGIN);
  const maxTop = Math.max(MENU_MARGIN, window.innerHeight - height - MENU_MARGIN);
  return {
    left: Math.min(Math.max(MENU_MARGIN, preferredLeft), maxLeft),
    top: Math.min(Math.max(MENU_MARGIN, preferredTop), maxTop),
  };
}

export type TreeContextMenuProps = {
  open: boolean;
  x: number;
  y: number;
  items: TreeContextMenuItem[];
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  testId?: string;
};

export function buildTreeContextMenuItems(args: {
  node: TreeEditorNode | null;
  childTypes: TreeNodeTypeOption[];
  /** Shown when Add child is disabled because no child types are available. */
  addChildEmptyReason?: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canDelete: boolean;
  onAddChild: (type: TreeNodeTypeOption) => void;
  onEdit: () => void;
  onAddSibling: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onMoveTo: () => void;
  onDelete: () => void;
}): TreeContextMenuItem[] {
  const addChildDisabled = args.childTypes.length === 0;
  const items: TreeContextMenuItem[] = [
    {
      kind: "submenu",
      id: "add-child",
      label: "Add child",
      disabled: addChildDisabled,
      disabledHint: addChildDisabled ? args.addChildEmptyReason : undefined,
      options: args.childTypes,
      onSelect: args.onAddChild,
    },
  ];
  if (args.node) {
    items.push({ kind: "action", id: "edit", label: "Edit parameters", onSelect: args.onEdit });
    items.push({ kind: "action", id: "add-sibling", label: "Add sibling", onSelect: args.onAddSibling });
    items.push({
      kind: "action",
      id: "move-up",
      label: "Move up",
      disabled: !args.canMoveUp,
      onSelect: args.onMoveUp,
    });
    items.push({
      kind: "action",
      id: "move-down",
      label: "Move down",
      disabled: !args.canMoveDown,
      onSelect: args.onMoveDown,
    });
    items.push({ kind: "action", id: "move-to", label: "Move to…", onSelect: args.onMoveTo });
    items.push({
      kind: "action",
      id: "delete",
      label: "Delete",
      disabled: !args.canDelete,
      onSelect: args.onDelete,
    });
  }
  return items;
}

export function TreeContextMenu({
  open,
  x,
  y,
  items,
  onClose,
  returnFocusRef,
  testId,
}: TreeContextMenuProps) {
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const [submenuOpen, setSubmenuOpen] = useState<string | null>(null);
  const [focusIndex, setFocusIndex] = useState(0);
  const [menuPos, setMenuPos] = useState({ left: x, top: y });
  const [submenuFlipLeft, setSubmenuFlipLeft] = useState(false);

  const flatFocusables = useCallback((): HTMLElement[] => {
    if (!menuRef.current) return [];
    return Array.from(menuRef.current.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])'));
  }, []);

  useEffect(() => {
    if (!open) {
      setSubmenuOpen(null);
      setFocusIndex(0);
      setSubmenuFlipLeft(false);
      return;
    }
    setMenuPos({ left: x, top: y });
    const t = window.setTimeout(() => flatFocusables()[0]?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open, x, y, flatFocusables]);

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const next = clampMenuPosition(menuRef.current, x, y);
    setMenuPos(next);
  }, [open, x, y, items, submenuOpen]);

  useLayoutEffect(() => {
    if (!open || !submenuOpen || !menuRef.current || !submenuRef.current) {
      setSubmenuFlipLeft(false);
      return;
    }
    const menuRect = menuRef.current.getBoundingClientRect();
    const subRect = submenuRef.current.getBoundingClientRect();
    const width = subRect.width || submenuRef.current.offsetWidth;
    const overflowRight = menuRect.right + width + MENU_MARGIN > window.innerWidth;
    const roomLeft = menuRect.left - width - MENU_MARGIN >= 0;
    setSubmenuFlipLeft(overflowRight && roomLeft);
  }, [open, submenuOpen, items]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        returnFocusRef?.current?.focus();
        return;
      }
      const focusables = flatFocusables();
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = (focusIndex + 1) % Math.max(focusables.length, 1);
        setFocusIndex(next);
        focusables[next]?.focus();
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        const next = (focusIndex - 1 + focusables.length) % Math.max(focusables.length, 1);
        setFocusIndex(next);
        focusables[next]?.focus();
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [open, focusIndex, flatFocusables, onClose, returnFocusRef]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", onPointer);
    return () => window.removeEventListener("mousedown", onPointer);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      ref={menuRef}
      id={menuId}
      className="g-tree-menu"
      role="menu"
      aria-label="Tree node actions"
      data-testid={testId}
      style={{ position: "fixed", left: menuPos.left, top: menuPos.top, zIndex: 80 }}
    >
      {items.map((item, idx) => {
        if (item.kind === "action") {
          return (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="g-tree-menu__item"
              disabled={item.disabled}
              aria-disabled={item.disabled || undefined}
              data-testid={testId ? `${testId}-${item.id}` : undefined}
              onClick={() => {
                if (item.disabled) return;
                item.onSelect();
                onClose();
                returnFocusRef?.current?.focus();
              }}
              onFocus={() => setFocusIndex(idx)}
            >
              {item.label}
            </button>
          );
        }
        const subId = `${menuId}-${item.id}`;
        const openSub = submenuOpen === item.id;
        return (
          <div key={item.id} className="g-tree-menu__submenu-wrap">
            <button
              type="button"
              role="menuitem"
              className={`g-tree-menu__item${item.disabled && item.disabledHint ? " g-tree-menu__item--stacked" : ""}`}
              aria-haspopup="menu"
              aria-expanded={openSub}
              aria-controls={subId}
              disabled={item.disabled}
              title={item.disabled ? item.disabledHint : undefined}
              data-testid={testId ? `${testId}-${item.id}` : undefined}
              onClick={() => !item.disabled && setSubmenuOpen(openSub ? null : item.id)}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight" && !item.disabled) {
                  e.preventDefault();
                  setSubmenuOpen(item.id);
                }
              }}
              onFocus={() => setFocusIndex(idx)}
            >
              <span>{item.label} ▸</span>
              {item.disabled && item.disabledHint ? (
                <span className="g-tree-menu__hint" data-testid={testId ? `${testId}-${item.id}-disabled-hint` : undefined}>
                  {item.disabledHint}
                </span>
              ) : null}
            </button>
            {openSub ? (
              <div
                id={subId}
                ref={submenuRef}
                className={`g-tree-menu__submenu${submenuFlipLeft ? " g-tree-menu__submenu--flip-left" : ""}`}
                role="menu"
                aria-label={`${item.label} types`}
              >
                {item.options.map((opt) => (
                  <button
                    key={`${opt.typeKey}:${opt.linkName ?? ""}`}
                    type="button"
                    role="menuitem"
                    className="g-tree-menu__item"
                    data-testid={testId ? `${testId}-child-type-${opt.typeKey}` : undefined}
                    onClick={() => {
                      item.onSelect(opt);
                      onClose();
                      returnFocusRef?.current?.focus();
                    }}
                  >
                    {opt.label}
                    {opt.branchKind ?? opt.linkName ? (
                      <span className="g-tree-menu__hint">{opt.branchKind ?? opt.linkName}</span>
                    ) : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** Open the context menu from a tree row (right-click, Menu / Shift+F10, or the row menu button). */
export function openTreeContextMenuFromKeyboard(
  e: React.KeyboardEvent,
  open: () => void,
): void {
  if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
    e.preventDefault();
    open();
  }
}