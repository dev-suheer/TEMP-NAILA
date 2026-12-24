import mongoose from "mongoose";

const financialDetails = new mongoose.Schema({
  total_debit: {
    type: Number,
    default:0,
  },
  total_credit: {
    type: Number,
    required: [true, "Paid Credit is required"],
  },
  total_balance: {
    type: Number,
    required: [true, "Total Balance value is required"],
  },
  status: {
    type: String,
    enum: ["Paid", "Unpaid","Advance Paid"],
  },
});

const SellersSchema = new mongoose.Schema({
  bill_no: {
    type: String,
    required: [true, "Bill Number is required"],
  },
  name: {
    type: String,
    required: [true, "Name Value is required"],
  },
  phone: {
    type: String,
    required: [true, "Phone value is required"],
  },
  date: {
    type: String,
    required: [true, "Date value is required"],
  },
  payment_Method: {
    type: String,
  },
  seller_stock_category : {
    type: String,
    required:[true,'Seller Stock Category Required'],
    enum:['Base','Lace','Bag/box','Accessories','Suits']
  },
  category: {
    type: String,
    required: [true, "category Value is required"],
  },
  quantity: {
    type: Number,
    required: [true, "Quantity Value is required"],
  },
  rate: {
    type: Number,
    required: [true, "Rate Value is required"],
  },
  total: {
    type: Number,
    required: [true, "Numnber Value is required"],
  },
  virtual_account: financialDetails,
  txn_seq: { type: Number, default: 0 },
},
{timestamps:true});

SellersSchema.index({ seller_stock_category: 1, "virtual_account.status": -1, createdAt: -1 });
SellersSchema.index({ seller_stock_category: 1, name: 1 });

export const SellersModel = mongoose.model("Sellers", SellersSchema);
