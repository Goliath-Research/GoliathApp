import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SemanticEntityListWorkspace } from "@/components/SemanticEntityListWorkspace";
import { parseSemanticListSearchParams } from "@/lib/semantic-list-query";
import { PortalSessionDeniedError } from "@/server/portal/bridge";
import { isKnownPortalError, loadSemanticEntityList } from "@/server/portal/semantic-ui";
import { SESSION_COOKIE_NAME } from "@/server/session/cookies";

export const dynamic = "force-dynamic";

export default async function AdminSemanticEntityPage({
  params,
  searchParams,
}: {
  params: Promise<{ namespace: string; entity: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    redirect("/login");
  }
  const { namespace, entity } = await params;
  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const query = parseSemanticListSearchParams(resolvedSearchParams);

  try {
    const data = await loadSemanticEntityList(
      token,
      decodeURIComponent(namespace),
      decodeURIComponent(entity),
      query,
    );
    return (
      <SemanticEntityListWorkspace
        mode="admin"
        entity={data.entity}
        attributes={data.attributes}
        restrictedCount={data.restrictedCount}
        relations={data.relations}
        methods={data.methods}
        initialRows={data.rows}
        initialTotalCount={data.totalCount}
        initialPage={data.page}
        initialPageSize={data.pageSize}
        initialSource={data.source}
        initialListNotice={data.listNotice ?? null}
        initialSearch={query.search ?? ""}
        initialSortBy={query.sortBy ?? null}
        initialSortDir={query.sortDir ?? "asc"}
        initialFilters={query.filters ?? {}}
      />
    );
  } catch (err) {
    if (err instanceof PortalSessionDeniedError) {
      redirect("/login");
    }
    if (isKnownPortalError(err)) {
      return (
        <div className="g-portal-stage" data-testid="admin-entity-error">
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
