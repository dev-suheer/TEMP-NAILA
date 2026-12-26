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
import { BuyersModel } from "../models/BuyersModel.js";
import { SellersModel } from "../models/sellers/SellersModel.js";
import { processBillsModel } from "../models/Process/ProcessBillsModel.js";
import { PicruresAccountModel } from "../models/Process/PicturesModel.js";
import { EmployeModel } from "../models/EmployModel.js";
import { addEntries, removeEntries, listEntries } from "../services/AccountLedgerService.js";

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

//ONE TRANSACTION PER ENTRY, AS THE APP SAVES THEM: EACH ONE GETS THE NEXT seq
const seed = async (type, model, fields, entries) => {
  const [account] = await model.create([fields]);
  for (const entry of entries) {
    await inTxn((session) => addEntries(type, account._id, [entry], { session }));
  }
  return account;
};

const view = (res) => res.transactions.map((t) => [t.particular, t.runningBalance]);

test("a back-dated entry gets the balance of its place in the list, the stored snapshot is kept", async () => {
  const buyer = await seed("buyers", BuyersModel, buyerFields(), [
    { date: "2025-12-01", particular: "Bill 101", debit: 1000, credit: 0, balance: 1000 },
    { date: "2025-12-05", particular: "Payment", debit: 0, credit: 300, balance: 700 },
    //ENTERED LAST, DATED 3 DEC: ITS SNAPSHOT IS THE TOTAL AT SAVE TIME
    { date: "2025-12-03", particular: "Bill 103", debit: 200, credit: 0, balance: 900 },
  ]);
  const res = await listEntries("buyers", buyer._id, {});
  assert.deepEqual(view(res), [
    ["Payment", 900],
    ["Bill 103", 1200],
    ["Bill 101", 1000],
  ]);
  assert.deepEqual(res.transactions.map((t) => t.balance), [700, 900, 1000]);
});

test("a deleted entry no longer counts in the balances after it", async () => {
  const buyer = await seed("buyers", BuyersModel, buyerFields(), [
    { date: "2025-12-01", particular: "Bill 101", debit: 1000, credit: 0, balance: 1000 },
    { date: "2025-12-02", particular: "Bill 102", debit: 500, credit: 0, balance: 1500 },
    { date: "2025-12-04", particular: "Payment", debit: 0, credit: 300, balance: 1200 },
  ]);
  await inTxn((session) => removeEntries("buyers", buyer._id, { particular: "Bill 102" }, { session }));
  const res = await listEntries("buyers", buyer._id, {});
  assert.deepEqual(view(res), [
    ["Payment", 700],
    ["Bill 101", 1000],
  ]);
  assert.equal(res.transactions[0].balance, 1200);
});

test("page 2 continues the balance where page 1 stops", async () => {
  const [buyer] = await BuyersModel.create([buyerFields()]);
  //seq k HAS debit k, SO ITS BALANCE IS 1 + 2 + ... + k
  const entries = Array.from({ length: 35 }, (_, i) => ({
    date: "2026-03-05",
    particular: `r${i + 1}`,
    debit: i + 1,
    credit: 0,
    balance: 0,
  }));
  await inTxn((session) => addEntries("buyers", buyer._id, entries, { session }));
  const triangle = (k) => (k * (k + 1)) / 2;

  const first = await listEntries("buyers", buyer._id, { page: 1, limit: 30 });
  const second = await listEntries("buyers", buyer._id, { page: 2, limit: 30 });
  assert.deepEqual(
    first.transactions.map((t) => t.runningBalance),
    Array.from({ length: 30 }, (_, i) => triangle(35 - i))
  );
  assert.deepEqual(
    second.transactions.map((t) => t.runningBalance),
    [5, 4, 3, 2, 1].map(triangle)
  );
  const bottom = first.transactions.at(-1);
  assert.equal(second.transactions[0].runningBalance, bottom.runningBalance - bottom.debit);
});

test("a date filter keeps each row's full-history balance", async () => {
  const buyer = await seed("buyers", BuyersModel, buyerFields(), [
    { date: "2026-03-01", particular: "d1", debit: 100, credit: 0, balance: 0 },
    { date: "2026-03-02", particular: "d2", debit: 20, credit: 0, balance: 0 },
    { date: "2026-03-03", particular: "d3", debit: 0, credit: 5, balance: 0 },
    { date: "2026-03-04", particular: "d4", debit: 3, credit: 0, balance: 0 },
    { date: "2026-03-05", particular: "d5", debit: 1000, credit: 0, balance: 0 },
  ]);
  const all = await listEntries("buyers", buyer._id, {});
  const balanceOf = Object.fromEntries(all.transactions.map((t) => [t.particular, t.runningBalance]));

  for (const filter of [
    { dateFrom: "2026-03-02", dateTo: "2026-03-04" },
    { dateFrom: "2026-03-04", dateTo: "2026-03-02" },
  ]) {
    const res = await listEntries("buyers", buyer._id, filter);
    assert.deepEqual(
      res.transactions.map((t) => t.particular),
      ["d4", "d3", "d2"]
    );
    for (const t of res.transactions) assert.equal(t.runningBalance, balanceOf[t.particular]);
  }
  assert.deepEqual(all.transactions.map((t) => t.runningBalance), [1118, 118, 115, 120, 100]);
});

test("sellers, process and pictures balances are credit minus debit, a null amount counts as 0", async () => {
  const accounts = [
    ["sellers", SellersModel, sellerFields()],
    ["process", processBillsModel, processAccountFields()],
    ["pictures", PicruresAccountModel, pictureAccountFields()],
  ];
  for (const [type, model, fields] of accounts) {
    const account = await seed(type, model, fields, [
      { date: "2026-03-01", particular: "bill", credit: 1000, debit: null, balance: 1000 },
      { date: "2026-03-02", particular: "paid", credit: null, debit: 300, balance: 700 },
    ]);
    const res = await listEntries(type, account._id, {});
    assert.deepEqual(view(res), [
      ["paid", 700],
      ["bill", 1000],
    ], type);
  }
});

test("employee salary rows have no balance and do not move it, dateless rows are the oldest", async () => {
  const emp = await seed("employees", EmployeModel, employeeFields(), [
    { date: "2026-03-01", particular: "advance back", credit: 100, debit: 0, balance: 100 },
    //NO DATE: THE LIST SHOWS IT LAST, SO IT IS THE OLDEST ROW
    { date: null, particular: "opening", credit: 50, debit: 0, balance: 150 },
    { date: "2026-03-02", particular: "salary", credit: 0, debit: 5000, balance: 0, salaryTransaction: true },
    { date: "2026-03-03", particular: "advance", credit: 0, debit: 200, balance: -50 },
  ]);
  const res = await listEntries("employees", emp._id, {});
  assert.deepEqual(view(res), [
    ["advance", -50],
    ["salary", null],
    ["advance back", 150],
    ["opening", 50],
  ]);

  //A FILTER LEAVES THE DATELESS ROW OUT BUT ITS AMOUNT STILL COUNTS IN THE BALANCES ABOVE IT
  const filtered = await listEntries("employees", emp._id, { dateFrom: "2026-03-01", dateTo: "2026-03-02" });
  assert.deepEqual(view(filtered), [
    ["salary", null],
    ["advance back", 150],
  ]);
});
