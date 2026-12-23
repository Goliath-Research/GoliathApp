import { NavAccessLevel, type OperatorNavNode } from "@goliath/client";
import { isPlatformSemanticNamespace, type SemanticNavBindingMeta } from "@goliath/platform-ui";

const SEMANTIC_ENTITIES_ROOT_ID = 900_000;
const SEMANTIC_BINDING_ID_BASE = 900_100;

/**
 * Dynamically merges `portal.semantic_nav_binding` entries into the operator navigation tree.
 * 100% child-agnostic: all captions and entity paths come directly from PostgreSQL bindings.
 */
export function mergeSemanticNavNodes(
  baseNodes: OperatorNavNode[],
  bindings: readonly SemanticNavBindingMeta[],
): OperatorNavNode[] {
  const nonPlatformBindings = bindings.filter(
    (b) => b.namespace && b.entityCode && !isPlatformSemanticNamespace(b.namespace),
  );
  if (nonPlatformBindings.length === 0) {
    return baseNodes;
  }

  const existingPaths = new Set(
    baseNodes.map((n) => n.nodePath).filter((p): p is string => Boolean(p)),
  );
  const merged: OperatorNavNode[] = [...baseNodes];

  // Ensure the generic Entities hub node exists in navigation only when bindings are visible.
  let entitiesRootId =
    merged.find((n) => n.nodePath === "/app/entities")?.nodeId ?? SEMANTIC_ENTITIES_ROOT_ID;
  if (!existingPaths.has("/app/entities")) {
    merged.push({
      nodeId: entitiesRootId,
      parentId: null,
      caption: "Entities",
      seq: 85,
      presentationKind: "semantic_entity",
      nodePath: "/app/entities",
      accessLevel: NavAccessLevel.None,
      canRead: false,
      canWrite: false,
    });
    existingPaths.add("/app/entities");
  }

  let nextSeq = 10;
  for (const binding of nonPlatformBindings) {
    const targetPath = `/app/entities/${encodeURIComponent(binding.namespace!)}/${encodeURIComponent(binding.entityCode!)}`;
    if (existingPaths.has(targetPath)) continue;
    existingPaths.add(targetPath);
    merged.push({
      nodeId: SEMANTIC_BINDING_ID_BASE + binding.id,
      parentId: entitiesRootId,
      caption: binding.caption || binding.entityDisplayName || `${binding.namespace}.${binding.entityCode}`,
      seq: nextSeq,
      presentationKind: "semantic_entity",
      nodePath: targetPath,
      accessLevel: NavAccessLevel.Read,
      canRead: true,
      canWrite: false,
    });
    nextSeq += 10;
  }

  return merged;
}
