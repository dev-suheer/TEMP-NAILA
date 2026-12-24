import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import { buyerFields, sellerFields } from "./helpers/fixtures.js";
import { toBusinessDay } from "../utils/ledgerDates.js";
import { BuyersModel } from "../models/BuyersModel.js";
import { SellersModel } from "../models/sellers/SellersModel.js";
import { addEntries, removeEntries, findEntry, ledgers } from "../services/AccountLedgerService.js";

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

test("toBusinessDay buckets by Karachi day", () => {
  assert.equal(toBusinessDay("2026-03-05"), "2026-03-05");
  assert.equal(toBusinessDay(new Date("2026-03-04T20:00:00.000Z")), "2026-03-05"); // 01:00 PKT
  assert.equal(toBusinessDay(new Date("2026-03-05T18:59:59.000Z")), "2026-03-05"); // 23:59 PKT
  assert.equal(toBusinessDay("2026-03-05T10:00:00.000Z"), "2026-03-05");
  for (const empty of [null, undefined, ""]) assert.equal(toBusinessDay(empty), null);
  assert.throws(() => toBusinessDay("not a date"), /Invalid ledger date/);
});

test("addEntries refuses to write without a session", async () => {
  const [buyer] = await BuyersModel.create([buyerFields()]);
  await assert.rejects(
    addEntries("buyers", buyer._id, [{ date: "2026-03-05", particular: "x", balance: 0 }], {}),
    /requires a session/
  );
});

test("addEntries numbers rows in order and sets day", async () => {
  const [buyer] = await BuyersModel.create([buyerFields()]);
  const [seller] = await SellersModel.create([sellerFields()]);

  const first = await inTxn((session) =>
    addEntries(
      "buyers",
      buyer._id,
      [
        { date: "2026-03-05", particular: "a", balance: 10 },
        { date: "2026-03-04T20:00:00.000Z", particular: "b", balance: 20 },
      ],
      { session }
    )
  );
  const second = await inTxn((session) =>
    addEntries("buyers", buyer._id, [{ date: "2026-03-06", particular: "c", balance: 30 }], { session })
  );

  assert.deepEqual([...first, ...second].map((r) => r.seq), [1, 2, 3]);
  assert.ok(first[0]._id);
  assert.equal(first[0].day, "2026-03-05");
  assert.equal(first[1].day, "2026-03-05");
  assert.equal(first[0].debit, 0);
  assert.equal((await BuyersModel.findById(buyer._id)).txn_seq, 3);
  const stored = await ledgers.buyers.txnModel.find({ accountId: buyer._id }).sort({ seq: 1 }).lean();
  assert.deepEqual(stored.map((r) => r.particular), ["a", "b", "c"]);
  assert.equal(stored[0].day, "2026-03-05");

  const [sellerRow] = await inTxn((session) =>
    addEntries("sellers", seller._id, [{ date: "2026-03-05", particular: "s", balance: 1 }], { session })
  );
  assert.equal(sellerRow.debit, null);
  assert.equal(sellerRow.credit, null);
  assert.equal(sellerRow.day, "2026-03-05");
});

test("addEntries throws when the account does not exist", async () => {
  await assert.rejects(
    inTxn((session) =>
      addEntries("buyers", new mongoose.Types.ObjectId(), [{ date: "2026-03-05", particular: "x", balance: 0 }], { session })
    ),
    /Account not found/
  );
});

test("concurrent writes to one account get distinct seqs", async () => {
  const [buyer] = await BuyersModel.create([buyerFields()]);
  const write = (label) =>
    inTxn((session) =>
      addEntries("buyers", buyer._id, [{ date: "2026-03-05", particular: label, balance: 0 }], { session })
    );
  await Promise.all([write("one"), write("two")]);
  const rows = await ledgers.buyers.txnModel.find({ accountId: buyer._id }).lean();
  assert.deepEqual(rows.map((r) => r.seq).sort(), [1, 2]);
  assert.equal((await BuyersModel.findById(buyer._id)).txn_seq, 2);
});

test("removeEntries and findEntry accept string ids", async () => {
  const [seller] = await SellersModel.create([sellerFields()]);
  const billA = new mongoose.Types.ObjectId();
  const billB = new mongoose.Types.ObjectId();
  await inTxn((session) =>
    addEntries(
      "sellers",
      seller._id,
      [
        { date: "2026-03-05", particular: "a1", balance: 1, bill_id: billA },
        { date: "2026-03-05", particular: "a2", balance: 2, bill_id: billA },
        { date: "2026-03-05", particular: "b1", balance: 3, bill_id: billB },
      ],
      { session }
    )
  );

  const removed = await inTxn((session) =>
    removeEntries("sellers", seller._id.toString(), { bill_id: billA.toString() }, { session })
  );
  assert.equal(removed.length, 2);

  const remaining = await ledgers.sellers.txnModel.find({ accountId: seller._id }).lean();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].bill_id.toString(), billB.toString());

  const found = await findEntry("sellers", seller._id.toString(), { _id: remaining[0]._id.toString() });
  assert.equal(found.particular, "b1");
  assert.equal(await findEntry("sellers", seller._id, { _id: removed[0]._id.toString() }), null);
});

test("removeEntries refuses to run without a session", async () => {
  const [seller] = await SellersModel.create([sellerFields()]);
  await assert.rejects(removeEntries("sellers", seller._id, {}, {}), /requires a session/);
});
