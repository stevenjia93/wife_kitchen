# 老婆点菜老公做

- Before any PR, devtools upload or 提交审核 that changes `CLIENT_BUILD` in `miniprogram/utils/api.js`, run the `release-verifier` agent (skill: `.claude/skills/verify-release`). Put its report in the PR body, and do not release while it reports ISSUES or unexplained BLOCKED rows.
- Tests: `npm test`.
