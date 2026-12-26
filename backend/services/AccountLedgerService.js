import mongoose from "mongoose";
import CustomError from "../config/errors/CustomError.js";
import { buildDateRangeQuery, getPaginationParams } from "../utils/Common.js";
import { sendStatementPdf } from "../utils/pdf/ledgerStatementPdf.js";
import { BuyersModel } from "../models/BuyersModel.js";
import { SellersModel } from "../models/sellers/SellersModel.js";
import { processBillsModel } from "../models/Process/ProcessBillsModel.js";
import { PicruresAccountModel } from "../models/Process/PicturesModel.js";
import { EmployeModel } from "../models/EmployModel.js";
import {
  BuyerTransactionsModel,
  SellerTransactionsModel,
  ProcessAccountTransactionsModel,
  PictureAccountTransactionsModel,
  EmployeeTransactionsModel,
} from "../models/AccountTransactions/AccountTransactionModels.js";

export const LedgerType = {
  BUYERS: "buyers",
  SELLERS: "sellers",
  PROCESS: "process",
  PICTURES: "pictures",
  EMPLOYEES: "employees",
};

//HOW ONE ENTRY MOVES THE ACCOUNT BALANCE, AS effect(row) IN JS AND effectExpr IN AN AGGREGATION. A null AMOUNT COUNTS AS 0.
//SAME FORMULAS AS THE ACCOUNT TOTALS: BUYERS debit - credit (utils/buyers.js), THE OTHER ACCOUNTS credit - debit
//(utils/accounting.js), EMPLOYEES credit - debit (EmployController). EMPLOYEE SALARY ROWS DO NOT MOVE THE BALANCE AND
//HAVE NONE OF THEIR OWN: effect(row) IS null FOR THEM
const amountExpr = (field) => ({ $ifNull: [`$${field}`, 0] });
const balanceRule = (plus, minus, { skipSalary = false } = {}) => {
  const difference = { $subtract: [amountExpr(plus), amountExpr(minus)] };
  return {
    effect: (row) => (skipSalary && row.salaryTransaction === true ? null : (row[plus] ?? 0) - (row[minus] ?? 0)),
    effectExpr: skipSalary ? { $cond: [{ $eq: ["$salaryTransaction", true] }, 0, difference] } : difference,
  };
};
const DEBIT_MINUS_CREDIT = balanceRule("debit", "credit");
const CREDIT_MINUS_DEBIT = balanceRule("credit", "debit");

export const ledgers = {
  [LedgerType.BUYERS]: { accountModel: BuyersModel, txnModel: BuyerTransactionsModel, legacyField: "credit_debit_history", balanceRule: DEBIT_MINUS_CREDIT },
  [LedgerType.SELLERS]: { accountModel: SellersModel, txnModel: SellerTransactionsModel, legacyField: "credit_debit_history", balanceRule: CREDIT_MINUS_DEBIT },
  [LedgerType.PROCESS]: { accountModel: processBillsModel, txnModel: ProcessAccountTransactionsModel, legacyField: "credit_debit_history", balanceRule: CREDIT_MINUS_DEBIT },
  [LedgerType.PICTURES]: { accountModel: PicruresAccountModel, txnModel: PictureAccountTransactionsModel, legacyField: "credit_debit_history", balanceRule: CREDIT_MINUS_DEBIT },
  [LedgerType.EMPLOYEES]: { accountModel: EmployeModel, txnModel: EmployeeTransactionsModel, legacyField: "financeData", balanceRule: balanceRule("credit", "debit", { skipSalary: true }) },
};

const getLedger = (type) => {
  const ledger = ledgers[type];
  if (!ledger) throw new Error(`Unknown ledger type: ${type}`);
  return ledger;
};

// Migrated rows are copied verbatim, so fields added to the entry schema later
// can be missing on old rows. Hydrating applies the schema defaults.
const withDefaults = (txnModel, raw) => (raw ? txnModel.hydrate(raw).toObject() : raw);

const requireSession = (session) => {
  if (!session) throw new Error("Ledger write requires a session");
};

export const addEntries = async (type, accountId, entries, { session } = {}) => {
  requireSession(session);
  const { accountModel, txnModel } = getLedger(type);
  if (!entries.length) return [];
  const count = entries.length;
  const account = await accountModel.findOneAndUpdate(
    { _id: accountId },
    { $inc: { txn_seq: count } },
    { new: true, session, projection: { txn_seq: 1 } }
  );
  if (!account) throw new Error("Account not found");
  const firstSeq = account.txn_seq - count + 1;
  const rows = entries.map((entry, i) => ({ ...entry, accountId, seq: firstSeq + i }));
  return txnModel.insertMany(rows, { session, ordered: true });
};

