import PDFDocument from "pdfkit";
import { A4, FONT, FONT_BOLD, INK, docToBuffer, fitText, toText } from "./common.js";

const PAGE_MARGIN = 28;
const COPY_GAP = 20;
const BOX_PAD = 12;
const BOX_BORDER = "#969696";
const SECTION_FILL = "#EBEBEB";
const SECTION_PAD = 8;
const SECTION_GAP = 7;
const TITLE_SIZE = 17;
const FIELD_SIZE = 9;
const HEADING_SIZE = 10.5;
const BODY_SIZE = 10;

const TITLES = {
  Embroidery: "Embroidery Gate pass",
  Calender: "Calendar Gate pass",
  Cutting: "Cutting Gate pass",
  Stone: "Stones Gate pass",
  Stitching: "Stitching Gate pass",
};

const colorQuantity = (items) =>
  (items || []).map((item) => `${toText(item.color)} (${toText(item.quantity_in_no)})`);

const categoryColorQuantity = (items) =>
  (items || []).map((item) => `${toText(item.category)} (${toText(item.color)}) (${toText(item.quantity_in_no)})`);

const sectionsFor = (data) => {
  switch (data.category) {
    case "Embroidery":
      return [
        { heading: "Shirts Colors and Quantity", lines: colorQuantity(data.shirtData) },
        { heading: "Dupatta Colors and Quantity", lines: colorQuantity(data.dupattaData) },
        { heading: "Trouser Colors and Quantity", lines: colorQuantity(data.trouserData) },
      ];
    case "Calender":
    case "Cutting":
      return [{ heading: "Quantity", lines: [toText(data.T_Quantity)] }];
    case "Stone":
      return [
        { label: "T Quantity", text: `(${toText(data.T_Quantity)})` },
        ...(data.categoryData || []).map((item) => ({
          label: toText(item.category),
          text: `(${toText(item.color)}) (${toText(item.quantity)})`,
        })),
      ];
    case "Stitching":
      return [
        { heading: "Suit Colors", lines: categoryColorQuantity(data.suitData) },
        { heading: "Dupatta Colors", lines: categoryColorQuantity(data.dupattaData) },
      ];
    default:
      throw new Error(`Unknown gate pass category: ${data.category}`);
  }
};

const FIELDS = [
  { label: "Party Name:", key: "partyName", share: 0.34 },
  { label: "Serial No:", key: "serial_No", share: 0.2 },
  { label: "Date:", key: "date", share: 0.22 },
  { label: "Design No:", key: "design_no", share: 0.24 },
];
const FIELD_GAP = 10;

const drawFields = (doc, data, x, y, width, draw) => {
  doc.font(FONT_BOLD).fontSize(FIELD_SIZE);
  const lineHeight = doc.currentLineHeight();
  const usable = width - FIELD_GAP * (FIELDS.length - 1);
  let fieldX = x;
  for (const field of FIELDS) {
    const fieldWidth = usable * field.share;
    doc.font(FONT_BOLD).fontSize(FIELD_SIZE);
    const labelWidth = doc.widthOfString(field.label);
    const valueX = fieldX + labelWidth + 4;
    const valueWidth = Math.max(fieldX + fieldWidth - valueX, 10);
    if (draw) {
      doc.fillColor(INK).text(field.label, fieldX, y, { lineBreak: false });
      doc.font(FONT).fontSize(FIELD_SIZE);
      doc.text(fitText(doc, data[field.key], valueWidth), valueX, y, { width: valueWidth, align: "center", lineBreak: false });
      const underline = y + lineHeight + 1.5;
      doc.save().moveTo(valueX, underline).lineTo(valueX + valueWidth, underline)
        .dash(2, { space: 2 }).lineWidth(0.6).strokeColor(INK).stroke().restore();
    }
    fieldX += fieldWidth + FIELD_GAP;
  }
  return lineHeight + 4;
};

