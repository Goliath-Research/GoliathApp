import type { ConnectionOptions } from "node:tls";
import type { Pool, PoolClient, PoolConfig } from "pg";
import type { DbLoginLogger, IssuedDatabaseLogins } from "./issued-logins";
import type { IssuedDatabaseLogin } from "./openbao-db-client";

/** Where one product's portal pool connects (credentials stripped when logins are issued). */
export type PortalPoolTarget = {
  productId: string;
  connString: string;
  ssl: ConnectionOptions;
};

export type PoolCreator = (config: PoolConfig) => Pool;

type PoolEntry = {
  productId: string;
  pool: Pool;
  login: IssuedDatabaseLogin | null;
  /** Checked-out clients plus connects still waiting; pool.end() waits for this to hit 0. */
  inUse: number;
  retired: boolean;
  ended: Promise<void> | null;
};

/** Put an issued user/password into a credential-free libpq URL. */
export function withLoginCredentials(connString: string, user: string, password: string): string {
  const url = new URL(connString);
  url.username = encodeURIComponent(user);
  url.password = encodeURIComponent(password);
  return url.toString();
}

/**
 * Portal pools, one per product. With issued logins every product pool (GoliathApp and
 * child product databases on the same branch) uses the same branch-wide
 * login. ``pg.Pool`` binds user and password at construction, so a new login means new
 * pools: on rotation the current pools are retired (no new checkouts), new requests open
 * pools with the new login, each retired pool is ended once its last in-flight client is
 * released, and the old login is revoked when every pool that used it has ended.
 */
export class PortalPoolManager {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly retiredByLogin = new Map<IssuedDatabaseLogin, Set<PoolEntry>>();
  private readonly pendingRevoke = new Set<IssuedDatabaseLogin>();
  private readonly allEnded = new Set<Promise<void>>();
  private readonly createPool: PoolCreator;
  private readonly maxConnections: number;
  private readonly log: DbLoginLogger;
  private shuttingDown = false;

  constructor(
    private readonly logins: IssuedDatabaseLogins | null,
    opts: { createPool: PoolCreator; maxConnections?: number; logger?: DbLoginLogger },
  ) {
    this.createPool = opts.createPool;
    this.maxConnections = opts.maxConnections ?? 5;
    this.log = opts.logger ?? console;
    this.logins?.onRotate((_next, previous) => {
      if (previous) this.retireLogin(previous);
    });
  }

  get issued(): boolean {
    return this.logins !== null;
  }

  /** Obtain the first issued login now (startup fail-closed check). */
  async warmUp(): Promise<void> {
    if (this.logins) await this.logins.current();
  }

  /** Check out a client for the product. ``client.release()`` returns it as usual. */
  async connect(target: PortalPoolTarget): Promise<PoolClient> {
    if (this.shuttingDown) throw new Error("portal database pools are shutting down");
    const entry = await this.acquireEntry(target);
    let client: PoolClient;
    try {
      client = await entry.pool.connect();
    } catch (err) {
      this.releaseEntry(entry);
      throw err;
    }
    const release = client.release.bind(client);
    let released = false;
    client.release = ((err?: Error | boolean) => {
      if (released) return;
      released = true;
      release(err);
      this.releaseEntry(entry);
    }) as PoolClient["release"];
    return client;
  }

