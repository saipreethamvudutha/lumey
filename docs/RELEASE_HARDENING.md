# Release hardening — build, sign, attest, verify

> PR5 of the enterprise plan. What a security/procurement review needs to know
> about how Lumey releases are produced, and how to independently verify that
> the bytes you deploy are the bytes we built.

## The supply-chain surface, end to end

| Stage | Control | Where |
|---|---|---|
| Code review | CODEOWNERS on every path (security surfaces listed explicitly) | `.github/CODEOWNERS` |
| Static analysis | CodeQL (`security-extended` suite) on every PR, push to main, and weekly | `.github/workflows/codeql.yml` |
| Secrets | gitleaks over full git history on every PR | `ci.yml` → `secret-scan` |
| Dependencies | `npm audit` gate (high/critical prod vulns fail CI) + weekly grouped Dependabot (npm + Actions) | `ci.yml` → `audit`, `.github/dependabot.yml` |
| Inventory | CycloneDX SBOM on every CI run **and** pinned per release | `ci.yml` → `sbom`, `release.yml` |
| Build parity | The exact production Docker build runs on every PR | `ci.yml` → `docker-build` |
| Install | `npm run setup` and the release download, both on Linux, installed, started and signed in to on every PR; `npm run setup` on macOS once a week | `.github/workflows/install.yml` |
| Signing + provenance | GitHub artifact attestations (Sigstore, keyless) over every release file | `.github/workflows/release.yml` |
| Continuous verification | Every published release is re-verified by CI the way a customer would | `.github/workflows/provenance.yml` |

## How a release is produced

Pushing a version tag (`v1.2.3`) triggers `release.yml`, which — in a single
job, deliberately —

1. builds the production artifacts (`npm run build` across workspaces),
2. packages `lumey-server-<tag>.tar.gz` (the built server, the web app, the database
   migrations and the lockfile; `RELEASE.md` inside says how to run it) and
   `lumey-frontend-<tag>.tar.gz` (the web app alone, for a static host),
3. generates a release-pinned **CycloneDX SBOM** (`lumey-<tag>.sbom.cdx.json`),
4. **signs and attests** every file with `actions/attest-build-provenance`
   (SLSA provenance via Sigstore — keyless; the signature chains to the
   workflow's OIDC identity, so there is no signing key to leak or rotate),
5. publishes the GitHub Release with all assets.

Provenance generation lives in the same job as the build **on purpose**: an
attestation binds to the artifact digest, so the thing that builds the bytes
must be the thing that attests them. `provenance.yml` is the complementary
half — on every `release: published` event it downloads the assets back and
runs the same verification a consumer would, so a broken chain fails loudly
in our CI before a customer ever sees it.

## How to verify a release (the 30-second procurement answer)

```bash
# 1. Download an artifact from the GitHub Release, then:
gh attestation verify lumey-server-v1.2.3.tar.gz --repo saipreethamvudutha/lumey
```

A successful verification proves, cryptographically:

- **what** — the file's SHA-256 digest matches the attested subject;
- **from what** — the exact commit SHA it was built from;
- **by what** — the `release.yml` workflow in this repository (not a laptop,
  not a fork), on GitHub-hosted infrastructure.

Offline / air-gapped verification: download the attestation bundle with
`gh attestation download <file> --repo saipreethamvudutha/lumey` and verify with
`gh attestation verify <file> --bundle <bundle> --repo saipreethamvudutha/lumey`.

To cross-reference the dependency inventory, open the release's
`lumey-<tag>.sbom.cdx.json` in any CycloneDX tool (e.g. `cyclonedx validate`,
Dependency-Track) — it lists every transitive package + version that shipped
in that release.

## What we deliberately did not do

- **No long-lived signing keys.** Keyless Sigstore signing means there is no
  private key to store, leak, or rotate; trust roots in GitHub's OIDC issuer.
- **No unsigned side-channels.** Deploy from GitHub Release assets (verified)
  or from the Docker image built by the same commit — not from ad-hoc builds.
- **No silent dependency drift.** Dependabot PRs are grouped weekly and go
  through the same CI gauntlet (CodeQL, audit, tests, Docker parity) as any
  human change.

## Reporting

Vulnerability disclosure: see [SECURITY.md](../SECURITY.md) — private email,
3-business-day acknowledgement target, coordinated disclosure.
