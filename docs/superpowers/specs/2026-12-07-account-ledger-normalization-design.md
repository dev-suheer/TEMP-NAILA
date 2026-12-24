# Normalize account transaction history into its own collections

## Context

Five account types keep their whole ledger inside the account document, in an embedded array:

| Account type | Model / collection | Embedded field | Entry `date` type | Entry fields |
|---|---|---|---|---|
| Buyers | `BuyersModel` ("Buyers"), `backend/models/BuyersModel.js` | `credit_debit_history` | `Date` | date, particular, debit, credit, balance, bill_id |
| Sellers | `SellersModel` ("Sellers"), `backend/models/sellers/SellersModel.js` | `credit_debit_history` | `String` | same as buyers (debit/credit default `null`) |
| Process accounts | `processBillsModel` ("Process Bills"), `backend/models/Process/ProcessBillsModel.js` | `credit_debit_history` | `String` | + orderId |
| Pictures accounts | `PicruresAccountModel` ("Pictures Accounts"), `backend/models/Process/PicturesModel.js` | `credit_debit_history` | `String` | + orderId |
| Employees | `EmployeModel` ("Employ"), `backend/models/EmployModel.js` | `financeData` | `String` (default `null`) | date, particular, debit, credit, balance, salaryTransaction, reversed, payment_Method, over_time, leaves, branchId |

**Employees work differently from the other four.** They have no stored totals (no `virtual_account`). An employee's current balance is the `balance` of the **last non-salary entry in array order** (`getFinancials` in `getAllActiveEmploye`/`getAllPastEmploye`, and `lastNonSalaryTransaction` in `creditDebitBalance`/`deleteCreditDebitEntry`). Salary entries are stored with `balance: 0`. Entry `_id`s are referenced from outside the ledger: cashbook and virtual-account `sourceId`, and `EmployeSalaryRecord.transaction_id`.

**Completeness check:** every embedded array in `backend/models` was reviewed. The only other arrays are line items or stock/process history (bill `suits_data`/`profitDataForHistory`, B-Pair `all_records`/`parties`, Accessories `all_Records`, Packing `rows`/`penalties`, process category rows), not account ledgers, so they're out of scope.

The array grows forever. It's loaded with every account read, it pushes documents towards Mongo's 16 MB limit, and it can't be queried. The account detail pages (`BuyersDetails.jsx`, `SellersDetails.jsx`, `ProcessDetails.jsx`, the last one serving Process and Pictures) download the full history and filter it by date and sort it in the browser. `EmployeeDetails.jsx` downloads and sorts the full employee history (it has no date filter today).

**Goal:** move every entry into its own collection, migrate all existing entries with **zero loss or alteration**, and serve the detail-page transaction table from the backend with date filtering and pagination. Other Accounts already store entries in a separate collection (`OtherAccountsTransactions` in `backend/models/OtherAccounts/OtherAccountsModel.js`), so that's the storage pattern. Its detail endpoint doesn't paginate, though (`getOtherAccountDataById` returns every row), so the listing is new work here.

**Non-goals:** changing how balances are calculated, recomputing stored running `balance` values, changing the account list pages (they already filter and paginate on the server), changing Other Accounts.

**Anti-goals (a failure even if it "works"):** any entry lost, duplicated, reordered on screen, or with a changed value; an account left half-migrated; the new code serving requests against un-migrated data; account totals and ledger rows drifting apart because they're no longer written atomically.

## Decisions (made with the user)

1. **Cutover:** offline maintenance window (~15–30 min): stop the backend, back up, migrate, verify, then start the new code. No dual-write.
2. **Old embedded arrays:** deleted during the migration, **per account, only after that account's copied rows are verified field by field**, in the same DB transaction. The mongodump taken at cutover (test-restored before migrating) is the only way back afterwards.
3. **Scope:** all five account ledgers, including Employees (`financeData`), which the user pointed out after the first draft. The employee detail page gets pagination **and** the same date filter and filtered totals as the other account pages.
4. **Storage:** **one transaction collection per account type** (approach A). Rejected: one shared collection with an account-type field, because Buyers store real `Date`s and the others store text. That would force either converting buyer dates (a change to existing data) or mixing BSON types in one field, which makes range filters silently miss rows. Process and Pictures also carry `orderId` and the others don't. Also rejected: chunked/bucket documents, which are more complex and still hard to query.

