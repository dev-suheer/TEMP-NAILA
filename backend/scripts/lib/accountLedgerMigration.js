//SHARED CODE OF THE ONE-TIME ACCOUNT LEDGER MIGRATION (LEGACY EMBEDDED ARRAYS -> ONE TRANSACTION COLLECTION PER ACCOUNT TYPE)
//buildReport IS STRICTLY READ-ONLY: NO WRITES, NO INDEXES, NO COLLECTIONS ARE CREATED
//applyMigration WRITES, ONE DB TRANSACTION PER ACCOUNT. verifyMigration IS READ-ONLY
//EVERYTHING WORKS ON RAW DRIVER DOCUMENTS (Model.collection) SO MONGOOSE CASTING AND DEFAULTS CAN NOT TOUCH VALUES
import crypto from "crypto";
import mongoose from "mongoose";
import moment from "moment-timezone";
import {
  ledgers,
  LedgerType,
  getEmployeeBalances,
  findPendingLegacyAccounts,
} from "../../services/AccountLedgerService.js";
import { toBusinessDay } from "../../utils/ledgerDates.js";

const { EJSON } = mongoose.mongo.BSON;

const RESERVED_FIELDS = ["accountId", "seq", "day", "createdAt", "updatedAt"];
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const isObjectId = (value) => value?._bsontype === "ObjectId" || value instanceof mongoose.Types.ObjectId;
//NaN AND +-Infinity ARE NUMBERS TO typeof BUT NOT AMOUNTS: THEY WOULD POISON EVERY TOTAL
const isNumberOrNull = (value) => value === null || Number.isFinite(value);
const isEmptyDate = (value) => value === null || value === undefined || value === "";
const isPlainObject = (value) => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;

export const entryIdsHash = (entries) =>
  crypto
    .createHash("sha256")
    .update(
      entries
        .map((e) => e._id)
        .filter((id) => id !== undefined && id !== null)
        .map((id) => String(id))
        .sort()
        .join(",")
    )
    .digest("hex");

//THE BALANCE THE EMPLOYEE CONTROLLER SHOWS TODAY: THE LAST NON-SALARY ENTRY (A STORED null OR MISSING balance GIVES null, LIKE getEmployeeBalances)
export const legacyEmployeeBalance = (entries) => {
  const found = entries.findLast((e) => !e.salaryTransaction);
  return found ? (found.balance ?? null) : 0;
};

const sortKeys = (value) => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
};

//STABLE TEXT OF A VALUE (KEYS SORTED, RELAXED EJSON) TO COMPARE A ROW WITH ITS SOURCE ENTRY
export const canonical = (value) => EJSON.stringify(sortKeys(value), { relaxed: true });

const checkEntry = (entry, i, type, problems, notices, prefix) => {
  if (!isPlainObject(entry)) {
    problems.push(`${prefix} entry #${i} is not an object`);
    return;
  }
  if (!isNumberOrNull(entry.debit)) problems.push(`${prefix} entry #${i} has non-numeric debit`);
  if (!isNumberOrNull(entry.credit)) problems.push(`${prefix} entry #${i} has non-numeric credit`);
  //THE ROW KEEPS THE ENTRY'S _id AND TAKES ITS createdAt FROM IT, SO IT MUST BE AN ObjectId (A MISSING ONE IS REPORTED BY THE CALLER)
  if (entry._id !== undefined && entry._id !== null && !isObjectId(entry._id)) {
    problems.push(`${prefix} entry #${i} _id is not an ObjectId`);
  }
  if (entry.bill_id !== null && entry.bill_id !== undefined && !isObjectId(entry.bill_id)) {
    problems.push(`${prefix} entry #${i} bill_id is not an ObjectId`);
  }
  if (entry.orderId !== undefined && typeof entry.orderId !== "string") {
    problems.push(`${prefix} entry #${i} orderId is not a string`);
  }
  if (type === LedgerType.EMPLOYEES && entry.salaryTransaction !== undefined && typeof entry.salaryTransaction !== "boolean") {
    problems.push(`${prefix} entry #${i} salaryTransaction is not a boolean`);
  }
  for (const key of RESERVED_FIELDS) {
    if (Object.hasOwn(entry, key)) problems.push(`${prefix} entry #${i} has reserved field ${key}`);
  }
  if (isEmptyDate(entry.date)) {
    notices.push(`${prefix} empty date on entry #${i}`);
  } else {
    try {
      const day = toBusinessDay(entry.date);
      const isDayText = typeof entry.date === "string" && DAY_PATTERN.test(entry.date);
      const standard = entry.date instanceof Date || isDayText;
      //toBusinessDay KEEPS A YYYY-MM-DD TEXT AS IT IS, SO AN IMPOSSIBLE DAY (2026-02-30) WOULD BE STORED AND FILTERED ON
      if (isDayText && !moment(entry.date, "YYYY-MM-DD", true).isValid()) {
        problems.push(`${prefix} entry #${i} date "${entry.date}" is not a calendar date`);
      } else if (!standard) {
        notices.push(`${prefix} non-standard date "${entry.date}" -> ${day}`);
      }
    } catch {
      problems.push(`${prefix} entry #${i} has unreadable date "${entry.date}"`);
    }
  }
};

