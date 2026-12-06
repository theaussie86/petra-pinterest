# Issue tracker: Linear

Issues and specs for this repo live in Linear: workspace `weissteiner-automation`, team `Weissteiner Automation` (key `WEI`), project `Pinfinity`. Use the Linear MCP tools (`mcp__linear__*`) for all operations. If they are missing, stop and ask the user to connect Linear via `/mcp`. Don't fall back to GitHub issues.

Code, branches and pull requests stay on GitHub (`theaussie86/petra-pinterest`, via `gh`).

## Conventions

- **Create an issue**: `save_issue` without `id`, with `team: "Weissteiner Automation"`, `project: "Pinfinity"`, `title`, `description`, `labels`. Always set the project: the team holds issues of other repos too.
- **Read an issue**: `get_issue` with `id: "WEI-42"` and `includeRelations: true`, plus `list_comments` with `issueId: "WEI-42"`. `get_issue` does not return comments.
- **List issues**: `list_issues` with `project: "Pinfinity"`, plus `label` and `state` filters. Follow `cursor` while `hasNextPage` is true. Open means `statusType` is neither `completed`, `canceled` nor `duplicate`.
- **Comment on an issue**: `save_comment` with `issueId` and `body`.
- **Apply / remove labels**: `save_issue` with `id` and `addLabels` / `removeLabels`. `labels` replaces the whole set, so use it only when creating.
- **Sub-issue**: `save_issue` with `parentId`.
- **Blocking**: `save_issue` with `blockedBy` (remove with `removeBlockedBy`).
- **Edit a description**: `save_issue` with `id` and `patch`, so the rest stays untouched.
- **Close**: `save_comment` with the reason, then `save_issue` with `state: "Done"`, or `state: "Canceled"` for `wontfix`.

## Sandcastle

The Sandcastle loop (`npm run sandcastle`) works on open issues of the project with the label `sandcastle`. It closes them after the local merge.

Inside the sandbox there is no Linear MCP. Use `node .sandcastle/linear.mjs` there (`list`, `view`, `comment`, `close`) instead of asking the user to connect Linear.

## Pull requests and references

- Link a PR to its issue with `Fixes WEI-42` in the PR body.
- `WEI-42` is a Linear issue. A bare `#42` is a GitHub number: a PR, or an issue from before the move on 2026-12-06.
- Issues open at the move were copied to Linear, each with a link attachment `GitHub #<number>`. To find one from its old number, get the title with `gh issue view <number>` and search it with `list_issues` (`query`). Issues closed before the move exist only on GitHub.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(`/triage` reads this flag.)_

## When a skill says "publish to the issue tracker"

Create a Linear issue in the project `Pinfinity`.

## When a skill says "fetch the relevant ticket"

Run `get_issue` (with relations) and `list_comments`.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body.
- **Child ticket**: an issue with `parentId` set to the map and the label `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`).
- **Blocking**: native relations via `blockedBy`. A ticket is unblocked when every blocker is `completed`, `canceled` or `duplicate`.
- **Frontier query**: `list_issues` with `parentId: "<map>"`, keep open issues without an assignee, then check each one's blockers with `get_issue` (`includeRelations: true`). First in map order wins.
- **Claim**: `save_issue` with `assignee: "me"`, the session's first write.
- **Resolve**: `save_comment` with the answer, `save_issue` with `state: "Done"`, then append a context pointer (gist + link) to the map's Decisions-so-far with `patch`.
