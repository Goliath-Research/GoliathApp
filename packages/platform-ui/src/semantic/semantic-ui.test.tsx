import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReferenceResolverProvider, type ReferenceResolver } from "../meta/ReferenceResolverContext.js";
import { SemanticAttributeForm } from "./SemanticAttributeForm.js";
import {
  SemanticMethodActionBar,
  SemanticMethodInvocationModal,
} from "./SemanticMethodInvocationModal.js";
import { SemanticRelationPanels } from "./SemanticRelationPanels.js";
import {
  filterVisibleAttributes,
  findRestrictedWriteKeys,
  isPlatformSemanticNamespace,
  parseActionParamsSchemaToMeta,
  resolveRecordMetaObjectId,
  stripRestrictedFieldsFromRecord,
  utcIsoFromDateTimeInput,
  type SemanticAttributeMeta,
  type SemanticMethodMeta,
  type SemanticRelationMeta,
} from "./types.js";

afterEach(() => {
  cleanup();
});

const mockResolver: ReferenceResolver = {
  search: vi.fn(async (_kind, _q) => [
    { value: "42", label: "Acme Part #42", detail: "acme.part · 42" },
    { value: "99", label: "Acme Part #99", detail: "acme.part · 99" },
  ]),
};

const SAMPLE_ATTRIBUTES: SemanticAttributeMeta[] = [
  {
    id: 1,
    entityId: 10,
    code: "part_id",
    columnName: "part_id",
    jsonType: "integer",
    role: "key",
    filterableOps: ["eq"],
    sensitivity: "none",
  },
  {
    id: 2,
    entityId: 10,
    code: "name",
    columnName: "name",
    jsonType: "string",
    role: "list",
    filterableOps: ["eq", "starts_with"],
    sensitivity: "none",
    required: true,
  },
  {
    id: 3,
    entityId: 10,
    code: "status",
    columnName: "status",
    jsonType: "string",
    role: "list",
    filterableOps: ["eq"],
    sensitivity: "none",
    enumValues: ["draft", "active", "archived"],
  },
  {
    id: 4,
    entityId: 10,
    code: "active",
    columnName: "active",
    jsonType: "boolean",
    role: "list",
    filterableOps: ["eq"],
    sensitivity: "none",
  },
  {
    id: 5,
    entityId: 10,
    code: "inspected_at_utc",
    columnName: "inspected_at_utc",
    jsonType: "string",
    role: "detail",
    filterableOps: ["gte", "lte"],
    sensitivity: "none",
    format: "date-time",
  },
  {
    id: 6,
    entityId: 10,
    code: "secret_token",
    columnName: "secret_token",
    jsonType: "string",
    role: "detail",
    filterableOps: [],
    sensitivity: "restricted",
  },
];

