import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EntityBoundDashboard } from "./EntityBoundDashboard.js";
import { GuidedWorkflowWizard } from "./GuidedWorkflowWizard.js";
import {
  sanitizeRealtimePayload,
  type EntityDashboardData,
  type GuidedWorkflowPlan,
  type WorkflowRealtimeSnapshot,
} from "./guided-workflow-types.js";
import type { SemanticAttributeMeta, SemanticRelationMeta } from "./types.js";

afterEach(() => {
  cleanup();
});

const SAMPLE_ATTRS: SemanticAttributeMeta[] = [
  {
    id: 1,
    entityId: 10,
    code: "order_id",
    columnName: "id",
    jsonType: "integer",
    role: "key",
    filterableOps: ["eq"],
    sensitivity: "none",
  },
  {
    id: 2,
    entityId: 10,
    code: "title",
    columnName: "title",
    jsonType: "string",
    role: "list",
    filterableOps: ["eq"],
    sensitivity: "none",
    required: true,
  },
  {
    id: 3,
    entityId: 10,
    code: "status",
    columnName: "status",
    jsonType: "string",
    role: "filter",
    filterableOps: ["eq"],
    sensitivity: "none",
  },
  {
    id: 4,
    entityId: 10,
    code: "restricted_pin",
    columnName: "restricted_pin",
    jsonType: "string",
    role: "detail",
    filterableOps: [],
    sensitivity: "restricted",
  },
];

const SAMPLE_RELATIONS: SemanticRelationMeta[] = [
  {
    id: 20,
    namespace: "acme_ops",
    sourceEntityId: 10,
    sourceNamespace: "acme_ops",
    sourceEntityCode: "work_order",
    targetEntityId: 11,
    targetNamespace: "acme_ops",
    targetEntityCode: "work_item",
    code: "items",
    displayName: "Work Items",
    description: "Child items",
    inverseCode: "parent_order",
    cardinality: "one_to_many",
    minCard: 0,
    maxCard: null,
    isHierarchical: false,
    sourceAttributeCode: "order_id",
    targetAttributeCode: "order_id",
    navigationRole: "child",
    allowedTransitions: [],
    metaLinkId: null,
  },
];

const SAMPLE_PLAN: GuidedWorkflowPlan = {
  workflowName: "guided.acme_ops.work_order",
  entityNamespace: "acme_ops",
  entityCode: "work_order",
  entityDisplayName: "Work Order",
  recordId: null,
  maxDepth: 3,
  specHash: "abc123",
  cyclesAvoided: 1,
  restrictedAttributesOmitted: 1,
  filteredActionsCount: 0,
  steps: [
    {
      stepKey: "step_create_work_order",
      nodeKey: "if_root_work_order",
      stepKind: "entity_form",
      title: "Create or select Work Order",
      description: "Author typed attributes for Work Order.",
      entityNamespace: "acme_ops",
      entityCode: "work_order",
      depth: 0,
      required: true,
      attributes: [
        {
          code: "title",
          columnName: "title",
          jsonType: "string",
          role: "list",
          sensitivity: "none",
          required: true,
        },
        {
          code: "restricted_pin",
          columnName: "restricted_pin",
          jsonType: "string",
          role: "detail",
          sensitivity: "restricted",
        },
      ],
      branchVar: "has_existing_record",
      branches: [
        {
          optionKey: "create",
          label: "Create new Work Order",
          caseValue: 0,
          nodeKey: "step_create_work_order",
        },
        {
          optionKey: "existing",
          label: "Use existing Work Order",
          caseValue: 1,
          nodeKey: "step_update_work_order",
        },
      ],
    },
    {
      stepKey: "switch_rel_stage",
      nodeKey: "switch_rel_stage",
      stepKind: "branch_switch",
      title: "Choose next path: Stage Routing",
      description: "Select a valid transition.",
      entityNamespace: "acme_ops",
      entityCode: "stage",
      depth: 1,
      required: false,
      attributes: [],
      branchVar: "transition_stage",
      branches: [
        { optionKey: "approve", label: "Approve", caseValue: 0, nodeKey: "step_tr_0" },
        { optionKey: "escalate", label: "Escalate", caseValue: 1, nodeKey: "step_tr_1" },
      ],
    },
    {
      stepKey: "foreach_items",
      nodeKey: "foreach_items",
      stepKind: "foreach_children",
      title: "Add Work Items",
      description: "Add child Work Item records.",
      entityNamespace: "acme_ops",
      entityCode: "work_item",
      depth: 1,
      required: false,
      cardinality: "one_to_many",
      collectionVar: "items_items",
      attributes: [
        {
          code: "label",
          columnName: "label",
          jsonType: "string",
          role: "list",
          sensitivity: "none",
          required: true,
        },
      ],
      branches: [],
    },
    {
      stepKey: "wait_entity_0",
      nodeKey: "wait_entity_0",
      stepKind: "wait_event",
      title: "Await Dispatch completion",
      description: "Waiting for async completion event.",
      entityNamespace: "acme_ops",
      entityCode: "work_order",
      depth: 0,
      required: true,
      attributes: [],
      branches: [],
      waitEventType: "semantic.method.completed.dispatch",
      waitCorrelationVar: "correlationKey",
    },
  ],
};

