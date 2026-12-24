# Account Ledger Normalization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the embedded ledgers of Buyers, Sellers, Process, Pictures and Employees into one transaction collection per account type, migrate existing entries with zero loss, and serve detail-page transactions from the backend with date filtering and pagination.

**Architecture:** Five new Mongoose models hold ledger rows (`accountId`, `seq`, `day` plus the exact legacy entry fields). One service (`AccountLedgerService`) is the only code that writes or reads them, and it requires a DB session for writes. A one-time script copies each account's legacy array into the new collection, verifies the copy, and removes the array in a single per-account transaction. A startup guard refuses to serve while any legacy array remains.

**Tech Stack:** Node 22 (ESM), Express 4, Mongoose 8.3 / MongoDB driver 6.5, React 18 + Redux Toolkit + Vite, `node --test` + `mongodb-memory-server-core` (new devDependency).

**Spec:** `docs/superpowers/specs/2026-12-07-account-ledger-normalization-design.md`

## Global Constraints

- Ledger types and legacy fields: `buyers`/`sellers`/`process`/`pictures` use `credit_debit_history`; `employees` uses `financeData`.
- Collections (model names): `BuyerTransactions`, `SellerTransactions`, `ProcessAccountTransactions`, `PictureAccountTransactions`, `EmployeeTransactions`.
- Every row keeps the legacy entry's `_id` and fields **verbatim**; added fields are only `accountId`, `seq` (1-based insertion order), `day` (`YYYY-MM-DD` in Asia/Karachi, or `null` for an empty date), `createdAt`, `updatedAt`.
- Display order everywhere: `{ day: -1, seq: -1 }`. Date filters apply to `day` via `buildDateRangeQuery` (`backend/utils/Common.js`). Page sizes are `PAGE_LIMIT_OPTIONS` = 30/50/100 via `getPaginationParams`.
- Running `balance` values are computed by callers exactly as today and never recomputed on delete.
- Every handler that writes ledger rows runs inside `session.withTransaction`, and its account reads use `.session(session)`. Handlers that gain a transaction in this plan send their HTTP response **after** `withTransaction` resolves.
- Ledger reads and writes go through `AccountLedgerService` only, never `txnModel` directly from controllers.
- The migration script reports by default, writes only with `--apply`, and works on raw driver documents (`Model.collection`).
- Account `updatedAt` is not touched by the migration.
- Existing bugs that stay out of scope and get listed in the PR: buyer "mark as paid" posts to the missing route `/api/buyers/markAsPaidForBuyers`; `reverseSalary` runs two writes without its session; `today` is a module-level constant in `BuyersController.js:32` and `ProcessBillsController.js:20`, frozen at server start.

## Review Focus

1. **Ids arriving as strings.** Request bodies carry `billId`, `transactionId`, `recordId` and account ids as strings; removes and finds must still match ObjectId fields (tests in Task 1).
2. **Past-dated entries.** A cash-in dated weeks ago, added after newer rows, must sort and filter by its own day, not by insertion order (test in Task 2).
3. **One-sided date filter.** Only "From" or only "To" filled in means that single day, as the pages behave today (test in Task 2).
4. **Page past the end.** After deletes shrink the ledger, a request for a page beyond `totalPages` returns an empty page with correct totals, and the UI steps back to the last page (backend test in Task 2, UI rule in Task 11).
5. **Old employee rows without `salaryTransaction`.** Entries written before the field existed count as non-salary for the current balance (test in Task 2).

---

### Task 1: Test harness, transaction models, ledger writes

**Files:**
- Modify: `backend/package.json` (devDependency `mongodb-memory-server-core@^10`, script `"test": "node --test --test-concurrency=1"`)
- Create: `backend/test/helpers/db.js`, `backend/test/helpers/http.js`, `backend/test/helpers/fixtures.js`
- Create: `backend/utils/ledgerDates.js`
- Create: `backend/models/AccountTransactions/AccountTransactionModels.js`
- Create: `backend/services/AccountLedgerService.js`
- Modify: `backend/models/BuyersModel.js`, `backend/models/sellers/SellersModel.js`, `backend/models/Process/ProcessBillsModel.js`, `backend/models/Process/PicturesModel.js`, `backend/models/EmployModel.js` (add `txn_seq: { type: Number, default: 0 }`; legacy fields stay until Task 10)
- Test: `backend/test/accountLedgerService.write.test.js`

**Interfaces:**
- Produces:
  - `startTestDb(): Promise<void>` (single-node `MongoMemoryReplSet`, `mongoose.connect`, then `createIndexes()` on every registered model), `stopTestDb(): Promise<void>`, `clearTestDb(): Promise<void>` (deletes documents, keeps indexes).
  - `callHandler(handler, req): Promise<{ status: number, body: any }>`. Builds `res` with chainable `status()` and `json()`/`send()`; a `next(err)` call resolves to `{ status: err.status || 500, body: { error: err.message } }` (`CustomError` stores the code in `status`).
  - `buyerFields(o)`, `sellerFields(o)`, `processAccountFields(o)`, `pictureAccountFields(o)`, `employeeFields(o)`: objects with every required field of that account schema (including `virtual_account` where it exists), merged with `o`.
  - `toBusinessDay(value: Date|string|null|undefined): string|null`. Returns `null` for empty, the string itself for `/^\d{4}-\d{2}-\d{2}$/`, and otherwise `moment(new Date(value)).tz("Asia/Karachi").format("YYYY-MM-DD")`. Throws `Error("Invalid ledger date: <value>")` when `new Date(value)` is invalid.
  - The five models in Global Constraints. Each schema copies its legacy entry schema field for field (same types and defaults) and adds `accountId` (ObjectId, required, `ref` to the account model), `seq` (Number, required) and `day` (String, default `null`), with `{ timestamps: true }`. A `pre("validate")` hook sets `this.day = toBusinessDay(this.date)`. Indexes: `{accountId:1, seq:1}` unique; `{accountId:1, day:-1, seq:-1}`; `{accountId:1, bill_id:1}` (all but employees); `{accountId:1, orderId:1}` (process, pictures); `{accountId:1, salaryTransaction:1, seq:-1}` (employees).
  - `LedgerType = { BUYERS: "buyers", SELLERS: "sellers", PROCESS: "process", PICTURES: "pictures", EMPLOYEES: "employees" }`.
  - `ledgers: Record<LedgerType, { accountModel, txnModel, legacyField }>`.
  - `addEntries(type, accountId, entries: object[], { session }): Promise<Document[]>`. Reserves seqs with `accountModel.findOneAndUpdate({_id: accountId}, {$inc: {txn_seq: n}}, {new: true, session, projection: {txn_seq: 1}})`, assigns `seq = txn_seq - n + 1 …` in input order, and inserts with `txnModel.insertMany(rows, { session, ordered: true })` so Mongoose casting and defaults match the old embedded behavior. Throws `Error("Ledger write requires a session")` without a session, and `Error("Account not found")` when the update matches nothing.
  - `removeEntries(type, accountId, filter, { session }): Promise<object[]>` (lean rows that were deleted). Same session rule.
  - `findEntry(type, accountId, filter, { session } = {}): Promise<object|null>` (lean).