describe("Semantic UI Phase 2 helpers", () => {
  it("classifies platform vs non-platform namespaces", () => {
    expect(isPlatformSemanticNamespace("platform")).toBe(true);
    expect(isPlatformSemanticNamespace("portal")).toBe(true);
    expect(isPlatformSemanticNamespace("core")).toBe(true);
    expect(isPlatformSemanticNamespace("acme")).toBe(false);
    expect(isPlatformSemanticNamespace("inv")).toBe(false);
  });

  it("enforces G1 restricted attribute filtering, redaction, and plaintext write detection", () => {
    const visible = filterVisibleAttributes(SAMPLE_ATTRIBUTES);
    expect(visible.map((a) => a.code)).not.toContain("secret_token");

    const cleaned = stripRestrictedFieldsFromRecord(
      { part_id: 1, name: "Widget", secret_token: "plaintext-leak" },
      SAMPLE_ATTRIBUTES,
    );
    expect(cleaned).toEqual({ part_id: 1, name: "Widget" });

    expect(
      findRestrictedWriteKeys({ name: "Widget", secret_token: "bad" }, SAMPLE_ATTRIBUTES),
    ).toEqual(["secret_token"]);
    expect(findRestrictedWriteKeys({ name: "Widget" }, SAMPLE_ATTRIBUTES)).toEqual([]);
  });

  it("converts datetime-local inputs to canonical UTC ISO strings", () => {
    expect(utcIsoFromDateTimeInput("2026-12-13T18:30")).toBe("2026-12-13T18:30:00.000Z");
    expect(utcIsoFromDateTimeInput("")).toBeNull();
  });

  it("parses JSON schema into typed SemanticMethodParamMeta without raw JSON fields", () => {
    const params = parseActionParamsSchemaToMeta({
      type: "object",
      required: ["quantity", "scheduled_at_utc"],
      properties: {
        quantity: { type: "integer", title: "Quantity" },
        mode: { type: "string", enum: ["fast", "thorough"] },
        scheduled_at_utc: { type: "string", format: "date-time" },
        notify: { type: "boolean", default: true },
        parent_id: { anyOf: [{ type: "integer", "x-goliath-ref": "semantic:acme.part" }, { type: "null" }] },
      },
    });
    expect(params).toHaveLength(5);
    expect(params.find((p) => p.name === "quantity")?.required).toBe(true);
    expect(params.find((p) => p.name === "mode")?.enumValues).toEqual(["fast", "thorough"]);
    expect(params.find((p) => p.name === "scheduled_at_utc")?.format).toBe("date-time");
    expect(params.find((p) => p.name === "parent_id")?.nullable).toBe(true);
    expect(params.find((p) => p.name === "parent_id")?.referenceKind).toBe("semantic:acme.part");
  });

  it("resolves real Meta object IDs via role='meta_key' and hides edit for legacy keys", () => {
    const legacyAttrs: SemanticAttributeMeta[] = [
      {
        id: 1,
        entityId: 10,
        code: "customer_id",
        columnName: "customer_id",
        jsonType: "integer",
        role: "key",
        filterableOps: ["eq"],
        sensitivity: "none",
      },
    ];
    // Legacy key only: returns null even when entity has metaClassName.
    expect(
      resolveRecordMetaObjectId({ customer_id: 42, name: "Acme" }, legacyAttrs, {
        metaClassName: "acme/Customer",
      }),
    ).toBeNull();

    // Entity with explicit role='meta_key' attribute returns the real Meta object ID.
    const withMetaKey: SemanticAttributeMeta[] = [
      ...legacyAttrs,
      {
        id: 2,
        entityId: 10,
        code: "meta_object_id",
        columnName: "meta_object_id",
        jsonType: "integer",
        role: "meta_key",
        filterableOps: [],
        sensitivity: "none",
      },
    ];
    expect(
      resolveRecordMetaObjectId(
        { customer_id: 42, meta_object_id: 9001, name: "Acme" },
        withMetaKey,
        { metaClassName: "acme/Customer" },
      ),
    ).toBe(9001);

    // Null meta_object_id returns null (unmigrated legacy row).
    expect(
      resolveRecordMetaObjectId(
        { customer_id: 42, meta_object_id: null, name: "Acme" },
        withMetaKey,
        { metaClassName: "acme/Customer" },
      ),
    ).toBeNull();

    // Direct Meta view row carrying obj_id resolves directly.
    expect(
      resolveRecordMetaObjectId({ obj_id: 55, display_label: "Org" }, [], {
        metaClassName: "platform/Organization",
      }),
    ).toBe(55);

    // Non-Meta entity always returns null.
    expect(
      resolveRecordMetaObjectId({ obj_id: 55 }, [], { metaClassName: null }),
    ).toBeNull();
  });
});

describe("SemanticAttributeForm", () => {
  it("renders typed controls with zero textareas, redacts G1 restricted attributes, and submits typed UTC values", async () => {
    const onSubmit = vi.fn();
    const { container } = render(
      <ReferenceResolverProvider resolver={mockResolver}>
        <SemanticAttributeForm
          entityLabel="Part"
          attributes={SAMPLE_ATTRIBUTES}
          mode="create"
          onSubmit={onSubmit}
        />
      </ReferenceResolverProvider>,
    );

    // Zero raw JSON textareas.
    expect(container.querySelectorAll("textarea")).toHaveLength(0);
    // G1 restricted field is redacted and notice is shown.
    expect(screen.queryByTestId("semantic-attribute-form-field-secret_token")).toBeNull();
    expect(screen.getByTestId("semantic-attribute-form-g1-notice")).toHaveTextContent(
      /1 restricted \(G1\) attribute redacted/i,
    );

    fireEvent.change(screen.getByLabelText(/Name/i), { target: { value: "Bolt M8" } });
    fireEvent.change(screen.getByLabelText(/Status/i), { target: { value: "active" } });
    fireEvent.click(screen.getByLabelText(/Active/i));
    fireEvent.change(screen.getByLabelText(/Inspected At Utc/i), {
      target: { value: "2026-12-13T14:00" },
    });

    fireEvent.submit(screen.getByTestId("semantic-attribute-form"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      name: "Bolt M8",
      status: "active",
      active: true,
      inspected_at_utc: "2026-12-13T14:00:00.000Z",
    });
  });
});

