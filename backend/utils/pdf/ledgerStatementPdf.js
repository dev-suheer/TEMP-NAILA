import PDFDocument from "pdfkit";
import moment from "moment-timezone";
import {
  A4,
  FONT,
  FONT_BOLD,
  INK,
  MUTED,
  RULE,
  TIME_ZONE,
  fitText,
  formatAmount,
  formatDay,
  formatMoney,
  toText,
} from "./common.js";

const MARGIN = { top: 36, side: 39, bottom: 30 };
const WIDTH = A4.width - MARGIN.side * 2;
const FOOTER_HEIGHT = 20;
const CONTENT_BOTTOM = A4.height - MARGIN.bottom - FOOTER_HEIGHT - 8;
const SIZE = { brand: 14, title: 10, small: 9, value: 10, figure: 13 };
const CELL_PAD_X = 6;
const ROW_PAD_Y = 4.5;
const HEAD_PAD_Y = 5.25;

const COLUMNS = [
  { heading: "Date", share: 0.16, align: "left" },
  { heading: "Particular", share: 0.36, align: "left" },
  { heading: "Credit", share: 0.16, align: "right" },
  { heading: "Debit", share: 0.16, align: "right" },
  { heading: "Balance", share: 0.16, align: "right" },
];
let columnX = MARGIN.side;
for (const column of COLUMNS) {
  column.x = columnX;
  column.width = WIDTH * column.share;
  column.textWidth = column.width - CELL_PAD_X * 2;
  columnX += column.width;
}
const PARTICULAR = COLUMNS[1];

const keepTogether = (text) => text.replace(/ /g, "\u00A0");

const yieldToServer = () => new Promise((resolve) => setImmediate(resolve));


export const layoutStatement = (rowHeights, firstPageSpace, pageSpace) => {
  const pages = [[]];
  let space = firstPageSpace;
  rowHeights.forEach((height, index) => {
    const page = pages[pages.length - 1];
    if (height > space && (page.length > 0 || pages.length === 1)) {
      pages.push([]);
      space = pageSpace;
    }
    pages[pages.length - 1].push(index);
    space -= height;
  });
  return pages;
};

const rule = (doc, y, color, lineWidth) => {
  doc.save().moveTo(MARGIN.side, y).lineTo(MARGIN.side + WIDTH, y).lineWidth(lineWidth).strokeColor(color).stroke().restore();
};

const periodLabel = (period) => {
  if (!period) return "All entries";
  if (period.from === period.to) return formatDay(period.from);
  return `${formatDay(period.from)} – ${formatDay(period.to)}`;
};

const drawTop = (doc, statement, generatedAt) => {
  const { account, period, rows, opening, closing, totals } = statement;
  let y = MARGIN.top;

  doc.font(FONT_BOLD).fontSize(SIZE.brand).fillColor(INK);
  doc.text("NAILA ARTS", MARGIN.side, y, { characterSpacing: 0.56, lineBreak: false });
  const brandHeight = doc.currentLineHeight();
  doc.font(FONT).fontSize(SIZE.title).fillColor(MUTED);
  doc.text("Account statement", MARGIN.side, y + brandHeight + 1.5, { lineBreak: false });
  const headerBottom = y + brandHeight + 1.5 + doc.currentLineHeight();
  doc.fontSize(SIZE.small);
  doc.text(`Generated ${generatedAt.format("DD MMM YYYY, h:mm A")}`, MARGIN.side, headerBottom - doc.currentLineHeight(), {
    width: WIDTH,
    align: "right",
    lineBreak: false,
  });
  y = headerBottom + 10.5;
  rule(doc, y, INK, 1.5);
  y += 0.75 + 13.5;

  const details = [
    ["Account", account.name],
    ["Account type", account.typeLabel],
    ["Period", periodLabel(period)],
  ];
  const detailWidth = (WIDTH - 24) / 3;
  doc.font(FONT).fontSize(SIZE.small);
  const labelHeight = doc.currentLineHeight();
  doc.font(FONT_BOLD).fontSize(SIZE.value);
  const valueHeight = Math.max(...details.map(([, value]) => doc.heightOfString(toText(value), { width: detailWidth })));
  details.forEach(([label, value], index) => {
    const x = MARGIN.side + index * (detailWidth + 12);
    doc.font(FONT).fontSize(SIZE.small).fillColor(MUTED).text(label, x, y, { lineBreak: false });
    doc.font(FONT_BOLD).fontSize(SIZE.value).fillColor(INK).text(toText(value), x, y + labelHeight + 2, { width: detailWidth });
  });
  y += labelHeight + 2 + valueHeight + 9;
  y += doc.currentLineHeight() + 15;

  const boxes = [
    { label: `Opening balance · ${period ? keepTogether(formatDay(period.from)) : "start"}`, value: formatMoney(opening) },
    { label: "Total credit", value: formatMoney(totals.credit) },
    { label: "Total debit", value: formatMoney(totals.debit) },
    {
      label: `Closing balance · ${keepTogether(period ? formatDay(period.to) : generatedAt.format("DD MMM YYYY"))}`,
      value: formatMoney(closing),
      strong: true,
    },
  ];
  const boxWidth = (WIDTH - 7.5 * 3) / 4;
  const boxInner = boxWidth - 21;
  doc.font(FONT).fontSize(SIZE.small);
  const boxLabelHeight = Math.max(...boxes.map((box) => doc.heightOfString(box.label, { width: boxInner })));
  doc.font(FONT_BOLD).fontSize(SIZE.figure);
  const figureHeight = doc.currentLineHeight();
  const boxHeight = 9 + boxLabelHeight + 3 + figureHeight + 9;
  boxes.forEach((box, index) => {
    const x = MARGIN.side + index * (boxWidth + 7.5);
    doc.save().rect(x, y, boxWidth, boxHeight)
      .lineWidth(box.strong ? 1 : 0.75).strokeColor(box.strong ? INK : RULE).stroke().restore();
    doc.font(FONT).fontSize(SIZE.small).fillColor(MUTED).text(box.label, x + 10.5, y + 9, { width: boxInner });
    doc.font(FONT_BOLD).fontSize(SIZE.figure).fillColor(INK);
    doc.text(fitText(doc, box.value, boxInner), x + 10.5, y + 9 + boxLabelHeight + 3, { lineBreak: false });
  });
  y += boxHeight + 13.5;

  const count = rows.length;
  doc.font(FONT).fontSize(SIZE.small).fillColor(MUTED);
  doc.text(`${count.toLocaleString("en-US")} ${count === 1 ? "entry" : "entries"} in this period`, MARGIN.side, y, { lineBreak: false });
  return y + doc.currentLineHeight() + 6;
};