- [ ] **Step 1: Add the devDependency and test script, then write the helpers and fixtures** (`cd backend && npm install -D mongodb-memory-server-core@^10 --legacy-peer-deps`)

- [ ] **Step 2: Write the failing tests** in `backend/test/accountLedgerService.write.test.js` (`before(startTestDb)`, `afterEach(clearTestDb)`, `after(stopTestDb)`):

```js
test("toBusinessDay buckets by Karachi day", () => {
  assert.equal(toBusinessDay("2026-03-05"), "2026-03-05");
  assert.equal(toBusinessDay(new Date("2026-03-04T20:00:00.000Z")), "2026-03-05"); // 01:00 PKT
  assert.equal(toBusinessDay(new Date("2026-03-05T18:59:59.000Z")), "2026-03-05"); // 23:59 PKT
  assert.equal(toBusinessDay("2026-03-05T10:00:00.000Z"), "2026-03-05");
  for (const empty of [null, undefined, ""]) assert.equal(toBusinessDay(empty), null);
  assert.throws(() => toBusinessDay("not a date"), /Invalid ledger date/);
});
test("addEntries refuses to write without a session", async () => {
  const [buyer] = await BuyersModel.create([buyerFields()]);
  await assert.rejects(addEntries("buyers", buyer._id, [{ date: "2026-03-05", particular: "x", balance: 0 }], {}), /requires a session/);
});
test("addEntries numbers rows in order and sets day", async () => {
  // two calls in separate transactions: 2 rows then 1 row
  // expect seqs [1,2,3], account txn_seq === 3, rows[0].day === "2026-03-05",
  // returned docs carry _id; buyer debit default 0 applied; seller debit default null applied
});
test("concurrent writes to one account get distinct seqs", async () => {
  // Promise.all of two session.withTransaction(() => addEntries(...one row...))
  // expect sorted seqs [1,2] and txn_seq === 2
});
test("removeEntries and findEntry accept string ids", async () => {
  // rows with bill_id A, A, B; removeEntries("sellers", seller._id.toString(), { bill_id: A.toString() }, { session })
  // returns 2 rows, 1 row (bill_id B) remains; findEntry(..., { _id: remaining._id.toString() }) returns it
});
test("removeEntries refuses to run without a session", async () => { /* rejects /requires a session/ */ });
```

- [ ] **Step 3: Run them and confirm they fail**

Run: `cd backend && node --test test/accountLedgerService.write.test.js`
Expected: FAIL, modules not found.

- [ ] **Step 4: Implement `ledgerDates.js`, the models, `txn_seq` on the five account schemas, and `LedgerType`/`ledgers`/`addEntries`/`removeEntries`/`findEntry`** per the Interfaces block.

- [ ] **Step 5: Run the tests and confirm they pass**

Run: `cd backend && node --test test/accountLedgerService.write.test.js`
Expected: PASS (6 tests).

- [ ] **Step 6: Commit**

```bash
git add backend/package.json backend/package-lock.json backend/test backend/utils/ledgerDates.js backend/models backend/services/AccountLedgerService.js
git commit -m "feat(ledger): transaction models and session-only ledger writes"
```

---

### Task 2: Ledger reads, employee balances, pending-migration check

**Files:**
- Modify: `backend/services/AccountLedgerService.js`
- Test: `backend/test/accountLedgerService.read.test.js`

**Interfaces:**
- Consumes: Task 1's `ledgers`, `addEntries`, helpers.
- Produces:
  - `listEntries(type, accountId, { dateFrom, dateTo, page, limit }): Promise<{ transactions, page, limit, totalRecords, totalPages, totals: { debit, credit, count } }>`. `page`/`limit` go through `getPaginationParams`. Rows are lean with `id: String(_id)` added (keep `_id`), sorted `{day:-1, seq:-1}`. `totals` come from one `$group` over the whole filtered set (`$sum` treats `null` as 0). `totalPages = Math.max(Math.ceil(totalRecords / limit), 1)`.
  - `listEntriesHandler(type): (req, res, next) => Promise<void>`. Reads `req.params.id` (400 if `!mongoose.isValidObjectId`) and `req.query`, then `res.status(200).json(await listEntries(...))`; errors go to `next`.
  - `getEmployeeBalances(employeeIds, { session } = {}): Promise<Map<string, number>>`. One aggregation: `$match {accountId: {$in}, salaryTransaction: {$ne: true}}` → `$sort {seq: -1}` → `$group {_id: "$accountId", balance: {$first: "$balance"}}`. Every requested id is present in the map, defaulting to 0.
  - `findPendingLegacyAccounts(): Promise<Array<{ type, count }>>`. `countDocuments({[legacyField]: {$exists: true}})` per type on the raw collection; returns only types with `count > 0`.
  - `assertLedgerMigrated(): Promise<void>`. Throws `Error("Account history migration pending: run scripts/migrateAccountTransactions.js (buyers: 3, employees: 1)")` listing each pending type.

- [ ] **Step 1: Write the failing tests**

