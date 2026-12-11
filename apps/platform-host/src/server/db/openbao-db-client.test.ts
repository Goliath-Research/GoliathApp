import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OpenBaoDbConfig } from "./login-mode";
import { OpenBaoDbClient, OpenBaoDbError } from "./openbao-db-client";

const SECRET_ID = "secret-id-0123456789-SHOULD-NEVER-LEAK";
const DB_PASSWORD = "A1a-dbpassword-SHOULD-NEVER-LEAK";

type Seen = { method: string; url: string; token?: string; body: string };

let dir: string;
let server: https.Server;
let port: number;
let seen: Seen[] = [];
let tokenCounter = 0;
let state: { tokenTtl: number; leaseTtl: number; credsStatus: number; credsBody?: string };

function openssl(args: string[]): void {
  execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "goliath-openbao-tls-"));
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Goliath Test CA"]);
  openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=localhost"]);
  fs.writeFileSync(path.join(dir, "ext.cnf"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
  openssl(["x509", "-req", "-in", "srv.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.pem", "-days", "2", "-extfile", "ext.cnf"]);
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "other.key", "-out", "other.pem", "-days", "2", "-subj", "/CN=Other CA"]);
  fs.writeFileSync(path.join(dir, "secret-id"), `${SECRET_ID}\n`, { mode: 0o600 });

  server = https.createServer(
    { key: fs.readFileSync(path.join(dir, "srv.key")), cert: fs.readFileSync(path.join(dir, "srv.pem")) },
    (req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const token = req.headers["x-vault-token"] as string | undefined;
        seen.push({ method: req.method ?? "", url: req.url ?? "", token, body });
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/v1/auth/approle/login") {
          const parsed = JSON.parse(body) as { role_id: string; secret_id: string };
          if (parsed.role_id !== "portal-role-id" || parsed.secret_id !== SECRET_ID) {
            res.statusCode = 400;
            res.end(JSON.stringify({ errors: ["invalid role or secret ID"] }));
            return;
          }
          tokenCounter += 1;
          res.end(JSON.stringify({ auth: { client_token: `s.token-${tokenCounter}`, lease_duration: state.tokenTtl } }));
          return;
        }
        if (req.url === "/v1/database/creds/goliath-portal") {
          res.statusCode = state.credsStatus;
          res.end(
            state.credsBody ??
              JSON.stringify({
                lease_id: `database/creds/goliath-portal/lease-${tokenCounter}`,
                lease_duration: state.leaseTtl,
                renewable: true,
                data: { username: `v-approle-goliath-portal-${tokenCounter}`, password: DB_PASSWORD },
              }),
          );
          return;
        }
        if (req.url === "/v1/auth/token/revoke-self") {
          res.statusCode = 204;
          res.end();
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ errors: [] }));
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
  state = { tokenTtl: 3600, leaseTtl: 3600, credsStatus: 200 };
});

function config(overrides: Partial<OpenBaoDbConfig> = {}): OpenBaoDbConfig {
  return {
    addr: `https://localhost:${port}`,
    caCertFile: path.join(dir, "ca.pem"),
    auth: "approle",
    roleId: "portal-role-id",
    secretIdFile: path.join(dir, "secret-id"),
    approleMount: "approle",
    databaseMount: "database",
    timeoutMs: 5_000,
    ...overrides,
  };
}

describe("OpenBaoDbClient over verified TLS", () => {
  it("logs in fresh with AppRole, then reads database/creds/<role> with that token", async () => {
    const client = new OpenBaoDbClient(config());
    const login = await client.issueDatabaseLogin("goliath-portal");
    expect(login.username).toMatch(/^v-approle-goliath-portal-/);
    expect(login.password).toBe(DB_PASSWORD);
    expect(login.leaseDurationSeconds).toBeGreaterThanOrEqual(3598);
    expect(login.leaseDurationSeconds).toBeLessThanOrEqual(3600);
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "POST /v1/auth/approle/login",
      "GET /v1/database/creds/goliath-portal",
    ]);
    expect(JSON.parse(seen[0].body)).toEqual({ role_id: "portal-role-id", secret_id: SECRET_ID });
    expect(seen[1].token).toBe(`s.token-${tokenCounter}`);

    // Each issuance performs its own fresh login (the lease is a child of that token).
    const second = await client.issueDatabaseLogin("goliath-portal");
    expect(seen.filter((s) => s.url === "/v1/auth/approle/login")).toHaveLength(2);
    expect(second.username).not.toBe(login.username);
  });

  it("caps the effective lease to the AppRole token's remaining lifetime", async () => {
    state = { tokenTtl: 600, leaseTtl: 3600, credsStatus: 200 };
    const login = await new OpenBaoDbClient(config()).issueDatabaseLogin("goliath-portal");
    expect(login.leaseDurationSeconds).toBeLessThanOrEqual(600);
    expect(login.leaseDurationSeconds).toBeGreaterThan(590);
  });

  it("revokes by revoking the owning token (revoke-self), exactly once", async () => {
    const client = new OpenBaoDbClient(config());
    const login = await client.issueDatabaseLogin("goliath-portal");
    const owner = seen[1].token;
    await client.revoke(login);
    await client.revoke(login);
    const revokes = seen.filter((s) => s.url === "/v1/auth/token/revoke-self");
    expect(revokes).toHaveLength(1);
    expect(revokes[0].token).toBe(owner);
    expect(login.revoked).toBe(true);
  });

  it("refuses a server certificate not signed by GOLIATH_OPENBAO_CACERT", async () => {
    const client = new OpenBaoDbClient(config({ caCertFile: path.join(dir, "other.pem") }));
    await expect(client.issueDatabaseLogin("goliath-portal")).rejects.toThrow(OpenBaoDbError);
    expect(seen).toHaveLength(0);
  });

  it("revokes the fresh token when the creds read fails, and never leaks secrets", async () => {
    state.credsStatus = 403;
    state.credsBody = JSON.stringify({ errors: [`permission denied for ${SECRET_ID}`] });
    const client = new OpenBaoDbClient(config());
    const err = await client.issueDatabaseLogin("goliath-portal").catch((e: Error) => e);
    expect(err).toBeInstanceOf(OpenBaoDbError);
    expect((err as Error).message).toContain("HTTP 403");
    expect((err as Error).message).not.toContain(SECRET_ID);
    expect((err as Error).message).not.toContain("s.token-");
    expect(seen.map((s) => s.url)).toContain("/v1/auth/token/revoke-self");
  });

  it("reports a rejected AppRole login without the secret id", async () => {
    fs.writeFileSync(path.join(dir, "bad-secret-id"), "wrong-secret-SHOULD-NEVER-LEAK", { mode: 0o600 });
    const client = new OpenBaoDbClient(config({ secretIdFile: path.join(dir, "bad-secret-id") }));
    const err = await client.issueDatabaseLogin("goliath-portal").catch((e: Error) => e);
    expect((err as Error).message).toMatch(/AppRole login failed \(HTTP 400\)/);
    expect((err as Error).message).not.toContain("SHOULD-NEVER-LEAK");
  });

  it("never serialises or inspects the issued password or token", async () => {
    const login = await new OpenBaoDbClient(config()).issueDatabaseLogin("goliath-portal");
    const rendered = [JSON.stringify(login), inspect(login, { showHidden: true, depth: 5 }), String(Object.keys(login))].join("\n");
    expect(rendered).not.toContain(DB_PASSWORD);
    expect(rendered).not.toContain("s.token-");
  });
});
