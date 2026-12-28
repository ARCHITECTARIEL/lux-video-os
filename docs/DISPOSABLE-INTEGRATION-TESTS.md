# Disposable integration test targets

The normal Node and Playwright suites use mocks, synthetic media, and a local browser fixture. The npm unit and local race commands and the browser fixture runner strip the app's ambient database, storage, and provider configuration. Use the guarded runner to enable the managed write cases.

## Managed database and Blob

Run selected managed integration cases through the guarded runner with a protected env file outside the checkout. Set `VIDEO_OS_LIVE_REPORT` to a fresh report path.

```powershell
node --env-file="C:\path\to\disposable-test.env" tools/verify-isolated-live.mjs tests tests/admin-route-http.test.mjs
```

The runner and each opted-in test file check the application `DATABASE_URL`, any `DATABASE_URL_UNPOOLED`, and the declared `VIDEO_OS_EXPECTED_DB_HOST` and `VIDEO_OS_EXPECTED_DB_NAME` against [the reviewed verification DB manifest](../config/database-target.verification.json). The manifest identifies a non-default branch in a separate Neon project. They verify the connected database and role by reading Postgres identity before application writes. `STORAGE_DRIVER=blob`, `VIDEO_OS_EXPECTED_BLOB_STORE` and the store embedded in `BLOB_READ_WRITE_TOKEN` must match the pinned private verification store. The read-only Vercel Blob list must succeed against that exact scope. This applies even to database-only tests under the managed runner so a fixture can safely write uploads or recovery receipts if its path changes.

The original September verification pair was last reported unavailable. A replacement requires its own disposable database and private Blob store. Before updating the verification manifest and the pinned Blob identity in [the shared guard](../tests/helpers/isolated-live-test-target.mjs), independently confirm the Neon project, non-default branch, endpoint, database, role and that the data is synthetic or the database is empty. Verify that the Blob store is private, empty and exclusive to the test run. Keep the new credentials in the external test env file and repeat the existing identity, preflight and cleanup checks. The isolated SadTalker Preview and any shared staging resources have their own purpose and should be kept out of this harness.

## Local fixtures

- The loopback PostgreSQL race, counter and LUXIFY suites share the disposable DB URL, explicit opt-in and local WebSocket proxy settings in the [race test instructions](HEYGEN-PROVIDER-SAFETY.md#run-the-local-admission-race). They also check the connected database and role before seeding.
- The role-write guard uses its own explicit throwaway loopback connection and verifies its connected identity before creating temporary fixtures. The Docker migration rehearsals use the PostgreSQL socket of the explicitly selected local container. The 0013 rehearsal creates a fresh randomly named database, and the historical 0011 rehearsal expects an already prepared `lux_core_schema_qualification` database with exactly the required prefix migrations.
- PGlite fixtures construct a new in-process database and use no shared Postgres or Blob credentials. The 0015/0016 Docker rehearsal creates a new scoped container with no published database port. Pure unit tests, repository/provider mocks and local media rendering require no managed credentials.
- Playwright accepts only a loopback fixture origin and starts its own fixture server. The manual production proof is separately approved and documented in [the P0 release gate](P0-RELEASE-GATE.md).