```js
test("past-dated rows sort by day, then seq", async () => {
  // add rows in this order: day 2026-03-05 (seq1), 2026-03-03 (seq2, past-dated), 2026-03-05 (seq3)
  // listEntries -> seq order [3, 1, 2]
});
test("range filter, reversed range, one-sided filter", async () => {
  // rows on 03-03, 03-04, 03-05
  // {dateFrom:"2026-03-04", dateTo:"2026-03-05"} -> 2 rows; {dateFrom:"2026-03-05", dateTo:"2026-03-04"} -> same 2 rows
  // {dateFrom:"2026-03-04"} -> only the 03-04 row; {dateTo:"2026-03-04"} -> only the 03-04 row
});
test("totals cover every filtered row across pages", async () => {
  // 35 rows, debit 10 each, one row with debit null; limit 30
  // page 1: transactions.length 30, totalRecords 35, totalPages 2, totals.count 35, totals.debit 340
});
test("a page past the end is empty but keeps totals", async () => {
  // 35 rows, {page: 5, limit: 30} -> transactions [], totalRecords 35, totalPages 2
});
test("rows carry id equal to _id", async () => { /* transactions[0].id === String(transactions[0]._id) */ });
test("employee balance is the last non-salary row", async () => {
  // rows: {credit 500, balance 500}, {salaryTransaction: true, debit 900, balance 0}, {debit 200, balance 300} inserted with NO salaryTransaction field
  // -> 300; an employee with only salary rows -> 0; an employee with no rows -> 0
});
test("pending check finds raw legacy arrays", async () => {
  // driver-insert one Buyers doc with credit_debit_history: [] and one Employ doc with financeData: []
  // findPendingLegacyAccounts() deepEquals [{type:"buyers",count:1},{type:"employees",count:1}]
  // assertLedgerMigrated() rejects /buyers: 1, employees: 1/; after $unset of both, resolves
});
```

The row without `salaryTransaction` must be written with `EmployeeTransactionModel.collection.insertOne` (raw), because the schema default would otherwise add `false`.

- [ ] **Step 2: Run and confirm they fail**

Run: `cd backend && node --test test/accountLedgerService.read.test.js`
Expected: FAIL, `listEntries is not a function`.

- [ ] **Step 3: Implement `listEntries`, `listEntriesHandler`, `getEmployeeBalances`, `findPendingLegacyAccounts`, `assertLedgerMigrated`**

- [ ] **Step 4: Run and confirm they pass**

Run: `cd backend && npm test`
Expected: PASS (both service test files).

- [ ] **Step 5: Commit**

```bash
git add backend/services/AccountLedgerService.js backend/test/accountLedgerService.read.test.js
git commit -m "feat(ledger): paginated listing, employee balances, pending-migration check"
```

---

### Task 3: Migration report and manifest (read-only)

**Files:**
- Create: `backend/scripts/lib/accountLedgerMigration.js`
- Test: `backend/test/accountLedgerMigration.report.test.js`

**Interfaces:**
- Consumes: `ledgers`, `toBusinessDay`, `getEmployeeBalances` semantics.
- Produces:
  - `buildReport(): Promise<{ summary, problems: string[], notices: string[], manifest }>`. `summary` = `{ [type]: { accounts, entries, sumDebit, sumCredit } }`. `manifest` = `{ createdAt, summary, accounts: [{ type, accountId, count, sumDebit, sumCredit, idsHash, currentBalance? }] }`. `currentBalance` is set for employees only.
  - `entryIdsHash(entries): string`: sha256 of the sorted entry `_id` hex strings joined by `,`.
  - `legacyEmployeeBalance(entries): number`: `entries.findLast(e => !e.salaryTransaction)?.balance ?? 0`.
  - `canonical(value): string`: `EJSON.stringify` (relaxed) of a deep copy with object keys sorted. Used to compare a row with its source entry.

Scans every account of every type that has its legacy field (raw driver, read-only). Every problem line starts with `<type> <accountId>:` and contains one of these exact phrases: `legacy field is not an array`, `entry #<i> has no _id`, `duplicate entry _id <id>`, `non-numeric debit` / `non-numeric credit` (anything not a number or `null`), `bill_id is not an ObjectId` (anything not an ObjectId or `null`/missing), `orderId is not a string` (anything not a string or missing), `unreadable date` (non-empty and `toBusinessDay` throws), `already has rows in <collection>` (the target holds a row for this account or any of its entry ids). Notice lines: `non-standard date "<value>" -> <day>` and `empty date on entry #<i>`. `sumDebit`/`sumCredit` add numeric values, with `null` as 0.

- [ ] **Step 1: Write the failing tests.** Fixtures are driver-inserted raw documents (`accountModel.collection.insertMany`) built from Task 1's field helpers plus a legacy array.

```js
test("clean data: no problems, exact summary and manifest", async () => {
  // buyer: 2 entries (Date dates) debit 1000 / credit 400; seller: entries with debit null;
  // process: entry with orderId "claim_entry"; pictures: 1 entry; employee: credit(balance 500), salary(balance 0), entry with date null;
  // plus a seller with credit_debit_history: []
  // expect problems deepEqual []; summary.buyers deepEqual {accounts:1, entries:2, sumDebit:1000, sumCredit:400};
  // manifest.accounts has one row per account incl. the empty one (count 0); employee currentBalance 500;
  // idsHash equals entryIdsHash(fixtureEntries); notices include "empty date on entry #2"
});
for (const [name, mutate, phrase] of [
  ["array",     doc => { doc.credit_debit_history = { a: 1 }; },              "legacy field is not an array"],
  ["no _id",    doc => { delete doc.credit_debit_history[0]._id; },          "entry #0 has no _id"],
  ["debit text",doc => { doc.credit_debit_history[0].debit = "500"; },        "non-numeric debit"],
  ["bill_id",   doc => { doc.credit_debit_history[0].bill_id = "abc"; },      "bill_id is not an ObjectId"],
  ["orderId",   doc => { doc.credit_debit_history[0].orderId = 5; },          "orderId is not a string"],
  ["date",      doc => { doc.credit_debit_history[0].date = "31/31/2026"; },  "unreadable date"],
]) test(`problem: ${name}`, async () => { /* insert mutated process account; problems.some(p => p.includes(phrase)) */ });
test("problem: duplicate entry ids across two sellers", async () => { /* phrase "duplicate entry _id" */ });
test("problem: target already has rows for the account", async () => { /* phrase "already has rows in" */ });
test("notice: non-standard date string", async () => { /* "2026-03-05T10:00:00.000Z" -> notice 'non-standard date "2026-03-05T10:00:00.000Z" -> 2026-03-05' */ });
test("report writes nothing", async () => { /* collection counts and the legacy documents are identical before and after */ });
```

- [ ] **Step 2: Run and confirm they fail**

Run: `cd backend && node --test test/accountLedgerMigration.report.test.js`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `buildReport`, `entryIdsHash`, `legacyEmployeeBalance`, `canonical`**

- [ ] **Step 4: Run and confirm they pass**

Run: `cd backend && node --test test/accountLedgerMigration.report.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/scripts/lib/accountLedgerMigration.js backend/test/accountLedgerMigration.report.test.js
git commit -m "feat(migration): read-only ledger migration report and manifest"
```

