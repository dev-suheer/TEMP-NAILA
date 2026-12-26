import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import mongoose from "mongoose";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import { buyerFields, sellerFields, processAccountFields } from "./helpers/fixtures.js";
import { BuyersModel } from "../models/BuyersModel.js";
import { SellersModel } from "../models/sellers/SellersModel.js";
import { processBillsModel } from "../models/Process/ProcessBillsModel.js";
import { BuyerTransactionsModel } from "../models/AccountTransactions/AccountTransactionModels.js";
import {
  addEntries,
  getStatement,
  listEntries,
  readStatementQuery,
  statementPdfHandler,
} from "../services/AccountLedgerService.js";
import { layoutStatement, sendStatementPdf } from "../utils/pdf/ledgerStatementPdf.js";
import { renderGatePassPdf } from "../utils/pdf/gatePassPdf.js";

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

const seedBuyer = async () => {
  const buyer = await seed("buyers", BuyersModel, buyerFields({ name: "Ali Traders" }), [
    { date: "2025-11-20", particular: "Bill 100", debit: 5000, credit: 0, balance: 5000 },
    { date: "2025-12-01", particular: "Bill 101", debit: 18000, credit: 0, balance: 23000 },
    { date: "2025-12-03", particular: "Payment", debit: 0, credit: 10000, balance: 13000 },
    { date: "2025-12-10", particular: "Bill 102", debit: 7500, credit: 0, balance: 20500 },
    { date: "2026-01-02", particular: "Payment 2", debit: 0, credit: 2000, balance: 18500 },
    //ENTERED LAST, DATED 2 DEC
    { date: "2025-12-02", particular: "Bill 103", debit: 1000, credit: 0, balance: 19500 },
  ]);
  //A ROW WITH NO DATE, AS SOME MIGRATED ROWS HAVE: THE SCREEN TREATS IT AS THE OLDEST
  await BuyerTransactionsModel.collection.insertOne({
    accountId: buyer._id,
    seq: 100,
    day: null,
    particular: "Opening",
    debit: 300,
    credit: 0,
    balance: 300,
  });
  return buyer;
};

const lines = (statement) => statement.rows.map((row) => [row.particular, row.balance]);

test("a buyer statement starts from the balance before the period and matches the screen's balances", async () => {
  const buyer = await seedBuyer();
  const period = { dateFrom: "2025-12-01", dateTo: "2025-12-31" };
  const statement = await getStatement("buyers", buyer._id, period);

  assert.deepEqual(statement.account, { name: "Ali Traders", typeLabel: "Buyer" });
  assert.deepEqual(statement.period, { from: "2025-12-01", to: "2025-12-31" });
  assert.equal(statement.opening, 5300);
  assert.deepEqual(lines(statement), [
    ["Bill 101", 23300],
    ["Bill 103", 24300],
    ["Payment", 14300],
    ["Bill 102", 21800],
  ]);
  assert.deepEqual(statement.totals, { credit: 10000, debit: 26500 });
  assert.equal(statement.closing, statement.opening + statement.totals.debit - statement.totals.credit);

  const screen = await listEntries("buyers", buyer._id, { ...period, limit: "100" });
  const screenBalances = new Map(screen.transactions.map((t) => [t.particular, t.runningBalance]));
  for (const row of statement.rows) assert.equal(row.balance, screenBalances.get(row.particular), row.particular);
});

test("with no dates the statement covers the whole history, the dateless row first", async () => {
  const buyer = await seedBuyer();
  const statement = await getStatement("buyers", buyer._id, {});
  assert.equal(statement.period, null);
  assert.equal(statement.opening, 0);
  assert.deepEqual(lines(statement), [
    ["Opening", 300],
    ["Bill 100", 5300],
    ["Bill 101", 23300],
    ["Bill 103", 24300],
    ["Payment", 14300],
    ["Bill 102", 21800],
    ["Payment 2", 19800],
  ]);
  assert.equal(statement.rows[0].day, null);
  assert.equal(statement.closing, 19800);
});

