import { fireEvent, render, screen } from "@testing-library/react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  TreeContextMenu,
  buildTreeContextMenuItems,
  openTreeContextMenuFromKeyboard,
} from "./TreeContextMenu.js";

describe("buildTreeContextMenuItems", () => {
  it("surfaces emptyReason on disabled add-child", () => {
    const items = buildTreeContextMenuItems({
      node: { key: "r1", parentKey: "root", label: "Row", typeKey: "row" },
      childTypes: [],
      addChildEmptyReason: "Row is full (12/12 columns)",
      canMoveUp: false,
      canMoveDown: false,
      canDelete: false,
      onAddChild: vi.fn(),
      onEdit: vi.fn(),
      onAddSibling: vi.fn(),
      onMoveUp: vi.fn(),
      onMoveDown: vi.fn(),
      onMoveTo: vi.fn(),
      onDelete: vi.fn(),
    });
    const add = items.find((i) => i.kind === "submenu" && i.id === "add-child");
    expect(add?.kind).toBe("submenu");
    if (add?.kind === "submenu") {
      expect(add.disabled).toBe(true);
      expect(add.disabledHint).toBe("Row is full (12/12 columns)");
    }
  });

  it("includes allowed child types in the add-child submenu", () => {
    const onAddChild = vi.fn();
    const items = buildTreeContextMenuItems({
      node: { key: "1", parentKey: null, label: "Root", typeKey: "app/Node" },
      childTypes: [
        { typeKey: "app/Leaf", label: "Leaf" },
        { typeKey: "app/Branch", label: "Branch" },
      ],
      canMoveUp: false,
      canMoveDown: true,
      canDelete: false,
      onAddChild,
      onEdit: vi.fn(),
      onAddSibling: vi.fn(),
      onMoveUp: vi.fn(),
      onMoveDown: vi.fn(),
      onMoveTo: vi.fn(),
      onDelete: vi.fn(),
    });
    const add = items.find((i) => i.kind === "submenu" && i.id === "add-child");
    expect(add?.kind).toBe("submenu");
    if (add?.kind === "submenu") {
      expect(add.options).toHaveLength(2);
    }
  });
});

describe("TreeContextMenu keyboard", () => {
  it("opens from Shift+F10 on a row menu button handler", () => {
    const open = vi.fn();
    const el = document.createElement("button");
    const e = new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true });
    Object.defineProperty(e, "preventDefault", { value: vi.fn() });
    openTreeContextMenuFromKeyboard(e as unknown as ReactKeyboardEvent, open);
    expect(open).toHaveBeenCalled();
  });

  it("selects a child type from the submenu", async () => {
    const onSelect = vi.fn();
    render(
      <TreeContextMenu
        open
        x={10}
        y={10}
        testId="menu"
        onClose={vi.fn()}
        items={[
          {
            kind: "submenu",
            id: "add-child",
            label: "Add child",
            options: [{ typeKey: "portal/NavNode", label: "portal/NavNode" }],
            onSelect,
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByTestId("menu-add-child"));
    fireEvent.click(screen.getByTestId("menu-child-type-portal/NavNode"));
    expect(onSelect).toHaveBeenCalledWith({ typeKey: "portal/NavNode", label: "portal/NavNode" });
  });

  it("closes on Escape without bubbling to parent handlers", () => {
    const onClose = vi.fn();
    const parentKey = vi.fn();
    render(
      <TreeContextMenu
        open
        x={10}
        y={10}
        testId="menu"
        onClose={onClose}
        items={[
          {
            kind: "action",
            id: "edit",
            label: "Edit",
            onSelect: vi.fn(),
          },
        ]}
      />,
    );
    window.addEventListener("keydown", parentKey);
    fireEvent.keyDown(window, { key: "Escape", bubbles: true });
    expect(onClose).toHaveBeenCalledOnce();
    expect(parentKey).not.toHaveBeenCalled();
    window.removeEventListener("keydown", parentKey);
  });

  it("renders disabled hint text for add-child", () => {
    render(
      <TreeContextMenu
        open
        x={10}
        y={10}
        testId="menu"
        onClose={vi.fn()}
        items={[
          {
            kind: "submenu",
            id: "add-child",
            label: "Add child",
            disabled: true,
            disabledHint: "Row is full (12/12 columns)",
            options: [],
            onSelect: vi.fn(),
          },
        ]}
      />,
    );
    expect(screen.getByTestId("menu-add-child-disabled-hint").textContent).toContain("12/12");
  });
});