---

### Task 4: Migration apply, verify, CLI, startup guard

**Files:**
- Modify: `backend/scripts/lib/accountLedgerMigration.js`
- Create: `backend/scripts/migrateAccountTransactions.js`
- Modify: `backend/index.js:101-108` (guard)
- Modify: `backend/.gitignore` (add `scripts/output/`)
- Test: `backend/test/accountLedgerMigration.apply.test.js`

**Interfaces:**
- Consumes: Task 3's `buildReport`, `canonical`, `entryIdsHash`, `legacyEmployeeBalance`; Task 2's `getEmployeeBalances`, `findPendingLegacyAccounts`, `assertLedgerMigrated`.
- Produces:
  - `applyMigration({ manifest, limit, afterInsert } = {}): Promise<{ migrated: number }>`. Runs `buildReport()` first and throws `Error("Migration blocked: <n> problems")` before any write if there are problems. Then calls `createIndexes()` on the five transaction models and migrates account by account. `limit` caps how many accounts this run migrates. `afterInsert(type, accountId)` is an async hook that runs after the rows are inserted and before the legacy field is removed, for tests. `manifest` defaults to the fresh report's manifest.
  - `verifyMigration(manifest): Promise<{ ok: boolean, failures: string[] }>`.

**Per-account apply algorithm** (one `session.withTransaction` per account; a thrown error aborts that account only and stops the run):

```
doc = accountColl.findOne({_id, [legacyField]: {$exists: true}}, {session}); if (!doc) skip (already migrated)
entries = doc[legacyField]; n = entries.length
if (entryIdsHash(entries) !== manifestRow.idsHash) throw "changed since report"
rows = entries.map((e, i) => ({ ...e, accountId: _id, seq: i + 1, day: toBusinessDay(e.date),
                                createdAt: e._id.getTimestamp(), updatedAt: e._id.getTimestamp() }))
if (n) txnColl.insertMany(rows, {session})
back = txnColl.find({accountId: _id}, {session}).sort({seq: 1})
for each i: canonical(strip(back[i], [accountId, seq, day, createdAt, updatedAt])) === canonical(entries[i]) else throw
displayIds = txnColl.find({accountId: _id}).sort({day:-1, seq:-1}) ids
  must equal entries stable-sorted by (toBusinessDay(date) desc, nulls last; index desc)  else throw
if employees: getEmployeeBalances([_id], {session}).get(String(_id)) === legacyEmployeeBalance(entries) else throw
await afterInsert?.(type, _id)
r = accountColl.updateOne({_id, [legacyField]: {$size: n}}, {$unset: {[legacyField]: ""}, $set: {txn_seq: n}}, {session})
if (r.modifiedCount !== 1) throw
```

**Verify** checks for each manifest row that the row count equals `count`; `$sum` debit/credit equal `sumDebit`/`sumCredit` (within `1e-6`); `entryIdsHash` of the row ids equals `idsHash`; `min(seq) = 1` and `max(seq) = count` (the unique index makes that contiguous); account `txn_seq === count`; and for employees `getEmployeeBalances` equals `currentBalance`. It also checks globally that `findPendingLegacyAccounts()` is empty, that every `accountId` in each transaction collection exists among the accounts, and that per-type totals equal `manifest.summary`.

**CLI** (`node --env-file .env scripts/migrateAccountTransactions.js [--apply] [--verify] [--manifest <path>]`): connects with `{ autoIndex: false, autoCreate: false }` like `scripts/renameCashSaleToCash.js`. The uppercase header comment carries the spec's runbook steps.
- Default: run `buildReport`, write the manifest (default path `scripts/output/account-ledger-manifest-<YYYYMMDD-HHmmss>.json`, creating the folder), and print the summary, problems and notices.
- `--apply`: run the report; exit 1 on problems; write the manifest; apply; verify; print the result; exit 1 on failure.
- `--verify --manifest <path>`: verify only. After a crashed run: re-run `--apply`, then `--verify --manifest <first manifest>`.

**Guard:** in `index.js`'s `.then`, `await assertLedgerMigrated()` before `app.listen`; on error, `console.error(error.message)` and `process.exit(1)`.

- [ ] **Step 1: Write the failing tests**

```js
test("apply moves every entry verbatim and removes legacy fields", async () => {
  // Task 3 clean fixture; const { manifest } = await buildReport(); await applyMigration({ manifest })
  // every account: legacy field absent, txn_seq === n; rows canonical-equal source entries (added fields stripped);
  // seq 1..n; day set; createdAt equals _id.getTimestamp(); account updatedAt unchanged
  // verifyMigration(manifest) -> { ok: true, failures: [] }
});
test("second apply does nothing", async () => { /* second applyMigration() -> { migrated: 0 } and row counts unchanged */ });
test("partial run then resume verifies against the first manifest", async () => {
  // const { manifest } = await buildReport(); applyMigration({ manifest, limit: 2 }); applyMigration(); verifyMigration(manifest).ok === true
});
test("a failure inside one account rolls that account back", async () => {
  // afterInsert throws on the 2nd account -> applyMigration rejects
  // 1st account migrated; 2nd keeps its legacy field and has 0 rows; 3rd untouched
  // applyMigration() again completes; verifyMigration(manifest).ok === true
});
test("problems block apply with no writes", async () => { /* add a debit "500" entry; rejects /Migration blocked/; no rows anywhere, legacy intact */ });
test("verify catches a missing row", async () => { /* after apply delete one row; ok false; failures.some(f => f.includes("count")) */ });
```

- [ ] **Step 2: Run and confirm they fail**

Run: `cd backend && node --test test/accountLedgerMigration.apply.test.js`
Expected: FAIL, `applyMigration is not a function`.

- [ ] **Step 3: Implement `applyMigration` and `verifyMigration`, then the CLI, the guard and the `.gitignore` line**

- [ ] **Step 4: Run and confirm they pass**

Run: `cd backend && npm test`
Expected: PASS (all four test files).

- [ ] **Step 5: Smoke-test the CLI and the guard against a throwaway local Mongo** (`docker run -d --name ledger-smoke -p 27099:27017 mongo:7 --replSet rs0` then `docker exec ledger-smoke mongosh --eval 'rs.initiate()'`; seed one buyer with a legacy array via mongosh)

