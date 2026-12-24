import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startTestDb, stopTestDb, clearTestDb } from "./helpers/db.js";
import { callHandler } from "./helpers/http.js";
import { processAccountFields, pictureAccountFields } from "./helpers/fixtures.js";
import { processBillsModel } from "../models/Process/ProcessBillsModel.js";
import { PicruresAccountModel } from "../models/Process/PicturesModel.js";
import { listEntries, listEntriesHandler, LedgerType } from "../services/AccountLedgerService.js";
import {
  claimProcessAccount,
  deleteClaimProcessAccount,
  markAsPaid,
  applyDiscountOnProcessAccount,
} from "../controllers/Process/ProcessBillsController.js";
import { applyPackingPenalties, reversePackingPenalties } from "../controllers/Process/B_PairController.js";

before(startTestDb);
afterEach(clearTestDb);
after(stopTestDb);

const owing = { total_debit: 1000, total_credit: 200, total_balance: -800, status: "Unpaid" };

const seedProcess = async () => {
  const [account] = await processBillsModel.create([processAccountFields({ virtual_account: owing })]);
  return account;
};
const seedPicture = async () => {
  const [account] = await PicruresAccountModel.create([pictureAccountFields({ virtual_account: owing })]);
  return account;
};
const rows = async (type, account) => (await listEntries(type, account._id, {})).transactions;

test("claim in adds a credit row matching the new balance", async () => {
  const account = await seedProcess();
  const res = await callHandler(claimProcessAccount, {
    body: { id: String(account._id), category: "Process", amount: 100, note: "late fee", claimCategory: "Calim In" },
  });
  assert.equal(res.status, 200);
  const list = await rows(LedgerType.PROCESS, account);
  assert.equal(list.length, 1);
  const fresh = await processBillsModel.findById(account._id);
  assert.equal(list[0].orderId, "claim_entry");
  assert.equal(list[0].credit, 100);
  assert.equal(list[0].debit, 0);
  assert.equal(list[0].particular, "late fee");
  assert.equal(list[0].balance, fresh.virtual_account.total_balance);
  assert.equal(list[0].balance, -700);
});

test("deleting that claim by string id restores totals", async () => {
  const account = await seedProcess();
  await callHandler(claimProcessAccount, {
    body: { id: String(account._id), category: "Process", amount: 100, note: "late fee", claimCategory: "Calim In" },
  });
  const [row] = await rows(LedgerType.PROCESS, account);
  const res = await callHandler(deleteClaimProcessAccount, {
    body: { id: String(account._id), category: "Process", transactionId: row._id.toString() },
  });
  assert.equal(res.status, 200);
  assert.equal((await rows(LedgerType.PROCESS, account)).length, 0);
  const fresh = await processBillsModel.findById(account._id);
  assert.equal(fresh.virtual_account.total_debit, 1000);
  assert.equal(fresh.virtual_account.total_credit, 200);
  assert.equal(fresh.virtual_account.total_balance, -800);
});

test("deleting an unknown claim answers 404", async () => {
  const account = await seedProcess();
  const res = await callHandler(deleteClaimProcessAccount, {
    body: { id: String(account._id), category: "Process", transactionId: String(new mongoose.Types.ObjectId()) },
  });
  assert.equal(res.status, 404);
});

test("mark as paid on a pictures account", async () => {
  const account = await seedPicture();
  const res = await callHandler(markAsPaid, { body: { id: String(account._id), category: "Pictures" } });
  assert.equal(res.status, 200);
  const list = await rows(LedgerType.PICTURES, account);
  assert.equal(list.length, 1);
  assert.equal(list[0].particular, "Account marked as paid");
  assert.equal(list[0].balance, 0);
  assert.equal(list[0].credit, 200);
  assert.equal(list[0].debit, 1000);
  const fresh = await PicruresAccountModel.findById(account._id);
  assert.equal(fresh.virtual_account.status, "Paid");
  assert.equal(fresh.virtual_account.total_balance, 0);
});

test("discount adds a debit row", async () => {
  const [account] = await processBillsModel.create([
    processAccountFields({ virtual_account: { total_debit: 0, total_credit: 500, total_balance: 500, status: "Unpaid" } }),
  ]);
  const res = await callHandler(applyDiscountOnProcessAccount, {
    body: { id: String(account._id), category: "Process", amount: 50 },
  });
  assert.equal(res.status, 200);
  const list = await rows(LedgerType.PROCESS, account);
  assert.equal(list.length, 1);
  assert.equal(list[0].particular, "Discount Entry");
  assert.equal(list[0].debit, 50);
  assert.equal(list[0].balance, 450);
});

test("B-Pair penalty entry id points at the ledger row and reverses cleanly", async () => {
  const account = await seedProcess();
  const session = await mongoose.startSession();
  let penalties;
  try {
    await session.withTransaction(async () => {
      penalties = await applyPackingPenalties({
        parties: [
          {
            account_id: account._id,
            partyName: account.partyName,
            process_step: "Cutting",
            process_id: new mongoose.Types.ObjectId(),
            quantity: 2,
            labour_quantity: 0,
            rate: 0,
            penalty_amount: 150,
            additional_cost: 0,
            total_penalty: 150,
          },
        ],
        serial_No: "1",
        Manual_No: "2",
        design_no: "3",
        session,
      });
    });
  } finally {
    await session.endSession();
  }
  const list = await rows(LedgerType.PROCESS, account);
  assert.equal(list.length, 1);
  assert.equal(String(list[0]._id), String(penalties[0].entry_id));
  assert.equal(list[0].debit, 150);
  assert.equal(list[0].orderId, "b_pair_penalty");

  const session2 = await mongoose.startSession();
  try {
    await session2.withTransaction(() => reversePackingPenalties(penalties, session2));
  } finally {
    await session2.endSession();
  }
  assert.equal((await rows(LedgerType.PROCESS, account)).length, 0);
  const fresh = await processBillsModel.findById(account._id);
  assert.equal(fresh.virtual_account.total_debit, 1000);
  assert.equal(fresh.virtual_account.total_balance, -800);
});

test("transactions endpoint returns the page shape", async () => {
  const account = await seedProcess();
  await callHandler(claimProcessAccount, {
    body: { id: String(account._id), category: "Process", amount: 100, note: "n", claimCategory: "Calim In" },
  });
  const res = await callHandler(listEntriesHandler(LedgerType.PROCESS), {
    params: { id: String(account._id) },
    query: { limit: "30" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(
    Object.keys(res.body).sort(),
    ["limit", "page", "totalPages", "totalRecords", "totals", "transactions"]
  );
  assert.equal(res.body.transactions.length, 1);
});
