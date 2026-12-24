import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server-core";
// Registers the account and transaction models so createIndexes covers them.
import "../../services/AccountLedgerService.js";

let replSet;

export const startTestDb = async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri(), { dbName: "ledger_test" });
  for (const model of Object.values(mongoose.models)) {
    await model.createIndexes();
  }
};

export const stopTestDb = async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
  replSet = undefined;
};

export const clearTestDb = async () => {
  for (const model of Object.values(mongoose.models)) {
    await model.deleteMany({});
  }
};