Run: `cd backend && MONGODB_URI="mongodb://localhost:27099/smoke?replicaSet=rs0&directConnection=true" node scripts/migrateAccountTransactions.js`
Expected: summary printed, `0 problems`, manifest file created under `scripts/output/`.
Run: `MONGODB_URI=… PORT=5099 node index.js`
Expected: exits 1 with `Account history migration pending: … (buyers: 1)`.
Run: `MONGODB_URI=… node scripts/migrateAccountTransactions.js --apply`, then `PORT=5099 node index.js`
Expected: `Verify: ok`, then the server starts. Clean up with `docker rm -f ledger-smoke`.

- [ ] **Step 6: Commit**

```bash
git add backend/scripts backend/index.js backend/.gitignore backend/test/accountLedgerMigration.apply.test.js
git commit -m "feat(migration): per-account atomic apply, verify, CLI and startup guard"
```

---

### Task 5: Process and Pictures accounts use the ledger

**Files:**
- Modify: `backend/controllers/Process/ProcessBillsController.js` (`generateProcessBill`, `deleteBillAndProcessOrder`, `markAsPaid`, `applyDiscountOnProcessAccount`, `claimProcessAccount`, `deleteClaimProcessAccount`)
- Modify: `backend/controllers/Process/PicturesController.js` (`createPictureOrder` both branches, `deletePictureOrderById`)
- Modify: `backend/controllers/Process/B_PairController.js` (`applyPackingPenalties`, `reversePackingPenalties`)
- Modify: `backend/routes/Process/ProcessBillRoutes.js`, `backend/routes/Process/PictureRoutes.js`
- Test: `backend/test/processLedger.test.js`

**Interfaces:**
- Consumes: `addEntries`, `removeEntries`, `findEntry`, `listEntriesHandler`, `LedgerType`.
- Produces: routes `GET /api/processBillRouter/getProcessAccountTransactions/:id` and `GET /api/process/pictures/getPictureAccountTransactions/:id` (both `superAdminAndAdminOnly`, handler `listEntriesHandler(LedgerType.PROCESS | PICTURES)`).

Rules:
- `category` `"Process"` maps to `LedgerType.PROCESS` and `"Pictures"` to `LedgerType.PICTURES`.
- Each `credit_debit_history.push(x)` / creation with `credit_debit_history: [..]` becomes `addEntries(type, account._id, [x…], { session })`. New accounts are created with `Model.create([fields], { session })` first.
- Each `.filter(item => item.orderId !== id)` becomes `removeEntries(type, account._id, { orderId: id }, { session })`.
- In `deleteClaimProcessAccount`, `find` by `_id` becomes `findEntry(type, id, { _id: transactionId }, { session })` (404 when null), followed by `removeEntries`.
- `markAsPaid`, `applyDiscountOnProcessAccount` and `claimProcessAccount` gain `session.withTransaction`.
- B-Pair: `const [entry] = await addEntries(LedgerType.PROCESS, account._id, [row], { session })`, then `entry_id: entry._id`. The reversal uses `findEntry` with `{ _id: penalty.entry_id }` and skips when null, as today.
- Entry field values (particular text, `orderId`, debit/credit/balance) stay exactly as the code builds them today.

- [ ] **Step 1: Write the failing tests** (handlers via `callHandler`; accounts from `processAccountFields`/`pictureAccountFields` with `virtual_account { total_debit: 1000, total_credit: 200, total_balance: -800, status: "Unpaid" }`)

```js
test("claim in adds a credit row matching the new balance", async () => {
  // claimProcessAccount body {id, category:"Process", amount:100, note:"late fee", claimCategory:"Calim In"} -> 200
  // one row: orderId "claim_entry", credit 100, debit 0, particular "late fee", balance === account.virtual_account.total_balance (-700)
});
test("deleting that claim by string id restores totals", async () => {
  // deleteClaimProcessAccount body {id, category:"Process", transactionId: row._id.toString()} -> 200
  // 0 rows; virtual_account back to {total_debit:1000,total_credit:200,total_balance:-800}
});
test("mark as paid on a pictures account", async () => {
  // markAsPaid {id, category:"Pictures"} -> row particular "Account marked as paid", balance 0, credit 200, debit 1000;
  // account status "Paid", total_balance 0
});
test("discount adds a debit row", async () => { /* applyDiscountOnProcessAccount amount 50 -> row particular "Discount Entry", debit 50 */ });
test("B-Pair penalty entry id points at the ledger row and reverses cleanly", async () => {
  // inside withTransaction: penalties = applyPackingPenalties({ parties:[{account_id, partyName, process_step:"Cutting", process_id, quantity:2,
  //   labour_quantity:0, rate:0, penalty_amount:150, additional_cost:0, total_penalty:150}], serial_No:"1", Manual_No:"2", design_no:"3", session })
  // row with _id === penalties[0].entry_id, debit 150, orderId "b_pair_penalty"; then reversePackingPenalties(penalties, session) -> 0 rows, totals restored
});
test("transactions endpoint returns the page shape", async () => {
  // listEntriesHandler(LedgerType.PROCESS) with params {id}, query {limit:"30"} -> body keys transactions,page,limit,totalRecords,totalPages,totals
});
```

- [ ] **Step 2: Run and confirm they fail**

Run: `cd backend && node --test test/processLedger.test.js`
Expected: FAIL (rows land in the embedded array, so the ledger collection is empty).

- [ ] **Step 3: Rewrite the listed handlers and add the two routes**

- [ ] **Step 4: Run the full suite**

