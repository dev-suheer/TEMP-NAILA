import mongoose from "mongoose";
import { toBusinessDay } from "../../utils/ledgerDates.js";

// Each schema copies the legacy embedded entry schema field for field and adds
// accountId, seq and day. Legacy fields stay on the account schemas until the
// cleanup task removes them.

const ledgerFields = (accountRef) => ({
  accountId: {
    type: mongoose.Types.ObjectId,
    required: [true, "Account ID is required"],
    ref: accountRef,
  },
  seq: {
    type: Number,
    required: [true, "Sequence is required"],
  },
  day: {
    type: String,
    default: null,
  },
});

const buildSchema = (accountRef, entryFields) => {
  const schema = new mongoose.Schema(
    { ...entryFields, ...ledgerFields(accountRef) },
    { timestamps: true }
  );
  schema.pre("validate", function (next) {
    try {
      this.day = toBusinessDay(this.date);
      next();
    } catch (err) {
      next(err);
    }
  });
  schema.index({ accountId: 1, seq: 1 }, { unique: true });
  schema.index({ accountId: 1, day: -1, seq: -1 });
  return schema;
};

const buyerSchema = buildSchema("Buyers", {
  date: { type: Date, required: [true, "Date is required"] },
  particular: { type: String, required: [true, "Particular is required"] },
  debit: { type: Number, default: 0 },
  credit: { type: Number, default: 0 },
  balance: { type: Number, required: [true, "Balance value is required"] },
  bill_id: { type: mongoose.Types.ObjectId, default: null },
});
buyerSchema.index({ accountId: 1, bill_id: 1 });

const sellerSchema = buildSchema("Sellers", {
  date: { type: String, required: [true, "Date is required"] },
  particular: { type: String, required: [true, "Particular is required"] },
  debit: { type: Number, default: null },
  credit: { type: Number, default: null },
  balance: { type: Number, required: [true, "Balance value is required"] },
  bill_id: { type: mongoose.Types.ObjectId, default: null },
});
sellerSchema.index({ accountId: 1, bill_id: 1 });

const processEntryFields = {
  date: { type: String, required: [true, "Date is required"] },
  particular: { type: String, required: [true, "Particular is required"] },
  debit: { type: Number, default: 0 },
  credit: { type: Number, default: 0 },
  balance: { type: Number, required: [true, "Balance value is required"] },
  orderId: { type: String },
  bill_id: { type: mongoose.Types.ObjectId },
};

const processSchema = buildSchema("Process Bills", processEntryFields);
processSchema.index({ accountId: 1, bill_id: 1 });
processSchema.index({ accountId: 1, orderId: 1 });

const pictureSchema = buildSchema("Pictures Accounts", processEntryFields);
pictureSchema.index({ accountId: 1, bill_id: 1 });
pictureSchema.index({ accountId: 1, orderId: 1 });

const employeeSchema = buildSchema("Employ", {
  date: { type: String, default: null },
  particular: { type: String, default: null },
  balance: { type: Number, default: null },
  debit: { type: Number, default: null },
  credit: { type: Number, default: null },
  salaryTransaction: { type: Boolean, default: false },
  reversed: { type: Boolean, default: false },
  payment_Method: { type: String, default: "" },
  over_time: { type: Number, default: 0 },
  leaves: { type: Number, default: 0 },
  branchId: { type: String, default: null },
});
employeeSchema.index({ accountId: 1, salaryTransaction: 1, seq: -1 });

export const BuyerTransactionsModel = mongoose.model("BuyerTransactions", buyerSchema);
export const SellerTransactionsModel = mongoose.model("SellerTransactions", sellerSchema);
export const ProcessAccountTransactionsModel = mongoose.model("ProcessAccountTransactions", processSchema);
export const PictureAccountTransactionsModel = mongoose.model("PictureAccountTransactions", pictureSchema);
export const EmployeeTransactionsModel = mongoose.model("EmployeeTransactions", employeeSchema);
