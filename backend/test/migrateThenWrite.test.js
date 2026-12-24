import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import { buyerFields } from "./helpers/fixtures.js";
import {
  ledgers,
  addEntries,
  removeEntries,
  listEntries,
  findPendingLegacyAccounts,
} from "../services/AccountLedgerService.js";
import { buildReport, applyMigration } from "../scripts/lib/accountLedgerMigration.js";

before(startTestDb);
afterEach(clearTestDb);
after(stopTestDb);

const inTxn = async (fn) => {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => fn(session));
  } finally {
    await session.endSession();
  }
};

//THE FIRST WRITE AFTER THE MIGRATION MUST CONTINUE THE MIGRATED seq AND SHOW UP WITH THE MIGRATED ROWS
test("a write after the migration continues seq, lists first and removes a migrated row by string _id", async () => {
  const { accountModel, txnModel } = ledgers.buyers;
  const legacy = [
    { _id: new mongoose.Types.ObjectId(), date: new Date("2026-03-04T10:00:00.000Z"), particular: "bill", debit: 1000, credit: 0, balance: 1000 },
    { _id: new mongoose.Types.ObjectId(), date: new Date("2026-03-05T10:00:00.000Z"), particular: "cash", debit: 0, credit: 400, balance: 600 },
  ];
  const accountId = new mongoose.Types.ObjectId();
  await accountModel.collection.insertOne({ _id: accountId, ...buyerFields(), credit_debit_history: legacy });

  const report = await buildReport();
  assert.deepEqual(report.problems, []);
  assert.deepEqual(await applyMigration({ manifest: report.manifest }), { migrated: 1 });

  //CONTROLLERS PASS THE ACCOUNT ID AS TEXT. SAME DAY AS THE LAST LEGACY ENTRY, SO ONLY seq PUTS IT FIRST
  const [added] = await inTxn((session) =>
    addEntries(
      "buyers",
      String(accountId),
      [{ date: new Date("2026-03-05T12:00:00.000Z"), particular: "cash", debit: 0, credit: 100, balance: 500 }],
      { session }
    )
  );
  assert.equal(added.seq, 3);
  assert.equal((await accountModel.collection.findOne({ _id: accountId })).txn_seq, 3);

  const list = await listEntries("buyers", accountId, {});
  assert.deepEqual(
    list.transactions.map((t) => t.id),
    [String(added._id), String(legacy[1]._id), String(legacy[0]._id)]
  );
  assert.deepEqual(list.totals, { debit: 1000, credit: 500, count: 3 });
  assert.equal(list.totalRecords, 3);
  assert.deepEqual(await findPendingLegacyAccounts(), []);

  const removed = await inTxn((session) =>
    removeEntries("buyers", String(accountId), { _id: String(legacy[0]._id) }, { session })
  );
  assert.deepEqual(removed.map((r) => String(r._id)), [String(legacy[0]._id)]);
  assert.equal(await txnModel.collection.countDocuments({ accountId }), 2);
  assert.equal(await txnModel.collection.countDocuments({ _id: legacy[0]._id }), 0);
});
