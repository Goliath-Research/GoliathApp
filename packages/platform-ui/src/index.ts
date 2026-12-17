/**
 * Shell/table/tree demo primitives for platform screens.
 * Provenance: list/table layout patterns adapted from Goliath-portal DataTable usage (read-only grids),
 * without copying descendant-product screen switches.
 */
export { DemoNavTree } from "./components/DemoNavTree.js";
export { DemoObjectTable } from "./components/DemoObjectTable.js";
export { PlatformFixtureDemo, FIXTURE_NAV_TREE, FIXTURE_PLATFORM_ROWS } from "./fixture/index.js";
export { OperatorNavList } from "./shell/OperatorNavList.js";
export { OperatorNavTree } from "./shell/OperatorNavTree.js";
export { buildOperatorNavTree, type OperatorNavTreeNode } from "./shell/buildOperatorNavTree.js";
export { PlatformRecordTable } from "./shell/PlatformRecordTable.js";
export { MetaClassHierarchyList, type MetaClassListRow } from "./meta/MetaClassHierarchyList.js";
export { MetaClassExplorer } from "./meta/MetaClassExplorer.js";
export { SchemaPropertyGrid } from "./meta/SchemaPropertyGrid.js";
export { MetaGeneratedFieldForm } from "./meta/MetaGeneratedFieldForm.js";
export { MetaSchemaDocumentForm } from "./meta/MetaSchemaDocumentForm.js";
export { parseFlattenedFieldSchema, propertySchemaFromFlattened } from "./meta/parseFlattenedFieldSchema.js";
export { resolveFieldEditor, resolveFieldEditorDetailed } from "./meta/resolveFieldEditor.js";
export {
  resolveHierarchyFieldEditor,
  resolveClassGridPresentation,
  walkRegistryAncestry,
  type HierarchyPresentationRegistry,
  type HierarchyFieldResolveResult,
  type HierarchyResolution,
} from "./meta/metaHierarchyResolver.js";
export type { MetaCatalogResolver, NestedMetaClassContext, NestedDataTypeContext } from "./meta/metaCatalogResolver.js";
export { parseGoliathRef, catalogRefFromFieldTypeName, type CatalogRef } from "./meta/catalogRef.js";
export { parseReferenceHint, REFERENCE_HINT_KEY, type ReferenceHint } from "./meta/referenceHint.js";
export {
  ReferenceResolverProvider,
  useReferenceResolver,
  type ReferenceOption,
  type ReferenceResolver,
} from "./meta/ReferenceResolverContext.js";
export { ReferencePicker } from "./meta/ReferencePicker.js";
export { PropertyInspectorModal } from "./meta/PropertyInspectorModal.js";
export {
  RecordGrid,
  RecordDialog,
  formatRecordCell,
  filterRecordRows,
  sortRecordRows,
  type RecordGridColumn,
  type RecordGridProps,
  type RecordGridRowAction,
} from "./shell/RecordGrid.js";
export {
  RecordTree,
  buildTreeIndex,
  subtreeKeys,
  type RecordTreeNode,
  type RecordTreeProps,
} from "./shell/RecordTree.js";
export { TreeEditor, type TreeEditorProps } from "./tree/TreeEditor.js";
export { TreeDiagram, type TreeDiagramProps } from "./tree/TreeDiagram.js";
export { TreeContextMenu, buildTreeContextMenuItems, openTreeContextMenuFromKeyboard } from "./tree/TreeContextMenu.js";
export { layoutTreeDiagram, TREE_NODE_WIDTH, TREE_NODE_HEIGHT } from "./tree/tree-graph-layout.js";
export type {
  AllowedChildrenResult,
  TreeDescriptor,
  TreeEditorNode,
  TreeNodeTypeOption,
  TreeParamSchema,
  TreeDiagramNode,
} from "./tree/types.js";
export { normalizeAllowedChildren } from "./tree/types.js";
export {
  PLATFORM_SEMANTIC_NAMESPACES,
  isPlatformSemanticNamespace,
  isAttributeReadOnly,
  isRestrictedSensitivity,
  filterVisibleAttributes,
  stripRestrictedFieldsFromRecord,
  findRestrictedWriteKeys,
  isUtcTimestampField,
  utcIsoFromDateTimeInput,
  dateTimeInputFromUtcIso,
  humanizeCode,
  parseActionParamsSchemaToMeta,
  resolveRecordPrimaryKey,
  resolveRecordMetaObjectId,
  type PlatformSemanticNamespace,
  type SemanticAttributeSensitivity,
  type SemanticJsonType,
  type SemanticAttributeRole,
  type SemanticAttributeMeta,
  type SemanticNamespaceMeta,
  type SemanticEntityMeta,
  type SemanticRelationCardinality,
  type SemanticRelationMeta,
  type SemanticNavBindingMeta,
  type SemanticMethodParamMeta,
  type SemanticMethodMeta,
  type SemanticMethodInvokeResult,
} from "./semantic/types.js";
export {
  SemanticAttributeForm,
  type SemanticAttributeFormProps,
} from "./semantic/SemanticAttributeForm.js";
export {
  SemanticMethodInvocationModal,
  SemanticMethodActionBar,
  type SemanticMethodInvocationModalProps,
  type SemanticMethodActionBarProps,
} from "./semantic/SemanticMethodInvocationModal.js";
export {
  SemanticRelationPanels,
  type SemanticRelationPanelsProps,
  type TraversedRelationPanelData,
} from "./semantic/SemanticRelationPanels.js";
export {
  sanitizeRealtimePayload,
  stepAttributesToSemanticMeta,
  type GuidedWorkflowStepKind,
  type GuidedWorkflowBranchOption,
  type GuidedWorkflowStepAttribute,
  type GuidedWorkflowStep,
  type GuidedWorkflowPlan,
  type WorkflowNodeExecutionView,
  type WorkflowRealtimeSnapshot,
  type GuidedWorkflowInstancePayload,
  type PortalSseConnectionMode,
  type EntityDashboardRefreshMode,
  type EntityDashboardVisibility,
  type EntityDashboardTemplateConfig,
  type EntityStateCountBucket,
  type EntityWorkflowRunSummary,
  type EntityDashboardData,
} from "./semantic/guided-workflow-types.js";
export {
  GuidedWorkflowWizard,
  type GuidedWorkflowWizardProps,
  type GuidedWorkflowStepSubmission,
} from "./semantic/GuidedWorkflowWizard.js";
export {
  EntityBoundDashboard,
  type EntityBoundDashboardProps,
} from "./semantic/EntityBoundDashboard.js";
