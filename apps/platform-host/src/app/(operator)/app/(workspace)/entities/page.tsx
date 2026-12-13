import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SemanticEntityCatalogView } from "@/components/SemanticEntityCatalogView";
import { PortalForbiddenError, PortalSessionDeniedError } from "@/server/portal/bridge";
import { semanticListActionBindings } from "@/server/portal/exograph";
import { discoverSemanticCatalog } from "@/server/portal/semantic-ui";
import { SESSION_COOKIE_NAME } from "@/server/session/cookies";

export const dynamic = "force-dynamic";

export default async function EntitiesCatalogPage() {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    redirect("/login");
  }

  try {
    const [catalog, methodsRes] = await Promise.all([
      discoverSemanticCatalog(token, "entities"),
      semanticListActionBindings(token, null).catch(() => ({ methods: [] })),
    ]);

    const globalMethods = methodsRes.methods.filter((m) => m.entityId == null);

    return (
      <SemanticEntityCatalogView
        mode="entities"
        title="Entities"
        description="Dynamically discovered application namespaces and semantic entities scoped to your active role."
        source={catalog.source}
        namespaces={catalog.namespaces}
        entities={catalog.entities}
        navBindings={catalog.navBindings}
        globalMethods={globalMethods}
      />
    );
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      redirect("/login");
    }
    if (err instanceof PortalForbiddenError) {
      return (
        <div className="g-portal-stage" data-testid="entities-access-denied">
          <h2>Entities</h2>
          <p role="alert" className="g-host-error">
            {err.message}
          </p>
        </div>
      );
    }
    throw err;
  }
}
