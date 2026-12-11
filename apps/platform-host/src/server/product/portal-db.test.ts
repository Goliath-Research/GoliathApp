import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultGoliathAppProduct, databaseEnvForProduct } from "./database-env";
import { UnverifiedPortalDatabaseTlsError } from "./pg-tls";
import { resolvePortalBridgeConfigForProduct } from "./portal-db";

const ENV_KEYS = [
  "GOLIATH_PORTAL_DB",
  "PGHOST",
  "PGPORT",
  "PGDATABASE",
  "GOLIATH_PORTAL_USER",
  "GOLIATH_PORTAL_PASSWORD",
  "PGSSLMODE",
  "PGSSLROOTCERT",
  "GOLIATH_PRODUCT_CHILD_A_PORTAL_DB",
  "GOLIATH_PRODUCT_CHILD_A_PGHOST",
  "GOLIATH_PRODUCT_CHILD_A_PGDATABASE",
  "GOLIATH_PRODUCT_CHILD_A_GOLIATH_PORTAL_PASSWORD",
  "GOLIATH_PRODUCT_CHILD_A_PGSSLMODE",
  "GOLIATH_PRODUCT_CHILD_A_PGSSLROOTCERT",
];

describe("portal-db TLS enforcement (W3)", () => {
  const saved: Record<string, string | undefined> = {};

  function setEnv(values: Record<string, string | undefined>): void {
    for (const key of ENV_KEYS) {
      if (!(key in saved)) {
        saved[key] = process.env[key];
      }
      delete process.env[key];
    }
    for (const [k, v] of Object.entries(values)) {
      if (!(k in saved)) {
        saved[k] = process.env[k];
      }
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    for (const key of Object.keys(saved)) {
      delete saved[key];
    }
  });

  it("defaults to verify-full when PGSSLMODE is unset", () => {
    setEnv({
      PGHOST: "db.internal",
      PGDATABASE: "portal",
      GOLIATH_PORTAL_PASSWORD: "secret",
    });

    const cfg = resolvePortalBridgeConfigForProduct(defaultGoliathAppProduct());
    expect(cfg).not.toBeNull();
    expect(cfg?.sslmode).toBe("verify-full");
    expect(cfg?.connString).toBe("postgresql://goliath_portal:secret@db.internal:5432/portal");
    expect(cfg?.ssl.rejectUnauthorized).toBe(true);
    expect(cfg?.ssl.checkServerIdentity).toBeUndefined();
  });

  it.each(["disable", "allow", "prefer", "require"])(
    "refuses unverified sslmode=%s",
    (badMode) => {
      setEnv({
        PGHOST: "db.internal",
        PGDATABASE: "portal",
        GOLIATH_PORTAL_PASSWORD: "secret",
        PGSSLMODE: badMode,
      });

      expect(() => resolvePortalBridgeConfigForProduct(defaultGoliathAppProduct())).toThrow(
        UnverifiedPortalDatabaseTlsError,
      );
    },
  );

  it("refuses GOLIATH_PORTAL_DB override with sslmode=disable or ssl=false", () => {
    setEnv({
      GOLIATH_PORTAL_DB: "postgresql://u:p@db.internal:5432/portal?sslmode=disable",
    });
    expect(() => resolvePortalBridgeConfigForProduct(defaultGoliathAppProduct())).toThrow(
      UnverifiedPortalDatabaseTlsError,
    );

    setEnv({
      GOLIATH_PORTAL_DB: "postgresql://u:p@db.internal:5432/portal?ssl=false",
    });
    expect(() => resolvePortalBridgeConfigForProduct(defaultGoliathAppProduct())).toThrow(
      UnverifiedPortalDatabaseTlsError,
    );
  });

  it("loads PGSSLROOTCERT PEM and supports verify-ca without query string leakage", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "goliath-pg-tls-"));
    const certPath = path.join(tmpDir, "ca.crt");
    fs.writeFileSync(certPath, "-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----\n", "utf8");

    try {
      setEnv({
        GOLIATH_PRODUCT_CHILD_A_PGHOST: "pg.example",
        GOLIATH_PRODUCT_CHILD_A_PGDATABASE: "childdb",
        GOLIATH_PRODUCT_CHILD_A_GOLIATH_PORTAL_PASSWORD: "pw",
        GOLIATH_PRODUCT_CHILD_A_PGSSLMODE: "verify-ca",
        GOLIATH_PRODUCT_CHILD_A_PGSSLROOTCERT: certPath,
      });

      const cfg = resolvePortalBridgeConfigForProduct({
        id: "child-a",
        displayName: "Child A",
        hosts: ["child-a.example"],
        database: databaseEnvForProduct("child-a"),
      });
      expect(cfg).not.toBeNull();
      expect(cfg?.sslmode).toBe("verify-ca");
      expect(cfg?.connString).toBe("postgresql://goliath_portal:pw@pg.example:5432/childdb");
      expect(cfg?.ssl.ca).toContain("TESTCA");
      expect(cfg?.ssl.rejectUnauthorized).toBe(true);
      expect(typeof cfg?.ssl.checkServerIdentity).toBe("function");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("issued logins ignore static passwords and return credential-free URLs", () => {
    setEnv({
      PGHOST: "db.internal",
      PGDATABASE: "GoliathApp",
      GOLIATH_PORTAL_PASSWORD: "static-secret",
      PGPASSWORD: "static-secret",
    });
    const cfg = resolvePortalBridgeConfigForProduct(defaultGoliathAppProduct(), "issued");
    expect(cfg?.credentials).toBe("issued");
    expect(cfg?.connString).toBe("postgresql://db.internal:5432/GoliathApp");
    expect(cfg?.connString).not.toContain("static-secret");

    setEnv({ GOLIATH_PORTAL_DB: "postgresql://u:p@db.internal:5432/portal?sslmode=verify-full" });
    const override = resolvePortalBridgeConfigForProduct(defaultGoliathAppProduct(), "issued");
    expect(override?.connString).toBe("postgresql://db.internal:5432/portal");
  });

  it("issued logins only need host and database for child products", () => {
    setEnv({
      GOLIATH_PRODUCT_CHILD_A_PGHOST: "pg.example",
      GOLIATH_PRODUCT_CHILD_A_PGDATABASE: "ChildProductDb",
    });
    const product = {
      id: "child-a",
      displayName: "Child A",
      portalSubtitle: "",
      hostnames: ["child-a.example"],
      database: databaseEnvForProduct("child-a"),
    };
    expect(resolvePortalBridgeConfigForProduct(product, "static")).toBeNull();
    expect(resolvePortalBridgeConfigForProduct(product, "issued")?.connString).toBe(
      "postgresql://pg.example:5432/ChildProductDb",
    );
  });

  it("fails closed when GOLIATH_REQUIRE_ISSUED_DB_LOGIN=1 has no credential role", () => {
    setEnv({
      PGHOST: "db.internal",
      PGDATABASE: "portal",
      GOLIATH_PORTAL_PASSWORD: "static-secret",
      GOLIATH_REQUIRE_ISSUED_DB_LOGIN: "1",
      GOLIATH_DB_CREDENTIAL_ROLE: undefined,
    });
    expect(() => resolvePortalBridgeConfigForProduct(defaultGoliathAppProduct())).toThrow(
      /GOLIATH_REQUIRE_ISSUED_DB_LOGIN/,
    );
  });
});
