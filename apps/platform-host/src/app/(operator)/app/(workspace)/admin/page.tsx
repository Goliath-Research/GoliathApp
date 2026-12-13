import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SemanticEntityCatalogView } from "@/components/SemanticEntityCatalogView";
import { PortalForbiddenError, PortalSessionDeniedError } from "@/server/portal/bridge";
import { semanticListActionBindings } from "@/server/portal/exograph";
import { discoverSemanticCatalog } from "@/server/portal/semantic-ui";
import { SESSION_COOKIE_NAME } from "@/server/session/cookies";

export const dynamic = "force-dynamic";

const ADMIN_QUICK_LINKS = [
  { href: "/app/admin/users", label: "Users" },
  { href: "/app/admin/organizations", label: "Organizations" },
  { href: "/app/admin/roles", label: "Roles" },
  { href: "/app/admin/permissions", label: "Permissions" },
  { href: "/app/admin/scopes", label: "Scopes" },
  { href: "/app/admin/invitations", label: "Invitations" },
  { href: "/app/admin/navigation", label: "Navigation & grants" },
];

export default async function GlobalAdminPage() {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    redirect("/login");
  }

  try {
    const [catalog, methodsRes] = await Promise.all([
      discoverSemanticCatalog(token, "admin"),
      semanticListActionBindings(token, null).catch(() => ({ methods: [] })),
    ]);

    const globalMethods = methodsRes.methods.filter((m) => m.entityId == null);

    return (
      <SemanticEntityCatalogView
        mode="admin"
        title="Global Administration"
        description="Platform, portal, and core semantic entities gated by God Architect and authorized Role2Node admin roles."
        source={catalog.source}
        namespaces={catalog.namespaces}
        entities={catalog.entities}
        navBindings={catalog.navBindings}
        globalMethods={globalMethods}
        quickLinks={ADMIN_QUICK_LINKS}
      />
    );
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      redirect("/login");
    }
    if (err instanceof PortalForbiddenError) {
      return (
        <div className="g-portal-stage" data-testid="admin-access-denied">
          <h2>Global Administration</h2>
          <p role="alert" className="g-host-error">
            {err.message}
          </p>
        </div>
      );
    }
    throw err;
  }
}
