import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import {
  buyerFields,
  sellerFields,
  processAccountFields,
  pictureAccountFields,
  employeeFields,
} from "./helpers/fixtures.js";
import { ledgers, findPendingLegacyAccounts } from "../services/AccountLedgerService.js";
import { toBusinessDay } from "../utils/ledgerDates.js";
import {
  buildReport,
  canonical,
  applyMigration,
  verifyMigration,
} from "../scripts/lib/accountLedgerMigration.js";

before(startTestDb);
afterEach(clearTestDb);
after(stopTestDb);

const ACCOUNT_UPDATED_AT = new Date("2026-01-01T00:00:00.000Z");
const ADDED_FIELDS = ["accountId", "seq", "day", "createdAt", "updatedAt"];

const oid = () => new mongoose.Types.ObjectId();
const insert = async (type, doc) => {
  const { accountModel } = ledgers[type];
  const _id = oid();
  await accountModel.collection.insertOne({ _id, ...doc, updatedAt: ACCOUNT_UPDATED_AT });
  return _id;
};
const entry = (o = {}) => ({
  _id: oid(),
  date: new Date("2026-03-05T10:00:00.000Z"),
  debit: 0,
  credit: 0,
  particular: "x",
  balance: 0,
  ...o,
});
const employeeEntry = (o = {}) => entry({ salaryTransaction: false, ...o });
const strip = (row) => Object.fromEntries(Object.entries(row).filter(([key]) => !ADDED_FIELDS.includes(key)));

//THE TASK 3 CLEAN FIXTURE, PLUS PAST-DATED, SAME-DAY, NON-STANDARD DATE AND OLD EMPLOYEE ROWS
const seedClean = async () => {
  const seeded = [];
  const add = async (type, fields, entries) => {
    const { legacyField } = ledgers[type];
    const id = await insert(type, { ...fields, [legacyField]: entries });
    seeded.push({ type, id, entries });
    return id;
  };
  await add("buyers", buyerFields(), [
    entry({ debit: 1000 }),
    entry({ credit: 400, date: new Date("2026-03-01T20:00:00.000Z") }), //PAST-DATED, ADDED AFTER A NEWER ROW
    entry({ credit: 100 }), //SAME DAY AS THE FIRST
  ]);
  await add("sellers", sellerFields(), [
    entry({ date: "2026-03-05", debit: null, credit: 50 }),
    entry({ date: "2026-03-04", debit: null, credit: 25 }),
  ]);
  await add("sellers", sellerFields(), []);
  await add("process", processAccountFields(), [
    entry({ date: "2026-03-05", orderId: "claim_entry", debit: 10 }),
    entry({ date: "2026-03-05T10:00:00.000Z", credit: 3, bill_id: oid() }),
  ]);
  await add("pictures", pictureAccountFields(), [entry({ date: "2026-03-06", credit: 7.25 })]);
  await add("employees", employeeFields(), [
    employeeEntry({ date: "2026-03-01", credit: 500, balance: 500 }),
    employeeEntry({ date: "2026-03-02", debit: 500, salaryTransaction: true, balance: 0 }),
    employeeEntry({ date: null, balance: 500 }),
  ]);
  const oldRow = entry({ date: "2026-02-01", credit: 5 });
  delete oldRow.balance; //NO balance KEY: CURRENT BALANCE IS null
  await add("employees", employeeFields(), [oldRow]);
  return seeded;
};

const isMigrated = async (type, id, count) => {
  const { accountModel, txnModel, legacyField } = ledgers[type];
  const account = await accountModel.collection.findOne({ _id: id });
  const rows = await txnModel.collection.countDocuments({ accountId: id });
  return !Object.hasOwn(account, legacyField) && account.txn_seq === count && rows === count;
};
const isUntouched = async (type, id, count) => {
  const { accountModel, txnModel, legacyField } = ledgers[type];
  const account = await accountModel.collection.findOne({ _id: id });
  const rows = await txnModel.collection.countDocuments({ accountId: id });
  return account[legacyField]?.length === count && account.txn_seq === undefined && rows === 0;
};
const rowCounts = async () =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(ledgers).map(async ([type, { txnModel }]) => [type, await txnModel.collection.countDocuments({})])
    )
  );