describe("SemanticMethodInvocationModal", () => {
  const sampleMethod: SemanticMethodMeta = {
    workflowActionId: 7,
    actionName: "acme.part.release",
    methodId: 11,
    methodName: "release",
    className: "acme/Part",
    entityId: 10,
    entityNamespace: "acme",
    entityCode: "part",
    description: "Release a part for production",
    implKind: "action",
    implRef: "acme.part.release",
    stepUpRequired: false,
    parameters: [
      {
        name: "batch_size",
        label: "Batch Size",
        jsonType: "integer",
        required: true,
        nullable: false,
      },
      {
        name: "release_mode",
        label: "Release Mode",
        jsonType: "string",
        required: true,
        nullable: false,
        enumValues: ["standard", "expedited"],
      },
      {
        name: "effective_at_utc",
        label: "Effective At",
        jsonType: "string",
        required: false,
        nullable: true,
        format: "date-time",
      },
      {
        name: "dry_run",
        label: "Dry Run",
        jsonType: "boolean",
        required: false,
        nullable: false,
      },
    ],
  };

  it("renders typed method buttons and invokes with zero JSON textareas", async () => {
    const onSelect = vi.fn();
    render(<SemanticMethodActionBar methods={[sampleMethod]} onSelectMethod={onSelect} />);
    fireEvent.click(screen.getByTestId("semantic-method-btn-acme.part.release"));
    expect(onSelect).toHaveBeenCalledWith(sampleMethod);

    const onInvoke = vi.fn(async (input) => ({
      invocationId: "inv_abc123",
      actionName: input.actionName,
      className: "acme/Part",
      methodName: "release",
      entityId: input.entityId,
      recordId: input.recordId,
      status: "accepted",
      invokedAtUtc: "2026-12-13T19:00:00.000Z",
      paramsAccepted: input.params,
    }));

    const { container } = render(
      <ReferenceResolverProvider resolver={mockResolver}>
        <SemanticMethodInvocationModal
          method={sampleMethod}
          entityId={10}
          recordId="42"
          onClose={vi.fn()}
          onInvoke={onInvoke}
        />
      </ReferenceResolverProvider>,
    );

    expect(container.querySelectorAll("textarea")).toHaveLength(0);

    fireEvent.change(screen.getByLabelText(/Batch Size/i), { target: { value: "25" } });
    fireEvent.change(screen.getByLabelText(/Release Mode/i), { target: { value: "expedited" } });
    fireEvent.change(screen.getByLabelText(/Effective At/i), {
      target: { value: "2026-12-13T19:00" },
    });
    fireEvent.click(screen.getByLabelText(/Dry Run/i));

    fireEvent.click(screen.getByTestId("semantic-method-submit"));
    await waitFor(() => expect(onInvoke).toHaveBeenCalledTimes(1));
    expect(onInvoke).toHaveBeenCalledWith({
      actionName: "acme.part.release",
      entityId: 10,
      recordId: "42",
      params: {
        batch_size: 25,
        release_mode: "expedited",
        effective_at_utc: "2026-12-13T19:00:00.000Z",
        dry_run: true,
      },
    });
    expect(screen.getByTestId("semantic-method-result")).toHaveTextContent("inv_abc123");
  });
});

