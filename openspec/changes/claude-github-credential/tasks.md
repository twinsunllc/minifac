## 1. Schema

- [x] 1.1 `src/executor/claude.ts`: `WithSchema` accepts an optional
      `github_credential` of `write` or `none`, carried unread; the header
      says so
- [x] 1.2 `src/executor/claude.test.ts`: both values run with the same argv,
      spawn options and stdin as without the key; any other value is
      `invalid_with` naming the key, with no spawn; an unknown key is still
      rejected
- [x] 1.3 `src/executor/claude.load.test.ts`: an inline node and a step file
      keep the key in the resolved `with`; beside `uses:` it is still a load
      error
- [x] 1.4 `docs/concepts/Executor.md` and `CHANGELOG.md` `[Unreleased]`

## 2. Archive

- [ ] 2.1 `/opsx:archive` once merged
