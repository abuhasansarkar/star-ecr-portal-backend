/**
 * The Bilag (supporting document) attached to every voucher, as a PDF in Danish. What Bogføringsloven asks a voucher
 * to document: who (business, address, CVR), when (document date, voucher reference), what (sales, VAT, payments,
 * discounts, refunds and other adjustments, the booked lines), and for aggregated booking the individual receipts
 * behind the totals.
 *
 * The PDF is deterministic: the same delivery gives byte for byte the same file (the dates inside it are fixed to the
 * source), so its sha256, stored on the delivery, proves which file was attached.
 *
 * pdfkit's built-in Helvetica covers Latin-1 (æ, ø, å); characters it cannot draw become "?".
 */
import crypto from "node:crypto";
import PDFDocument from "pdfkit";
import { env } from "../../config/env.js";

const MARGIN = 40;
const FOOTER = 24;
const ROW = 13;
/** Characters Helvetica (WinAnsi) can draw besides Latin-1. */
const WIN_ANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";

const safe = (value) =>
  String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7e\xa0-\xff]/gu, (c) => (WIN_ANSI_EXTRA.includes(c) ? c : "?"));

/** 123456 øre → "1.234,56" (Danish). */
export function kr(ore) {
  const sign = ore < 0 ? "-" : "";
  const abs = Math.abs(Math.round(ore));
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sign}${whole},${String(abs % 100).padStart(2, "0")}`;
}
const pct = (bps) => `${String(bps / 100).replace(".", ",")}%`;
const parts = (date) =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: env.DEFAULT_TIMEZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
const day = (value) => {
  if (!value) return "";
  if (typeof value === "string") return value.split("-").reverse().join("-"); // YYYY-MM-DD → DD-MM-YYYY
  const p = parts(value);
  return `${p.day}-${p.month}-${p.year}`;
};
const time = (value) => {
  if (!value) return "";
  const p = parts(value);
  return `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}`;
};

/** Draws top to bottom, starting a new page (with the table header again) when a row does not fit. */
function writer(doc) {
  const w = {
    y: MARGIN,
    width: doc.page.width - 2 * MARGIN,
    bottom: () => doc.page.height - MARGIN - FOOTER,
    room(height, onNewPage) {
      if (w.y + height <= w.bottom()) return;
      doc.addPage();
      w.y = MARGIN;
      onNewPage?.();
    },
    /** Cuts a text to fit `width` points at the current font. */
    fit(text, width) {
      let s = safe(text);
      if (doc.widthOfString(s) <= width) return s;
      while (s.length > 1 && doc.widthOfString(`${s}…`) > width) s = s.slice(0, -1);
      return `${s}…`;
    },
    /** A table cell, with a little space on both sides so neighbouring columns never touch. */
    cell(text, x, width, align = "left") {
      doc.text(w.fit(text, width - 6), MARGIN + x + 3, w.y, { width: width - 6, align, lineBreak: false });
    },
    heading(text) {
      w.room(ROW * 3);
      w.y += 8;
      doc.font("Helvetica-Bold").fontSize(11).text(safe(text), MARGIN, w.y, { lineBreak: false });
      w.y += 16;
      doc.font("Helvetica").fontSize(8.5);
    },
    /** Lines of free text that may wrap. */
    paragraph(text, { bold = false, size = 8.5 } = {}) {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size);
      const height = doc.heightOfString(safe(text), { width: w.width });
      w.room(height + 2);
      doc.text(safe(text), MARGIN, w.y, { width: w.width });
      w.y += height + 2;
      doc.font("Helvetica").fontSize(8.5);
    },
    pairs(rows) {
      doc.font("Helvetica").fontSize(8.5);
      for (const [label, value] of rows) {
        if (value === null || value === undefined || value === "") continue;
        w.room(ROW);
        doc.font("Helvetica-Bold");
        w.cell(label, 0, 150);
        doc.font("Helvetica");
        w.cell(value, 150, w.width - 150);
        w.y += ROW;
      }
    },
    /** columns: [{ title, width, align }]; rows: arrays of cell texts; totals: optional last row in bold. */
    table(columns, rows, totals = null) {
      const header = () => {
        doc.font("Helvetica-Bold").fontSize(8);
        let x = 0;
        for (const c of columns) {
          w.cell(c.title, x, c.width, c.align);
          x += c.width;
        }
        w.y += ROW - 2;
        doc.moveTo(MARGIN, w.y).lineTo(MARGIN + w.width, w.y).lineWidth(0.5).stroke();
        w.y += 3;
        doc.font("Helvetica").fontSize(8);
      };
      w.room(ROW * 3);
      header();
      const draw = (cells) => {
        let x = 0;
        cells.forEach((text, i) => {
          w.cell(text, x, columns[i].width, columns[i].align);
          x += columns[i].width;
        });
        w.y += ROW - 1;
      };
      for (const cells of rows) {
        w.room(ROW, header);
        draw(cells);
      }
      if (totals) {
        w.room(ROW + 4, header);
        doc.moveTo(MARGIN, w.y).lineTo(MARGIN + w.width, w.y).lineWidth(0.5).stroke();
        w.y += 3;
        doc.font("Helvetica-Bold");
        draw(totals);
        doc.font("Helvetica");
      }
      w.y += 4;
    },
  };
  return w;
}

function businessRows(merchant, branch) {
  const street = [merchant.addressStreet, merchant.addressNumber].filter(Boolean).join(" ");
  const city = [merchant.postCode, merchant.city].filter(Boolean).join(" ");
  const branchAddress = branch ? [branch.addressStreet, [branch.addressPostal, branch.addressCity].filter(Boolean).join(" ")].filter(Boolean).join(", ") : "";
  return [
    ["Virksomhed", merchant.companyName || merchant.name],
    ["Adresse", [street, city].filter(Boolean).join(", ")],
    ["CVR-nr.", merchant.cvr],
    ["Afdeling", branch ? [branch.name, branchAddress].filter(Boolean).join(" - ") : null],
  ];
}

function linesTable(w, lines) {
  const debit = lines.filter((l) => l.amountOre > 0).reduce((s, l) => s + l.amountOre, 0);
  const credit = -lines.filter((l) => l.amountOre < 0).reduce((s, l) => s + l.amountOre, 0);
  w.table(
    [
      { title: "Konto", width: 55 },
      { title: "Tekst", width: 255 },
      { title: "Momskode", width: 60 },
      { title: "Debet", width: 72, align: "right" },
      { title: "Kredit", width: 73, align: "right" },
    ],
    lines.map((l) => [l.accountNumber ?? "", l.text, l.vatCode || "", l.amountOre > 0 ? kr(l.amountOre) : "", l.amountOre < 0 ? kr(-l.amountOre) : ""]),
    ["", "I alt", "", kr(debit), kr(credit)]
  );
}

function zReportSections(w, facts) {
  const s = facts.source;
  const sales = facts.transactions.filter((t) => !t.isRefund);
  const refunds = facts.transactions.filter((t) => t.isRefund);
  w.heading("Z-rapport");
  w.pairs([
    ["Z-rapport nr.", String(s.zNumber)],
    ["Kasse", s.registerName || "Webterminal"],
    ["Periode", `${time(s.periodStart)} - ${time(s.periodEnd)}`],
    ["Kvitteringer", s.fromReceipt == null ? "Ingen" : `${s.fromReceipt} - ${s.toReceipt} (${sales.length} salg, ${refunds.length} returer)`],
    ["Z-rapportens kontrolsum", s.hash],
  ]);

  const grossBefore = facts.lines.filter((l) => !l.isRefund).reduce((sum, l) => sum + l.grossOre + l.discountOre, 0);
  const discounts = facts.lines.filter((l) => !l.isRefund).reduce((sum, l) => sum + l.discountOre, 0);
  const refunded = facts.lines.filter((l) => l.isRefund).reduce((sum, l) => sum + l.grossOre, 0);
  const vat = facts.vat.reduce((sum, v) => sum + v.vatOre, 0);
  const gross = facts.vat.reduce((sum, v) => sum + v.grossOre, 0);
  w.heading("Salg og moms");
  w.pairs([
    ["Bruttosalg før rabat", kr(grossBefore)],
    ["Rabatter", kr(-discounts)],
    ["Returer", kr(refunded)],
    ["Salg i alt inkl. moms", kr(gross)],
    ["Heraf moms", kr(vat)],
    ["Nettosalg ekskl. moms", kr(gross - vat)],
  ]);
  w.table(
    [
      { title: "Momssats", width: 115 },
      { title: "Netto", width: 135, align: "right" },
      { title: "Moms", width: 132, align: "right" },
      { title: "Brutto", width: 133, align: "right" },
    ],
    facts.vat.map((v) => [pct(v.rateBps), kr(v.netOre), kr(v.vatOre), kr(v.grossOre)]),
    ["I alt", kr(gross - vat), kr(vat), kr(gross)]
  );

  w.heading("Betalinger");
  const paid = facts.payments.reduce((sum, p) => sum + p.amountOre, 0);
  w.table(
    [
      { title: "Betalingsmiddel", width: 175 },
      { title: "Salg", width: 113, align: "right" },
      { title: "Returer", width: 113, align: "right" },
      { title: "I alt", width: 114, align: "right" },
    ],
    facts.payments.map((p) => [`${p.description} (${p.code})`, kr(p.saleOre), kr(p.refundOre), kr(p.amountOre)]),
    ["I alt", "", "", kr(paid)]
  );

  const other = [];
  if (facts.roundingOre) other.push(["Øreafrunding", kr(facts.roundingOre)]);
  for (const m of facts.cashMovements) other.push([`${m.type === "cash_in" ? "Indskud" : "Udtag"} nr. ${m.number} (${time(m.at)})`, `${kr(m.type === "cash_in" ? m.amountOre : -m.amountOre)} - ${m.reason}`]);
  for (const d of facts.cashDifferences) other.push([`Kassedifference ${time(d.endTime)}`, kr(d.differenceOre)]);
  if (Array.isArray(facts.stock) && facts.stock.length) {
    const cost = facts.stock.reduce((sum, m) => sum - (m.unitCostOre > 0 ? Math.round((m.quantityMilli * m.unitCostOre) / 1000) : 0), 0);
    other.push(["Vareforbrug (kostpris)", kr(cost)]);
  }
  if (other.length) {
    w.heading("Øvrige poster");
    w.pairs(other);
  }
}

function receiptsAppendix(w, facts) {
  if (!facts.transactions.length) return;
  w.heading("Bilagsdetaljer: kvitteringer");
  w.table(
    [
      { title: "Kvit.", width: 38 },
      { title: "Tidspunkt", width: 72 },
      { title: "Type", width: 62 },
      { title: "Kunde", width: 80 },
      { title: "Netto", width: 50, align: "right" },
      { title: "Moms", width: 45, align: "right" },
      { title: "Brutto", width: 52, align: "right" },
      { title: "Betaling", width: 116 },
    ],
    facts.transactions.map((t) => [
      t.receiptNumber,
      time(t.at),
      t.isRefund ? `Retur${t.originalReceipt ? ` af ${t.originalReceipt}` : ""}` : "Salg",
      t.customer ? `${t.customer.number}${t.customer.name ? ` ${t.customer.name}` : ""}` : "",
      kr(t.netOre),
      kr(t.vatOre),
      kr(t.grossOre + t.roundingOre),
      t.payments.map((p) => `${p.code} ${kr(p.amountOre)}`).join(", "),
    ]),
    ["", "", "", "I alt", kr(facts.transactions.reduce((s, t) => s + t.netOre, 0)), kr(facts.transactions.reduce((s, t) => s + t.vatOre, 0)), kr(facts.transactions.reduce((s, t) => s + t.grossOre + t.roundingOre, 0)), ""]
  );
}

function inventorySections(w, facts) {
  w.heading("Lagerreguleringer");
  const value = (m) => (m.unitCostOre > 0 ? Math.round((m.quantityMilli * m.unitCostOre) / 1000) : null);
  const kinds = { waste: "Svind", count: "Optælling", adjust: "Regulering" };
  w.table(
    [
      { title: "Tidspunkt", width: 72 },
      { title: "Vare", width: 130 },
      { title: "Type", width: 58 },
      { title: "Antal", width: 45, align: "right" },
      { title: "Kostpris", width: 55, align: "right" },
      { title: "Værdi", width: 60, align: "right" },
      { title: "Årsag", width: 95 },
    ],
    facts.movements.map((m) => [
      time(m.at),
      m.productName,
      kinds[m.kind] || m.kind,
      String(m.quantityMilli / 1000).replace(".", ","),
      m.unitCostOre > 0 ? kr(m.unitCostOre) : "mangler",
      value(m) === null ? "" : kr(value(m)),
      m.reason || "",
    ]),
    ["", "I alt", "", "", "", kr(facts.movements.reduce((s, m) => s + (value(m) ?? 0), 0)), ""]
  );
}

/**
 * input: { merchant, branch, facts, lines, reference, voucherNumber, entryDate, originalDate, providerLabel,
 *          kind, revision, correctionReason, reverses: { voucherNumber, reference } }
 */
export async function renderBilag(input) {
  const { merchant, branch = null, facts, lines, reference, providerLabel } = input;
  const fixed = new Date(facts.source.createdAt || 0);
  const reversal = input.kind === "reversal";
  const title = reversal ? "Bilag - tilbageførsel" : input.kind === "correction" ? "Bilag - rettelse" : "Bilag";
  const doc = new PDFDocument({
    size: "A4",
    margin: MARGIN,
    bufferPages: true,
    autoFirstPage: true,
    info: { Title: `${title} ${reference}`, Author: "StarPay", Creator: "StarPay", Producer: "StarPay", CreationDate: fixed, ModDate: fixed },
  });
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  const finished = new Promise((resolve, reject) => {
    doc.on("end", resolve);
    doc.on("error", reject);
  });

  const w = writer(doc);
  doc.font("Helvetica-Bold").fontSize(18).text(safe(title), MARGIN, w.y, { lineBreak: false });
  w.y += 28;
  w.pairs([
    ["Bilagsreference", reference],
    ["Bilagsnummer", input.voucherNumber ? `${input.voucherNumber} (${providerLabel})` : `Tildeles af ${providerLabel}`],
    ["Bogføringsdato", day(input.entryDate)],
    ["Salgsdato", input.originalDate && input.originalDate !== input.entryDate ? day(input.originalDate) : null],
    ["Kilde", facts.source.type === "z_report" ? `Z-rapport nr. ${facts.source.zNumber}` : `Lagerreguleringer ${day(facts.source.date)}`],
  ]);
  w.heading("Virksomhed");
  w.pairs(businessRows(merchant, branch));

  if (reversal) {
    w.heading("Tilbageførsel");
    w.paragraph(
      `Dette bilag tilbagefører bilag ${input.reverses?.voucherNumber ?? ""} (${input.reverses?.reference ?? ""}) med de samme konti og momskoder og modsat fortegn.` +
        (input.correctionReason ? ` Årsag: ${input.correctionReason}` : "")
    );
  } else if (input.kind === "correction") {
    w.heading("Rettelse");
    w.paragraph(`Rettet bilag (revision ${input.revision}). Det tidligere bilag for samme kilde er slettet som kladde eller tilbageført.${input.correctionReason ? ` Årsag: ${input.correctionReason}` : ""}`);
  }
  if (input.originalDate && input.entryDate && input.originalDate !== input.entryDate && !reversal) {
    w.paragraph(`Salgsdatoen ${day(input.originalDate)} ligger i en periode, der er lukket i bogføringen. Bilaget er derfor bogført den ${day(input.entryDate)}.`);
  }

  if (facts.source.type === "z_report") zReportSections(w, facts);
  else inventorySections(w, facts);

  w.heading("Posteringer");
  linesTable(w, lines);
  if (facts.source.type === "z_report") receiptsAppendix(w, facts);

  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing in the margin must not start a new page
    doc.font("Helvetica").fontSize(7.5).fillColor("#555555");
    doc.text(safe(`Dannet af StarPay - ${reference} - side ${i - range.start + 1} af ${range.count}`), MARGIN, doc.page.height - MARGIN + 6, {
      width: doc.page.width - 2 * MARGIN,
      align: "center",
      lineBreak: false,
    });
    doc.fillColor("#000000");
    doc.page.margins.bottom = bottom;
  }
  doc.end();
  await finished;
  const pdf = Buffer.concat(chunks);
  return { pdf, sha256: crypto.createHash("sha256").update(pdf).digest("hex") };
}
