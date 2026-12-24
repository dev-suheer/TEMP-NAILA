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
import { ledgers } from "../services/AccountLedgerService.js";
import {
  buildReport,
  entryIdsHash,
  legacyEmployeeBalance,
  canonical,
} from "../scripts/lib/accountLedgerMigration.js";

before(startTestDb);
afterEach(clearTestDb);
after(stopTestDb);

const oid = () => new mongoose.Types.ObjectId();
const insert = async (type, doc) => {
  const { accountModel } = ledgers[type];
  const _id = oid();
  await accountModel.collection.insertOne({ _id, ...doc });
  return _id;
};
const entry = (o = {}) => ({
  _id: oid(),
  date: new Date("2026-03-05T10:00:00.000Z"),
  debit: 0,
  credit: 0,
  particular: "x",
  ...o,
});
const processDoc = (entries) => ({ ...processAccountFields(), credit_debit_history: entries });
const employeeEntry = (o = {}) => entry({ salaryTransaction: false, balance: 0, ...o });
const employeeDoc = (entries) => ({ ...employeeFields(), financeData: entries });

test("clean data: no problems, exact summary and manifest", async () => {
  const b = [entry({ debit: 1000 }), entry({ credit: 400 })];
  const s = [entry({ debit: null, credit: 50 }), entry({ debit: null, credit: 25 })];
  const p = [entry({ orderId: "claim_entry", debit: 10 })];
  const pic = [entry({ credit: 7 })];
  const e = [
    employeeEntry({ credit: 500, balance: 500 }),
    employeeEntry({ debit: 500, salaryTransaction: true, balance: 0 }),
    employeeEntry({ date: null, balance: 500 }),
  ];
  const buyerId = await insert("buyers", { ...buyerFields(), credit_debit_history: b });
  await insert("sellers", { ...sellerFields(), credit_debit_history: s });
  const emptySeller = await insert("sellers", { ...sellerFields(), credit_debit_history: [] });
  await insert("process", processDoc(p));
  await insert("pictures", { ...pictureAccountFields(), credit_debit_history: pic });
  const employeeId = await insert("employees", employeeDoc(e));

  const report = await buildReport();
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.summary.buyers, { accounts: 1, entries: 2, sumDebit: 1000, sumCredit: 400 });
  assert.deepEqual(report.summary.sellers, { accounts: 2, entries: 2, sumDebit: 0, sumCredit: 75 });
  assert.equal(report.manifest.accounts.length, 6);
  const empty = report.manifest.accounts.find((a) => String(a.accountId) === String(emptySeller));
  assert.equal(empty.count, 0);
  const buyerRow = report.manifest.accounts.find((a) => String(a.accountId) === String(buyerId));
  assert.equal(buyerRow.idsHash, entryIdsHash(b));
  assert.equal(buyerRow.currentBalance, undefined);
  const empRow = report.manifest.accounts.find((a) => String(a.accountId) === String(employeeId));
  assert.equal(empRow.currentBalance, 500);
  assert.equal(empRow.idsHash, entryIdsHash(e));
  assert.deepEqual(report.manifest.summary, report.summary);
  assert.ok(report.notices.some((n) => n.includes("empty date on entry #2")));
});

for (const [name, mutate, phrase] of [
  ["array", (doc) => { doc.credit_debit_history = { a: 1 }; }, "legacy field is not an array"],
  ["no _id", (doc) => { delete doc.credit_debit_history[0]._id; }, "entry #0 has no _id"],
  ["debit text", (doc) => { doc.credit_debit_history[0].debit = "500"; }, "non-numeric debit"],
  ["debit missing", (doc) => { delete doc.credit_debit_history[0].debit; }, "non-numeric debit"],
  ["credit missing", (doc) => { delete doc.credit_debit_history[0].credit; }, "non-numeric credit"],
  ["credit text", (doc) => { doc.credit_debit_history[0].credit = "5"; }, "non-numeric credit"],
  ["debit NaN", (doc) => { doc.credit_debit_history[0].debit = NaN; }, "non-numeric debit"],
  ["debit -Infinity", (doc) => { doc.credit_debit_history[0].debit = -Infinity; }, "non-numeric debit"],
  ["credit Infinity", (doc) => { doc.credit_debit_history[0].credit = Infinity; }, "non-numeric credit"],
  ["_id text", (doc) => { doc.credit_debit_history[0]._id = "abc"; }, "entry #0 _id is not an ObjectId"],
  ["_id number", (doc) => { doc.credit_debit_history[0]._id = 7; }, "entry #0 _id is not an ObjectId"],
  ["bill_id", (doc) => { doc.credit_debit_history[0].bill_id = "abc"; }, "bill_id is not an ObjectId"],
  ["orderId", (doc) => { doc.credit_debit_history[0].orderId = 5; }, "orderId is not a string"],
  ["date", (doc) => { doc.credit_debit_history[0].date = "31/31/2026"; }, "unreadable date"],
  ["date Feb 30", (doc) => { doc.credit_debit_history[0].date = "2026-02-30"; }, 'entry #0 date "2026-02-30" is not a calendar date'],
  ["date month 13", (doc) => { doc.credit_debit_history[0].date = "2026-13-01"; }, 'entry #0 date "2026-13-01" is not a calendar date'],
  ["reserved seq", (doc) => { doc.credit_debit_history[0].seq = 3; }, "entry #0 has reserved field seq"],
  ["reserved createdAt", (doc) => { doc.credit_debit_history[0].createdAt = new Date(); }, "entry #0 has reserved field createdAt"],
]) {
  test(`problem: ${name}`, async () => {
    const doc = processDoc([entry()]);
    mutate(doc);
    const id = await insert("process", doc);
    const { problems } = await buildReport();
    const hit = problems.find((p) => p.includes(phrase));
    assert.ok(hit, `expected "${phrase}" in ${JSON.stringify(problems)}`);
    assert.ok(hit.startsWith(`process ${id}:`));
  });
}

