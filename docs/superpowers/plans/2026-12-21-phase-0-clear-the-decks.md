# Phase 0: Clear the Decks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every worktree, branch, draft PR and concrete open issue a recorded outcome before the platform move starts.

**Architecture:** Archive first, delete second. Nothing is removed until its content is saved outside the repository or reachable from a pushed tag.

**Tech Stack:** git, GitHub CLI, Rust (API), Nuxt/Vitest (dashboard).

**Spec:** `docs/superpowers/specs/2026-12-21-datacenter-move-and-zitadel-design.md`

## Global Constraints

- Archive folder: `/mnt/storage/archive/htp-2026-12-21/` (outside the repository).
- Unmerged local-only branches get tag `archive/<branch-name>` pushed to `origin` before deletion.
- Worktree HEAD commits that no branch or tag contains get local ref `refs/archive-local/<worktree-name>`. These are integration scratch merges and are not pushed.
- Branches kept: `main`, `wave1/forms-domain-verification-ui` (#89), `wave1/forms-domain-verification-deploy`, `wave1/htp-surfaces` (#60), `wave1/htp-policy`.
- The main checkout `/mnt/storage/projects/htp` is never removed.

## Review Focus

- A worktree with uncommitted edits whose patch file is empty or missing: must stop removal.
- A branch whose tip is not an ancestor of `main` and has no pushed tag: must not be deleted.
- A remote branch with an open PR: must not be deleted.
- A directory under `/mnt/storage/projects/htp-*` that is not a git worktree (`htp-claude`, `htp-codex`, `htp-pi`, `htp-summary-scratch`, `htp-pr42-review-t13`): left alone.
- A stray commit on a merged-PR branch that carries a real change not in `main`: archive-tag instead of plain delete.

---

### Task 1: Archive worktree contents

- [ ] For each worktree except the main checkout, write `<name>.meta` (path, HEAD, branch), `<name>.patch` (`git diff --binary HEAD`) and `<name>.untracked.tar.gz` (non-ignored untracked files) into the archive folder.
- [ ] Verify: every worktree with tracked edits has a non-empty patch; every worktree with untracked files has a tar that lists them.

### Task 2: Preserve commits

- [ ] Create `refs/archive-local/<worktree-name>` for each worktree HEAD not contained in any branch or tag.
- [ ] For each unmerged branch outside the kept list, create and push `archive/<branch-name>`.
- [ ] Verify: `git ls-remote --tags origin 'archive/*'` lists every tag; every unmerged tip is reachable from a tag or kept branch.

### Task 3: Remove worktrees and branches

- [ ] `git worktree remove --force` each archived worktree; `git worktree prune`.
- [ ] Delete local branches outside the kept list.
- [ ] Delete remote branches that are merged into `main` or archive-tagged and have no open PR.
- [ ] Verify: `git worktree list` shows one entry; `git branch -a` shows only kept branches.

### Task 4: Issue #138, remove the legacy web management bridge

- [ ] Remove `web_management_call`, `web_management_call_with_selector` and `HTP_WEB_MANAGEMENT_HOST` from `apps/api/src/mcp.rs` with their tests; tools that depended on the bridge return the existing "unavailable" result or are removed, following the issue text.
- [ ] Verify: `cargo test -p htp-api` and `cargo clippy --workspace --all-targets -- -D warnings` pass.

### Task 5: Issue #136, Disconnect Google spinner

- [ ] Add a failing component test: after a successful disconnect response the button leaves its loading state.
- [ ] Fix the handler so the loading flag clears on success and on error.
- [ ] Verify: `npm test` in `apps/web` passes.

### Task 6: Issue #161, Save shown for non-comparable schema-4 reports

- [ ] Add a failing test: a schema-4 report with insufficient coverage does not offer Save and shows the reason; a comparable report still does.
- [ ] Align the button state with the API's comparison rule.
- [ ] Verify: `npm test` and typecheck in `apps/web` pass.

### Task 7: Record outcomes

- [ ] Create milestone "Platform move" and one tracking issue per phase (1 to 5).
- [ ] Comment on #159 that Phase 1 replaces the harness; comment on #89 and #60 that they rebase after Phase 3 and Phase 2.
- [ ] Open one PR for Tasks 4 to 6 plus the spec and plans.