export const removeEntries = async (type, accountId, filter, { session } = {}) => {
  requireSession(session);
  const { txnModel } = getLedger(type);
  const query = { ...filter, accountId };
  const rows = await txnModel.find(query).session(session).lean();
  if (rows.length) {
    await txnModel.deleteMany({ _id: { $in: rows.map((r) => r._id) } }, { session });
  }
  return rows.map((row) => withDefaults(txnModel, row));
};

export const findEntry = async (type, accountId, filter, { session } = {}) => {
  const { txnModel } = getLedger(type);
  const query = txnModel.findOne({ ...filter, accountId }).lean();
  if (session) query.session(session);
  return withDefaults(txnModel, await query);
};

const sumEffects = async (txnModel, rule, match) => {
  const [row] = await txnModel.aggregate([{ $match: match }, { $group: { _id: null, total: { $sum: rule.effectExpr } } }]);
  return row?.total ?? 0;
};

//THE LIST ORDER IS { day: -1, seq: -1 } WITH null DAYS LAST, SO A ROW'S BALANCE IS THE SUM OF THE EFFECTS OF IT AND OF
//EVERY ROW BELOW IT IN THE WHOLE HISTORY. A PAGE (FILTERED OR NOT) IS A CONTIGUOUS SLICE OF THAT ORDER: START FROM THE
//SUM OF THE ROWS OLDER THAN ITS OLDEST ROW, THEN WALK UP. THE STORED balance IS A SNAPSHOT TAKEN AT SAVE TIME AND IS
//LEFT AS IT IS
const addRunningBalances = async (txnModel, rule, account, rows) => {
  if (!rows.length) return;
  const oldest = rows[rows.length - 1];
  const older =
    oldest.day == null
      ? { day: null, seq: { $lt: oldest.seq } }
      : { $or: [{ day: { $lt: oldest.day } }, { day: oldest.day, seq: { $lt: oldest.seq } }, { day: null }] };
  let running = await sumEffects(txnModel, rule, { ...account, ...older });
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const effect = rule.effect(rows[i]);
    if (effect === null) {
      rows[i].runningBalance = null;
      continue;
    }
    running += effect;
    rows[i].runningBalance = running;
  }
};

export const listEntries = async (type, accountId, { dateFrom, dateTo, page, limit } = {}) => {
  const { txnModel, balanceRule: rule } = getLedger(type);
  const pagination = getPaginationParams({ page, limit });
  const account = { accountId: new mongoose.Types.ObjectId(String(accountId)) };
  const query = { ...account };
  const range = buildDateRangeQuery(dateFrom, dateTo);
  if (range) query.day = range;

  const [rows, [agg]] = await Promise.all([
    txnModel
      .find(query)
      .sort({ day: -1, seq: -1 })
      .skip((pagination.page - 1) * pagination.limit)
      .limit(pagination.limit)
      .lean(),
    txnModel.aggregate([
      { $match: query },
      { $group: { _id: null, debit: { $sum: "$debit" }, credit: { $sum: "$credit" }, count: { $sum: 1 } } },
    ]),
  ]);

  const transactions = rows.map((row) => {
    const full = withDefaults(txnModel, row);
    return { ...full, id: String(full._id) };
  });
  await addRunningBalances(txnModel, rule, account, transactions);

  const totals = { debit: agg?.debit ?? 0, credit: agg?.credit ?? 0, count: agg?.count ?? 0 };
  return {
    transactions,
    page: pagination.page,
    limit: pagination.limit,
    totalRecords: totals.count,
    totalPages: Math.max(Math.ceil(totals.count / pagination.limit), 1),
    totals,
  };
};

// Query values can arrive as objects or arrays (?dateFrom[$gt]=x, ?page=1&page=2).
// Only plain strings are passed on; anything else is dropped as if it were absent.
const LIST_PARAMS = ["dateFrom", "dateTo", "page", "limit"];
const stringListParams = (query = {}) =>
  Object.fromEntries(LIST_PARAMS.filter((key) => typeof query[key] === "string").map((key) => [key, query[key]]));

export const listEntriesHandler = (type) => async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid account id" });
    res.status(200).json(await listEntries(type, id, stringListParams(req.query)));
  } catch (error) {
    next(error);
  }
};

