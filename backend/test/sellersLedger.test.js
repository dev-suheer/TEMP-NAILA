import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import { callHandler } from "./helpers/http.js";
import { sellerFields } from "./helpers/fixtures.js";
import { SellersModel } from "../models/sellers/SellersModel.js";
import { purchasing_History_model } from "../models/sellers/PurchasingHistoryModel.js";
import { SuitsModel } from "../models/Stock/Suits.Model.js";
import { getTodayDate } from "../utils/Common.js";
import { addEntries, listEntries, LedgerType } from "../services/AccountLedgerService.js";
import {
  addInStockAndGeneraeSellerData_NEW,
  addInStockAndGeneraeSellerData_OLD,
  applyDiscountOnSellerAccount,
  deleteSellerBillAndReverseStock,
} from "../controllers/sellers/SellersController.js";
import * as sellersController from "../controllers/sellers/SellersController.js";
import {
  deleteSuitBillPartAndReverseStock,
  partialDeleteSuitBillColorAndReverseStock,
} from "../controllers/Stock/SuitsController.js";
import { deleteBaseBillColorAndReverseStock } from "../controllers/Stock/BaseController.js";

before(startTestDb);
afterEach(clearTestDb);
after(stopTestDb);

const owing = (credit = 1000) => ({ total_debit: 0, total_credit: credit, total_balance: credit, status: "Unpaid" });
const rows = async (account) => (await listEntries(LedgerType.SELLERS, account._id, {})).transactions;
const seed = async (accountId, entries) => {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(() => addEntries(LedgerType.SELLERS, accountId, entries, { session }));
  } finally {
    await session.endSession();
  }
};

test("seller discount adds a ledger row", async () => {
  const [account] = await SellersModel.create([sellerFields({ virtual_account: owing(1000) })]);
  const res = await callHandler(applyDiscountOnSellerAccount, {
    body: { id: String(account._id), amount: 300, reason: "loyal" },
  });
  assert.equal(res.status, 200);
  const list = await rows(account);
  const fresh = await SellersModel.findById(account._id);
  assert.equal(list.length, 1);
  assert.equal(list[0].particular, "Discount Entry/loyal");
  assert.equal(list[0].debit, 300);
  assert.equal(list[0].credit, 0);
  assert.equal(list[0].date, getTodayDate());
  assert.equal(list[0].balance, fresh.virtual_account.total_balance);
  assert.equal(list[0].balance, 700);
});

test("seller discount rejected when balance <= 0 writes nothing", async () => {
  const paid = { total_debit: 1000, total_credit: 1000, total_balance: 0, status: "Paid" };
  const [account] = await SellersModel.create([sellerFields({ virtual_account: paid })]);
  const res = await callHandler(applyDiscountOnSellerAccount, {
    body: { id: String(account._id), amount: 5, reason: "x" },
  }).catch((e) => ({ status: 500, body: { error: e.message } }));
  assert.equal(res.status, 400);
  assert.equal((await rows(account)).length, 0);
});

test("seller transactions endpoint keeps null debit as null", async () => {
  const [account] = await SellersModel.create([sellerFields({ virtual_account: owing(100) })]);
  await seed(account._id, [{ date: "2026-03-05", particular: "p", credit: 100, balance: 100 }]);
  const res = await callHandler(sellersController.getSellerTransactions, { params: { id: String(account._id) }, query: {} });
  assert.equal(res.status, 200);
  assert.equal(res.body.transactions[0].debit, null);
  assert.equal(res.body.totals.debit, 0);
});

const billBody = (o = {}) => ({
  bill_no: "BN-1",
  date: "2026-03-05",
  name: "Fresh Seller",
  phone: "0300",
  category: "Cotton",
  quantity: 2,
  rate: 50,
  total: 100,
  seller_stock_category: "Base",
  measurementData: [{ colour: "Red", roleQuantity: 1, measurement: 2, rate: 50 }],
  toAddinStock: false,
  ...o,
});

