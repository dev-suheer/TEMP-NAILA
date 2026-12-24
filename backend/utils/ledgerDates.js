import moment from "moment-timezone";

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const toBusinessDay = (value) => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string" && DAY_PATTERN.test(value)) return value;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ledger date: ${value}`);
  }
  return moment(parsed).tz("Asia/Karachi").format("YYYY-MM-DD");
};
