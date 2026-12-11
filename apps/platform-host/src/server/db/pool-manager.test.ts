import { EventEmitter } from "node:events";
import type { Pool, PoolClient, PoolConfig } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssuedDatabaseLogins } from "./issued-logins";
import { IssuedDatabaseLogin } from "./openbao-db-client";
import { PortalPoolManager, withLoginCredentials } from "./pool-manager";

const PASSWORD_MARK = "pw-SHOULD-NEVER-LEAK";

class FakeIssuer {
  issued: IssuedDatabaseLogin[] = [];
  revoked: IssuedDatabaseLogin[] = [];
  fail = false;
  constructor(private readonly now: () => number, private readonly ttl = 3600) {}
  async issueDatabaseLogin(_role: string): Promise<IssuedDatabaseLogin> {
    if (this.fail) throw new Error("OpenBao is unreachable (ECONNREFUSED)");
    const n = this.issued.length + 1;
    const login = new IssuedDatabaseLogin(`v-portal-${n}`, `${PASSWORD_MARK}-${n}`, `lease-${n}`, this.ttl, this.now(), `tok-${n}`);
    this.issued.push(login);
    return login;
  }
  async revoke(login: IssuedDatabaseLogin): Promise<void> {
    login.takeOwnerToken();
    this.revoked.push(login);
  }
}

class FakePool extends EventEmitter {
  ended = false;
  connects = 0;
  checkedOut = 0;
  constructor(readonly config: PoolConfig) {
    super();
  }
  async connect(): Promise<PoolClient> {
    if (this.ended) throw new Error("Cannot use a pool after calling end on the pool");
    this.connects++;
    this.checkedOut++;
    const client = { release: () => void this.checkedOut-- } as unknown as PoolClient;
    return client;
  }
  async end(): Promise<void> {
    this.ended = true;
  }
}

const logger = { info: vi.fn(), warn: vi.fn() };
let clock = 1_000_000;
const now = () => clock;

function setup(opts: { ttl?: number } = {}) {
  const issuer = new FakeIssuer(now, opts.ttl);
  const logins = new IssuedDatabaseLogins(issuer, "goliath-portal", { now, logger, backgroundRefresh: false });
  const pools: FakePool[] = [];
  const manager = new PortalPoolManager(logins, {
    logger,
    createPool: (config) => {
      const p = new FakePool(config);
      pools.push(p);
      return p as unknown as Pool;
    },
  });
  return { issuer, logins, pools, manager };
}

const APP = { productId: "goliathapp", connString: "postgresql://db.neon.example:5432/GoliathApp", ssl: { rejectUnauthorized: true } };
const CHILD = { productId: "child-a", connString: "postgresql://db.neon.example:5432/ChildProductDb", ssl: { rejectUnauthorized: true } };