const SAMPLE_SNAPSHOT: WorkflowRealtimeSnapshot = {
  workflowInstanceId: 77,
  workflowVersionId: 12,
  workflowDefId: 5,
  workflowDefName: "guided.acme_ops.work_order",
  version: "1.0",
  status: "RUNNING",
  startedAtUtc: "2026-12-13T18:00:00.000Z",
  completedAtUtc: null,
  scopeId: 1,
  entityNamespace: "acme_ops",
  entityCode: "work_order",
  recordId: null,
  snapshotAtUtc: "2026-12-13T18:00:05.000Z",
  nodes: [
    {
      nodeExecutionId: 101,
      nodeKey: "step_create_work_order",
      nodeType: "ACTION",
      actionName: "workflow.guided.step",
      waitEventType: null,
      status: "READY",
      resultCode: null,
      attemptNo: 1,
      iterationNo: 0,
      parentNodeExecutionId: null,
      startedAtUtc: "2026-12-13T18:00:00.000Z",
      endedAtUtc: null,
      errorMessage: null,
      outputJson: null,
    },
  ],
  variables: [],
};

describe("GuidedWorkflowWizard (Semantic UI Phase 3)", () => {
  it("renders typed forms with zero JSON textareas and omits G1 restricted fields", () => {
    const onAdvance = vi.fn();
    const { container } = render(
      <GuidedWorkflowWizard
        plan={SAMPLE_PLAN}
        snapshot={SAMPLE_SNAPSHOT}
        connectionMode="sse"
        onAdvanceStep={onAdvance}
      />,
    );

    expect(container.querySelectorAll("textarea")).toHaveLength(0);
    expect(screen.getByTestId("guided-sse-status").textContent).toBe("Live (SSE)");
    expect(container.textContent).not.toContain("restricted_pin");
    expect(screen.getByTestId("guided-branch-option-create")).toBeTruthy();
    expect(screen.getByTestId("guided-branch-option-existing")).toBeTruthy();
  });

  it("submits SWITCH branch choice with typed case value", () => {
    const onAdvance = vi.fn();
    render(
      <GuidedWorkflowWizard
        plan={SAMPLE_PLAN}
        snapshot={SAMPLE_SNAPSHOT}
        connectionMode="polling"
        onAdvanceStep={onAdvance}
      />,
    );

    fireEvent.click(screen.getByTestId("guided-stepper-btn-switch_rel_stage"));
    fireEvent.click(screen.getByTestId("guided-branch-option-escalate"));
    fireEvent.click(screen.getByTestId("guided-step-submit-btn"));

    expect(onAdvance).toHaveBeenCalledWith(
      expect.objectContaining({
        stepKey: "step_tr_1",
        nodeKey: "switch_rel_stage",
        stepKind: "branch_switch",
        branchVar: "transition_stage",
        branchValue: 1,
        selectedOptionKey: "escalate",
      }),
    );
  });

  it("supports WAIT_EVENT step display and signal trigger without JSON textareas", () => {
    const onAdvance = vi.fn();
    const { container } = render(
      <GuidedWorkflowWizard
        plan={SAMPLE_PLAN}
        snapshot={SAMPLE_SNAPSHOT}
        onAdvanceStep={onAdvance}
      />,
    );

    fireEvent.click(screen.getByTestId("guided-stepper-btn-wait_entity_0"));
    expect(screen.getByTestId("guided-wait-event-panel").textContent).toContain(
      "semantic.method.completed.dispatch",
    );
    expect(container.querySelectorAll("textarea")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("guided-signal-event-btn"));
    expect(onAdvance).toHaveBeenCalledWith(
      expect.objectContaining({
        stepKind: "wait_event",
        signalEventType: "semantic.method.completed.dispatch",
      }),
    );
  });
});