describe("SemanticRelationPanels", () => {
  const relation: SemanticRelationMeta = {
    id: 1,
    namespace: "acme",
    sourceEntityId: 10,
    sourceNamespace: "acme",
    sourceEntityCode: "part",
    targetEntityId: 11,
    targetNamespace: "acme",
    targetEntityCode: "lot",
    code: "lots",
    displayName: "Lots",
    description: "",
    inverseCode: "part",
    cardinality: "one_to_many",
    minCard: 0,
    maxCard: null,
    isHierarchical: true,
    sourceAttributeCode: "part_id",
    targetAttributeCode: "part_id",
    navigationRole: "child",
    allowedTransitions: [],
    metaLinkId: null,
  };

  it("renders outgoing relation rows with detail links and typed Link/Create dialogs", async () => {
    const onLink = vi.fn(async () => {});
    const { container } = render(
      <ReferenceResolverProvider resolver={mockResolver}>
        <SemanticRelationPanels
          entityKey="acme.part"
          sourceRecord={{ part_id: 42, name: "Bolt" }}
          panels={[
            {
              relation,
              direction: "outgoing",
              rows: [{ lot_id: 7, part_id: 42, lot_code: "LOT-007" }],
              targetAttributes: [
                {
                  id: 21,
                  entityId: 11,
                  code: "lot_id",
                  columnName: "lot_id",
                  jsonType: "integer",
                  role: "key",
                  filterableOps: ["eq"],
                  sensitivity: "none",
                },
                {
                  id: 22,
                  entityId: 11,
                  code: "lot_code",
                  columnName: "lot_code",
                  jsonType: "string",
                  role: "list",
                  filterableOps: ["eq"],
                  sensitivity: "none",
                  required: true,
                },
              ],
            },
          ]}
          buildRecordHref={(ns, code, id) => `/app/entities/${ns}/${code}/${id}`}
          onLinkRelated={onLink}
        />
      </ReferenceResolverProvider>,
    );

    const link = screen.getByTestId("semantic-rel-row-link-7");
    expect(link).toHaveAttribute("href", "/app/entities/acme/lot/7");

    fireEvent.click(screen.getByTestId("semantic-rel-link-btn"));
    expect(screen.getByTestId("semantic-rel-link-dialog")).toBeInTheDocument();
    expect(container.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("honors readOnly, key, meta_key, internal, and sensitive attributes and shows inline per-field validation errors", async () => {
    const onSubmit = vi.fn(async () => {});
    const attrs: SemanticAttributeMeta[] = [
      {
        id: 1,
        entityId: 20,
        code: "record_id",
        columnName: "record_id",
        jsonType: "integer",
        role: "key",
        filterableOps: ["eq"],
        sensitivity: "none",
      },
      {
        id: 2,
        entityId: 20,
        code: "meta_object_id",
        columnName: "meta_object_id",
        jsonType: "integer",
        role: "meta_key",
        filterableOps: [],
        sensitivity: "none",
      },
      {
        id: 3,
        entityId: 20,
        code: "internal_row_id",
        columnName: "internal_row_id",
        jsonType: "integer",
        role: "detail",
        filterableOps: [],
        sensitivity: "internal",
      },
      {
        id: 4,
        entityId: 20,
        code: "computed_tag",
        columnName: "computed_tag",
        jsonType: "string",
        role: "detail",
        filterableOps: [],
        sensitivity: "none",
        readOnly: true,
      },
      {
        id: 5,
        entityId: 20,
        code: "contact_email",
        columnName: "contact_email",
        jsonType: "string",
        role: "detail",
        filterableOps: [],
        sensitivity: "sensitive",
        required: true,
      },
    ];

    render(
      <ReferenceResolverProvider resolver={mockResolver}>
        <SemanticAttributeForm
          entityLabel="Record"
          attributes={attrs}
          initialValues={{
            record_id: 79,
            meta_object_id: 79,
            internal_row_id: 2,
            computed_tag: "auto",
            contact_email: "",
          }}
          mode="edit"
          onSubmit={onSubmit}
        />
      </ReferenceResolverProvider>,
    );

    expect(screen.getByLabelText(/Record Id/i)).toBeDisabled();
    expect(screen.getByLabelText(/Meta Object Id/i)).toBeDisabled();
    expect(screen.getByLabelText(/Internal Row Id/i)).toBeDisabled();
    expect(screen.getByLabelText(/Computed Tag/i)).toBeDisabled();
    expect(screen.getByLabelText(/Contact Email/i)).not.toBeDisabled();

    // Submitting with empty required field shows inline per-field error
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));
    await waitFor(() => {
      expect(screen.getByTestId("semantic-attribute-form-error-contact_email")).toHaveTextContent(
        "Contact Email is required.",
      );
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // Filling the editable sensitive field submits ONLY the editable field
    fireEvent.change(screen.getByLabelText(/Contact Email/i), {
      target: { value: "ops@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({ contact_email: "ops@example.com" });
    });
  });
});
