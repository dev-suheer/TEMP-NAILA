import moment from "moment-timezone";

export const TIME_ZONE = "Asia/Karachi";

export const A4 = { width: 595.28, height: 841.89 };

export const INK = "#111111";
export const MUTED = "#555555";
export const RULE = "#D4D4D4";

export const FONT = "Helvetica";
export const FONT_BOLD = "Helvetica-Bold";

const toNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};

const AMOUNT_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

export const formatAmount = (value) => {
  const number = toNumber(value);
  return number === 0 ? "" : AMOUNT_FORMAT.format(number);
};

export const formatMoney = (value) => AMOUNT_FORMAT.format(toNumber(value));

export const formatDay = (day) => {
  const date = moment(day, "YYYY-MM-DD", true);
  return date.isValid() ? date.format("DD MMM YYYY") : "–";
};

export const toText = (value) => (value === undefined || value === null ? "" : String(value));

export const fitText = (doc, value, width) => {
  const text = toText(value);
  if (doc.widthOfString(text) <= width) return text;
  let end = text.length;
  while (end > 0 && doc.widthOfString(`${text.slice(0, end)}…`) > width) end -= 1;
  return `${text.slice(0, end)}…`;
};

export const docToBuffer = (doc) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