test("canonical tells an ObjectId, a Date and a number apart from their text", () => {
  const id = oid();
  const date = new Date("2026-03-05T10:00:00.000Z");
  assert.notEqual(canonical({ v: id }), canonical({ v: id.toHexString() }));
  assert.notEqual(canonical({ v: date }), canonical({ v: date.toISOString() }));
  assert.notEqual(canonical({ v: "500" }), canonical({ v: 500 }));
  assert.notEqual(canonical({ v: null }), canonical({}));
  assert.equal(canonical({ v: id, d: date, n: 500 }), canonical({ n: 500, d: new Date(date), v: new mongoose.Types.ObjectId(id.toHexString()) }));
});

test("apply moves every entry verbatim and removes legacy fields", async () => {
  const seeded = await seedClean();
  const { manifest } = await buildReport();

  assert.deepEqual(await applyMigration({ manifest }), { migrated: seeded.length });

  for (const { type, id, entries } of seeded) {
    const { accountModel, txnModel, legacyField } = ledgers[type];
    const account = await accountModel.collection.findOne({ _id: id });
    assert.equal(Object.hasOwn(account, legacyField), false, `${type} ${id} still has ${legacyField}`);
    assert.equal(account.txn_seq, entries.length);
    assert.deepEqual(account.updatedAt, ACCOUNT_UPDATED_AT);

    const rows = await txnModel.collection.find({ accountId: id }).sort({ seq: 1 }).toArray();
    assert.equal(rows.length, entries.length);
    rows.forEach((row, i) => {
      assert.equal(String(row.accountId), String(id));
      assert.equal(row.seq, i + 1);
      assert.equal(row.day, toBusinessDay(entries[i].date));
      assert.deepEqual(row.createdAt, entries[i]._id.getTimestamp());
      assert.deepEqual(row.updatedAt, entries[i]._id.getTimestamp());
      assert.equal(canonical(strip(row)), canonical(entries[i]));
    });
  }

  const [buyer] = seeded;
  const shown = await ledgers.buyers.txnModel.collection.find({ accountId: buyer.id }).sort({ day: -1, seq: -1 }).toArray();
  assert.deepEqual(shown.map((r) => r.day), ["2026-03-05", "2026-03-05", "2026-03-02"]);
  assert.deepEqual(shown.map((r) => String(r._id)), [2, 0, 1].map((i) => String(buyer.entries[i]._id)));
  const employee = seeded.find((s) => s.type === "employees");
  const nullDay = await ledgers.employees.txnModel.collection.findOne({ _id: employee.entries[2]._id });
  assert.equal(nullDay.day, null);

  assert.deepEqual(await findPendingLegacyAccounts(), []);
  assert.deepEqual(await verifyMigration(manifest), { ok: true, failures: [] });
  //THE CLI READS THE MANIFEST BACK FROM JSON (ACCOUNT IDS AS STRINGS)
  assert.deepEqual(await verifyMigration(JSON.parse(JSON.stringify(manifest))), { ok: true, failures: [] });
});

test("apply creates the transaction indexes", async () => {
  for (const { txnModel } of Object.values(ledgers)) {
    await txnModel.collection.drop().catch(() => {});
  }
  await insert("buyers", { ...buyerFields(), credit_debit_history: [entry()] });
  await applyMigration();
  for (const { txnModel } of Object.values(ledgers)) {
    const indexes = await txnModel.collection.indexes();
    assert.ok(
      indexes.some((index) => index.name === "accountId_1_seq_1" && index.unique),
      `${txnModel.collection.collectionName} has no unique accountId/seq index`
    );
  }
});

test("second apply does nothing", async () => {
  await seedClean();
  await applyMigration();
  const counts = await rowCounts();
  assert.deepEqual(await applyMigration(), { migrated: 0 });
  assert.deepEqual(await rowCounts(), counts);
});

test("partial run then resume verifies against the first manifest", async () => {
  const seeded = await seedClean();
  const { manifest } = await buildReport();
  assert.deepEqual(await applyMigration({ manifest, limit: 2 }), { migrated: 2 });
  const pending = await findPendingLegacyAccounts();
  assert.equal(pending.reduce((total, p) => total + p.count, 0), seeded.length - 2);
  assert.deepEqual(await applyMigration(), { migrated: seeded.length - 2 });
  assert.deepEqual(await verifyMigration(manifest), { ok: true, failures: [] });
});