const sum = (entries, field) => entries.reduce((total, e) => total + (typeof e?.[field] === "number" ? e[field] : 0), 0);

export const buildReport = async () => {
  const problems = [];
  const notices = [];
  const summary = {};
  const accounts = [];

  for (const [type, { accountModel, txnModel, legacyField }] of Object.entries(ledgers)) {
    summary[type] = { accounts: 0, entries: 0, sumDebit: 0, sumCredit: 0 };
    const seenIds = new Map();
    const docs = await accountModel.collection
      .find({ [legacyField]: { $exists: true } }, { projection: { [legacyField]: 1 } })
      .toArray();

    for (const doc of docs) {
      const prefix = `${type} ${doc._id}:`;
      const raw = doc[legacyField];
      if (!Array.isArray(raw)) {
        problems.push(`${prefix} legacy field is not an array`);
        continue;
      }
      const entries = raw;
      const ids = [];
      entries.forEach((entry, i) => {
        checkEntry(entry, i, type, problems, notices, prefix);
        if (!isPlainObject(entry)) return;
        if (entry._id === undefined || entry._id === null) {
          problems.push(`${prefix} entry #${i} has no _id`);
          return;
        }
        ids.push(entry._id);
        const key = String(entry._id);
        if (seenIds.has(key)) {
          problems.push(`${prefix} duplicate entry _id ${key} (also in ${seenIds.get(key)})`);
        } else {
          seenIds.set(key, `${type} ${doc._id}`);
        }
      });

      const existing = await txnModel.collection.findOne(
        { $or: [{ accountId: doc._id }, { _id: { $in: ids } }] },
        { projection: { _id: 1 } }
      );
      if (existing) problems.push(`${prefix} already has rows in ${txnModel.collection.collectionName}`);

      const objects = entries.filter(isPlainObject);
      const row = {
        type,
        accountId: doc._id,
        count: entries.length,
        sumDebit: sum(objects, "debit"),
        sumCredit: sum(objects, "credit"),
        idsHash: entryIdsHash(objects),
      };
      if (type === LedgerType.EMPLOYEES) row.currentBalance = legacyEmployeeBalance(objects);
      accounts.push(row);

      summary[type].accounts += 1;
      summary[type].entries += row.count;
      summary[type].sumDebit += row.sumDebit;
      summary[type].sumCredit += row.sumCredit;
    }
  }

  const manifest = { createdAt: new Date().toISOString(), summary, accounts };
  return { summary, problems, notices, manifest };
};

//A MANIFEST READ BACK FROM ITS JSON FILE HOLDS THE ACCOUNT IDS AS TEXT
const toObjectId = (id) => (isObjectId(id) ? id : new mongoose.Types.ObjectId(String(id)));
const getLedger = (type) => {
  const ledger = ledgers[type];
  if (!ledger) throw new Error(`unknown ledger type ${type}`);
  return ledger;
};
const withoutAddedFields = (row) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => !RESERVED_FIELDS.includes(key)));

//NEWEST DAY FIRST, EMPTY DAYS (null) LAST
const compareDayDesc = (a, b) => {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? 1 : -1;
};
//THE ORDER THE PAGES SHOW A LEGACY ARRAY IN: BY DAY, NEWEST FIRST, AND WITHIN A DAY THE LATER ENTRY FIRST
const displayOrder = (entries) =>
  entries
    .map((entry, index) => ({ id: String(entry._id), day: toBusinessDay(entry.date), index }))
    .sort((a, b) => compareDayDesc(a.day, b.day) || b.index - a.index)
    .map(({ id }) => id);

