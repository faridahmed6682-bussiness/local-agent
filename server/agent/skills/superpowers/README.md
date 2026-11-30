# Superpowers skills (upstream verbatim)

Source: https://github.com/obra/superpowers — MIT licensed.
Version installed: v7.0.2 (commit 22f0b46, "Release v7.0.2: brainstorming
tuning, harness bootstrap fixes, SDD helper fixes (#2657)").

The 15 skill directories below are byte-for-byte copies of upstream
`skills/` — SKILL.md files plus their supporting references, prompts, and
templates. Do NOT edit them in place; if upstream changes, re-copy the
whole tree and note the new version here.

How they are wired into this site: each skill also has an entry in
`server/agent/skillsRegistry.ts` (category `superpowers`) with a condensed
summary in the existing registry style. The registry entry points back to
the verbatim file here, which the worker loads with `view_file` before
following the skill. The deployer prompt, `read_skill`, skill matching,
and the `/api/skills` listing all read the registry dynamically, so no
other wiring was needed.

Skills (15):
- brainstorming
- diagnosing-superpowers
- dispatching-parallel-agents
- executing-plans
- finishing-a-development-branch
- receiving-code-review
- requesting-code-review
- subagent-driven-development
- systematic-debugging
- test-driven-development
- using-git-worktrees
- using-superpowers
- verification-before-completion
- writing-plans
- writing-skills
