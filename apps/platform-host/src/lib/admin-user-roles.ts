export type ScopedRoleGrantRow = {
  grant_id: number;
  role_name: string;
  scope_name?: string | null;
};

export function formatRoleGrantLabel(grant: ScopedRoleGrantRow): string {
  const scope = grant.scope_name?.trim() || "Scope";
  return `${grant.role_name} (${scope})`;
}

export const NON_INVITABLE_ROLE_NAMES = new Set(["break_glass", "god_architect"]);

export function filterInvitableRoles<T extends { role_id: number; role_name: string }>(roles: T[]): T[] {
  return roles.filter(
    (r) =>
      Number.isFinite(r.role_id) &&
      r.role_id > 0 &&
      !NON_INVITABLE_ROLE_NAMES.has(r.role_name.trim().toLowerCase()),
  );
}

export function formatRoleGrantsSummary(grants: ScopedRoleGrantRow[]): string {
  if (grants.length === 0) {
    return "None — grant role";
  }
  return grants.map(formatRoleGrantLabel).join(", ");
}