//ONE ACCOUNT IN ONE TRANSACTION: COPY THE ENTRIES, READ THEM BACK AND COMPARE, THEN REMOVE THE LEGACY FIELD.
//ANY MISMATCH THROWS, WHICH ROLLS THE WHOLE ACCOUNT BACK. RETURNS false WHEN THE ACCOUNT WAS ALREADY MIGRATED
const migrateAccount = async (session, row, afterInsert) => {
  const { accountModel, txnModel, legacyField } = getLedger(row.type);
  const accountColl = accountModel.collection;
  const txnColl = txnModel.collection;
  const _id = toObjectId(row.accountId);
  let migrated = false;

  await session.withTransaction(async () => {
    migrated = false;
    const doc = await accountColl.findOne(
      { _id, [legacyField]: { $exists: true } },
      { session, projection: { [legacyField]: 1 } }
    );
    if (!doc) return;
    const entries = doc[legacyField];
    const n = entries.length;
    if (entryIdsHash(entries) !== row.idsHash) throw new Error("changed since report");

    const rows = entries.map((e, i) => ({
      ...e,
      accountId: _id,
      seq: i + 1,
      day: toBusinessDay(e.date),
      createdAt: e._id.getTimestamp(),
      updatedAt: e._id.getTimestamp(),
    }));
    if (n) await txnColl.insertMany(rows, { session });

    const back = await txnColl.find({ accountId: _id }, { session }).sort({ seq: 1 }).toArray();
    if (back.length !== n) throw new Error(`read back ${back.length} rows, expected ${n}`);
    back.forEach((saved, i) => {
      if (canonical(withoutAddedFields(saved)) !== canonical(entries[i])) {
        throw new Error(`row seq ${i + 1} differs from entry #${i}`);
      }
    });

    const shown = await txnColl
      .find({ accountId: _id }, { session, projection: { _id: 1 } })
      .sort({ day: -1, seq: -1 })
      .toArray();
    if (shown.map((r) => String(r._id)).join(",") !== displayOrder(entries).join(",")) {
      throw new Error("display order differs from the legacy array");
    }

    if (row.type === LedgerType.EMPLOYEES) {
      const balance = (await getEmployeeBalances([_id], { session })).get(String(_id));
      const expected = legacyEmployeeBalance(entries);
      if (balance !== expected) throw new Error(`current balance ${balance}, expected ${expected}`);
    }

    await afterInsert?.(row.type, _id);

    //THE DRIVER UPDATE LEAVES THE ACCOUNT'S updatedAt ALONE
    const result = await accountColl.updateOne(
      { _id, [legacyField]: { $size: n } },
      { $unset: { [legacyField]: "" }, $set: { txn_seq: n } },
      { session }
    );
    if (result.modifiedCount !== 1) throw new Error(`legacy field not removed (modified ${result.modifiedCount})`);
    migrated = true;
  });
  return migrated;
};

//RUNS THE REPORT FIRST AND WRITES NOTHING IF IT HAS PROBLEMS. limit CAPS HOW MANY ACCOUNTS THIS RUN MIGRATES.
//afterInsert(type, accountId) RUNS AFTER THE ROWS ARE INSERTED AND BEFORE THE LEGACY FIELD IS REMOVED (FOR TESTS)
export const applyMigration = async ({ manifest, limit, afterInsert } = {}) => {
  const report = await buildReport();
  if (report.problems.length) throw new Error(`Migration blocked: ${report.problems.length} problems`);
  for (const { txnModel } of Object.values(ledgers)) {
    await txnModel.createIndexes();
  }

  const accounts = (manifest ?? report.manifest).accounts;
  const session = await mongoose.startSession();
  let migrated = 0;
  try {
    for (const row of accounts) {
      if (limit !== undefined && migrated >= limit) break;
      try {
        if (await migrateAccount(session, row, afterInsert)) migrated += 1;
      } catch (error) {
        throw new Error(`${row.type} ${row.accountId}: ${error.message}`, { cause: error });
      }
    }
  } finally {
    await session.endSession();
  }
  return { migrated };
};

