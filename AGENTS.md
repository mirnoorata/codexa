# Codexa

## Worktrees

Adopt the app-created linked worktree. Use a named branch before committing
and leave app-managed cleanup to the app. For setup or repair follow
README `Codex Project Worktrees And Local Setup` and the
[worktree guide](docs/reference.md#codex-project-worktrees-and-local-setup).

Use the tracked bootstrap in this checkout. Missing or invalid setup evidence
permits inspection only. Verify the full worktree receipt for completion.
A receipt proves neither live MCP activation nor permission to run untrusted
output. Keep generated dependencies, builds, wiring, hooks, indexes and
private state local to each checkout. Preserve tracked launchers.

## Development

Use `npm ci` for locked dependencies and `npm install` only for intentional
dependency and lockfile updates. Run `npm run check` for normal verification.
Use deterministic public fixtures and placeholders. Keep credentials, private
paths, project names, hosts, logs and session memory out of Git.

## GitHub Change and Release Path

Use Conventional Commits and the protected `main` PR flow. Run
`npm run security:check` and push that branch to GitHub. For release work,
read README `Release Automation` and `docs/PUBLIC_RELEASE_CHECKLIST.md`.
Run `npm run privacy` before release pushes. It checks paths, not secrets.
Never tag dirty or detached source.

Release Please uses `GITHUB_TOKEN` with explicit dispatches. Use
`npm run release:github` only on explicit request and verify with
`gh release view`.
