import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import moment from "moment-timezone";
import mongoose from "mongoose";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import { callHandler } from "./helpers/http.js";
import { buyerFields, sellerFields, processAccountFields, pictureAccountFields, employeeFields } from "./helpers/fixtures.js";
import { BuyersModel } from "../models/BuyersModel.js";
import { SellersModel } from "../models/sellers/SellersModel.js";
import { processBillsModel } from "../models/Process/ProcessBillsModel.js";
import { PicruresAccountModel } from "../models/Process/PicturesModel.js";
import { EmployeModel } from "../models/EmployModel.js";
import { VirtalAccountModal } from "../models/DashboardData/VirtalAccountsModal.js";
import { findPendingLegacyAccounts } from "../services/AccountLedgerService.js";
import { applyDiscountOnProcessAccount } from "../controllers/Process/ProcessBillsController.js";
import { creditDebitBalance } from "../controllers/EmployController.js";

before(startTestDb);
afterEach(clearTestDb);
after(stopTestDb);

const cases = [
  ["buyers", BuyersModel, () => buyerFields(), "credit_debit_history"],
  ["sellers", SellersModel, () => sellerFields(), "credit_debit_history"],
  ["process bills", processBillsModel, () => processAccountFields(), "credit_debit_history"],
  ["pictures accounts", PicruresAccountModel, () => pictureAccountFields(), "credit_debit_history"],
  ["employees", EmployeModel, () => employeeFields(), "financeData"],
];

for (const [name, Model, fields, legacyField] of cases) {
  test(`a new ${name} account is stored without the legacy ${legacyField} field`, async () => {
    const [account] = await Model.create([fields()]);
    const raw = await Model.collection.findOne({ _id: account._id });
    assert.equal(legacyField in raw, false);
    assert.equal(raw.txn_seq, 0);
  });
}

test("saving a migrated process account does not bring the legacy field back", async () => {
  const [account] = await processBillsModel.create([
    processAccountFields({ virtual_account: { total_debit: 0, total_credit: 500, total_balance: 500, status: "Unpaid" } }),
  ]);
  await processBillsModel.collection.updateOne({ _id: account._id }, { $unset: { credit_debit_history: "" } });
  const res = await callHandler(applyDiscountOnProcessAccount, {
    body: { id: String(account._id), category: "Process", amount: 50 },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const raw = await processBillsModel.collection.findOne({ _id: account._id });
  assert.equal("credit_debit_history" in raw, false);
  assert.deepEqual(await findPendingLegacyAccounts(), []);
});

test("saving a migrated employee does not bring the legacy field back", async () => {
  await VirtalAccountModal.create({ Bank: 100000 });
  const employee = await EmployeModel.create(employeeFields());
  await EmployeModel.collection.updateOne({ _id: employee._id }, { $unset: { financeData: "" } });
  const res = await callHandler(creditDebitBalance, {
    body: {
      id: String(employee._id),
      date: moment.tz("Asia/Karachi").format("YYYY-MM-DD"),
      particular: "advance",
      payment_Method: "Bank",
      branchId: String(new mongoose.Types.ObjectId()),
      credit: "1000",
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const raw = await EmployeModel.collection.findOne({ _id: employee._id });
  assert.equal("financeData" in raw, false);
  assert.deepEqual(await findPendingLegacyAccounts(), []);
});

test("a plain doc.save() on a migrated employee does not bring the legacy field back", async () => {
  const employee = await EmployeModel.create(employeeFields());
  await EmployeModel.collection.updateOne({ _id: employee._id }, { $unset: { financeData: "" } });
  const doc = await EmployeModel.findById(employee._id);
  doc.designation = "Cutter";
  await doc.save();
  const raw = await EmployeModel.collection.findOne({ _id: employee._id });
  assert.equal("financeData" in raw, false);
  assert.deepEqual(await findPendingLegacyAccounts(), []);
});