Run: `cd backend && npm test`
Expected: PASS. Then `grep -nE "credit_debit_history" backend/controllers/Process` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add backend/controllers/Process backend/routes/Process backend/test/processLedger.test.js
git commit -m "feat(ledger): process and pictures accounts write to the ledger"
```

---

### Task 6: Buyers use the ledger

**Files:**
- Modify: `backend/controllers/BuyersController.js` (`generateBuyersBillandAddBuyer`, `generateBillForOldbuyer`, `deleteBuyerBill`, `applyDiscountOnBuyersAccount`)
- Modify: `backend/controllers/Returns/ReturnsController.js` (`createReturn`)
- Modify: `backend/routes/BuyersRoutes.js`
- Test: `backend/test/buyersLedger.test.js`

**Interfaces:**
- Consumes: Task 1/2 service functions.
- Produces: `GET /api/buyers/getBuyerTransactions/:id` (`verifyUser`, `listEntriesHandler(LedgerType.BUYERS)`).

Rules: `$push: { credit_debit_history: { $each } }` and creation with `credit_debit_history` become `addEntries`. The bill-delete `filter` by `bill_id` becomes `removeEntries(…, { bill_id: billId }, …)`. `applyDiscountOnBuyersAccount` gains a transaction. `createReturn` passes all of `historyEntries` in one `addEntries` call.

- [ ] **Step 1: Write the failing tests**

```js
test("buyer discount adds a credit row", async () => {
  // buyer virtual_account {total_debit:5000,total_credit:1000,total_balance:4000,status:"Unpaid"}
  // applyDiscountOnBuyersAccount {id, amount:500, reason:"loyal"} -> 200
  // one row particular "Discount Entry/loyal", credit 500, balance === account.virtual_account.total_balance
});
test("buyer discount rejected when balance <= 0 writes nothing", async () => { /* 400, 0 rows */ });
test("buyer transactions endpoint filters by day", async () => {
  // addEntries rows with Date values 2026-03-04T20:00Z (PKT 03-05) and 2026-03-03T10:00Z
  // query {dateFrom:"2026-03-05"} -> 1 row
});
```

- [ ] **Step 2: Run and confirm they fail.** Run: `cd backend && node --test test/buyersLedger.test.js`. Expected: FAIL.

- [ ] **Step 3: Rewrite the handlers and add the route**

- [ ] **Step 4: Run the full suite.** Run: `cd backend && npm test`. Expected: PASS. Then `grep -n credit_debit_history backend/controllers/BuyersController.js backend/controllers/Returns/ReturnsController.js` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add backend/controllers/BuyersController.js backend/controllers/Returns/ReturnsController.js backend/routes/BuyersRoutes.js backend/test/buyersLedger.test.js
git commit -m "feat(ledger): buyers write to the ledger"
```

---

### Task 7: Sellers use the ledger

**Files:**
- Modify: `backend/controllers/sellers/SellersController.js` (`addInStockAndGeneraeSellerData_NEW` ×2 sites, `addInStockAndGeneraeSellerData_OLD` ×2, `deleteSellerBillAndReverseStock` all category branches, `applyDiscountOnSellerAccount`)
- Modify: `backend/controllers/Stock/SuitsController.js` (`updateSellerAfterBillReduction`), `backend/controllers/Stock/BaseController.js` (`updateBaseSellerAfterBillReduction`)
- Modify: `backend/routes/Sellers/SellerRoutes.js`
- Test: `backend/test/sellersLedger.test.js`

**Interfaces:**
- Produces: `GET /api/sellerRouter/getSellerTransactions/:id` (`superAdminAndAdminOnly`, `listEntriesHandler(LedgerType.SELLERS)`).

Rules:
- In `deleteSellerBillAndReverseStock`, read the seller with `.session(session)`, drop `credit_debit_history: updated_credit_debit_history` from every `findByIdAndUpdate`, and call `removeEntries(…, { bill_id: billId }, …)` once.
- In Suits, `$pull { credit_debit_history: { bill_id } }` becomes `removeEntries` and `$push` becomes `addEntries`. Base's `$push` becomes `addEntries`. The `virtual_account` `$set` stays.
- `applyDiscountOnSellerAccount` gains a transaction.

- [ ] **Step 1: Write the failing tests**

```js
test("seller discount adds a ledger row", async () => { /* applyDiscountOnSellerAccount; one row; balance === account total_balance */ });
test("seller transactions endpoint keeps null debit as null", async () => {
  // addEntries row {date:"2026-03-05", particular:"p", credit: 100, balance: 100} (debit omitted -> schema default null)
  // body.transactions[0].debit === null; body.totals.debit === 0
});
```

- [ ] **Step 2: Run and confirm they fail.** Run: `cd backend && node --test test/sellersLedger.test.js`. Expected: FAIL.

- [ ] **Step 3: Rewrite the handlers and helpers and add the route**

