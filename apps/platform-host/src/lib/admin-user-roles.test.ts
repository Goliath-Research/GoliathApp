import { describe, expect, it } from "vitest";
import { filterInvitableRoles, formatRoleGrantLabel, formatRoleGrantsSummary } from "./admin-user-roles";

describe("admin-user-roles", () => {
  it("formats grant with scope name", () => {
    expect(
      formatRoleGrantLabel({ grant_id: 1, role_name: "organization_admin", scope_name: "Acme Org" }),
    ).toBe("organization_admin (Acme Org)");
  });

  it("summarizes empty grants", () => {
    expect(formatRoleGrantsSummary([])).toBe("None — grant role");
  });

  it("summarizes multiple grants", () => {
    expect(
      formatRoleGrantsSummary([
        { grant_id: 1, role_name: "reader", scope_name: "Org" },
        { grant_id: 2, role_name: "organization_admin", scope_name: "Org" },
      ]),
    ).toBe("reader (Org), organization_admin (Org)");
  });

  it("excludes break_glass, god_architect, and invalid ids from invitable roles", () => {
    expect(
      filterInvitableRoles([
        { role_id: 1, role_name: "break_glass" },
        { role_id: 2, role_name: "god_architect" },
        { role_id: 3, role_name: "organization_admin" },
        { role_id: 4, role_name: "analyst" },
        { role_id: 0, role_name: "invalid" },
      ]),
    ).toEqual([
      { role_id: 3, role_name: "organization_admin" },
      { role_id: 4, role_name: "analyst" },
    ]);
  });
});
