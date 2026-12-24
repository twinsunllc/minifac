## ADDED Requirements

### Requirement: Schema v7 adds `sha256` to `node_outputs`

minifac SHALL ship a seventh SQL migration
`src/storage/migrations/0007_add_node_output_sha256.sql` containing:

```sql
ALTER TABLE node_outputs ADD COLUMN sha256 TEXT;
```

mirrored as an entry in the inline `MIGRATIONS` array with `version: 7` and
`name: "add_node_output_sha256"`.

`recordNodeOutputs` SHALL store each entry's `sha256`, or `NULL` when it has
none. `NodeOutputRow` SHALL grow an optional `sha256`, absent when the column is
`NULL`. `resumeStateFromStore` SHALL carry a row's `sha256` onto the entry it
rebuilds, and SHALL leave it absent when the row has none.

#### Scenario: Existing v6 database is migrated to v7

- **WHEN** the adapter opens a database at version `6` holding a `node_outputs`
  row
- **THEN** the migration is applied, `schema_version.version` is `7`, and
  `getNodeOutputs` returns that row without a `sha256`

#### Scenario: A digest round-trips

- **WHEN** the caller records an entry with a `sha256` and one without
- **THEN** `getNodeOutputs` returns the first with that `sha256` and the second
  without the property

#### Scenario: Resume rebuild carries the digest

- **WHEN** a run's `node_outputs` row for A's `result` has a `sha256`
- **THEN** `resumeStateFromStore` returns A's `outputs.result` with it