## Design

### 1. New models (my call on names and extra fields)

New file `backend/models/AccountTransactions/AccountTransactionModels.js` exporting five models:
`BuyerTransactionModel` ("BuyerTransactions"), `SellerTransactionModel` ("SellerTransactions"), `ProcessAccountTransactionModel` ("ProcessAccountTransactions"), `PictureAccountTransactionModel` ("PictureAccountTransactions") and `EmployeeTransactionModel` ("EmployeeTransactions").

Each schema = **the exact embedded entry schema of its type, unchanged** (same field names, types and defaults; `_id` kept) plus:
- `accountId`: ObjectId, required, `ref` to the account model.
- `seq`: Number, required. Position in the account's ledger (1-based, insertion order). Today the screen orders same-day entries by array position; `seq` keeps that order.
- `day`: String `YYYY-MM-DD`, or `null` only when the entry's `date` is empty (employee entries allow a `null` date; Mongo sorts `null` last in descending order, just as the page puts dateless rows last today). The entry's business day in Asia/Karachi. **Derived, never replaces `date`**: for strings already `YYYY-MM-DD` it's the string itself; for Buyers' `Date`s and any other string it's `moment.tz(date, "Asia/Karachi").format("YYYY-MM-DD")`. Used for filtering and sorting, which gives the same day bucketing as today's `getDateOnlyTime` in `frontend/src/Utils/Common.js`.
- `timestamps: true` (new rows). Migrated rows get `createdAt = updatedAt = _id.getTimestamp()`, the original entry creation time.

Indexes per collection: `{accountId:1, seq:1}` **unique** (catches any sequence reuse loudly); `{accountId:1, day:-1, seq:-1}` (list and filter); `{accountId:1, bill_id:1}` (Buyers, Sellers, Process, Pictures); `{accountId:1, orderId:1}` for Process and Pictures; `{accountId:1, salaryTransaction:1, seq:-1}` for Employees (current balance lookup). For employees `accountId` refs "Employ"; the same field name keeps the service generic.

Account schemas: remove `credit_debit_history` (`financeData` for Employees); add `txn_seq: { type: Number, default: 0 }` (last `seq` used).

### 2. One ledger service, used by every write and read

New `backend/services/AccountLedgerService.js`, keyed by type (`buyers | sellers | process | pictures | employees` → `{ accountModel, txnModel, legacyField }`):
- `addEntries(type, accountId, entries, { session })`. **Throws without a session.** Reserves `seq`s atomically with `accountModel.findOneAndUpdate({_id}, {$inc:{txn_seq:n}}, {new:true, session})`, computes `day`, inserts with `session`, and returns the inserted docs. B-Pair needs `entry._id`.
- `removeEntries(type, accountId, filter, { session })`. Throws without a session; deletes rows matching `{accountId, ...filter}` (by `bill_id`, `orderId` or `_id`) and returns them.
- `findEntry(type, accountId, filter, { session })`.
- `listEntries(type, accountId, { dateFrom, dateTo, page, limit })` → `{ transactions, page, limit, totalRecords, totalPages, totals: { debit, credit, count } }`. Sort `{day:-1, seq:-1}`, the same order the pages show today. Each row must have the shape the pages get today. The global `setMongoose()` toJSON transform (`backend/utils/Mongoose.js`) removes `_id` and adds the `id` virtual, and `ProcessDetails.jsx` deletes claims with `data?.id || data?._id`. So each row always carries `id`; if the rows are lean, add `id` yourself. Filter on `day` via the existing `buildDateRangeQuery` (`backend/utils/Common.js`, which already swaps reversed ranges like the frontend). Paging via `getPaginationParams`. Totals for the whole filtered set (not just the page) come from one `$group`.
- `getEmployeeBalances(employeeIds, { session })` → `Map(id → balance)`: the `balance` of the highest-`seq` row with `salaryTransaction: {$ne: true}` per employee (one aggregation), which is exactly today's "last non-salary entry". Used by the employee list endpoints and by `creditDebitBalance`/`deleteCreditDebitEntry`. An employee with no non-salary entry gets 0. Today that case gives 0 when the history is empty, but crashes `getFinancials` when only salary entries exist. Returning 0 is my call.
- `toBusinessDay(date)` helper (the `day` rule above), shared with the migration script.

Running `balance` semantics stay exactly as today: computed by the caller from the account totals at insert time, and **not** recomputed when entries are removed.

