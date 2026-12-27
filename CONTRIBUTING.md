# Contributing to Lumey

Thank you for helping. Small, focused pull requests are easiest to review.

1. For anything larger than a small fix, open an issue first.
2. Set up the project with the [quick start](README.md#quick-start-local-dev). You need Node 22 or newer and Postgres. On Windows, run the backend tests in WSL: some need symlinks and Unix paths.
3. Before you push:
   ```bash
   npm run typecheck
   npm run lint
   npm run test:unit
   ```
4. Add a test that fails without your change. Changes to the agent runtime should also answer the four questions at the end of [docs/security/OWASP.md](docs/security/OWASP.md).
5. Follow the [commit conventions](docs/COMMIT_CONVENTIONS.md).

Report security problems privately, as described in [SECURITY.md](SECURITY.md), never in a public issue.

Contributions are licensed under the project's [Apache License 2.0](LICENSE).

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
