# @qwikbuild/qbsdk-db-tools

Database migration and seeding tools for QwikBuild projects. Runs SQL migrations using psql and syncs schema with drizzle-kit.

## Installation

```bash
# From GitHub release
npm install https://github.com/snowmountainAi/qbsdk/releases/download/db-tools-v1.0.4/qwikbuild-qbsdk-db-tools-1.0.4.tgz

# Or add to package.json
"@qwikbuild/qbsdk-db-tools": "https://github.com/snowmountainAi/qbsdk/releases/download/db-tools-v1.0.4/qwikbuild-qbsdk-db-tools-1.0.4.tgz"
```

## Commands

### qb-db-migrate

Runs SQL migrations from `backend/migrations/` directory.

```bash
npx qb-db-migrate
```

**What it does:**
1. Creates `_migrations` tracking table if not exists
2. Applies pending `.sql` files in order
3. Records applied migrations
4. Runs `drizzle-kit pull` to sync TypeScript schema, with the same driver, time limit and repair
   as `qb-db-pull` below. If the pull fails or runs past its time limit, the migrations still count
   as applied: the command exits 0 and its `__MIGRATION_SUMMARY__` line has `"schema_synced": false`.

### qb-db-seed

Seeds the database with data from a SQL file.

```bash
# With explicit file
npx qb-db-seed ./backend/seed-data.sql

# Auto-detect (looks for backend/seed-data.sql, backend/seed.sql, etc.)
npx qb-db-seed
```

### qb-db-pull

Pulls database schema into TypeScript using drizzle-kit.

```bash
npx qb-db-pull
```

- Uses the `pg` driver (a dependency of this package), so drizzle-kit never falls back to the
  `@neondatabase/serverless` websocket driver, which can hang with no output.
- Runs the drizzle-kit bundled with this package (0.31.8-custom.4), not the app's own copy, so apps
  that pin an older drizzle-kit still get the fast pull. Set `DB_TOOLS_DRIZZLE_KIT=app` to use the
  app's drizzle-kit instead.
- drizzle-kit 0.31.8-custom.4 introspects with 8 connections (`DRIZZLE_KIT_POOL_MAX`)
  and returns key columns in order. A 252-table schema far from the database pulls in about 40 s.
- bigserial and bigint columns are generated with `{ mode: "number" }`, so rows serialize to JSON.
- Stops after `DB_PULL_TIMEOUT_SECONDS` (default 150). The full output is kept in
  `<tmpdir>/qb-db-pull.last.log`, and on failure the last lines are printed to stderr.
- Repairs the pulled `schema.ts` so it type-checks (also done after the pull in `qb-db-migrate`):
  - Columns drizzle-kit cannot parse (`citext`, `ltree`, ...) come out as `unknown("col")`. Each
    becomes a `customType` builder defined at the top of the file, for example `qbCitext("email")`.
  - Tables whose foreign keys form a cycle get `(table): PgTableExtraConfigValue[] => [` and
    `.references((): AnyPgColumn => X.col)`, which removes TS7022/TS7024 implicit-`any` errors.
  - A text column with an empty-string default (`DEFAULT ''`) is written by drizzle-kit as
    `.default(')`, an unterminated string (TS1002). It becomes `.default('')`.
  - Column names, types, constraints and SQL are not changed, and a second run changes nothing.
  - Then, if `backend/package.json` (or the root `package.json`) has a `schema:fix` script, it runs
    with the schema path as its argument. Set `QB_DB_PULL_SKIP_APP_FIX=1` to skip it.
  - The pull fails if `unknown(` is still in the file afterwards.
  - The schema path is the drizzle config's `out` plus `schema.ts`; `DB_PULL_SCHEMA_PATH` overrides it.

## Requirements

- Node.js >= 18
- PostgreSQL (`psql` and `pg_dump` in PATH)
- `DATABASE_URL` environment variable set
- `drizzle-kit` installed in project (for schema sync)

## Project Structure Expected

```
project/
├── .env                 # DATABASE_URL here
├── backend/
│   ├── drizzle.config.ts
│   ├── migrations/
│   │   ├── 0000_initial.sql
│   │   └── 0001_add_users.sql
│   └── seed-data.sql    # Optional
└── package.json
```

## License

Apache-2.0