### 3. Rewrite every write site (~40 sites, 12 files)

Every handler that writes ledger rows **must run inside `session.withTransaction`**, because the account totals and the ledger row are now two writes. Several don't use a transaction today and get one: `markAsPaid`, `applyDiscountOnProcessAccount`, `claimProcessAccount` (ProcessBillsController), `applyDiscountOnBuyersAccount`, the seller discount handler, and any other the builder finds without one. Reads of the account inside those handlers must use `.session(session)`. One example is `deleteSellerBillAndReverseStock`, which reads the seller outside the session today.

Patterns (the builder inventories each site with `grep -rnE "credit_debit_history|financeData" backend`):
- **Account created with first entries:** `generateBuyersBillandAddBuyer`, new-seller flow (`addInStockAndGeneraeSellerData_NEW`), `generateProcessBill` (new party), `createPictureOrder` (new party). Create the account, then `addEntries`.
- **Push to an existing account:** old-buyer bill, buyer discount (`applyDiscountOnBuyersAccount`, `BuyersController` ~1301), returns (`ReturnsController:276`), old-seller bill, seller discount (~969), `createPictureOrder` existing-party branch (`PicturesController:144`), process bill / mark-paid / discount / claims, `CashInOutController` (4 sites), `CheckController` (2 sites), B-Pair penalties (`B_PairController:291`), partial stock deletes (`SuitsController:355`, `BaseController:43`).
- **Remove by key:** buyer bill delete (`bill_id`), seller bill delete (`bill_id`, all three category branches), suits stock `$pull` (`bill_id`), pictures order delete (`orderId`), process order delete (`orderId`), claim delete (`_id` = `transactionId` from the UI), B-Pair penalty reversal (`_id` = `penalty.entry_id`), cashbook entry delete (`CashbookService:320`, `bill_id` = cashbook id).

- **Employees (`EmployController.js`, all four already run in a transaction):** `creditDebitBalance` adds 1–2 entries and passes each new entry's `_id` to the cashbook and virtual accounts as `sourceId`. `creditSalaryForSingleEmploye` adds a salary entry whose `_id` also goes to `EmployeSalaryRecord.transaction_id`. `reverseSalary` finds and removes by `_id`. `deleteCreditDebitEntry` finds and removes by `_id`. The `_id` that `addEntries` returns replaces `financeData[financeData.length - 1]._id`, and `getEmployeeBalances` replaces the in-array `lastNonSalaryTransaction` search.

Entry `_id`s survive the migration, so stored references stay valid: `PackingModel` penalty `entry_id`, the claim-delete `transactionId` sent by `ProcessDetails.jsx`, employee cashbook and virtual-account `sourceId`s, and `EmployeSalaryRecord.transaction_id`.

Out of scope (existing bugs found during review; leave them and list them in the PR):
- The buyer page's "mark as paid" posts to `/api/buyers/markAsPaidForBuyers`, which has no backend route.
- `reverseSalary` runs its `DailySaleModel.updateMany` and `EmployeSalaryRecordModel.findOneAndDelete` without the session, so they sit outside its transaction.

### 4. Read API

- Detail endpoints (`getBuyerById`, `getSelleForPurchasingById`, `getProcessillById`, `getPicruresBillById`, `getEmployeDataById`) keep returning the account header and totals, now without history.
- `getAllActiveEmploye` and `getAllPastEmploye` stop selecting `financeData` and fill `balance`/`advance` from `getEmployeeBalances` for the page's employees (same response shape).
- New paginated endpoints, one per existing router, with the same auth middleware as its siblings:
  `GET /api/buyers/getBuyerTransactions/:id`, `GET /api/sellerRouter/getSellerTransactions/:id`, `GET /api/processBillRouter/getProcessAccountTransactions/:id`, `GET /api/process/pictures/getPictureAccountTransactions/:id`, `GET /api/employ/getEmployeeTransactions/:id` (superAdminOnly, like the other employee routes). Query: `dateFrom`, `dateTo`, `page`, `limit` (30/50/100, as everywhere else). All delegate to `listEntries`.
