import { fireEvent, render, screen } from "@testing-library/react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  TreeContextMenu,
  buildTreeContextMenuItems,
  openTreeContextMenuFromKeyboard,
} from "./TreeContextMenu.js";

describe("buildTreeContextMenuItems", () => {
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
});