- [ ] **Step 4: Run the full suite.** Run: `cd backend && npm test`. Expected: PASS. Then `grep -rn credit_debit_history backend/controllers/sellers backend/controllers/Stock` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add backend/controllers/sellers backend/controllers/Stock backend/routes/Sellers backend/test/sellersLedger.test.js
git commit -m "feat(ledger): sellers and stock adjustments write to the ledger"
```

---

### Task 8: Cash in/out, checks and cashbook delete use the ledger

**Files:**
- Modify: `backend/controllers/CashInOutController.js` (`cashIn` 2 sites, `cashOut` 2 sites)
- Modify: `backend/controllers/Checks/CheckController.js` (`updateBuyerCheckWithNew`, `markCheckAsPaid`)
- Modify: `backend/services/CashbookService.js` (`deleteCashBookRecord`)
- Test: `backend/test/cashLedger.test.js`

**Interfaces:**
- Consumes: `addEntries`, `removeEntries`, `LedgerType`.

Rules:
- `accountCategory` maps to a ledger type: `"Buyers"`→BUYERS, `"Sellers"`→SELLERS, `"Process Account"`→PROCESS, `"Pictures Account"`→PICTURES. Cashbook `category` maps the same way: `CashbookTransactionAccounts.BUYERS/SELLERS/PROCESS/PICTURES`.
- Each `userDataToUpdate.credit_debit_history.push(x)` becomes `addEntries(type, userDataToUpdate._id, [x], { session })`, keeping `bill_id: cashBookResult[0]._id`.
- In the cashbook delete, the `filter` by `bill_id !== id` becomes `removeEntries(type, accountData._id, { bill_id: id }, { session })`.
- Check-controller entries go to the buyers ledger, unless the handler's model lookup says otherwise; follow its lookup.

- [ ] **Step 1: Write the failing test.** Seed what the handlers read: today's `DailySaleModel` and `CashInOutModel` records for the branch, plus anything else their lookups require.

```js
test("cash in to a process account, then deleting its cashbook entry, round-trips", async () => {
  // cashIn body {accountCategory:"Process Account", partyId, cash:200, payment_Method:"Cash", note:"n", date: getTodayDate(), branchId, ...required}
  // -> one row credit 200, bill_id === created cashbook entry _id, balance === account total_balance
  // cashBookService.deleteCashBookRecord({ id: cashbookId, session }) inside withTransaction -> 0 rows, account totals back to the start
});
```

- [ ] **Step 2: Run and confirm it fails.** Run: `cd backend && node --test test/cashLedger.test.js`. Expected: FAIL.

- [ ] **Step 3: Rewrite the sites**

- [ ] **Step 4: Run the full suite.** Run: `cd backend && npm test`. Expected: PASS. Then `grep -rn credit_debit_history backend/controllers backend/services` prints only `services/AccountLedgerService.js` (the `legacyField` map).

- [ ] **Step 5: Commit**

```bash
git add backend/controllers/CashInOutController.js backend/controllers/Checks backend/services/CashbookService.js backend/test/cashLedger.test.js
git commit -m "feat(ledger): cash in/out, checks and cashbook delete use the ledger"
```

---

### Task 9: Employees use the ledger

**Files:**
- Modify: `backend/controllers/EmployController.js` (`creditDebitBalance`, `creditSalaryForSingleEmploye`, `reverseSalary`, `deleteCreditDebitEntry`, `getAllActiveEmploye`, `getAllPastEmploye`)
- Modify: `backend/routes/EmployRoutes.js`
- Test: `backend/test/employeesLedger.test.js`

**Interfaces:**
- Consumes: `addEntries`, `removeEntries`, `findEntry`, `getEmployeeBalances`, `listEntriesHandler`.
- Produces: `GET /api/employ/getEmployeeTransactions/:id` (`superAdminOnly`, `listEntriesHandler(LedgerType.EMPLOYEES)`). The list responses keep the same shape (`balance`, `advance` per employee).

Rules:
- `lastNonSalaryTransaction` lookups become `(await getEmployeeBalances([employe._id], { session })).get(String(employe._id))`.
- `financeData[financeData.length - 1]._id` becomes the `_id` of the doc returned by `addEntries`. It feeds the cashbook and virtual-account `sourceId` and `EmployeSalaryRecord.transaction_id`, so take it **before** those calls.
- `find` by `_id` becomes `findEntry(…, { _id: transactionId|recordId }, { session })`, which throws the same errors when null. `filter` becomes `removeEntries`.
- The list endpoints stop selecting `financeData`, call `getEmployeeBalances(pageIds)` once, and keep `advance = balance < 0 ? Math.abs(balance) : 0`. Delete the local `getFinancials`.

- [ ] **Step 1: Write the failing test.** Seed today's DailySale and whatever the cashbook and virtual-account services read; use a non-cash payment method where that avoids daily-sale setup.

```js
test("employee balance follows credits, debits, salary and deletes", async () => {
  // creditDebitBalance {id, date: today, particular:"advance", credit:"1000", payment_Method, branchId} -> list balance 1000
  // creditDebitBalance {..., debit:"300"} -> list balance 700
  // creditSalaryForSingleEmploye {id, salary:20000, payment_Method, over_time:0, branchId, leaves:0, month:"2026-12", date: today}
  //   -> row salaryTransaction true, balance 0; EmployeSalaryRecord.transaction_id equals that row's _id; list balance still 700
  // deleteCreditDebitEntry params {employeId: id, recordId: debitRow._id.toString()} -> list balance 1000
  // reverseSalary {id, transactionId: salaryRow._id.toString(), amount:20000, payment_Method, branchId} -> salary row gone, salary record gone
});
test("employee transactions endpoint pages and filters", async () => { /* 2 rows on different days; dateFrom picks one; id present */ });
```

- [ ] **Step 2: Run and confirm they fail.** Run: `cd backend && node --test test/employeesLedger.test.js`. Expected: FAIL.

- [ ] **Step 3: Rewrite the handlers and add the route**

- [ ] **Step 4: Run the full suite.** Run: `cd backend && npm test`. Expected: PASS. Then `grep -n financeData backend/controllers/EmployController.js` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add backend/controllers/EmployController.js backend/routes/EmployRoutes.js backend/test/employeesLedger.test.js
git commit -m "feat(ledger): employees write to the ledger"
```

---

### Task 10: Remove the legacy fields from the account schemas

**Files:**
- Modify: the five account models (delete `credit_debit_history` / `financeData` and the now-unused embedded entry sub-schemas; keep `txn_seq`)

- [ ] **Step 1: Delete the fields and sub-schemas**

- [ ] **Step 2: Check nothing still uses them**

Run: `grep -rnE "credit_debit_history|financeData" backend --include=*.js --exclude-dir=node_modules`
Expected: only `services/AccountLedgerService.js` (the `legacyField` values), `scripts/lib/accountLedgerMigration.js`, `scripts/renameCashSaleToCash.js` (a comment) and test files.