const drawSection = (doc, section, x, y, width, draw) => {
  const innerX = x + SECTION_PAD;
  const innerWidth = width - SECTION_PAD * 2;
  if (section.label !== undefined) {
    doc.font(FONT_BOLD).fontSize(HEADING_SIZE);
    const lineHeight = doc.currentLineHeight();
    const height = SECTION_PAD * 2 + lineHeight;
    if (draw) {
      doc.save().roundedRect(x, y, width, height, 6).fill(SECTION_FILL).restore();
      const label = fitText(doc, section.label, innerWidth * 0.6);
      const labelWidth = doc.widthOfString(label);
      doc.fillColor(INK).text(label, innerX, y + SECTION_PAD, { lineBreak: false });
      doc.font(FONT).fontSize(BODY_SIZE);
      const textWidth = innerWidth - labelWidth - 5;
      doc.text(fitText(doc, section.text, textWidth), innerX + labelWidth + 5, y + SECTION_PAD + 0.5, { width: textWidth, lineBreak: false });
    }
    return height;
  }

  doc.font(FONT_BOLD).fontSize(HEADING_SIZE);
  const headingHeight = doc.heightOfString(section.heading, { width: innerWidth });
  doc.font(FONT).fontSize(BODY_SIZE);
  const lineHeights = section.lines.map((line) => doc.heightOfString(line, { width: innerWidth }));
  const bodyHeight = lineHeights.reduce((sum, h) => sum + h, 0);
  const height = SECTION_PAD * 2 + headingHeight + (lineHeights.length ? 3 + bodyHeight : 0);
  if (draw) {
    doc.save().roundedRect(x, y, width, height, 6).fill(SECTION_FILL).restore();
    let lineY = y + SECTION_PAD;
    doc.font(FONT_BOLD).fontSize(HEADING_SIZE).fillColor(INK).text(section.heading, innerX, lineY, { width: innerWidth });
    lineY += headingHeight + 3;
    doc.font(FONT).fontSize(BODY_SIZE);
    section.lines.forEach((line, index) => {
      doc.text(line, innerX, lineY, { width: innerWidth });
      lineY += lineHeights[index];
    });
  }
  return height;
};

const drawCopy = (doc, data, sections, x, y, width, draw) => {
  const innerX = x + BOX_PAD;
  const innerWidth = width - BOX_PAD * 2;
  let cursor = y + BOX_PAD;

  doc.font(FONT_BOLD).fontSize(TITLE_SIZE);
  if (draw) doc.fillColor(INK).text(TITLES[data.category], innerX, cursor, { lineBreak: false });
  cursor += doc.currentLineHeight() + 8;

  cursor += drawFields(doc, data, innerX, cursor, innerWidth, draw) + 8;

  sections.forEach((section, index) => {
    if (index > 0) cursor += SECTION_GAP;
    cursor += drawSection(doc, section, innerX, cursor, innerWidth, draw);
  });

  return cursor + BOX_PAD - y;
};

const drawBox = (doc, x, y, width, height) => {
  doc.save().roundedRect(x, y, width, height, 6).lineWidth(0.5).strokeColor(BOX_BORDER).stroke().restore();
};

export const renderGatePassPdf = async (data) => {
  const sections = sectionsFor(data);
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0, info: { Title: TITLES[data.category] } });
  const pdf = docToBuffer(doc);
  const page = () => doc.addPage({ size: "A4", margin: 0 });

  page();
  const width = A4.width - PAGE_MARGIN * 2;
  const halfHeight = (A4.height - PAGE_MARGIN * 2 - COPY_GAP) / 2;
  const needed = drawCopy(doc, data, sections, PAGE_MARGIN, PAGE_MARGIN, width, false);

  if (needed <= halfHeight) {
    for (const top of [PAGE_MARGIN, PAGE_MARGIN + halfHeight + COPY_GAP]) {
      drawBox(doc, PAGE_MARGIN, top, width, halfHeight);
      drawCopy(doc, data, sections, PAGE_MARGIN, top, width, true);
    }
  } else {
    // Too long for half a page: each copy gets a page of its own.
    const height = Math.min(needed, A4.height - PAGE_MARGIN * 2);
    for (let copy = 0; copy < 2; copy += 1) {
      if (copy > 0) page();
      drawBox(doc, PAGE_MARGIN, PAGE_MARGIN, width, height);
      drawCopy(doc, data, sections, PAGE_MARGIN, PAGE_MARGIN, width, true);
    }
  }

  doc.end();
  return pdf;
};
