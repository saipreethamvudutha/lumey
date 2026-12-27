# Tenancy — the Organization boundary

> PR1 of the enterprise plan: Lumey moved from implicit single-tenant
> assumptions to an explicit tenant model — **single-org now, multi-org clean
> later**. Every code path is written against the boundary, so a second
> organization Just Works when it's needed; nothing about day-to-day
> single-org use changed.

## The model

```
Organization (slug-unique, ACTIVE/SUSPENDED, settings Json)
 ├── users                    (User.organizationId — required)
 ├── projects                 (Project.organizationId — required)
 ├── agent runs               (AgentRun.organizationId — denormalized from the task's project)
 ├── refresh tokens           (denormalized from the owning user)
 ├── activities               (denormalized from the acting user, stamped at write time)
 ├── idempotency keys         (denormalized from the calling user)
 ├── entitlements             (OrganizationEntitlement — DB-backed module switches)
 └── identity providers       (IdentityProvider + AuthIdentity — the PR2 OIDC/SAML shape;
                               nothing reads these yet)
```

**Two layers of authorization, deliberately distinct:**

- **Organization** — the *outer* boundary: "may this principal be here at all?"
  Enforced in `projectAccess` and `taskAccess` middleware; a cross-org id
  answers **404** (never 403) so one tenant can't probe another tenant's ids.
  It binds **everyone** — `project.view_all` means "all projects in *your*
  organization", never across tenants. The Fleet/gateway rollups scope the
  same way (`fleet.service` `runScope`).
- **Project membership** — the *inner* layer, unchanged: "what may you touch
  here?" All pre-tenancy semantics (member gate, client visibility, admin
  elevation) are byte-for-byte identical within an org.

## Where tenant context comes from

- `authenticate` loads the full user row → **`req.user.organizationId`** is
  available on every authenticated request, from the DB (source of truth).
- The access token also carries an **`org` claim** (set at login/refresh) for
  consumers that must not touch the DB — log correlation, the future gateway.
- Rows that need an org at write time get it from the acting user
  (`activity`, `idempotency`), the creator (`user`, `project`), or the task's
  project (`agent run`) — never from client input.

## Migration & backfill

`backend/prisma/migrations/20260704100000_add_organization_tenancy` creates the
four tables, inserts the default org (idempotent; its slug is
`default` since `20261227090000_neutral_default_organization`), adds
`organizationId` to the six core tables nullable → backfills via joins →
tightens to `NOT NULL` + FK + index. Existing deployments upgrade with zero
manual steps and zero broken logins. The realDb test harness runs this
migration on every integration run.

`organization.service.getDefaultOrganizationId()` upserts-by-slug and caches —
seeds and boot paths use it, so an empty database self-heals.

## DB-backed entitlements

`kernel/dbEntitlements.ts` replaces env-only `ConfigEntitlements` as the
long-term path. Resolution for a module key:

1. an `OrganizationEntitlement` row for the org → its `enabled` value;
2. no row → the env default (`LUMEY_DISABLED_MODULES`).

The registry needs a synchronous `isEnabled` at construction (route mounting is
module-scope), so the instance answers from env until `hydrate()` runs during
bootstrap — **before `registry.boot()`**. Stated defer: module *boot* honors the
DB; route *mounting* honors the env snapshot at process start, so a DB change
takes full effect on the next restart. When multi-tenant mounting lands,
mounting moves behind a per-request org resolve and this defer ends.

## Admin surface

- `GET /api/v1/organization` — the caller's org + usage counts (any member).
- `PATCH /api/v1/organization` — rename/settings (SUPER_ADMIN, audited).
- `GET/PUT /api/v1/organization/entitlements[...]` — effective module switches
  with a `source: db | env` label per row (SUPER_ADMIN, audited).
- UI: **Organization** under the sidebar's System section
  (`frontend/src/pages/admin/OrganizationPage.tsx`).

There is intentionally **no `/organizations/:id`** — tenant context always
comes from the session, never from a client-supplied id.

## What lands in PR2

The `IdentityProvider` / `AuthIdentity` tables carry the OIDC/SAML shape now so
PR2 (SSO + SCIM-ready identity plane) is purely additive: discovery, JIT
provisioning, role mapping, and the "Continue with SSO" login path.