const headerRowHeight = (doc) => {
  doc.font(FONT_BOLD).fontSize(SIZE.small);
  return HEAD_PAD_Y * 2 + doc.currentLineHeight();
};

const drawTableHeader = (doc, y) => {
  const height = headerRowHeight(doc);
  rule(doc, y, INK, 0.75);
  doc.fillColor(INK);
  for (const column of COLUMNS) {
    doc.text(column.heading, column.x + CELL_PAD_X, y + HEAD_PAD_Y, { width: column.textWidth, align: column.align, lineBreak: false });
  }
  rule(doc, y + height, INK, 0.75);
  return y + height;
};

const measureRows = async (doc, rows) => {
  doc.font(FONT).fontSize(SIZE.small);
  const lineHeight = doc.currentLineHeight();
  const heights = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    const text = toText(rows[i].particular);
    const textHeight = doc.widthOfString(text) <= PARTICULAR.textWidth
      ? lineHeight
      : Math.max(lineHeight, doc.heightOfString(text, { width: PARTICULAR.textWidth }));
    heights[i] = ROW_PAD_Y * 2 + textHeight;
    if (i % 2000 === 1999) await yieldToServer();
  }
  return heights;
};

const drawRow = (doc, row, y, height) => {
  const values = [formatDay(row.day), toText(row.particular), formatAmount(row.credit), formatAmount(row.debit), formatMoney(row.balance)];
  doc.font(FONT).fontSize(SIZE.small).fillColor(INK);
  COLUMNS.forEach((column, index) => {
    const options = { width: column.textWidth, align: column.align };
    if (column !== PARTICULAR) options.lineBreak = false;
    doc.text(values[index], column.x + CELL_PAD_X, y + ROW_PAD_Y, options);
  });
  rule(doc, y + height, RULE, 0.75);
};

const drawFooter = (doc, accountName, pageNumber, pageCount) => {
  const y = A4.height - MARGIN.bottom - FOOTER_HEIGHT;
  rule(doc, y, RULE, 0.75);
  doc.font(FONT).fontSize(SIZE.small).fillColor(MUTED);
  doc.text(fitText(doc, `NAILA ARTS · ${toText(accountName)}`, WIDTH * 0.7), MARGIN.side, y + 7.5, { lineBreak: false });
  doc.text(`Page ${pageNumber} of ${pageCount}`, MARGIN.side, y + 7.5, { width: WIDTH, align: "right", lineBreak: false });
};

const safeFileName = ({ account, period }) => {
  const name = toText(account.name).replace(/[^A-Za-z0-9 ._-]/g, "").replace(/\s+/g, " ").trim() || "account";
  let dates = "";
  if (period) dates = period.from === period.to ? ` ${period.from}` : ` ${period.from} to ${period.to}`;
  return `${name} statement${dates}.pdf`;
};


export const sendStatementPdf = async (res, statement) => {
  const generatedAt = moment().tz(TIME_ZONE);
  const doc = new PDFDocument({
    autoFirstPage: false,
    margin: 0,
    info: { Title: `${toText(statement.account.name)} statement`, Author: "NAILA ARTS" },
  });
  let aborted = false;
  res.on("close", () => {
    aborted = true;
  });

  res.status(200);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${safeFileName(statement)}"`);
  doc.pipe(res);

  let pageCount = 0;
  try {
    doc.addPage({ size: "A4", margin: 0 });
    const tableTop = drawTop(doc, statement, generatedAt);
    const { rows } = statement;
    const heights = await measureRows(doc, rows);
    const headHeight = headerRowHeight(doc);
    const pages = rows.length
      ? layoutStatement(heights, CONTENT_BOTTOM - tableTop - headHeight, CONTENT_BOTTOM - MARGIN.top - headHeight)
      : [[]];
    pageCount = pages.length;

    for (let p = 0; p < pages.length; p += 1) {
      if (aborted) break;
      let y = tableTop;
      if (p > 0) {
        doc.addPage({ size: "A4", margin: 0 });
        y = MARGIN.top;
      }
      if (rows.length === 0) {
        doc.font(FONT).fontSize(SIZE.value).fillColor(MUTED).text("No entries in this period", MARGIN.side, y + 6, { lineBreak: false });
      } else {
        y = drawTableHeader(doc, y);
        for (const index of pages[p]) {
          drawRow(doc, rows[index], y, heights[index]);
          y += heights[index];
        }
      }
      drawFooter(doc, statement.account.name, p + 1, pages.length);
      await yieldToServer();
    }
  } catch (error) {
    doc.unpipe(res);
    res.destroy(error);
    return pageCount;
  }

  if (aborted) doc.unpipe(res);
  doc.end();
  return pageCount;
};