- [ ] **Step 3: Run the full suite.** Run: `cd backend && npm test`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add backend/models
git commit -m "refactor(ledger): drop embedded ledger fields from account schemas"
```

---

### Task 11: Frontend: shared ledger loading on the Buyers, Sellers and Process/Pictures pages

**Files:**
- Create: `frontend/src/features/LedgerSlice.jsx`
- Create: `frontend/src/Utils/useLedgerTransactions.js`
- Modify: `frontend/src/app/store.jsx` (register `Ledger`)
- Modify: `frontend/src/pages/accounts/BuyersDetails.jsx`, `frontend/src/pages/accounts/SellersDetails.jsx`, `frontend/src/pages/bills/ProcessDetails.jsx`

**Interfaces:**
- Consumes: the five GET endpoints from Tasks 5–9 and their response shape (Task 2).
- Produces:
  - `getLedgerTransactionsAsync({ type, id, page, limit, dateFrom, dateTo })`. `type` is one of `"buyers" | "sellers" | "process" | "pictures" | "employees"`, mapped to `/api/buyers/getBuyerTransactions`, `/api/sellerRouter/getSellerTransactions`, `/api/processBillRouter/getProcessAccountTransactions`, `/api/process/pictures/getPictureAccountTransactions` and `/api/employ/getEmployeeTransactions`. It uses `axios.get(\`${url}/${id}\`, { params })` and rejects with `error.response.data.error`, as the other slices do.
  - Slice state: `{ transactions: [], pagination: { page: 1, limit: 30, totalRecords: 0, totalPages: 1 }, totals: { debit: 0, credit: 0, count: 0 }, loading: false }`, plus a `resetLedger` action.
  - `useLedgerTransactions(type, id) → { transactions, totals, pagination, loading, filters, setFilters, applyFilters, resetFilters, reload, isFilterApplied }`.
    - Reads `page`, `limit` (`getPageLimit`), `dateFrom` and `dateTo` from `useSearchParams` and dispatches on change.
    - `applyFilters()` writes the draft `filters` into the URL with `page=1`; `resetFilters()` removes them.
    - `reload()` re-dispatches the current query.
    - When a response has `transactions.length === 0 && page > totalPages`, it sets `page = totalPages` in the URL.
    - It dispatches `resetLedger` on unmount.

Page changes, the same for all three:
- Delete `hasDateFilters`, `getDateRange`, `filterTransactionsByDate`, `sortTransactionsByDate` and `calculateTransactionTotals`.
- Render rows from `transactions`. `FilteredAccountTotals` gets `show={isFilterApplied}`, `debit={totals.debit}`, `credit={totals.credit}` and `count={totals.count}`. `AccountFilters` gets `filters`/`setFilters`/`applyFilters`/`resetFilters`.
- Add `<Pagination currentPage={pagination.page} totalPages={pagination.totalPages} totalRecords={pagination.totalRecords} pageSize={pagination.limit} />`, which syncs the URL itself.
- After every action that refetches the account header today (discount, mark paid, account edit, claim add/delete, order delete), also call `reload()`.
- `ProcessDetails.jsx` uses type `category === "Pictures" ? "pictures" : "process"`.

- [ ] **Step 1: Add the slice, store entry and hook**

- [ ] **Step 2: Update the three pages**

- [ ] **Step 3: Build and lint the changed files**

Run: `cd frontend && npm run build && npx eslint src/features/LedgerSlice.jsx src/Utils/useLedgerTransactions.js src/pages/accounts/BuyersDetails.jsx src/pages/accounts/SellersDetails.jsx src/pages/bills/ProcessDetails.jsx`
Expected: the build succeeds and eslint reports no errors in these files.

- [ ] **Step 4: Check in the browser** against a backend on a migrated local DB (Task 4 smoke setup plus a few seeded accounts). For one buyer, seller, process and pictures account: rows show newest day first; a From/To search shows the filtered totals; a single From date shows that day only; page 2 works; adding a discount or claim shows the new row without a manual refresh; on the last page, deleting its only row (a claim) steps back to the previous page instead of showing an empty table.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/features/LedgerSlice.jsx frontend/src/Utils/useLedgerTransactions.js frontend/src/app/store.jsx frontend/src/pages/accounts/BuyersDetails.jsx frontend/src/pages/accounts/SellersDetails.jsx frontend/src/pages/bills/ProcessDetails.jsx
git commit -m "feat(ledger-ui): server-side filtering and pagination on account details"
```

---

### Task 12: Frontend: employee pages

**Files:**
- Modify: `frontend/src/pages/employe/EmployeeDetails.jsx`
- Modify: `frontend/src/pages/accounts/ActiveEmployee.jsx`

**Interfaces:**
- Consumes: Task 11's `useLedgerTransactions("employees", id)`, `AccountFilters`, `FilteredAccountTotals` and `Pagination`.

Changes:
- `EmployeeDetails.jsx`:
  - Delete the local `sortTransactionsByDate` and the `Employee?.financeData` read.
  - Render rows from `transactions`.
  - Add `AccountFilters` and `FilteredAccountTotals` (user decision) and `Pagination`.
  - Call `reload()` in every `onSuccess` that refetches `GetEmployeeById` today: add credit/debit, credit salary, reverse and delete.
  - The delete payloads keep using `data.id`.
- `ActiveEmployee.jsx`: the Advance cell becomes `` `${employee.balance < 0 ? 0 : employee.balance} Rs` `` and the Balance cell becomes `` `${employee.balance} Rs` ``. These are the same expressions as before, now reading the `balance` field the API already sends.

- [ ] **Step 1: Update both pages**

- [ ] **Step 2: Build and lint**

Run: `cd frontend && npm run build && npx eslint src/pages/employe/EmployeeDetails.jsx src/pages/accounts/ActiveEmployee.jsx`
Expected: success, no errors.

- [ ] **Step 3: Check in the browser** (same local setup): the employee page filters by date and pages; add credit, delete it, credit salary and reverse it, and each change shows immediately; Active Employees shows numbers instead of "-".

- [ ] **Step 4: Confirm nothing in the frontend reads the old fields**

Run: `grep -rnE "credit_debit_history|financeData" frontend/src`
Expected: no output.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/pages/employe/EmployeeDetails.jsx frontend/src/pages/accounts/ActiveEmployee.jsx
git commit -m "feat(ledger-ui): employee ledger filtering, pagination and list balances"
```

---

### Task 13: Rehearsal on the dev stack (needs the user at each gate)

Follows the spec's runbook ("Rehearsal on the dev stack"). Nothing here changes code unless the rehearsal finds a bug, in which case fix it with a test in the task that owns the code and repeat.

- [ ] **Step 1: Restore production into the dev DB.** `mongodump --uri "$PROD_URI" --gzip --archive=prod-<date>.gz`, then `mongorestore --uri "$DEV_URI" --drop --gzip --archive=prod-<date>.gz`. Record document counts for the five account collections from both sides; they must match.
- [ ] **Step 2: Deploy the branch to dev.** Push it, merge into `develop`, and let Jenkins deploy. Expected: the dev backend exits with `Account history migration pending: …`, which confirms the guard.
- [ ] **Step 3: Run the report.** Run: `MONGODB_URI="$DEV_URI" node backend/scripts/migrateAccountTransactions.js`. **Gate:** send the user the printed summary, problems, notices and the manifest path. If there are problems, the user decides each fix, which is recorded in the PR before anything else runs.
- [ ] **Step 4: Apply after the user approves.** Run: `MONGODB_URI="$DEV_URI" node backend/scripts/migrateAccountTransactions.js --apply`. Expected: `Verify: ok`. Record the run time for sizing the production window. Re-run `--apply`. Expected: 0 migrated.
- [ ] **Step 5: Crash and resume.** Restore again (Step 1), start `--apply`, kill it after the first few accounts, re-run `--apply`, then `--verify --manifest <first manifest>`. Expected: `Verify: ok`.
- [ ] **Step 6: Restart the dev backend and walk the checklist.** Expected: the backend starts. Then walk the spec's Verification items 3 and 4 on the dev frontend: the before/after screen comparison with production for a sample of each type including the largest accounts, and the full write-flow checklist for all five types.
- [ ] **Step 7: Run the final repo checks.** Run: `cd backend && npm test` and `grep -rnE "credit_debit_history|financeData" backend frontend/src --exclude-dir=node_modules`. Expected: tests pass; grep shows only the files listed in Task 10 Step 2.
- [ ] **Step 8: Write up for the user.** Report the rehearsal results, the measured run time, the out-of-scope bugs from Global Constraints, and that the code is ready for the production cutover (spec "Production cutover").
