import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import moment from "moment-timezone";
import mongoose from "mongoose";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import { callHandler } from "./helpers/http.js";
import { employeeFields } from "./helpers/fixtures.js";
import { EmployeModel, EmployeSalaryRecordModel } from "../models/EmployModel.js";
import { VirtalAccountModal } from "../models/DashboardData/VirtalAccountsModal.js";
import { VA_HistoryModal } from "../models/DashboardData/VirtalAccountsModal.js";
import { cashBookServiceModel } from "../models/CashBookService/CashBookServiceModel.js";
import { listEntries, listEntriesHandler, LedgerType } from "../services/AccountLedgerService.js";
import {
  creditDebitBalance,
  creditSalaryForSingleEmploye,
  deleteCreditDebitEntry,
  getAllActiveEmploye,
  getAllPastEmploye,
  reverseSalary,
} from "../controllers/EmployController.js";
import employRouter from "../routes/EmployRoutes.js";

before(startTestDb);
afterEach(clearTestDb);
after(stopTestDb);

const today = moment.tz("Asia/Karachi").format("YYYY-MM-DD");
const branchId = String(new mongoose.Types.ObjectId());
const payment_Method = "Bank";

const seedBank = () => VirtalAccountModal.create({ [payment_Method]: 100000 });
const rows = async (employee) => (await listEntries(LedgerType.EMPLOYEES, employee._id, {})).transactions;
const activeRow = async (employee) => {
  const res = await callHandler(getAllActiveEmploye, { query: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.employData.find((e) => String(e.id) === String(employee._id));
};
const post = async (handler, req) => {
  const res = await callHandler(handler, req);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res;
};
const move = (employee, o) =>
  post(creditDebitBalance, { body: { id: String(employee._id), date: today, particular: "advance", payment_Method, branchId, ...o } });

test("employee balance follows credits, debits, salary and deletes", async () => {
  await seedBank();
  const employee = await EmployeModel.create(employeeFields());

  await move(employee, { credit: "1000" });
  assert.equal((await activeRow(employee)).balance, 1000);
  await move(employee, { debit: "300" });
  assert.equal((await activeRow(employee)).balance, 700);

  await post(creditSalaryForSingleEmploye, {
    body: { id: String(employee._id), salary: 20000, payment_Method, over_time: 0, branchId, leaves: 0, month: "2026-12", date: today },
  });
  const all = await rows(employee);
  assert.equal(all.length, 3);
  const salaryRow = all.find((r) => r.salaryTransaction === true);
  const debitRow = all.find((r) => r.debit === 300);
  assert.equal(salaryRow.balance, 0);
  const record = await EmployeSalaryRecordModel.findOne({ employee_id: employee._id });
  assert.equal(String(record.transaction_id), String(salaryRow._id));
  assert.equal(await cashBookServiceModel.countDocuments({ sourceId: salaryRow._id }), 1);
  assert.equal(await VA_HistoryModal.countDocuments({ sourceId: salaryRow._id }), 1);
  const fresh = await activeRow(employee);
  assert.equal(fresh.balance, 700);
  assert.equal(fresh.advance, 0);

  await post(deleteCreditDebitEntry, { params: { employeId: String(employee._id), recordId: String(debitRow._id) } });
  assert.equal((await activeRow(employee)).balance, 1000);
  assert.equal(await cashBookServiceModel.countDocuments({ sourceId: debitRow._id }), 0);
  assert.equal((await rows(employee)).length, 2);

  await post(reverseSalary, {
    body: { id: String(employee._id), transactionId: String(salaryRow._id), amount: 20000, payment_Method, branchId },
  });
  assert.equal((await rows(employee)).some((r) => r.salaryTransaction), false);
  assert.equal(await EmployeSalaryRecordModel.countDocuments({}), 0);
  assert.equal(await cashBookServiceModel.countDocuments({ sourceId: salaryRow._id }), 0);
  assert.equal((await activeRow(employee)).balance, 1000);
});

test("deleting the last non-salary entry rolls the list balance back to the previous one", async () => {
  await seedBank();
  const employee = await EmployeModel.create(employeeFields());
  await move(employee, { credit: "1000" });
  await move(employee, { debit: "300" });
  await move(employee, { credit: "200" });
  assert.equal((await activeRow(employee)).balance, 900);
  const last = (await rows(employee))[0];
  assert.equal(last.credit, 200);

  await post(deleteCreditDebitEntry, { params: { employeId: String(employee._id), recordId: String(last._id) } });
  assert.equal((await activeRow(employee)).balance, 700);
});

test("one request with credit and debit chains the second balance from the first", async () => {
  await seedBank();
  const employee = await EmployeModel.create(employeeFields());
  await move(employee, { credit: "1000" });
  await move(employee, { credit: "500", debit: "200" });
  const list = (await rows(employee)).reverse();
  assert.deepEqual(list.map((r) => r.balance), [1000, 1500, 1300]);
  assert.equal((await activeRow(employee)).balance, 1300);
});

test("active list gives 0/0 with no entries and balance/advance for a negative balance", async () => {
  await seedBank();
  const empty = await EmployeModel.create(employeeFields());
  const negative = await EmployeModel.create(employeeFields());
  await move(negative, { debit: "500" });
  assert.deepEqual(
    { balance: (await activeRow(empty)).balance, advance: (await activeRow(empty)).advance },
    { balance: 0, advance: 0 },
  );
  const row = await activeRow(negative);
  assert.equal(row.balance, -500);
  assert.equal(row.advance, 500);
  assert.equal("financeData" in row, false);

  await EmployeModel.updateOne({ _id: negative._id }, { pastEmploye: true });
  const past = await callHandler(getAllPastEmploye, { query: {} });
  assert.equal(past.status, 200);
  assert.equal(past.body.employData.length, 1);
  assert.equal(past.body.employData[0].balance, -500);
  assert.equal(past.body.employData[0].advance, 500);
});

test("employee transactions endpoint pages and filters", async () => {
  await seedBank();
  const employee = await EmployeModel.create(employeeFields());
  const older = moment.tz("Asia/Karachi").subtract(2, "days").format("YYYY-MM-DD");
  await move(employee, { credit: "100", date: older });
  await move(employee, { credit: "50" });
  const handler = listEntriesHandler(LedgerType.EMPLOYEES);
  const req = (query) => ({ params: { id: String(employee._id) }, query });

  const all = await callHandler(handler, req({}));
  assert.equal(all.status, 200);
  assert.equal(all.body.totalRecords, 2);
  assert.equal(all.body.transactions[0].credit, 50);
  assert.ok(all.body.transactions[0].id);

  const filtered = await callHandler(handler, req({ dateFrom: older, dateTo: older }));
  assert.equal(filtered.body.transactions.length, 1);
  assert.equal(filtered.body.transactions[0].credit, 100);

  const paged = await callHandler(handler, req({ limit: "30", page: "1" }));
  assert.equal(paged.body.page, 1);

  const route = employRouter.stack.find((l) => l.route?.path === "/getEmployeeTransactions/:id");
  assert.ok(route, "route is registered");
  assert.ok(route.route.methods.get);
  assert.equal(route.route.stack.length, 2, "superAdminOnly plus handler");
});
