import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import moment from "moment-timezone";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import { callHandler } from "./helpers/http.js";
import { buyerFields } from "./helpers/fixtures.js";
import { BuyersModel, BuyersBillsModel } from "../models/BuyersModel.js";
import { BranchModel } from "../models/Branch.Model.js";
import { DailySaleModel } from "../models/DailySaleModel.js";
import { branchStockModel } from "../models/BranchStock/BranchSuitsStockModel.js";
import { addEntries, listEntries, LedgerType } from "../services/AccountLedgerService.js";
import {
  applyDiscountOnBuyersAccount,
  deleteBuyerBill,
  generateBuyersBillandAddBuyer,
  generateBillForOldbuyer,
  getBuyerTransactions,
} from "../controllers/BuyersController.js";

before(startTestDb);
afterEach(clearTestDb);
after(stopTestDb);

const owing = { total_debit: 5000, total_credit: 1000, total_balance: 4000, status: "Unpaid" };
const today = moment.tz("Asia/Karachi").format("YYYY-MM-DD");
const rows = async (account) => (await listEntries(LedgerType.BUYERS, account._id, {})).transactions;

test("buyer discount adds a credit row", async () => {
  const [account] = await BuyersModel.create([buyerFields({ virtual_account: owing })]);
  const res = await callHandler(applyDiscountOnBuyersAccount, {
    body: { id: String(account._id), amount: 500, reason: "loyal" },
  });
  assert.equal(res.status, 200);
  const list = await rows(account);
  const fresh = await BuyersModel.findById(account._id);
  assert.equal(list.length, 1);
  assert.equal(list[0].particular, "Discount Entry/loyal");
  assert.equal(list[0].credit, 500);
  assert.equal(list[0].balance, fresh.virtual_account.total_balance);
  assert.equal(list[0].balance, 3500);
});

test("buyer discount rejected when balance <= 0 writes nothing", async () => {
  const paid = { total_debit: 1000, total_credit: 1000, total_balance: 0, status: "Paid" };
  const [account] = await BuyersModel.create([buyerFields({ virtual_account: paid })]);
  const res = await callHandler(applyDiscountOnBuyersAccount, {
    body: { id: String(account._id), amount: 500, reason: "x" },
  });
  assert.equal(res.status, 400);
  assert.equal((await rows(account)).length, 0);
  const fresh = await BuyersModel.findById(account._id);
  assert.deepEqual(fresh.virtual_account.toObject(), { ...paid, _id: fresh.virtual_account._id });
});

test("buyer transactions endpoint filters by day", async () => {
  const [account] = await BuyersModel.create([buyerFields({ virtual_account: owing })]);
  const session = await mongoose.startSession();
  await session.withTransaction(() =>
    addEntries(
      LedgerType.BUYERS,
      account._id,
      [
        { date: new Date("2026-03-04T20:00:00.000Z"), particular: "late", debit: 1, balance: 1 },
        { date: new Date("2026-03-03T10:00:00.000Z"), particular: "early", debit: 1, balance: 2 },
      ],
      { session }
    )
  );
  await session.endSession();
  const res = await callHandler(getBuyerTransactions, {
    params: { id: String(account._id) },
    query: { dateFrom: "2026-03-05" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.transactions.length, 1);
  assert.equal(res.body.transactions[0].particular, "late");
});

const seedStock = async (branchId) => {
  const [stock] = await branchStockModel.create([
    {
      branchId,
      lastUpdated: today,
      category: "Cat",
      color: "Red",
      total_quantity: 10,
      cost_price: 100,
      sale_price: 200,
      d_no: 7,
      main_stock_Id: new mongoose.Types.ObjectId(),
    },
  ]);
  await BranchModel.create([{ _id: branchId, branchName: "Main" }]);
  await DailySaleModel.create([{ branchId, date: today, saleData: { totalCash: 0 } }]);
  return stock;
};

const billBody = (branchId, stock, extra = {}) => ({
  branchId: String(branchId),
  serialNumber: "SN-1",
  name: "Buyer",
  city: "Lahore",
  cargo: "TCS",
  phone: "0300",
  date: today,
  bill_by: "Admin",
  payment_Method: "Cash",
  discount: 0,
  suits_data: [{ id: String(stock._id), d_no: 7, color: "Red", quantity: 2, price: 200 }],
  total: 400,
  paid: 150,
  remaining: 250,
  ...extra,
});

test("new buyer bill writes ledger rows and no embedded history", async () => {
  const branchId = new mongoose.Types.ObjectId();
  const stock = await seedStock(branchId);
  const res = await callHandler(generateBuyersBillandAddBuyer, { body: billBody(branchId, stock) });
  assert.equal(res.status, 200);
  const account = await BuyersModel.findOne();
  const list = await rows(account);
  assert.equal(list.length, 2);
  const bill = await BuyersBillsModel.findOne();
  const debit = list.find((r) => r.particular === "Bill No SN-1");
  const credit = list.find((r) => r.particular === "Cash");
  assert.equal(debit.debit, 400);
  assert.equal(credit.credit, 150);
  assert.equal(debit.balance, 250);
  assert.equal(credit.balance, 250);
  assert.equal(String(debit.bill_id), String(bill._id));
  assert.equal(String(credit.bill_id), String(bill._id));
  assert.equal(account.virtual_account.total_balance, 250);
  const raw = await BuyersModel.collection.findOne({ _id: account._id });
  assert.equal("credit_debit_history" in raw, false);
});

test("old buyer bill appends ledger rows and updates totals", async () => {
  const branchId = new mongoose.Types.ObjectId();
  const stock = await seedStock(branchId);
  await callHandler(generateBuyersBillandAddBuyer, { body: billBody(branchId, stock) });
  const account = await BuyersModel.findOne();
  const res = await callHandler(generateBillForOldbuyer, {
    body: billBody(branchId, stock, { buyerId: String(account._id), serialNumber: "SN-2", paid: 0, remaining: 400 }),
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const list = await rows(account);
  assert.equal(list.length, 3);
  const added = list.find((r) => r.particular === "Bill No SN-2");
  assert.equal(added.debit, 400);
  assert.equal(added.balance, 650);
  const fresh = await BuyersModel.findById(account._id);
  assert.equal(fresh.virtual_account.total_balance, 650);
  assert.equal(fresh.suits_data.length, 2);
});

test("deleting a buyer bill removes only its rows and restores totals", async () => {
  const branchId = new mongoose.Types.ObjectId();
  const stock = await seedStock(branchId);
  await callHandler(generateBuyersBillandAddBuyer, { body: billBody(branchId, stock) });
  const account = await BuyersModel.findOne();
  await callHandler(generateBillForOldbuyer, {
    body: billBody(branchId, stock, { buyerId: String(account._id), serialNumber: "SN-2", paid: 100, remaining: 300 }),
  });
  assert.equal((await rows(account)).length, 4);
  const first = await BuyersBillsModel.findOne({ serialNumber: "SN-1" });
  const second = await BuyersBillsModel.findOne({ serialNumber: "SN-2" });

  const res = await callHandler(deleteBuyerBill, { params: { billId: String(first._id) } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const left = await rows(account);
  assert.equal(left.length, 2);
  assert.ok(left.every((r) => String(r.bill_id) === String(second._id)));
  const fresh = await BuyersModel.findById(account._id);
  assert.equal(fresh.virtual_account.total_debit, 400);
  assert.equal(fresh.virtual_account.total_credit, 100);
  assert.equal(fresh.virtual_account.total_balance, 300);
  assert.equal(await BuyersBillsModel.countDocuments({ _id: first._id }), 0);
});