  /** Reserve (inUse++) a live entry for the current login in one synchronous step. */
  private async acquireEntry(target: PortalPoolTarget): Promise<PoolEntry> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const login = this.logins ? await this.logins.current() : null;
      if (this.shuttingDown) throw new Error("portal database pools are shutting down");
      // A rotation may have landed while we awaited; never open a pool with a superseded login.
      if (this.logins && this.logins.peek() !== login) continue;
      let entry = this.entries.get(target.productId);
      if (entry && (entry.retired || entry.login !== login)) {
        this.retireEntry(entry);
        entry = undefined;
      }
      if (!entry) entry = this.createEntry(target, login);
      entry.inUse++;
      return entry;
    }
    throw new Error("database login rotated repeatedly while connecting; retry the request");
  }

  private createEntry(target: PortalPoolTarget, login: IssuedDatabaseLogin | null): PoolEntry {
    const connectionString = login
      ? withLoginCredentials(target.connString, login.username, login.password)
      : target.connString;
    const pool = this.createPool({ connectionString, ssl: target.ssl, max: this.maxConnections });
    // Idle clients can be terminated when a lease is revoked; never crash the host on it.
    pool.on("error", (err: Error) => {
      this.log.warn(`[platform-host] idle portal database client error (${target.productId}): ${err.message}`);
    });
    const entry: PoolEntry = { productId: target.productId, pool, login, inUse: 0, retired: false, ended: null };
    this.entries.set(target.productId, entry);
    return entry;
  }

  private releaseEntry(entry: PoolEntry): void {
    entry.inUse = Math.max(0, entry.inUse - 1);
    if (entry.retired && entry.inUse === 0) this.endEntry(entry);
  }

  private retireLogin(login: IssuedDatabaseLogin): void {
    let any = false;
    for (const entry of [...this.entries.values()]) {
      if (entry.login === login) {
        this.retireEntry(entry);
        any = true;
      }
    }
    if (!any && !(this.retiredByLogin.get(login)?.size)) {
      this.revokeWhenDrained(login);
    }
  }

  private retireEntry(entry: PoolEntry): void {
    if (this.entries.get(entry.productId) === entry) this.entries.delete(entry.productId);
    if (entry.retired) return;
    entry.retired = true;
    if (entry.login) {
      const set = this.retiredByLogin.get(entry.login) ?? new Set<PoolEntry>();
      set.add(entry);
      this.retiredByLogin.set(entry.login, set);
    }
    if (entry.inUse === 0) this.endEntry(entry);
  }

  private endEntry(entry: PoolEntry): void {
    if (entry.ended) return;
    const ended = entry.pool
      .end()
      .catch((err: Error) =>
        this.log.warn(`[platform-host] closing a retired portal pool failed (${entry.productId}): ${err.message}`),
      )
      .then(() => {
        this.allEnded.delete(ended);
        if (!entry.login) return;
        const set = this.retiredByLogin.get(entry.login);
        set?.delete(entry);
        if (!set || set.size === 0) {
          this.retiredByLogin.delete(entry.login);
          this.revokeWhenDrained(entry.login);
        }
      });
    entry.ended = ended;
    this.allEnded.add(ended);
  }

  private revokeWhenDrained(login: IssuedDatabaseLogin): void {
    if (!this.logins || login.revoked || this.pendingRevoke.has(login)) return;
    if (this.logins.peek() === login && !this.shuttingDown) return;
    this.pendingRevoke.add(login);
    const p = this.logins.safeRevoke(login).finally(() => {
      this.pendingRevoke.delete(login);
      this.allEnded.delete(p);
    });
    this.allEnded.add(p);
  }

  /** Test/diagnostic view (no secrets). */
  snapshot(): { active: string[]; retiredPools: number; inUse: Record<string, number> } {
    let retired = 0;
    for (const set of this.retiredByLogin.values()) retired += set.size;
    return {
      active: [...this.entries.keys()],
      retiredPools: retired,
      inUse: Object.fromEntries([...this.entries].map(([k, e]) => [k, e.inUse])),
    };
  }

  /** Wait for every retired pool to end and every pending revocation to finish. */
  async settled(): Promise<void> {
    while (this.allEnded.size > 0) {
      await Promise.all([...this.allEnded]);
    }
  }

  /**
   * Graceful shutdown: stop refreshing, refuse new checkouts, let in-flight clients finish
   * (up to ``timeoutMs``), end every pool and revoke every login still held.
   */
  async shutdown(timeoutMs = 10_000): Promise<void> {
    if (this.shuttingDown) return this.settled();
    this.shuttingDown = true;
    this.logins?.close();
    const current = this.logins?.peek() ?? null;
    for (const entry of [...this.entries.values()]) this.retireEntry(entry);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.settled(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (current && !current.revoked) {
      await this.logins?.safeRevoke(current);
    }
  }
}
