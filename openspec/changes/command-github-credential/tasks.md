## 1. Schema

- [x] 1.1 `src/executor/command.ts`: `CommandWithSchema` accepts an optional
      `github_credential` of `write` or `none`, carried unread
- [x] 1.2 `src/executor/command.test.ts`: both values accepted, any other
      value and a per-command key rejected, the executor's run unchanged
- [x] 1.3 `src/executor/command.load.test.ts`: inline node and step file
      keep the key in the resolved `with`; an unknown value names the file
      and key
- [x] 1.4 `docs/concepts/Executor.md` and `CHANGELOG.md` `[Unreleased]`