//STATEMENT FOR THE PDF: EVERY ROW OF THE PERIOD OLDEST FIRST, WITH THE BALANCE BEFORE THE PERIOD AS THE OPENING BALANCE.
//OLDEST FIRST IS THE SCREEN'S ORDER REVERSED ({ day: 1, seq: 1 }, null DAYS FIRST), AND THE OPENING BALANCE IS THE SUM OF
//EVERY ROW THE SCREEN COUNTS AS OLDER THAN THE PERIOD, SO EACH ROW'S BALANCE MATCHES ITS runningBalance ON THE SCREEN
const PROCESS_CATEGORY_LABELS = { Calender: "Calendar" };
const statementAccounts = {
  [LedgerType.BUYERS]: { nameField: "name", typeLabel: () => "Buyer" },
  [LedgerType.SELLERS]: { nameField: "name", typeLabel: () => "Seller" },
  [LedgerType.PROCESS]: {
    nameField: "partyName",
    typeLabel: ({ process_Category: category }) =>
      category ? `Process · ${PROCESS_CATEGORY_LABELS[category] ?? category}` : "Process",
  },
  [LedgerType.PICTURES]: { nameField: "partyName", typeLabel: () => "Pictures" },
};

export const getStatement = async (type, accountId, { dateFrom, dateTo } = {}) => {
  const labels = statementAccounts[type];
  if (!labels) throw new CustomError(`No statement for ${type} accounts`, 400);
  const { accountModel, txnModel, balanceRule: rule } = getLedger(type);
  const id = new mongoose.Types.ObjectId(String(accountId));

  const account = await accountModel.findById(id).select(`${labels.nameField} process_Category`).lean();
  if (!account) throw new CustomError("Account not found", 404);

  const range = buildDateRangeQuery(dateFrom, dateTo);
  const [rows, opening] = await Promise.all([
    txnModel
      .find(range ? { accountId: id, day: range } : { accountId: id })
      .sort({ day: 1, seq: 1 })
      .select("day particular credit debit")
      .lean(),
    range ? sumEffects(txnModel, rule, { accountId: id, $or: [{ day: { $lt: range.$gte } }, { day: null }] }) : 0,
  ]);

  let balance = opening;
  const totals = { credit: 0, debit: 0 };
  const statementRows = rows.map((row) => {
    balance += rule.effect(row);
    totals.credit += row.credit ?? 0;
    totals.debit += row.debit ?? 0;
    return { day: row.day ?? null, particular: row.particular ?? "", credit: row.credit ?? 0, debit: row.debit ?? 0, balance };
  });

  return {
    account: { name: account[labels.nameField] ?? "", typeLabel: labels.typeLabel(account) },
    period: range ? { from: range.$gte, to: range.$lte } : null,
    rows: statementRows,
    opening,
    closing: balance,
    totals,
  };
};

// dateFrom / dateTo for a statement: plain strings only (as for the list), and each one given must be a real YYYY-MM-DD day.
const isRealDay = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};
const toRealDay = (value) => {
  if (!value) return undefined;
  if (!isRealDay(value)) throw new CustomError("Invalid date", 400);
  return value;
};
export const readStatementQuery = (query = {}) => {
  const { dateFrom, dateTo } = stringListParams(query);
  return { dateFrom: toRealDay(dateFrom), dateTo: toRealDay(dateTo) };
};

// Errors before the PDF starts are answered as JSON; once it has started, the download is cut short instead.
const sendStatement = async (res, loadStatement) => {
  try {
    await sendStatementPdf(res, await loadStatement());
  } catch (error) {
    if (res.headersSent) return res.destroy(error);
    return res.status(error.status || 500).json({ error: error.message });
  }
};

export const statementPdfHandler = (type) => async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) return res.status(400).json({ error: "Invalid account id" });
  return sendStatement(res, () => getStatement(type, id, readStatementQuery(req.query)));
};

export const getEmployeeBalances = async (employeeIds, { session } = {}) => {
  const ids = employeeIds.map((id) => new mongoose.Types.ObjectId(String(id)));
  const aggregation = EmployeeTransactionsModel.aggregate([
    { $match: { accountId: { $in: ids }, salaryTransaction: { $ne: true } } },
    { $sort: { seq: -1 } },
    { $group: { _id: "$accountId", balance: { $first: "$balance" } } },
  ]);
  if (session) aggregation.session(session);
  const rows = await aggregation;
  const map = new Map(ids.map((id) => [String(id), 0]));
  for (const row of rows) map.set(String(row._id), row.balance);
  return map;
};

export const findPendingLegacyAccounts = async () => {
  const pending = [];
  for (const [type, { accountModel, legacyField }] of Object.entries(ledgers)) {
    const count = await accountModel.collection.countDocuments({ [legacyField]: { $exists: true } });
    if (count > 0) pending.push({ type, count });
  }
  return pending;
};
