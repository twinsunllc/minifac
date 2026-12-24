## ADDED Requirements

### Requirement: Recorded base commit

`runFactory` SHALL accept an optional `runBaseSha`: the commit the caller
recorded as the run's base before any node ran. A value of 40 or 64 lowercase
hexadecimal characters is a recorded base; any other value, including the empty
string and a branch name, SHALL count as no recorded base.

The runner SHALL resolve `{{ run.base_sha }}` to the recorded base wherever it
resolves `{{ run.base_branch }}`. When the run has no recorded base it SHALL
fail the node whose `with:` binds the token, with a reason that names
`run.base_sha`, and SHALL NOT substitute a branch name, the empty string or the
token itself.

The runner SHALL set `MINIFAC_BASE_SHA` in the environment of every command of
an `executor: command` node, whether or not the command uses a token: the
recorded base, or the empty string when there is none. It SHALL override a
value of that name inherited from the process environment.

#### Scenario: A command reads the recorded base

- **WHEN** `runFactory` is called with `runBaseSha` set to a 40-character
  lowercase hex id and a command node prints `{{ run.base_sha }}` and
  `$MINIFAC_BASE_SHA`
- **THEN** both are that id

#### Scenario: No recorded base

- **WHEN** a command node binds `{{ run.base_sha }}` in a run whose
  `runBaseSha` is absent, although `runBaseBranch` is `main`
- **THEN** the node fails with a reason naming `run.base_sha` and its command
  does not run

#### Scenario: A malformed base

- **WHEN** `runBaseSha` is `main`, an abbreviated id or an uppercase id
- **THEN** `MINIFAC_BASE_SHA` is the empty string and a node binding
  `{{ run.base_sha }}` fails

### Requirement: Command nodes ignore git replace objects

The runner SHALL set `GIT_NO_REPLACE_OBJECTS=1` in the environment of every
command of an `executor: command` node, overriding an inherited value, so that
a `refs/replace/*` object created during the run does not change what git
reads.

#### Scenario: A forged replacement

- **WHEN** the checkout holds a `refs/replace/*` object that replaces the
  recorded base commit and a command node runs `git log -1` on that commit
- **THEN** git prints the original commit, not the replacement