beforeEach(() => {
  clock = 1_000_000;
  logger.info.mockClear();
  logger.warn.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("withLoginCredentials", () => {
  it("injects URL-encoded issued credentials that pg decodes back", async () => {
    const { parse } = await import("pg-connection-string");
    const url = withLoginCredentials(APP.connString, "v-approle-goliath-portal-x", "A1:b/c@d%e");
    const parsed = parse(url);
    expect(parsed.user).toBe("v-approle-goliath-portal-x");
    expect(parsed.password).toBe("A1:b/c@d%e");
    expect(parsed.host).toBe("db.neon.example");
    expect(parsed.database).toBe("GoliathApp");
  });
});

describe("PortalPoolManager with issued logins", () => {
  it("shares one branch-wide login across GoliathApp and per-product pools", async () => {
    const { issuer, pools, manager } = setup();
    (await manager.connect(APP)).release();
    (await manager.connect(CHILD)).release();
    (await manager.connect(APP)).release();
    expect(issuer.issued).toHaveLength(1);
    expect(pools).toHaveLength(2);
    expect(pools[0].config.connectionString).toContain("v-portal-1");
    expect(pools[0].config.connectionString).toContain("/GoliathApp");
    expect(pools[1].config.connectionString).toContain("v-portal-1");
    expect(pools[1].config.connectionString).toContain("/ChildProductDb");
    expect(pools[0].config.ssl).toEqual({ rejectUnauthorized: true });
  });

  it("rotates user+password at ~2/3 of the TTL, drains old pools, then revokes the old login", async () => {
    const { issuer, pools, manager } = setup({ ttl: 3600 });
    const inflight = await manager.connect(APP); // a request still running on login 1
    (await manager.connect(CHILD)).release();

    clock += 2_300 * 1000; // refresh point is 3600 - 0.33*3600 = 2412s: not due yet
    (await manager.connect(APP)).release();
    expect(issuer.issued).toHaveLength(1);

    clock += 200 * 1000; // 2500s: inside the refresh margin
    const fresh = await manager.connect(APP);
    expect(issuer.issued).toHaveLength(2);
    expect(pools).toHaveLength(3);
    expect(pools[2].config.connectionString).toContain("v-portal-2");
    // Child pool on login 1 had no checkouts: ended at once. App pool waits for the in-flight client.
    expect(pools[1].ended).toBe(true);
    expect(pools[0].ended).toBe(false);
    expect(issuer.revoked).toHaveLength(0);

    inflight.release();
    await manager.settled();
    expect(pools[0].ended).toBe(true);
    expect(issuer.revoked.map((l) => l.leaseId)).toEqual(["lease-1"]);

    (await manager.connect(CHILD)).release();
    expect(pools[3].config.connectionString).toContain("v-portal-2");
    fresh.release();
    expect(issuer.revoked).toHaveLength(1);
  });

  it("keeps serving the current login if OpenBao is briefly down during refresh", async () => {
    const { issuer, manager } = setup({ ttl: 3600 });
    (await manager.connect(APP)).release();
    clock += 2_500 * 1000;
    issuer.fail = true;
    (await manager.connect(APP)).release();
    expect(logger.warn).toHaveBeenCalled();
    clock += 1_200 * 1000; // expired
    await expect(manager.connect(APP)).rejects.toThrow(/unreachable/);
  });

  it("single-flights concurrent issuance", async () => {
    const { issuer, manager } = setup();
    const clients = await Promise.all([manager.connect(APP), manager.connect(CHILD), manager.connect(APP)]);
    clients.forEach((c) => c.release());
    expect(issuer.issued).toHaveLength(1);
  });

  it("graceful shutdown drains in-flight clients, ends pools and revokes the login", async () => {
    const { issuer, pools, manager } = setup();
    const c = await manager.connect(APP);
    const done = manager.shutdown(5_000);
    await expect(manager.connect(APP)).rejects.toThrow(/shutting down/);
    expect(pools[0].ended).toBe(false);
    c.release();
    await done;
    expect(pools[0].ended).toBe(true);
    expect(issuer.revoked.map((l) => l.leaseId)).toEqual(["lease-1"]);
  });

  it("background refresh rotates before expiry without a request", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const issuer = new FakeIssuer(Date.now, 90);
    const logins = new IssuedDatabaseLogins(issuer, "goliath-portal", { logger, minMarginSeconds: 30 });
    const pools: FakePool[] = [];
    const manager = new PortalPoolManager(logins, {
      logger,
      createPool: (config) => {
        const p = new FakePool(config);
        pools.push(p);
        return p as unknown as Pool;
      },
    });
    (await manager.connect(APP)).release();
    await vi.advanceTimersByTimeAsync(61_000); // refresh at 90 - max(30, 29.7) = 60s
    expect(issuer.issued).toHaveLength(2);
    expect(pools[0].ended).toBe(true);
    await manager.settled();
    expect(issuer.revoked.map((l) => l.leaseId)).toEqual(["lease-1"]);
    await manager.shutdown(100);
  });

  it("never logs issued passwords or tokens", async () => {
    const { manager } = setup({ ttl: 3600 });
    (await manager.connect(APP)).release();
    clock += 2_500 * 1000;
    (await manager.connect(APP)).release();
    await manager.shutdown(100);
    const logged = JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls]);
    expect(logged).toContain("goliath-portal");
    expect(logged).not.toContain(PASSWORD_MARK);
    expect(logged).not.toContain("tok-");
  });
});

describe("PortalPoolManager static login", () => {
  it("keeps the development static password pool unchanged", async () => {
    const pools: FakePool[] = [];
    const manager = new PortalPoolManager(null, {
      logger,
      createPool: (config) => {
        const p = new FakePool(config);
        pools.push(p);
        return p as unknown as Pool;
      },
    });
    const url = "postgresql://goliath_portal:dev@localhost:5432/portal";
    (await manager.connect({ productId: "goliathapp", connString: url, ssl: {} })).release();
    (await manager.connect({ productId: "goliathapp", connString: url, ssl: {} })).release();
    expect(pools).toHaveLength(1);
    expect(pools[0].config.connectionString).toBe(url);
    expect(pools[0].config.max).toBe(5);
  });
});
