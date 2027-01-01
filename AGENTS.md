# Repository Agent Guidelines

Read these authoritative documents before changing architecture, UX, client onboarding, or deployment behavior:

1. `docs/engineering-handbook.md` — engineering standards, UX principles, testing & isolation rules, and RCA guardrails.
2. `docs/client-hub.md` — Client Hub product specification, one-click onboarding flow, and cross-platform capability matrix.
3. `docs/deployment.md` — deployment, service lifecycle, forward upgrades and failure recovery.
4. `docs/product-plan.md` and `docs/product-checklist.md` — desktop App and embedded CLI architecture, release naming and per-item acceptance evidence. Keep all outstanding work in `docs/product-checklist.md`, not in parallel task lists. Record device acceptance by OS and CPU separately; missing hardware means Hold, not passed or unsupported. Hosted builds and simulated checks are separate evidence.
5. `docs/provider-adapter-guide.md` — standard architecture, model catalog metadata contract (including required token limits for Antigravity Tier 2 / Codex / VS Code / Claude), and verification checklist for adding or adapting upstream LLM providers.

## Non-Negotiable Product & Engineering Guardrails

1. **Cross-platform parity (macOS + Windows)**: Share the implementation, UX, and acceptance criteria by default, even when developing on only one OS. Isolate only verified OS-specific operations in adapters. This applies to every feature, client onboarding flow, installer, and verification tool.
2. **Design-first reconciliation**: Before modifying UX or onboarding flows, reconcile code against `docs/client-hub.md` and `docs/engineering-handbook.md`. Never edit documentation to excuse incomplete implementation.
3. **No unverified limitation claims**: Never claim a platform or client lacks an official installer, manifest, or automation path without running a direct verification (fetching the official manifest/download page or probing the real client) and recording the evidence.
4. **No dual-track legacy flows**: First-time onboarding, editing an existing client, and repair must converge onto the same single-confirmation flow. Do not keep legacy multi-step forms behind `if (!added)` branches.
5. **Minimize manual steps**: When a client cannot be 100% automated (e.g., VS Code native Secret Storage for `apiKey`), isolate only the objectively non-automatable step for the user and automate everything else (such as backing up and writing `chatLanguageModels.json`).
6. **Full client × platform matrix verification**: Before delivering client onboarding changes, verify all 6 core clients (`codex`, `codex-cli`, `claude`, `vscode`, `antigravity-app`, `antigravity-cli`) on the target platform for catalog visibility, detection, onboarding, and launch—do not spot-check only the single client you edited.
7. **Isolated testing**: Never point tests at the developer's real home directory or trigger live upstream inference. Use temporary `home`, `directory`, `env`, mocked installers/providers, and `port: 0`. Run `npm run build`, `node --test test/*.test.mjs`, and `test/browser.mjs` (Chromium + WebKit, desktop + mobile + Windows).
8. **Git identity & credential hygiene**: Always unset `GH_TOKEN` and `GITHUB_TOKEN` when running `git` or `gh`. Commit and push to `Yanhu007/rockfox-camp` strictly as `Yanhu007`.
