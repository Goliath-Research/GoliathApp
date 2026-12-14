import { describe, expect, it } from "vitest";
import {
  countBranchChildren,
  expandMetaChildTypes,
  filterChildTypesByCardinality,
  wfMetaClassToNodeType,
  wfNodeTypeToMetaClass,
} from "./workflow-tree-child-rules";

describe("workflow-tree-child-rules", () => {
  it("maps workflow/WfStep* class names to node types", () => {
    expect(wfNodeTypeToMetaClass("IF")).toBe("workflow/WfStepIF");
    expect(wfMetaClassToNodeType("workflow/WfStepACTION")).toBe("ACTION");
  });

  it("expands Meta child-type rows", () => {
    const options = expandMetaChildTypes([
      {
        className: "workflow/WfStepSEQUENCE",
        linkName: "ThenBranch",
        branchKind: "THEN",
        minCard: 1,
        maxCard: 1,
      },
    ]);
    expect(options[0]?.typeKey).toBe("SEQUENCE");
    expect(options[0]?.branchKind).toBe("THEN");
  });

  it("hides ELSE once present when maxCard is 1", () => {
    const options = filterChildTypesByCardinality(
      [
        { typeKey: "SEQUENCE", label: "Then", branchKind: "THEN", maxCard: 1 },
        { typeKey: "SEQUENCE", label: "Else", branchKind: "ELSE", maxCard: 1 },
      ],
      [{ parent_node_key: "if_1", child_node_key: "a", branch_kind: "ELSE" }],
      "if_1",
    );
    expect(options.map((o) => o.branchKind)).toEqual(["THEN"]);
    expect(countBranchChildren([{ parent_node_key: "if_1", branch_kind: "ELSE" }], "if_1", "ELSE")).toBe(1);
  });
});