describe("EntityBoundDashboard (Semantic UI Phase 3)", () => {
  const dashboardData: EntityDashboardData = {
    entityId: 10,
    namespace: "acme_ops",
    entityCode: "work_order",
    displayName: "Work Order",
    stateAttributeCode: "status",
    resultsRelationCode: "items",
    countsByState: [
      { stateValue: "OPEN", count: 4 },
      { stateValue: "DONE", count: 9 },
    ],
    totalRecords: 13,
    recentRuns: [
      {
        workflowInstanceId: 77,
        workflowDefName: "guided.acme_ops.work_order",
        version: "1.0",
        status: "RUNNING",
        recordId: "42",
        startedAtUtc: "2026-12-13T18:00:00.000Z",
        completedAtUtc: null,
        totalNodes: 4,
        completedNodes: 2,
        activeNodeKey: "wait_entity_0",
        activeNodeType: "WAIT_EVENT",
      },
    ],
    liveRuns: [
      {
        workflowInstanceId: 77,
        workflowDefName: "guided.acme_ops.work_order",
        version: "1.0",
        status: "RUNNING",
        recordId: "42",
        startedAtUtc: "2026-12-13T18:00:00.000Z",
        completedAtUtc: null,
        totalNodes: 4,
        completedNodes: 2,
        activeNodeKey: "wait_entity_0",
        activeNodeType: "WAIT_EVENT",
      },
    ],
    resultsPanel: {
      relationCode: "items",
      relationDisplayName: "Work Items",
      targetNamespace: "acme_ops",
      targetEntityCode: "work_item",
      attributes: [],
      rows: [{ id: 1, label: "Item A", quantity: 3 }],
    },
    templates: [],
    activeTemplate: {
      objId: 1,
      templateKey: "default_entity_operations",
      label: "Default Entity Operations Dashboard",
      description: "Generic template",
      entityNamespace: "*",
      entityCode: "*",
      stateAttributeCode: "status",
      resultsRelationCode: "items",
      refreshMode: "sse",
      showCountsByState: true,
      showRecentRuns: true,
      showLiveMonitor: true,
      showResultsPanel: true,
      maxRows: 25,
      visibility: "organization",
    },
    restrictedCount: 1,
    canManageTemplates: true,
    generatedAtUtc: "2026-12-13T18:01:00.000Z",
  };

  it("renders all 4 panels and typed template configurator with zero JSON textareas and no restricted options", () => {
    const onSaveTemplate = vi.fn();
    const { container } = render(
      <EntityBoundDashboard
        data={dashboardData}
        attributes={SAMPLE_ATTRS}
        relations={SAMPLE_RELATIONS}
        connectionMode="sse"
        onSaveTemplate={onSaveTemplate}
      />,
    );

    expect(screen.getByTestId("dashboard-panel-counts")).toBeTruthy();
    expect(screen.getByTestId("dashboard-panel-live")).toBeTruthy();
    expect(screen.getByTestId("dashboard-panel-recent")).toBeTruthy();
    expect(screen.getByTestId("dashboard-panel-results")).toBeTruthy();
    expect(screen.getByTestId("dashboard-g1-notice")).toBeTruthy();

    fireEvent.click(screen.getByTestId("dashboard-configure-template-btn"));
    const form = screen.getByTestId("dashboard-template-config-form");
    expect(container.querySelectorAll("textarea")).toHaveLength(0);
    expect(form.textContent).not.toContain("restricted_pin");

    fireEvent.click(screen.getByTestId("dashboard-save-template-btn"));
    expect(onSaveTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        entityNamespace: "acme_ops",
        entityCode: "work_order",
        refreshMode: "sse",
      }),
    );
  });

  it("sanitizes G1 restricted fields and credential-like keys from SSE payloads", () => {
    const raw = {
      status: "RUNNING",
      restricted_pin: "SECRET_PIN_9999",
      nested: {
        api_key: "sk-1234",
        restricted_pin: "LEAK",
        safe_count: 5,
      },
    };
    const clean = sanitizeRealtimePayload(raw, SAMPLE_ATTRS) as Record<string, unknown>;
    expect(clean.status).toBe("RUNNING");
    expect("restricted_pin" in clean).toBe(false);
    const nested = clean.nested as Record<string, unknown>;
    expect(nested.api_key).toBe("[redacted]");
    expect("restricted_pin" in nested).toBe(false);
    expect(nested.safe_count).toBe(5);
  });

  it("uses domain key attributes when opening related rows from Final Results / Analysis panel", () => {
    const onOpenRelatedRecord = vi.fn();
    const domainDashboard: EntityDashboardData = {
      ...dashboardData,
      resultsPanel: {
        relationCode: "items",
        relationDisplayName: "Work Items",
        targetNamespace: "acme_ops",
        targetEntityCode: "work_item",
        attributes: [
          {
            id: 501,
            entityId: 11,
            code: "work_item_id",
            columnName: "work_item_id",
            jsonType: "integer",
            role: "key",
            filterableOps: ["eq"],
            sensitivity: "none",
          },
          {
            id: 502,
            entityId: 11,
            code: "label",
            columnName: "label",
            jsonType: "string",
            role: "list",
            filterableOps: ["eq"],
            sensitivity: "none",
          },
        ],
        rows: [{ work_item_id: 3324, label: "Canary item" }],
      },
    };

    render(
      <EntityBoundDashboard
        data={domainDashboard}
        attributes={SAMPLE_ATTRS}
        relations={SAMPLE_RELATIONS}
        onOpenRelatedRecord={onOpenRelatedRecord}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "3324" }));
    expect(onOpenRelatedRecord).toHaveBeenCalledWith("acme_ops", "work_item", "3324");
  });
});