test("one date, or dates in reverse order, are read as on the screen", async () => {
  const buyer = await seedBuyer();
  const oneDay = await getStatement("buyers", buyer._id, { dateFrom: "2025-12-03" });
  assert.deepEqual(oneDay.period, { from: "2025-12-03", to: "2025-12-03" });
  assert.equal(oneDay.opening, 24300);
  assert.deepEqual(lines(oneDay), [["Payment", 14300]]);

  const reversed = await getStatement("buyers", buyer._id, { dateFrom: "2025-12-31", dateTo: "2025-12-01" });
  assert.deepEqual(reversed.period, { from: "2025-12-01", to: "2025-12-31" });
  assert.equal(reversed.closing, 21800);
});

test("seller and process statements use credit minus debit", async () => {
  const seller = await seed("sellers", SellersModel, sellerFields({ name: "Cloth House" }), [
    { date: "2026-03-01", particular: "bill 1", credit: 1000, debit: 0, balance: 1000 },
    { date: "2026-03-02", particular: "paid", credit: 0, debit: 300, balance: 700 },
    { date: "2026-03-03", particular: "bill 2", credit: 500, debit: 0, balance: 1200 },
  ]);
  const sellerStatement = await getStatement("sellers", seller._id, { dateFrom: "2026-03-02", dateTo: "2026-03-31" });
  assert.equal(sellerStatement.account.typeLabel, "Seller");
  assert.equal(sellerStatement.opening, 1000);
  assert.deepEqual(lines(sellerStatement), [["paid", 700], ["bill 2", 1200]]);

  const party = await seed("process", processBillsModel, processAccountFields({ process_Category: "Calender", partyName: "Star Calendar" }), [
    { date: "2026-03-01", particular: "bill", credit: 800, debit: 0, balance: 800 },
  ]);
  const processStatement = await getStatement("process", party._id, {});
  assert.deepEqual(processStatement.account, { name: "Star Calendar", typeLabel: "Process · Calendar" });
  assert.deepEqual(lines(processStatement), [["bill", 800]]);
});

test("a missing account, an employee ledger and impossible dates are refused", async () => {
  await assert.rejects(getStatement("buyers", new mongoose.Types.ObjectId(), {}), { status: 404 });
  await assert.rejects(getStatement("employees", new mongoose.Types.ObjectId(), {}), { status: 400 });
  assert.throws(() => readStatementQuery({ dateFrom: "2026-02-30" }), { status: 400 });
  assert.throws(() => readStatementQuery({ dateTo: "31-12-2025" }), { status: 400 });
  assert.deepEqual(readStatementQuery({ dateFrom: ["2026-01-01"], dateTo: "" }), { dateFrom: undefined, dateTo: undefined });
});

test("page breaks: page 1 has less room, a row is never split, an oversized row gets its own page", () => {
  assert.deepEqual(layoutStatement([10, 10, 10, 10, 10], 25, 30), [[0, 1], [2, 3, 4]]);
  assert.deepEqual(layoutStatement([10, 50, 10], 30, 40), [[0], [1], [2]]);
  assert.deepEqual(layoutStatement([20, 5], 10, 40), [[], [0, 1]]);
  assert.deepEqual(layoutStatement([], 10, 40), [[]]);
});

//A WRITABLE STAND-IN FOR THE EXPRESS RESPONSE
const fakeResponse = () => {
  const res = new PassThrough();
  res.statusCode = 200;
  res.headers = {};
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.setHeader = (name, value) => {
    res.headers[name.toLowerCase()] = value;
  };
  res.json = (body) => {
    res.body = body;
    res.end();
    return res;
  };
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.done = new Promise((resolve) => res.on("end", () => resolve(Buffer.concat(chunks))));
  return res;
};