test("a failure inside one account rolls that account back", async () => {
  await seedClean();
  const { manifest } = await buildReport();
  const [first, second, third] = manifest.accounts;
  let calls = 0;
  const afterInsert = async () => {
    calls += 1;
    if (calls === 2) throw new Error("simulated crash");
  };

  await assert.rejects(applyMigration({ manifest, afterInsert }), (error) => {
    assert.match(error.message, /simulated crash/);
    assert.ok(error.message.includes(String(second.accountId)));
    return true;
  });
  assert.ok(await isMigrated(first.type, first.accountId, first.count));
  assert.ok(await isUntouched(second.type, second.accountId, second.count));
  assert.ok(await isUntouched(third.type, third.accountId, third.count));

  await applyMigration();
  assert.deepEqual(await verifyMigration(manifest), { ok: true, failures: [] });
});

test("an account changed since the report is not migrated", async () => {
  const seeded = await seedClean();
  const { manifest } = await buildReport();
  const [buyer, seller] = seeded;
  await ledgers.sellers.accountModel.collection.updateOne(
    { _id: seller.id },
    { $push: { credit_debit_history: entry({ date: "2026-03-06", credit: 1 }) } }
  );
  await assert.rejects(applyMigration({ manifest }), /changed since report/);
  assert.ok(await isMigrated("buyers", buyer.id, buyer.entries.length));
  assert.ok(await isUntouched("sellers", seller.id, seller.entries.length + 1));
});

test("problems block apply with no writes", async () => {
  const seeded = await seedClean();
  const bad = await insert("process", { ...processAccountFields(), credit_debit_history: [entry({ debit: "500" })] });
  seeded.push({ type: "process", id: bad, entries: [{}] });

  await assert.rejects(applyMigration(), /Migration blocked: 1 problems/);
  for (const { type, id, entries } of seeded) {
    assert.ok(await isUntouched(type, id, entries.length), `${type} ${id} was changed`);
  }
  assert.deepEqual(await rowCounts(), { buyers: 0, sellers: 0, process: 0, pictures: 0, employees: 0 });
});

test("verify catches a missing row", async () => {
  const [buyer] = await seedClean();
  const { manifest } = await buildReport();
  await applyMigration({ manifest });
  await ledgers.buyers.txnModel.collection.deleteOne({ _id: buyer.entries[1]._id });
  const { ok, failures } = await verifyMigration(manifest);
  assert.equal(ok, false);
  assert.ok(failures.some((f) => f.includes("count")), JSON.stringify(failures));
});

//R13: VERIFY ADDS THE ROWS IN seq ORDER WITH THE MANIFEST'S OWN sum(), SO PLAIN DOUBLE DRIFT CAN NOT FAIL A CORRECT MIGRATION
test("verify passes on totals that plain addition rounds (large amount plus many 0.1)", async () => {
  const entries = [entry({ debit: 3e9 }), ...Array.from({ length: 20 }, () => entry({ debit: 0.1, credit: 0.1 }))];
  await insert("buyers", { ...buyerFields(), credit_debit_history: entries });
  await insert("buyers", { ...buyerFields(), credit_debit_history: [entry({ debit: 0.1 }), entry({ debit: 0.2 })] });
  const { manifest } = await buildReport();
  await applyMigration({ manifest });
  assert.deepEqual(await verifyMigration(manifest), { ok: true, failures: [] });
  assert.deepEqual(await verifyMigration(JSON.parse(JSON.stringify(manifest))), { ok: true, failures: [] });
});

test("verify catches a changed amount", async () => {
  const [buyer] = await seedClean();
  const { manifest } = await buildReport();
  await applyMigration({ manifest });
  await ledgers.buyers.txnModel.collection.updateOne({ _id: buyer.entries[0]._id }, { $inc: { debit: 0.01 } });
  const { ok, failures } = await verifyMigration(manifest);
  assert.equal(ok, false);
  assert.ok(failures.some((f) => f.includes(`buyers ${buyer.id}: debit sum`)), JSON.stringify(failures));
  assert.ok(failures.some((f) => f.includes("buyers: debit sum")), JSON.stringify(failures));
});
