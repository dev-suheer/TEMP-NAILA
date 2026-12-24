import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import { callHandler } from "./helpers/http.js";
import { buyerFields, employeeFields } from "./helpers/fixtures.js";
import { BuyersModel } from "../models/BuyersModel.js";
import { EmployeModel } from "../models/EmployModel.js";
import { EmployeeTransactionsModel } from "../models/AccountTransactions/AccountTransactionModels.js";
import {
  addEntries,
  listEntries,
  listEntriesHandler,
  getEmployeeBalances,
  findPendingLegacyAccounts,
} from "../services/AccountLedgerService.js";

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

const seedBuyer = async (entries) => {
  const [buyer] = await BuyersModel.create([buyerFields()]);
  for (const e of entries) {
    await inTxn((session) => addEntries("buyers", buyer._id, [e], { session }));
  }
  return buyer;
};

test("past-dated rows sort by day, then seq", async () => {
  const buyer = await seedBuyer([
    { date: "2026-03-05", particular: "a", balance: 0 },
    { date: "2026-03-03", particular: "b", balance: 0 },
    { date: "2026-03-05", particular: "c", balance: 0 },
  ]);
  const res = await listEntries("buyers", buyer._id, {});
  assert.deepEqual(res.transactions.map((t) => t.seq), [3, 1, 2]);
});

test("range filter, reversed range, one-sided filter", async () => {
  const buyer = await seedBuyer([
    { date: "2026-03-03", particular: "a", balance: 0 },
    { date: "2026-03-04", particular: "b", balance: 0 },
    { date: "2026-03-05", particular: "c", balance: 0 },
  ]);
  const days = async (q) => (await listEntries("buyers", buyer._id, q)).transactions.map((t) => t.day);
  assert.deepEqual(await days({ dateFrom: "2026-03-04", dateTo: "2026-03-05" }), ["2026-03-05", "2026-03-04"]);
  assert.deepEqual(await days({ dateFrom: "2026-03-05", dateTo: "2026-03-04" }), ["2026-03-05", "2026-03-04"]);
  assert.deepEqual(await days({ dateFrom: "2026-03-04" }), ["2026-03-04"]);
  assert.deepEqual(await days({ dateTo: "2026-03-04" }), ["2026-03-04"]);
});

const seed35 = async () => {
  const buyer = await seedBuyer([]);
  const entries = Array.from({ length: 35 }, (_, i) => ({
    date: "2026-03-05",
    particular: `r${i}`,
    debit: i === 0 ? null : 10,
    balance: 0,
  }));
  await inTxn((session) => addEntries("buyers", buyer._id, entries, { session }));
  return buyer;
};

test("totals cover every filtered row across pages", async () => {
  const buyer = await seed35();
  const res = await listEntries("buyers", buyer._id, { limit: 30 });
  assert.equal(res.transactions.length, 30);
  assert.equal(res.totalRecords, 35);
  assert.equal(res.totalPages, 2);
  assert.equal(res.totals.count, 35);
  assert.equal(res.totals.debit, 340);
});

test("a page past the end is empty but keeps totals", async () => {
  const buyer = await seed35();
  const res = await listEntries("buyers", buyer._id, { page: 5, limit: 30 });
  assert.deepEqual(res.transactions, []);
  assert.equal(res.totalRecords, 35);
  assert.equal(res.totalPages, 2);
  assert.equal(res.totals.count, 35);
});

test("rows carry id equal to _id", async () => {
  const buyer = await seedBuyer([{ date: "2026-03-05", particular: "a", balance: 0 }]);
  const { transactions } = await listEntries("buyers", buyer._id, {});
  assert.equal(transactions[0].id, String(transactions[0]._id));
});

test("listEntriesHandler validates id and returns the page", async () => {
  const buyer = await seedBuyer([{ date: "2026-03-05", particular: "a", balance: 0 }]);
  const bad = await callHandler(listEntriesHandler("buyers"), { params: { id: "nope" }, query: {} });
  assert.equal(bad.status, 400);
  const ok = await callHandler(listEntriesHandler("buyers"), { params: { id: String(buyer._id) }, query: {} });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.totalRecords, 1);
});

