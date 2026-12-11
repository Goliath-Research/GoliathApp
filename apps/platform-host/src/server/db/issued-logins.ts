import type { IssuedDatabaseLogin, OpenBaoDbClient } from "./openbao-db-client";

export type DbLoginLogger = Pick<Console, "info" | "warn">;

export type RotationListener = (next: IssuedDatabaseLogin, previous: IssuedDatabaseLogin | null) => void;

type Issuer = Pick<OpenBaoDbClient, "issueDatabaseLogin" | "revoke">;

/**
 * Caches one issued login per role (port of IssuedDatabaseLogins in
 * goliath_app.security.db_credentials). A login is reissued once less than
 * ``max(minMarginSeconds, refreshFraction * ttl)`` is left (about 2/3 into its life), so the
 * previous pools have the remaining third to drain before OpenBao drops the role.
 */
export class IssuedDatabaseLogins {
  private currentLogin: IssuedDatabaseLogin | null = null;
  private inflight: Promise<IssuedDatabaseLogin> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<RotationListener>();
  private closed = false;
  readonly refreshFraction: number;
  readonly minMarginSeconds: number;
  readonly retrySeconds: number;
  private readonly now: () => number;
  private readonly log: DbLoginLogger;
  private readonly backgroundRefresh: boolean;

  constructor(
    private readonly issuer: Issuer,
    readonly role: string,
    opts: {
      refreshFraction?: number;
      minMarginSeconds?: number;
      retrySeconds?: number;
      now?: () => number;
      logger?: DbLoginLogger;
      backgroundRefresh?: boolean;
    } = {},
  ) {
    if (!role.trim()) throw new Error("database credential role is required");
    this.refreshFraction = opts.refreshFraction ?? 0.33;
    this.minMarginSeconds = opts.minMarginSeconds ?? 30;
    this.retrySeconds = opts.retrySeconds ?? 15;
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? console;
    this.backgroundRefresh = opts.backgroundRefresh ?? true;
  }

  marginMs(login: IssuedDatabaseLogin): number {
    return Math.max(this.minMarginSeconds, login.leaseDurationSeconds * this.refreshFraction) * 1000;
  }

  /** When this login should be replaced (ms epoch). */
  refreshAtMs(login: IssuedDatabaseLogin): number {
    return login.expiresAtMs - this.marginMs(login);
  }

  needsRefresh(login: IssuedDatabaseLogin): boolean {
    return this.now() >= this.refreshAtMs(login);
  }

  /** The login currently handed to new pools, without issuing. */
  peek(): IssuedDatabaseLogin | null {
    return this.currentLogin;
  }

  onRotate(listener: RotationListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Current login, reissued when due. Single-flight: concurrent callers share one issuance.
   * If reissue fails while the old login still has life left, keep serving the old one.
   */
  async current(): Promise<IssuedDatabaseLogin> {
    if (this.closed) throw new Error("database logins are shut down");
    const cur = this.currentLogin;
    if (cur && !this.needsRefresh(cur)) return cur;
    try {
      return await this.rotate();
    } catch (err) {
      if (cur && this.now() < cur.expiresAtMs - 5_000) {
        this.log.warn(
          `[platform-host] reissuing the database login for role ${this.role} failed; keeping the current one: ${(err as Error).message}`,
        );
        return cur;
      }
      throw err;
    }
  }

  /** Issue a new login now and publish it to rotation listeners. */
  rotate(): Promise<IssuedDatabaseLogin> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const next = await this.issuer.issueDatabaseLogin(this.role);
        if (this.closed) {
          await this.safeRevoke(next);
          throw new Error("database logins are shut down");
        }
        const previous = this.currentLogin;
        this.currentLogin = next;
        this.log.info(
          `[platform-host] issued database login for role ${this.role} (effective ttl ${next.leaseDurationSeconds}s)`,
        );
        this.schedule(this.refreshAtMs(next) - this.now());
        for (const listener of this.listeners) listener(next, previous);
        return next;
      } catch (err) {
        if (!this.closed && this.currentLogin) this.schedule(this.retrySeconds * 1000);
        throw err;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private schedule(delayMs: number): void {
    if (!this.backgroundRefresh || this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.current().catch((err: Error) =>
        this.log.warn(`[platform-host] background database login refresh failed: ${err.message}`),
      );
    }, Math.max(0, delayMs));
    this.timer.unref?.();
  }

  /** Revoke a login that no pool uses any more (errors are logged, never thrown). */
  async safeRevoke(login: IssuedDatabaseLogin): Promise<void> {
    try {
      await this.issuer.revoke(login);
    } catch (err) {
      this.log.warn(
        `[platform-host] revoking a database login for role ${this.role} failed (it still expires on schedule): ${(err as Error).message}`,
      );
    }
  }

  /** Stop refreshing. The caller revokes logins once their pools are drained. */
  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
