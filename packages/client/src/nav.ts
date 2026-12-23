import type { PlatformObjectKind, PresentationKind } from "@goliath/ui";
import { PLATFORM_GENERIC_KIND, PLATFORM_OBJECT_KINDS } from "@goliath/ui";

export enum NavAccessLevel {
  None = "none",
  Read = "read",
  Write = "write",
}

export enum AccessEffect {
  Allow = "allow",
  Deny = "deny",
}

export enum MetaDeletePolicy {
  HardDelete = "hard_delete",
  SoftDelete = "soft_delete",
  NoDelete = "no_delete",
}

export enum MetaObjectStatus {
  Active = "active",
  Deleted = "deleted",
  Archived = "archived",
}

function makeEnumParser<T extends string>(enumObj: Record<string, T>, label: string) {
  const allowed = new Set<string>(Object.values(enumObj));
  return (raw: unknown): T => {
    const val = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
    if (!allowed.has(val)) {
      throw new Error(`Invalid ${label}: ${String(raw)}`);
    }
    return val as T;
  };
}

export const parseNavAccessLevel = makeEnumParser(NavAccessLevel, "portal.nav_access_level");
export const parseAccessEffect = makeEnumParser(AccessEffect, "portal.access_effect");
export const parseMetaDeletePolicy = makeEnumParser(MetaDeletePolicy, "portal.meta_delete_policy");
export const parseMetaObjectStatus = makeEnumParser(MetaObjectStatus, "portal.meta_object_status");

/** Row from `portal.sp_session_operator_nav_tree` (via host BFF). */
export type OperatorNavNode = {
  nodeId: number;
  parentId: number | null;
  caption: string;
  seq: number;
  presentationKind: PresentationKind;
  /** Official `portal."NavTree"."NodePath"` (e.g. `/app/meta/classes`). */
  nodePath: string | null;
  accessLevel?: NavAccessLevel;
  canRead?: boolean;
  canWrite?: boolean;
};

export function coercePresentationKind(raw: string): PresentationKind {
  if ((PLATFORM_OBJECT_KINDS as readonly string[]).includes(raw)) {
    return raw as PlatformObjectKind;
  }
  if (raw === PLATFORM_GENERIC_KIND) {
    return PLATFORM_GENERIC_KIND;
  }
  return PLATFORM_GENERIC_KIND;
}

export type OperatorNavTreeNode = OperatorNavNode & {
  children: OperatorNavTreeNode[];
  /** Nav href under the platform host (`/app/...`). */
  href: string;
};

/** Build nested tree from flat permission-filtered nav rows. */
export function buildOperatorNavTree(nodes: OperatorNavNode[]): OperatorNavTreeNode[] {
  const byId = new Map<number, OperatorNavTreeNode>();
  for (const node of nodes) {
    const path = node.nodePath?.trim() || null;
    const href = path && path.startsWith("/") ? path : `/app`;
    byId.set(node.nodeId, { ...node, children: [], href });
  }
  const roots: OperatorNavTreeNode[] = [];
  for (const node of byId.values()) {
    if (node.parentId != null && byId.has(node.parentId)) {
      byId.get(node.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortRec = (list: OperatorNavTreeNode[]) => {
    list.sort((a, b) => a.seq - b.seq || a.nodeId - b.nodeId);
    for (const n of list) sortRec(n.children);
  };
  sortRec(roots);
  return roots;
}
