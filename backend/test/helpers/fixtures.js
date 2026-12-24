import mongoose from "mongoose";

let counter = 0;
const unique = () => ++counter;

const virtualAccount = () => ({ total_debit: 0, total_credit: 0, total_balance: 0, status: "Unpaid" });

export const buyerFields = (o = {}) => ({
  branchId: new mongoose.Types.ObjectId(),
  serialNumber: `B-${unique()}`,
  autoSN: unique(),
  name: "Buyer",
  city: "Lahore",
  cargo: "TCS",
  phone: "03000000000",
  date: new Date("2026-03-05T00:00:00.000Z"),
  bill_by: "Admin",
  payment_Method: "Cash",
  discount: 0,
  virtual_account: virtualAccount(),
  ...o,
});

export const sellerFields = (o = {}) => ({
  bill_no: `S-${unique()}`,
  name: "Seller",
  phone: "03000000000",
  date: "2026-03-05",
  payment_Method: "Cash",
  seller_stock_category: "Base",
  category: "Base",
  quantity: 1,
  rate: 1,
  total: 1,
  virtual_account: virtualAccount(),
  ...o,
});

export const processAccountFields = (o = {}) => ({
  process_Category: "Embroidery",
  partyName: `Party ${unique()}`,
  date: "2026-03-05",
  design_no: "D1",
  serial_No: `P-${unique()}`,
  Manual_No: "M1",
  virtual_account: virtualAccount(),
  ...o,
});

export const pictureAccountFields = (o = {}) => ({
  partyName: `Pictures Party ${unique()}`,
  date: "2026-03-05",
  design_no: "D1",
  serial_No: `PA-${unique()}`,
  virtual_account: virtualAccount(),
  ...o,
});

export const employeeFields = (o = {}) => ({
  name: `Employee ${unique()}`,
  father_Name: "Father",
  CNIC: "00000-0000000-0",
  phone_number: 3000000000,
  address: "Address",
  father_phone_number: 3000000001,
  last_work_place: "None",
  designation: "Tailor",
  salary: 30000,
  joininig_date: "2026-01-01",
  ...o,
});