test("listEntriesHandler ignores query values that are not strings", async () => {
  const buyer = await seedBuyer([{ date: "2026-03-05", particular: "a", balance: 0 }]);
  //?dateFrom[$gt]=x ARRIVES AS AN OBJECT
  const res = await callHandler(listEntriesHandler("buyers"), {
    params: { id: String(buyer._id) },
    query: { dateFrom: { $gt: "x" } },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.totalRecords, 1);
});

test("employee balance is the last non-salary row", async () => {
  const [emp, salaryOnly, empty, nullBal] = await EmployeModel.create([
    employeeFields(),
    employeeFields(),
    employeeFields(),
    employeeFields(),
  ]);
  await inTxn((session) =>
    addEntries(
      "employees",
      emp._id,
      [
        { date: "2026-03-01", particular: "in", credit: 500, balance: 500 },
        { date: "2026-03-02", particular: "salary", debit: 900, balance: 0, salaryTransaction: true },
      ],
      { session }
    )
  );
  await EmployeeTransactionsModel.collection.insertOne({
    _id: new mongoose.Types.ObjectId(),
    accountId: emp._id,
    seq: 3,
    day: "2026-03-03",
    date: "2026-03-03",
    particular: "old row",
    debit: 200,
    balance: 300,
  });
  await inTxn((session) =>
    addEntries(
      "employees",
      salaryOnly._id,
      [{ date: "2026-03-02", particular: "salary", debit: 900, balance: 0, salaryTransaction: true }],
      { session }
    )
  );
  await inTxn((session) =>
    addEntries("employees", nullBal._id, [{ date: "2026-03-02", particular: "x", balance: null }], { session })
  );
  const map = await getEmployeeBalances([emp._id, salaryOnly._id, empty._id, nullBal._id]);
  assert.equal(map.get(String(emp._id)), 300);
  assert.equal(map.get(String(salaryOnly._id)), 0);
  assert.equal(map.get(String(empty._id)), 0);
  assert.equal(map.get(String(nullBal._id)), null);
});

test("pending check finds raw legacy arrays", async () => {
  const buyerId = new mongoose.Types.ObjectId();
  const empId = new mongoose.Types.ObjectId();
  await BuyersModel.collection.insertOne({ _id: buyerId, credit_debit_history: [] });
  await EmployeModel.collection.insertOne({ _id: empId, financeData: [] });
  assert.deepEqual(await findPendingLegacyAccounts(), [
    { type: "buyers", count: 1 },
    { type: "employees", count: 1 },
  ]);
  await BuyersModel.collection.updateOne({ _id: buyerId }, { $unset: { credit_debit_history: "" } });
  await EmployeModel.collection.updateOne({ _id: empId }, { $unset: { financeData: "" } });
  assert.deepEqual(await findPendingLegacyAccounts(), []);
});

test("findEntry, removeEntries and listEntries apply schema defaults to old rows", async () => {
  const { ProcessAccountTransactionsModel } = await import("../models/AccountTransactions/AccountTransactionModels.js");
  const { findEntry, removeEntries } = await import("../services/AccountLedgerService.js");
  const { processBillsModel } = await import("../models/Process/ProcessBillsModel.js");
  const { processAccountFields } = await import("./helpers/fixtures.js");
  const [account] = await processBillsModel.create([processAccountFields()]);
  const rawRow = (i) => ({
    _id: new mongoose.Types.ObjectId(),
    accountId: account._id,
    seq: i,
    day: "2026-03-05",
    date: "2026-03-05",
    particular: `old ${i}`,
    balance: 10,
    orderId: `o${i}`,
  });
  const [a, b] = [rawRow(1), rawRow(2)];
  await ProcessAccountTransactionsModel.collection.insertMany([a, b]);

  const found = await findEntry("process", account._id, { _id: String(a._id) });
  assert.equal(found.debit, 0);
  assert.equal(found.credit, 0);

  const listed = await listEntries("process", account._id, {});
  assert.equal(listed.transactions.length, 2);
  for (const row of listed.transactions) {
    assert.equal(row.debit, 0);
    assert.equal(row.credit, 0);
    assert.equal(row.id, String(row._id));
  }

  const session = await mongoose.startSession();
  let removed;
  try {
    await session.withTransaction(async () => {
      removed = await removeEntries("process", account._id, { orderId: "o1" }, { session });
    });
  } finally {
    await session.endSession();
  }
  assert.equal(removed.length, 1);
  assert.equal(removed[0].debit, 0);
  assert.equal(removed[0].credit, 0);
});
