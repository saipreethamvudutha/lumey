# SSO & Identity — OIDC login + SCIM provisioning

> PR2 of the enterprise plan: enterprise identity without destabilizing
> password auth. OIDC is the production login path; the SAML shape exists in
> the schema for later; SCIM provisioning is a gated skeleton. Password login
> stays fully working (break-glass and local admin accounts).

## The login flow (OIDC authorization code, backend-driven)

```
SPA /login ── email ──► GET /auth/sso/discover?email=…       (domain → provider id+name)
     │
     └─ top-level nav ► GET /auth/sso/:providerId/start ──► 302 IdP authorize
                                                              (state JWT + nonce)
IdP authenticates the user, 302s back:
GET /auth/sso/callback?code&state
  ├─ verify state (HS256, 10 min, aud lumey-sso-state)
  ├─ exchange code (client_secret_post; secret from env via clientSecretRef)
  ├─ validate id_token — RS256 via the issuer JWKS (core node:crypto, no jwks lib),
  │    pinned algorithm + iss + aud + exp + nonce
  ├─ domain allowlist on the ASSERTED email
  ├─ resolve principal: AuthIdentity link → verified-email link → JIT provision
  └─ issueSession(...) — the SAME session mint as password login
        └─ httpOnly refresh cookie set → 302 SPA /login?sso=success
              └─ the SPA's boot refresh picks up the session (no tokens in URLs)
```

`integrations/oidc.ts` is the raw-HTTP relying party (discovery, auth URL,
exchange, JWKS validation with key-rotation-tolerant caching). Its tests run
against a real local HTTP IdP with generated RSA keys and pin the RS/HS
confusion attack, wrong iss/aud/nonce, expiry, and rotation.

## Provisioning rules (sso.service)

- **Linked identity** (`AuthIdentity` by provider + `sub`) logs straight in.
- **Verified-email link**: an existing user with the asserted email — in the
  provider's org — gets the identity linked. A same-email user in ANOTHER org
  is refused (`sso_cross_org_refused` in the security log), never linked.
- **JIT provisioning** (per-provider toggle): creates the user in the
  provider's organization with a **random unusable password** and a role from
  `roleMapping`:
  `{ "default": ROLE, "groups": { "idp-group": ROLE } }` — first matching
  group wins → default → ENGINEER. **The ceiling: SUPER_ADMIN can never be
  minted by mapping**; elevation stays a deliberate in-product action.
- The **domain allowlist** (`domains`) gates both discovery routing and the
  asserted email at the callback.

## Admin surface

- `GET/POST/PATCH/DELETE /api/v1/organization/identity-providers` —
  SUPER_ADMIN, org-scoped (another org's id answers 404), audited.
- UI: **Identity** under the sidebar's System section
  (`frontend/src/pages/admin/IdentityProvidersPage.tsx`).
- Secrets: `clientSecretRef` is the NAME of a backend env var
  (e.g. `KEYCLOAK_CLIENT_SECRET`) — the value never touches the DB or the UI.

## SCIM 2.0 provisioning (skeleton)

Mounted at **`/scim/v2`** (outside `/api/v1`; parses `application/scim+json`).
Gated by `LUMEY_SCIM_TOKEN` (≥32 chars, constant-time compare); **unset = the
whole surface answers 404**. Supports the subset directory sync uses:

| Op | Endpoint | Notes |
|---|---|---|
| Create | `POST /Users` | userName = email; lands in the default org; unusable password |
| Read | `GET /Users?filter=userName eq "…"`, `GET /Users/:id` | the one filter IdPs send |
| Replace | `PUT /Users/:id` | name + active subset |
| Patch | `PATCH /Users/:id` | `replace` of `active`/`displayName`, path or Okta pathless style |

**Deactivation bumps `tokenVersion`** — deprovisioning kills live sessions
immediately, not just future logins. Every create/deactivate/reactivate is
audited (`scim_user_*` activity + security log).

Deferred (documented): per-org SCIM tokens arrive with multi-org onboarding;
SAML login; IdP group→project-membership sync.

## Local verification without Keycloak

`backend/scripts/mock-oidc.ts` is a tiny standards-shaped IdP (discovery,
auto-approving authorize, RS256 token endpoint, JWKS):

```bash
npx tsx scripts/mock-oidc.ts    # :9400, user sso.dev@example.dev
```

Register it (SUPER_ADMIN → Identity page or the API) with
`issuer=http://127.0.0.1:9400`, any clientId, `clientSecretRef` pointing at any
set env var, domains `["example.dev"]` — then "Continue with SSO" on the login
page with `sso.dev@example.dev` exercises the entire flow, including JIT
provisioning. This is exactly how PR2's acceptance was verified live. A real
Keycloak/Okta swaps in by changing the issuer/clientId/secret — the protocol
path is identical.
