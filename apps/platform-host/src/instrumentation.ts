/**
 * Next.js startup hook: fail closed before serving if the database login policy is not met
 * (GOLIATH_REQUIRE_ISSUED_DB_LOGIN=1 without GOLIATH_DB_CREDENTIAL_ROLE / OpenBao, or
 * OpenBao cannot issue the first login). Next.js only logs a failing register(), so the
 * process exits explicitly; the container restarts and keeps refusing until fixed.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { initPortalDatabaseLogins } = await import("./server/db/runtime.js");
  try {
    await initPortalDatabaseLogins();
  } catch (err) {
    console.error(`[platform-host] refusing to start: ${(err as Error).name}: ${(err as Error).message}`);
    process.exit(1);
  }
}