test("new base seller bill creates account and one ledger row", async () => {
  const res = await callHandler(addInStockAndGeneraeSellerData_NEW, { body: billBody() });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const account = await SellersModel.findOne({ name: "Fresh Seller" });
  const list = await rows(account);
  const purchase = await purchasing_History_model.findOne({ bill_no: "BN-1" });
  assert.equal(list.length, 1);
  assert.equal(list[0].particular, "Bill No BN-1");
  assert.equal(list[0].credit, 100);
  assert.equal(list[0].balance, 100);
  assert.equal(list[0].date, "2026-03-05");
  assert.equal(String(list[0].bill_id), String(purchase._id));
  assert.equal(account.virtual_account.total_balance, 100);
});

test("new non-base seller bill (Lace) creates one ledger row", async () => {
  const res = await callHandler(addInStockAndGeneraeSellerData_NEW, {
    body: billBody({ seller_stock_category: "Lace", bill_no: "22", name: "Lace Seller" }),
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const account = await SellersModel.findOne({ name: "Lace Seller" });
  const list = await rows(account);
  assert.equal(list.length, 1);
  assert.equal(list[0].particular, "Bill No 22");
});

test("old seller bill appends a ledger row with the new balance (Base and Lace)", async () => {
  for (const [cat, billNo] of [["Base", "OB-1"], ["Lace", "33"]]) {
    const [account] = await SellersModel.create([
      sellerFields({ name: `Old ${cat}`, seller_stock_category: cat, virtual_account: owing(1000) }),
    ]);
    const res = await callHandler(addInStockAndGeneraeSellerData_OLD, {
      body: billBody({ sellerId: String(account._id), bill_no: billNo, name: account.name, seller_stock_category: cat }),
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const list = await rows(account);
    const fresh = await SellersModel.findById(account._id);
    assert.equal(list.length, 1);
    assert.equal(list[0].particular, `Bill No ${billNo}`);
    assert.equal(list[0].credit, 100);
    assert.equal(list[0].balance, 1100);
    assert.equal(fresh.virtual_account.total_balance, 1100);
  }
});

test("new seller bill that fails leaves no account and no ledger rows", async () => {
  const res = await callHandler(addInStockAndGeneraeSellerData_NEW, {
    body: billBody({ seller_stock_category: "Suits", measurementData: [] }),
  });
  assert.equal(res.status, 500);
  assert.equal(await SellersModel.countDocuments({}), 0);
  assert.equal((await mongoose.connection.collection("sellertransactions").countDocuments({})), 0);
});

test("deleteSellerBillAndReverseStock removes only that bill's rows and reverses totals", async () => {
  const billId = new mongoose.Types.ObjectId();
  const otherBill = new mongoose.Types.ObjectId();
  const [account] = await SellersModel.create([
    sellerFields({ name: "Del Seller", virtual_account: owing(1500) }),
  ]);
  await purchasing_History_model.create({
    _id: billId, bill_no: "D-1", name: "Del Seller", category: "Cotton", date: "2026-03-05",
    seller_stock_category: "Base", quantity: 1, rate: 500, total: 500, measurementData: [], toAddinStock: false,
  });
  await seed(account._id, [
    { date: "2026-03-01", particular: "other bill", credit: 1000, balance: 1000, bill_id: otherBill },
    { date: "2026-03-05", particular: "Bill No D-1", credit: 500, balance: 1500, bill_id: billId },
    { date: "2026-03-06", particular: "Discount Entry/x", debit: 0, credit: 0, balance: 1500, bill_id: null },
  ]);
  const res = await callHandler(deleteSellerBillAndReverseStock, { body: { billId: String(billId) } });
  assert.equal(res.status, 200);
  const list = await rows(account);
  assert.deepEqual(list.map((r) => r.particular).sort(), ["Discount Entry/x", "other bill"]);
  const fresh = await SellersModel.findById(account._id);
  assert.equal(fresh.virtual_account.total_credit, 1000);
  assert.equal(fresh.virtual_account.total_balance, 1000);
  assert.equal(await purchasing_History_model.countDocuments({}), 0);
});

const suitSetup = async ({ categories }) => {
  const billId = new mongoose.Types.ObjectId();
  const [account] = await SellersModel.create([
    sellerFields({ name: "Suit Seller", seller_stock_category: "Suits", virtual_account: owing(1000) }),
  ]);
  const measurementData = [];
  for (const [i, category] of categories.entries()) {
    const rowId = new mongoose.Types.ObjectId();
    measurementData.push({ _id: rowId, design_no: 7, category, colour: `c${i}`, stitch_type: "Unstitched", cost_price: 100, quantity: 2, rowTotal: 200 });
    await SuitsModel.create({
      category, color: `c${i}`, stitch_type: "Unstitched", quantity: 2, cost_price: 100, sale_price: 150, d_no: 7,
      all_records: [{ _id: rowId, quantity: 2, cost_price: 100, sale_price: 150, bill_id: billId }],
    });
  }
  await purchasing_History_model.create({
    _id: billId, bill_no: "SU-1", name: "Suit Seller", category: "Suit", date: "2026-03-05",
    seller_stock_category: "Suits", quantity: 4, rate: 100, total: 400, measurementData, toAddinStock: true,
  });
  const otherBill = new mongoose.Types.ObjectId();
  await seed(account._id, [
    { date: "2026-03-01", particular: "other bill", credit: 600, balance: 600, bill_id: otherBill },
    { date: "2026-03-05", particular: "Bill No SU-1", credit: 400, balance: 1000, bill_id: billId },
  ]);
  return { billId, account, measurementData };
};

test("suits partial delete removing every row drops the bill's ledger rows", async () => {
  const { billId, account } = await suitSetup({ categories: ["Gold", "Gold"] });
  const res = await callHandler(deleteSuitBillPartAndReverseStock, {
    body: { billId: String(billId), scope: "category", category: "Gold" },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const list = await rows(account);
  assert.deepEqual(list.map((r) => r.particular), ["other bill"]);
  const fresh = await SellersModel.findById(account._id);
  assert.equal(fresh.virtual_account.total_credit, 600);
});

test("suits partial delete leaving rows adds one negative-credit adjustment row", async () => {
  const { billId, account, measurementData } = await suitSetup({ categories: ["Gold", "Gold"] });
  const res = await callHandler(deleteSuitBillPartAndReverseStock, {
    body: { billId: String(billId), scope: "color", rowId: String(measurementData[0]._id) },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const list = await rows(account);
  assert.equal(list.length, 3);
  const adj = list.find((r) => r.particular.startsWith("Partial stock delete adjustment"));
  assert.equal(adj.particular, "Partial stock delete adjustment for Bill No:SU-1");
  assert.equal(adj.credit, -200);
  assert.equal(adj.balance, 800);
  assert.equal(adj.date, getTodayDate());
  assert.equal(String(adj.bill_id), String(billId));
});

test("suits partial quantity delete adds an adjustment row", async () => {
  const { billId, account, measurementData } = await suitSetup({ categories: ["Gold", "Gold"] });
  const res = await callHandler(partialDeleteSuitBillColorAndReverseStock, {
    body: { billId: String(billId), rowId: String(measurementData[0]._id), quantity: 1 },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const adj = (await rows(account)).find((r) => r.particular.startsWith("Partial stock delete"));
  assert.equal(adj.credit, -100);
  assert.equal(adj.balance, 900);
});

test("base row delete adds an adjustment row", async () => {
  const billId = new mongoose.Types.ObjectId();
  const rowA = new mongoose.Types.ObjectId();
  const rowB = new mongoose.Types.ObjectId();
  const [account] = await SellersModel.create([
    sellerFields({ name: "Base Seller", virtual_account: owing(1000) }),
  ]);
  await purchasing_History_model.create({
    _id: billId, bill_no: "BA-1", name: "Base Seller", category: "Cotton", date: "2026-03-05",
    seller_stock_category: "Base", quantity: 20, rate: 50, total: 1000, toAddinStock: false,
    measurementData: [
      { _id: rowA, colour: "Red", roleQuantity: 1, measurement: 10, rate: 50, rowQuantity: 10, rowTotal: 500 },
      { _id: rowB, colour: "Blue", roleQuantity: 1, measurement: 10, rate: 50, rowQuantity: 10, rowTotal: 500 },
    ],
  });
  await seed(account._id, [{ date: "2026-03-05", particular: "Bill No BA-1", credit: 1000, balance: 1000, bill_id: billId }]);
  const res = await callHandler(deleteBaseBillColorAndReverseStock, {
    body: { billId: String(billId), rowId: String(rowA) },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const list = await rows(account);
  const adj = list.find((r) => r.particular.startsWith("Partial stock delete"));
  assert.equal(adj.credit, -500);
  assert.equal(adj.balance, 500);
  assert.equal(String(adj.bill_id), String(billId));
});