test("problem: salaryTransaction is not a boolean", async () => {
  await insert("employees", employeeDoc([employeeEntry({ salaryTransaction: "yes" })]));
  const { problems } = await buildReport();
  assert.ok(problems.some((p) => p.includes("salaryTransaction is not a boolean")));
});

test("employee entry without salaryTransaction is fine", async () => {
  const e = employeeEntry({ credit: 5, balance: 5 });
  delete e.salaryTransaction;
  await insert("employees", employeeDoc([e]));
  const { problems } = await buildReport();
  assert.deepEqual(problems, []);
});

test("problem: duplicate entry ids across two sellers", async () => {
  const shared = entry();
  await insert("sellers", { ...sellerFields(), credit_debit_history: [shared] });
  await insert("sellers", { ...sellerFields(), credit_debit_history: [shared] });
  const { problems } = await buildReport();
  assert.ok(problems.some((p) => p.includes(`duplicate entry _id ${shared._id}`)));
});

test("problem: target already has rows for the account", async () => {
  const id = await insert("process", processDoc([entry()]));
  await ledgers.process.txnModel.collection.insertOne({ _id: oid(), accountId: id, seq: 1 });
  const { problems } = await buildReport();
  assert.ok(problems.some((p) => p.includes("already has rows in")));
});

test("notice: non-standard date string", async () => {
  await insert("process", processDoc([entry({ date: "2026-03-05T10:00:00.000Z" })]));
  const { notices, problems } = await buildReport();
  assert.deepEqual(problems, []);
  assert.ok(notices.some((n) => n.includes('non-standard date "2026-03-05T10:00:00.000Z" -> 2026-03-05')));
});

test("legacyEmployeeBalance follows the last non-salary entry, null stays null", () => {
  assert.equal(legacyEmployeeBalance([]), 0);
  assert.equal(legacyEmployeeBalance([{ balance: 5 }, { balance: 0, salaryTransaction: true }]), 5);
  assert.equal(legacyEmployeeBalance([{ balance: 5 }, { balance: null }]), null);
  assert.equal(legacyEmployeeBalance([{ balance: 1, salaryTransaction: true }]), 0);
});

test("employee whose last non-salary entry has no balance key gives null", async () => {
  const e = employeeEntry({ credit: 5 });
  delete e.balance;
  assert.equal(legacyEmployeeBalance([e]), null);
  const id = await insert("employees", employeeDoc([e]));
  const { manifest } = await buildReport();
  const row = manifest.accounts.find((a) => String(a.accountId) === String(id));
  assert.equal(row.currentBalance, null);
});

test("entryIdsHash ignores order; canonical sorts keys", () => {
  const a = oid();
  const b = oid();
  assert.equal(entryIdsHash([{ _id: a }, { _id: b }]), entryIdsHash([{ _id: b }, { _id: a }]));
  const d = new Date("2026-03-05T00:00:00.000Z");
  assert.equal(canonical({ b: 1, a: { d, c: [{ z: 1, y: 2 }] } }), canonical({ a: { c: [{ y: 2, z: 1 }], d }, b: 1 }));
});

test("report writes nothing", async () => {
  await insert("process", processDoc([entry()]));
  await insert("employees", employeeDoc([employeeEntry()]));
  const snapshot = async () => {
    const out = {};
    for (const [type, { accountModel, txnModel }] of Object.entries(ledgers)) {
      out[type] = {
        accounts: await accountModel.collection.find({}).toArray(),
        rows: await txnModel.collection.countDocuments({}),
      };
    }
    out.collections = (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name).sort();
    return out;
  };
  const before = await snapshot();
  await buildReport();
  assert.deepEqual(await snapshot(), before);
});
