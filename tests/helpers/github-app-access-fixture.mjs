import { generateKeyPairSync } from "node:crypto";
import { AuditRecord } from "../../src/audit/audit-record.mjs";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const DEFAULT_REPOSITORIES = [
  "tianxin1300/openmanus-v2",
  "tianxin1300/other-repo",
  "tianxin1300/second-repo",
];
const APP_ID = "6239418";
const INSTALLATION_ID = "193439823";
const ACCOUNT_ID = "219831868";
const PERMISSIONS = { contents: "read", metadata: "read", pull_requests: "write" };

export function githubAppTestBindings(repositoryNames = DEFAULT_REPOSITORIES) {
  const repositories = repositoryNames.map((fullName, index) => {
    const [owner, name] = fullName.split("/");
    return {
      id: String(1465838368 + index), full_name: fullName, name,
      owner: { login: owner }, private: false, default_branch: "main",
      html_url: "https://github.com/" + fullName,
    };
  });
  const ids = repositories.map((repo) => repo.id);
  const records = new Map();
  const recordFor = (name) => {
    const userId = name.slice("user:".length);
    if (!records.has(name)) records.set(name, {
      version: 1, userId, installationId: INSTALLATION_ID, accountId: ACCOUNT_ID,
      accountLogin: "tianxin1300", githubUserId: ACCOUNT_ID, githubUserLogin: "tianxin1300",
      authorizedRepositoryIds: [...ids], selectedRepositoryIds: [...ids],
      permissions: PERMISSIONS, connectedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z", lastVerifiedAt: "2026-01-01T00:00:00.000Z",
    });
    return records.get(name);
  };
  const connections = {
    idFromName: (name) => name,
    get(name) {
      return {
        async fetch(input, init = {}) {
          const request = input instanceof Request ? input : new Request(input, init);
          const path = new URL(request.url).pathname;
          if (path === "/connection/read") return Response.json(recordFor(name));
          if (path === "/connection/write") {
            records.set(name, await request.json());
            return Response.json({ ok: true });
          }
          if (path === "/connection/delete") {
            records.delete(name);
            return Response.json({ ok: true });
          }
          return Response.json({ error: "not_found" }, { status: 404 });
        },
      };
    },
  };
  const auditInstances = new Map();
  const audit = {
    idFromName: (name) => name,
    get: (name) => ({
      async fetch(input, init = {}) {
        if (!auditInstances.has(name)) {
          const values = new Map();
          const storage = {
            get: async (key) => values.has(key) ? structuredClone(values.get(key)) : undefined,
            put: async (key, value) => values.set(key, structuredClone(value)),
            delete: async (key) => values.delete(key),
          };
          auditInstances.set(name, new AuditRecord({ storage }));
        }
        const request = input instanceof Request ? input : new Request(input, init);
        return auditInstances.get(name).fetch(request);
      },
    }),
  };
  return {
    AUDIT: audit,
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_CLIENT_ID: "c".repeat(24),
    GITHUB_APP_CLIENT_SECRET: "s".repeat(40),
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_APP_SLUG: "openmanus-gateway-app",
    GITHUB_APP_CALLBACK_URL: "https://openmanus-v2.example/api/github/app/callback",
    CONNECTIONS: connections,
    GITHUB_APP_FETCH: async (input, init = {}) => {
      const url = new URL(String(input));
      const method = init.method || "GET";
      if (url.pathname === "/app/installations/" + INSTALLATION_ID && method === "GET") {
        return Response.json({
          id: Number(INSTALLATION_ID), app_id: Number(APP_ID),
          account: { id: Number(ACCOUNT_ID), login: "tianxin1300" }, permissions: PERMISSIONS,
        });
      }
      if (url.pathname === "/app/installations/" + INSTALLATION_ID + "/access_tokens" && method === "POST") {
        return Response.json({
          token: "test-installation-token",
          expires_at: new Date(Date.now() + 3600000).toISOString(),
          permissions: PERMISSIONS,
        });
      }
      if (url.pathname === "/installation/repositories") {
        return Response.json({ total_count: repositories.length, repositories });
      }
      return Response.json({ message: "unexpected_test_github_app_request" }, { status: 404 });
    },
  };
}