const pageCount = (pdf) => (pdf.toString("latin1").match(/\/Type \/Page\b(?!s)/g) || []).length;

test("a 2,000-row statement is a PDF with exactly the pages its layout planned", async () => {
  const rows = Array.from({ length: 2000 }, (_, i) => ({
    day: "2025-12-01",
    particular: i % 50 === 0 ? `Long entry ${i} `.repeat(12) : `Bill #${i}`,
    credit: i % 3 ? 0 : 1000,
    debit: i % 3 ? 750 : 0,
    balance: i * 10,
  }));
  const statement = {
    account: { name: "Ali Traders", typeLabel: "Buyer" },
    period: { from: "2025-12-01", to: "2025-12-31" },
    rows,
    opening: 0,
    closing: 19990,
    totals: { credit: 667000, debit: 999750 },
  };
  const res = fakeResponse();
  const planned = await sendStatementPdf(res, statement);
  const pdf = await res.done;
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(planned > 40, `planned ${planned}`);
  assert.equal(pageCount(pdf), planned);
  assert.equal(res.headers["content-type"], "application/pdf");
  assert.equal(res.headers["content-disposition"], 'attachment; filename="Ali Traders statement 2025-12-01 to 2025-12-31.pdf"');

  const empty = fakeResponse();
  assert.equal(await sendStatementPdf(empty, { ...statement, rows: [], period: null }), 1);
  assert.equal(pageCount(await empty.done), 1);
  assert.equal(empty.headers["content-disposition"], 'attachment; filename="Ali Traders statement.pdf"');
});

test("the statement route answers a PDF, or JSON errors before the PDF starts", async () => {
  const buyer = await seedBuyer();
  const handler = statementPdfHandler("buyers");

  const ok = fakeResponse();
  await handler({ params: { id: String(buyer._id) }, query: { dateFrom: "2025-12-01", dateTo: "2025-12-31" } }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal((await ok.done).subarray(0, 5).toString(), "%PDF-");

  const badId = fakeResponse();
  await handler({ params: { id: "nope" }, query: {} }, badId);
  assert.deepEqual([badId.statusCode, badId.body], [400, { error: "Invalid account id" }]);

  const badDate = fakeResponse();
  await handler({ params: { id: String(buyer._id) }, query: { dateFrom: "2025-13-01" } }, badDate);
  assert.deepEqual([badDate.statusCode, badDate.body], [400, { error: "Invalid date" }]);

  const missing = fakeResponse();
  await handler({ params: { id: String(new mongoose.Types.ObjectId()) }, query: {} }, missing);
  assert.deepEqual([missing.statusCode, missing.body], [404, { error: "Account not found" }]);
});

test("gate passes are one-page PDFs for every process, two pages when a copy needs more than half", async () => {
  const base = { partyName: "Star", serial_No: 12, date: "2026-03-05", design_no: "D1" };
  const samples = [
    { ...base, category: "Embroidery", shirtData: [{ color: "Red", quantity_in_no: 10 }] },
    { ...base, category: "Calender", T_Quantity: 50 },
    { ...base, category: "Cutting", T_Quantity: 40 },
    { ...base, category: "Stone", T_Quantity: 30, categoryData: [{ category: "Front", color: "Gold", quantity: 30 }] },
    { ...base, category: "Stitching", suitData: [{ category: "3pc", color: "Red", quantity_in_no: 5 }], dupattaData: [] },
  ];
  for (const data of samples) {
    const pdf = await renderGatePassPdf(data);
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-", data.category);
    assert.equal(pageCount(pdf), 1, data.category);
  }
  const long = await renderGatePassPdf({
    ...base,
    category: "Embroidery",
    shirtData: Array.from({ length: 40 }, (_, i) => ({ color: `Color ${i}`, quantity_in_no: i })),
  });
  assert.equal(pageCount(long), 2);
  await assert.rejects(renderGatePassPdf({ ...base, category: "Unknown" }), /Unknown gate pass category/);
});
