import { describe, expect, it } from "vitest";
import { DatabaseLoginPolicyError, resolveDatabaseLoginMode } from "./login-mode";

const OPENBAO = {
  GOLIATH_OPENBAO_ADDR: "https://bao.example:8200/",
  GOLIATH_OPENBAO_CACERT: "/etc/goliath/openbao-ca.pem",
  GOLIATH_OPENBAO_AUTH: "approle",
  GOLIATH_OPENBAO_ROLE_ID: "role-id",
  GOLIATH_OPENBAO_SECRET_ID_FILE: "/run/secrets/secret-id",
};

describe("resolveDatabaseLoginMode", () => {
  it("keeps the static development login when no role is set and nothing is required", () => {
    expect(resolveDatabaseLoginMode({ PGPASSWORD: "dev" })).toEqual({ kind: "static" });
  });

  it.each(["1", "true", "yes"])("fails closed with GOLIATH_REQUIRE_ISSUED_DB_LOGIN=%s and no role", (flag) => {
    const env = { GOLIATH_REQUIRE_ISSUED_DB_LOGIN: flag, PGPASSWORD: "static-pw", GOLIATH_PORTAL_PASSWORD: "static-pw" };
    expect(() => resolveDatabaseLoginMode(env)).toThrow(DatabaseLoginPolicyError);
    expect(() => resolveDatabaseLoginMode(env)).toThrow(/refusing to fall back to a static database password/);
    try {
      resolveDatabaseLoginMode(env);
    } catch (err) {
      expect(String((err as Error).message)).not.toContain("static-pw");
    }
  });

  it("fails closed when a role is set but OpenBao is not configured", () => {
    expect(() =>
      resolveDatabaseLoginMode({ GOLIATH_DB_CREDENTIAL_ROLE: "goliath-portal", GOLIATH_REQUIRE_ISSUED_DB_LOGIN: "1" }),
    ).toThrow(/GOLIATH_OPENBAO_ADDR/);
    expect(() =>
      resolveDatabaseLoginMode({
        GOLIATH_DB_CREDENTIAL_ROLE: "goliath-portal",
        GOLIATH_OPENBAO_ADDR: "https://bao.example:8200",
      }),
    ).toThrow(/GOLIATH_OPENBAO_ROLE_ID and GOLIATH_OPENBAO_SECRET_ID_FILE/);
    expect(() =>
      resolveDatabaseLoginMode({
        GOLIATH_DB_CREDENTIAL_ROLE: "goliath-portal",
        GOLIATH_OPENBAO_ADDR: "https://bao.example:8200",
        GOLIATH_OPENBAO_AUTH: "token",
      }),
    ).toThrow(/GOLIATH_OPENBAO_TOKEN_FILE/);
  });

  it("refuses plain http except loopback with the explicit dev flag", () => {
    const base = { ...OPENBAO, GOLIATH_DB_CREDENTIAL_ROLE: "goliath-portal" };
    expect(() => resolveDatabaseLoginMode({ ...base, GOLIATH_OPENBAO_ADDR: "http://bao.example:8200" })).toThrow(
      /https/,
    );
    expect(() =>
      resolveDatabaseLoginMode({
        ...base,
        GOLIATH_OPENBAO_ADDR: "http://bao.example:8200",
        GOLIATH_OPENBAO_ALLOW_INSECURE_HTTP: "1",
      }),
    ).toThrow(/loopback/);
    const ok = resolveDatabaseLoginMode({
      ...base,
      GOLIATH_OPENBAO_ADDR: "http://127.0.0.1:8200",
      GOLIATH_OPENBAO_ALLOW_INSECURE_HTTP: "1",
    });
    expect(ok.kind).toBe("issued");
  });

  it("rejects invalid role names", () => {
    expect(() => resolveDatabaseLoginMode({ ...OPENBAO, GOLIATH_DB_CREDENTIAL_ROLE: "../sys/raw" })).toThrow(
      DatabaseLoginPolicyError,
    );
  });

  it("parses the production env staged on the app host", () => {
    const mode = resolveDatabaseLoginMode({
      ...OPENBAO,
      GOLIATH_ENV: "production",
      GOLIATH_DB_CREDENTIAL_ROLE: "goliath-portal",
      GOLIATH_REQUIRE_ISSUED_DB_LOGIN: "1",
    });
    expect(mode).toEqual({
      kind: "issued",
      role: "goliath-portal",
      openbao: {
        addr: "https://bao.example:8200",
        caCertFile: "/etc/goliath/openbao-ca.pem",
        namespace: undefined,
        auth: "approle",
        roleId: "role-id",
        secretIdFile: "/run/secrets/secret-id",
        approleMount: "approle",
        tokenFile: undefined,
        databaseMount: "database",
        timeoutMs: 10_000,
      },
    });
  });

  it("supports GOLIATH_OPENBAO_ROLE_ID_FILE and detects *-prod env names", () => {
    const mode = resolveDatabaseLoginMode({
      GOLIATH_ENV: "goliath-prod",
      GOLIATH_OPENBAO_ADDR: "https://bao.example:8200",
      GOLIATH_OPENBAO_AUTH: "approle",
      GOLIATH_OPENBAO_ROLE_ID_FILE: "/run/secrets/role-id",
      GOLIATH_OPENBAO_SECRET_ID_FILE: "/run/secrets/secret-id",
      GOLIATH_DB_CREDENTIAL_ROLE: "goliath-portal",
      GOLIATH_REQUIRE_ISSUED_DB_LOGIN: "1",
    });
    expect(mode.kind).toBe("issued");
    if (mode.kind === "issued") {
      expect(mode.openbao.roleId).toBeUndefined();
      expect(mode.openbao.roleIdFile).toBe("/run/secrets/role-id");
    }

    expect(() =>
      resolveDatabaseLoginMode({
        GOLIATH_ENV: "goliath-prod",
        GOLIATH_OPENBAO_ADDR: "http://127.0.0.1:8200",
        GOLIATH_OPENBAO_ALLOW_INSECURE_HTTP: "1",
        GOLIATH_OPENBAO_ROLE_ID_FILE: "/run/secrets/role-id",
        GOLIATH_OPENBAO_SECRET_ID_FILE: "/run/secrets/secret-id",
        GOLIATH_DB_CREDENTIAL_ROLE: "goliath-portal",
      }),
    ).toThrow(/refused in production/);
  });
});