- Access rules stay as they are today (e.g. `getBuyerById` doesn't scope by branch; the new buyer endpoint matches it). Tightening is out of scope.

### 5. Frontend

- `BuyerSlice.jsx`, `SellerSlice.jsx`, `ProcessBillSlice.jsx`: add a transactions thunk plus `transactions`, `transactionsPagination`, `transactionsTotals` and `transactionsLoading` state.
- `BuyersDetails.jsx`, `SellersDetails.jsx`, `ProcessDetails.jsx`: delete the client-side `filterTransactionsByDate`, `sortTransactionsByDate` and `calculateTransactionTotals`. Search and Reset fetch page 1 from the server. Add the existing `Component/Common/Pagination.jsx` with page, limit, dateFrom and dateTo kept in the URL (as the list pages do with `buildPaginationQuery`). `FilteredAccountTotals` shows the server totals. After any action that changes the ledger (discount, mark paid, claim add/delete, order delete, account edit), refetch the header and the current page.
- `EmployeeDetails.jsx` (user decision: gets the date filter too): drop the client-side `sortTransactionsByDate`; load the transactions table from the new endpoint with `Pagination`, plus the same `AccountFilters` and `FilteredAccountTotals` as the other account pages; refetch after add credit/debit, credit salary, reverse salary or delete entry. The delete and reverse payloads keep using `data.id`, `data.salaryTransaction`, `data.debit`, `data.payment_Method`, `data.branchId` and `data.leaves`, all preserved.
- `pages/accounts/ActiveEmployee.jsx`: it reads `employee.financeData`, which `getAllActiveEmploye` has never sent, so those two columns always show "-" today. Switch them to the `balance`/`advance` fields the API already returns (my call; required anyway because `financeData` goes away).
- The row rendering is unchanged: it uses `date`, `particular`, `debit`, `credit`, `balance`, `bill_id`, `orderId` and `_id`, all preserved.

### 6. Startup guard (protects against running new code on old data)

**Removed on 2026-12-24 (user decision).** The backend now starts whatever state the data is in. The migration has to run right after the deploy, before users come back. The original design follows.

In `backend/index.js`, after connecting and before `listen`: if any Buyers, Sellers, Process Bills or Pictures Accounts document still has `credit_debit_history`, or any employee still has `financeData`, log `"Account history migration pending: run scripts/migrateAccountTransactions.js"` and exit non-zero. This covers Jenkins starting the new backend before the migration runs. Otherwise new writes would take `seq` 1.. for an account whose legacy entries haven't moved yet.

### 7. Migration script: `backend/scripts/migrateAccountTransactions.js`

It follows the conventions of `scripts/renameCashSaleToCash.js` and `scripts/backfillPackingRounds.js`: uppercase header comment, **report by default**, `--apply` to write, run with the backend stopped, `autoIndex:false`, and it **works on raw driver documents** (`Model.collection`) so Mongoose casting and defaults can't alter values.

**Report (default, read-only):**
- Per type: accounts with the legacy field, entry count, Σdebit and Σcredit.
- **Problems (block `--apply`):** legacy field not an array; an entry without `_id`; duplicate entry `_id`s (within or across accounts of a type); an `_id` that already exists in the target collection with different content; a non-empty `date` from which no `day` can be derived (an empty/`null` date, legal for employees, gets `day: null` and is only a notice); an account with the legacy field and rows already in the target (a half state that the per-account transaction should make impossible). Also **any stored value whose type would make a server-side query behave differently from today's in-JS handling** (today Mongoose converts values to the schema type before the code compares or sums them; Mongo queries see raw values): debit/credit that isn't a number or `null` (e.g. `"500"`, which `$sum` would skip); `bill_id` that isn't an ObjectId or `null`; `orderId` that isn't a string (a delete by `orderId` would miss it).
- **Notices (don't block):** non-`YYYY-MM-DD` date strings with their derived `day`; `null` debit/credit (copied as-is; `$sum` treats it as 0, like `Number(null || 0)` today).
- **My call:** values are never converted silently. If the rehearsal report shows any problems, the list (with counts and examples) goes to the user, who decides the fix for each case before the real run.
- Writes a **manifest** JSON (path via `--manifest`, default `backend/scripts/output/…`, git-ignored): per account `{type, accountId, count, sumDebit, sumCredit, idsHash}` (plus `currentBalance` for employees, computed exactly as `getFinancials` does today) and per-type totals.

**Apply (`--apply`), one DB transaction per account:**
1. Re-read the account in the session; skip it if the legacy field is already gone (already migrated, so it's safe to re-run after a crash).
2. Build rows `{...entry (verbatim), accountId, seq: index+1, day, createdAt, updatedAt}` and `insertMany` them in the session.
3. Read the rows back in the session and **compare each row to its source entry field by field** (BSON-aware: ObjectId, Date, number and null equality). Also check that `find({accountId}).sort({day:-1, seq:-1})` gives the same id order as today's frontend sort applied to the legacy array.
4. `updateOne({_id, [legacyField]: {$size: n}}, {$unset: {[legacyField]: ""}, $set: {txn_seq: n}})` and require `modifiedCount === 1` (`legacyField` is `credit_debit_history`, or `financeData` for Employees). The driver update leaves the account's `updatedAt` alone. For employees, also check inside the transaction that `getEmployeeBalances` on the new rows equals today's `findLast(!salaryTransaction).balance` on the legacy array.
5. Commit. **Any mismatch aborts that account's transaction and stops the run (exit 1)**; earlier accounts stay fully migrated and later ones untouched.

Indexes are created explicitly (`createIndexes()`) before any insert.

**Verify (runs after apply, or on its own with `--verify --manifest <file>`):** every manifest account has exactly `count` rows, the same Σdebit/Σcredit and the same `idsHash`; `seq` is contiguous 1..n and `txn_seq === n`; no account in any of the five collections still has its legacy field; no orphan rows (`accountId` with no account). Every employee's current balance matches the value recorded in the manifest (the manifest stores it per employee). Per-type totals match the manifest.

### 8. Cutover runbook (goes in the script header and the PR description)

**Confirmed with the user:** only this app reads these collections. Users won't use the system while the migration runs. The dev stack (develop branch → ports 3000/8040) has its own database, which nobody uses at the moment, so it's the rehearsal environment.

**Review gate (both rehearsal and production):** the script runs in report-only mode first and writes nothing. Its output and manifest go to the user, and **`--apply` runs only after the user has reviewed and approved the report**.

**Rehearsal on the dev stack (before the real night):**
1. `mongodump` production → `mongorestore --drop` into the dev DB (this overwrites dev data, which the user has OK'd).
2. Merge the feature branch into `develop`. Jenkins deploys it to dev, and the startup guard holds the dev backend until the dev DB is migrated, which also tests the guard.
3. Run the report against the dev DB, review it with the user, then `--apply` and verify. Re-run `--apply` (it must find nothing to do). Separately, restore again, kill a run midway, and re-run (verify must pass).
4. Restart the dev backend and walk the write-flow checklist and the before/after screen check (Verification below) on the dev frontend.
5. Note how long the run took, to size the production window.

**Production cutover (users offline throughout):**
1. Stop the production backend container.
2. `mongodump --uri "$MONGODB_URI" --gzip --archive=pre-ledger-migration-<date>.gz`, then **test-restore it** into a scratch DB and compare document counts for the five account collections. The archive is the only way back once legacy arrays are deleted.
3. Run the report and review it with the user. **Only after approval**, run `--apply` and confirm verify passes. Keep the manifest with the backup.
4. Merge to `main` and deploy (Jenkins). The startup guard refuses to start if step 3 wasn't done.
5. Smoke test a few accounts of each type (header totals, transaction count and totals, a filtered range, page 2), and only then let users back in.

**Recovery (my call, given users are offline during the window):**
- Before `--apply`: nothing has changed; redeploy the previous build.
- After `--apply`, before users are back: restore the five account collections from the archive with `mongorestore --drop`, drop the five transaction collections, and redeploy the previous build. Nothing is lost because nobody has written anything since the backup. The old code must never run against migrated data.
- After users are back: fix forward (a code fix or a reviewed data-repair script), never a restore, because that would discard their new bills, cashbook and stock entries.

### 9. Tests (my call)

The repo has no test setup. Because data safety is the whole point, add a backend devDependency on `mongodb-memory-server` (replica-set mode, so transactions work) and use Node's built-in `node --test`, with an `npm test` script. Cover:
- **Migration script:** buyer `Date` entries; string dates (standard and non-standard); employee entries with a `null` date and salary entries; `null` debit/credit; empty arrays; same-day ordering; an `_id` already present in the target; a duplicate `_id` (must block); a crash mid-run followed by a resume (must verify); a second `--apply` (does nothing).
- **Ledger service:** `seq` allocation under concurrent writes to the same account; `getEmployeeBalances` (salary entries skipped, salary-only employee → 0, deleted last entry rolls back to the previous non-salary entry's balance); rejecting a write without a session; filtered totals across pages; date range edges; reversed ranges.

## What's left to the builder

Exact handler-by-handler edits; helper naming inside the service; whether the three detail pages share a small transactions-table hook; the manifest's exact layout; the `scripts/output` location; how the cutover command is run. It could be a repo checkout at the release commit, or a `docker run` of the new backend image. Either way it needs the production `MONGODB_URI` from wherever the deploy secrets live, because Jenkins deletes `.env.runtime` after each build.

## Critical files

- New: `backend/models/AccountTransactions/AccountTransactionModels.js`, `backend/services/AccountLedgerService.js`, `backend/scripts/migrateAccountTransactions.js`, backend tests.
- Models: `backend/models/BuyersModel.js`, `backend/models/sellers/SellersModel.js`, `backend/models/Process/ProcessBillsModel.js`, `backend/models/Process/PicturesModel.js`, `backend/models/EmployModel.js`.
- Employees: `backend/controllers/EmployController.js`, `backend/routes/EmployRoutes.js`, `frontend/src/pages/employe/EmployeeDetails.jsx`, `frontend/src/pages/accounts/ActiveEmployee.jsx`, and the slice that defines `GetEmployeeById`.
- Controllers/services: `BuyersController.js`, `sellers/SellersController.js`, `Process/ProcessBillsController.js`, `Process/PicturesController.js`, `Process/B_PairController.js`, `CashInOutController.js`, `Checks/CheckController.js`, `Returns/ReturnsController.js`, `Stock/SuitsController.js`, `Stock/BaseController.js`, `services/CashbookService.js`; routes for buyers, sellers, process bills and pictures; `backend/index.js` (guard).
- Frontend: `features/BuyerSlice.jsx`, `features/SellerSlice.jsx`, `features/ProcessBillSlice.jsx`, `pages/accounts/BuyersDetails.jsx`, `pages/accounts/SellersDetails.jsx`, `pages/bills/ProcessDetails.jsx`.
- Reuse: `getPaginationParams`, `buildDateRangeQuery`, `getTodayDate` (`backend/utils/Common.js`); `calculateAccountBalance` / `calculateBuyerAccountBalance` (`backend/utils/accounting.js`), unchanged; `Pagination.jsx`, `buildPaginationQuery`, `AccountFilters`/`FilteredAccountTotals` (frontend).

## Verification

1. `npm test` in `backend` passes (migration and ledger tests above).
2. Rehearsal on the dev DB holding a production copy (runbook above): the report has no problems, or every problem has a fix the user approved; `--apply` plus verify pass; a second `--apply` does nothing; a crash and resume passes verify; the guard blocks startup on an un-migrated DB and allows it after.
3. Before/after screen check on the dev stack for a sample of accounts of each type, including the largest. Compare production's current pages (same data, old build) with the dev stack after the migration (new build): show the same rows in the same order, the same header totals, and the same filtered totals for a date range.
4. Write-flow checklist on the dev stack after the migration. After each, the account totals change as before and the right row appears or disappears:
   - Buyers: new-buyer bill, old-buyer bill, return, bill delete, discount.
   - Cash: cash in/out for each account type, past-dated too; check create and delete; cashbook entry delete.
   - Sellers: new and old seller bill per stock category, bill delete, partial stock delete (suits and base), discount.
   - Process: generate bill, delete order, claim in/out and delete claim, discount, mark paid.
   - Pictures: create an order for a new party and for an existing party; delete an order.
   - B-Pair: create a penalty, then reverse it (the `entry_id` lookup still works on a migrated entry).
   - Employees: filter a date range and page through the history; add credit, add debit, credit salary, reverse a salary that was migrated (its `EmployeSalaryRecord` and cashbook entry are found and removed), delete a migrated credit/debit entry. The active and past employee lists show the same balance/advance as before for every employee.
5. `grep -rnE "credit_debit_history|financeData" backend frontend/src` returns only the migration script, its tests and the guard.

## After approval

Commit this design as `docs/superpowers/specs/2026-12-07-account-ledger-normalization-design.md` on a feature branch off `develop`, then break it into an ordered implementation plan (models + service + tests → script + tests → write sites by controller → read API → frontend → guard → rehearsal).