//CHECKS THE STORED ROWS AGAINST A MANIFEST (IN MEMORY OR READ BACK FROM ITS JSON FILE). READ-ONLY.
//SUMS ARE COMPARED EXACTLY: THEY ARE RECOMPUTED WITH THE MANIFEST'S OWN sum() OVER THE ROWS IN seq ORDER (THE LEGACY
//ARRAY ORDER), AND PER TYPE IN MANIFEST ROW ORDER, SO THE SAME ADDITIONS IN THE SAME ORDER GIVE THE SAME DOUBLE.
//MONGO $sum IS NOT USED: ITS COMPENSATED SUMMATION DIFFERS FROM PLAIN ADDITION ON LARGE TOTALS
export const verifyMigration = async (manifest) => {
  const failures = [];
  const employeeRows = [];
  const typeTotals = Object.fromEntries(
    Object.keys(ledgers).map((type) => [type, { entries: 0, sumDebit: 0, sumCredit: 0, listedRows: 0 }])
  );

  for (const row of manifest.accounts) {
    const prefix = `${row.type} ${row.accountId}:`;
    const ledger = ledgers[row.type];
    if (!ledger) {
      failures.push(`${prefix} unknown ledger type`);
      continue;
    }
    const accountId = toObjectId(row.accountId);
    const rows = await ledger.txnModel.collection
      .find({ accountId }, { projection: { _id: 1, seq: 1, debit: 1, credit: 1 } })
      .sort({ seq: 1 })
      .toArray();
    const count = rows.length;
    const sumDebit = sum(rows, "debit");
    const sumCredit = sum(rows, "credit");
    const totals = typeTotals[row.type];
    totals.entries += count;
    totals.sumDebit += sumDebit;
    totals.sumCredit += sumCredit;
    totals.listedRows += row.count;
    if (count !== row.count) failures.push(`${prefix} row count ${count}, expected ${row.count}`);
    if (sumDebit !== row.sumDebit) failures.push(`${prefix} debit sum ${sumDebit}, expected ${row.sumDebit}`);
    if (sumCredit !== row.sumCredit) failures.push(`${prefix} credit sum ${sumCredit}, expected ${row.sumCredit}`);
    if (entryIdsHash(rows) !== row.idsHash) failures.push(`${prefix} row ids differ from the manifest`);
    //THE UNIQUE { accountId, seq } INDEX MAKES 1..count CONTIGUOUS
    if (count > 0 && (rows[0].seq !== 1 || rows[count - 1].seq !== row.count)) {
      failures.push(`${prefix} seq runs ${rows[0].seq}..${rows[count - 1].seq}, expected 1..${row.count}`);
    }
    const account = await ledger.accountModel.collection.findOne({ _id: accountId }, { projection: { txn_seq: 1 } });
    if (!account) failures.push(`${prefix} account not found`);
    else if (account.txn_seq !== row.count) failures.push(`${prefix} txn_seq ${account.txn_seq}, expected ${row.count}`);
    if (row.type === LedgerType.EMPLOYEES) employeeRows.push(row);
  }

  if (employeeRows.length) {
    const balances = await getEmployeeBalances(employeeRows.map((row) => row.accountId));
    for (const row of employeeRows) {
      const balance = balances.get(String(row.accountId));
      if (balance !== row.currentBalance) {
        failures.push(`${row.type} ${row.accountId}: current balance ${balance}, expected ${row.currentBalance}`);
      }
    }
  }

  for (const { type, count } of await findPendingLegacyAccounts()) {
    failures.push(`${type}: ${count} accounts still have the legacy field`);
  }

  for (const [type, { accountModel, txnModel }] of Object.entries(ledgers)) {
    const txnColl = txnModel.collection;
    const accountIds = await txnColl.distinct("accountId");
    const existing = await accountModel.collection
      .find({ _id: { $in: accountIds } }, { projection: { _id: 1 } })
      .toArray();
    const known = new Set(existing.map((a) => String(a._id)));
    const orphans = accountIds.filter((id) => !known.has(String(id)));
    if (orphans.length) {
      failures.push(`${type}: rows of ${orphans.length} accounts that do not exist (${orphans.slice(0, 5).join(", ")})`);
    }

    const expected = manifest.summary?.[type];
    if (!expected) {
      failures.push(`${type}: missing from the manifest summary`);
      continue;
    }
    const listed = manifest.accounts.filter((row) => row.type === type).length;
    if (listed !== expected.accounts) failures.push(`${type}: manifest lists ${listed} accounts, its summary ${expected.accounts}`);
    const totals = typeTotals[type];
    //CATCHES ROWS THAT BELONG TO NO MANIFEST ACCOUNT
    const stored = await txnColl.countDocuments({});
    if (stored !== totals.listedRows) {
      failures.push(`${type}: ${stored} rows in the collection, the manifest accounts hold ${totals.listedRows}`);
    }
    if (totals.entries !== expected.entries) failures.push(`${type}: ${totals.entries} rows in total, expected ${expected.entries}`);
    if (totals.sumDebit !== expected.sumDebit) failures.push(`${type}: debit sum ${totals.sumDebit}, expected ${expected.sumDebit}`);
    if (totals.sumCredit !== expected.sumCredit) failures.push(`${type}: credit sum ${totals.sumCredit}, expected ${expected.sumCredit}`);
  }

  return { ok: failures.length === 0, failures };
};
