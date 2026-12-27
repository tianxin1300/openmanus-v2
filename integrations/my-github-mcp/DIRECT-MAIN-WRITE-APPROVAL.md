# Direct main write approval credential

The MCP Worker authorizes `direct_main_write` itself. It does not require an application approval card or signed `X-Openmanus-Context`.

## Server-side secret

Set the Cloudflare Worker secret `DIRECT_MAIN_WRITE_APPROVALS` on the production `my-github-mcp` Worker. The secret contains credential SHA-256 hashes only, never plaintext credentials.

Schema:

```json
{
  "grants": [
    {
      "id": "incident-main-write",
      "repo": "tianxin1300/openmanus-v2",
      "operation": "direct_main_write",
      "expires_at": 1798344600,
      "credential_sha256": "<64 lowercase hex characters>"
    }
  ]
}
```

`expires_at` is a Unix timestamp in seconds. Repository and operation matching are exact. Missing, malformed, expired, wrong-repository, or wrong-operation grants fail closed.

## Generate and provision

Generate a high-entropy credential locally; do not put the plaintext in source control:

```sh
CREDENTIAL="$(openssl rand -hex 32)"
printf '%s' "$CREDENTIAL" | sha256sum
```

Create the JSON secret above using the resulting SHA-256 value and an expiry no more than 15 minutes in the future. In the Cloudflare dashboard, open Workers & Pages → `my-github-mcp` → Settings → Variables and Secrets, add a **Secret** named `DIRECT_MAIN_WRITE_APPROVALS`, and paste the JSON as its value. Alternatively, from this directory run `npx wrangler secret put DIRECT_MAIN_WRITE_APPROVALS` and paste the JSON when prompted. Never use a plaintext `[vars]` entry.

The MCP tool caller supplies the original plaintext as `approval_credential`; it is checked in memory and is never included in the audit commit message or application logs. After use, remove the grant or replace the secret to revoke it.

## Tool call

`direct_main_write` requires `repo`, `expected_sha`, `approval_credential`, and `changes`. Optional `smoke_failure_injection: true` deliberately fails the post-write smoke and exercises the automatic recovery commit. This flag is enabled in the Worker config but still requires a valid scoped approval credential. Recovery uses the original tree and creates a new commit parented to the failed write; it never force-pushes.

After deployment, refresh/reconnect the MCP server so the tool schema includes `approval_credential` and `smoke_failure_injection`.
