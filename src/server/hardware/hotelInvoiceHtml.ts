export interface HotelBookingRecord {
  id: string;
  billNo: string;
  grNo: string;
  receiptNo: number;
  guestName: string;
  billTo: string;
  companyName: string;
  companyAddress: string;
  gstin: string;
  address: string;
  city: string;
  nationality: string;
  mobile: string;
  purpose: string;
  noOfPerson: string;
  roomNo: string;
  roomCategory: string;
  planType: string;
  source: string;
  arrivalDate: string; // YYYY-MM-DD
  arrivalTime: string;
  departureDate: string; // YYYY-MM-DD (billing date)
  departureTime: string;
  days: number;
  roomCount: number;
  ratePerRoomPaise: number;
  sgstRate: number;
  cgstRate: number;
  otherDuesPaise: number;
  allowancePaise: number;
  advancePaise: number;
  paymentMode: string;
  createdBy: string;
  createdAt: string;
}

export interface HotelBillTotals {
  perDayBasePaise: number;
  perDaySgstPaise: number;
  perDayCgstPaise: number;
  perDayTotalPaise: number;
  baseTotalPaise: number;
  sgstTotalPaise: number;
  cgstTotalPaise: number;
  roomGrandTotalPaise: number;
  netAmountPaise: number;
  totalReceivablePaise: number;
}

export function computeHotelBillTotals(b: Pick<
  HotelBookingRecord,
  "days" | "roomCount" | "ratePerRoomPaise" | "sgstRate" | "cgstRate" | "otherDuesPaise" | "allowancePaise" | "advancePaise"
>): HotelBillTotals {
  const days = Math.max(1, Math.round(b.days || 1));
  const rooms = Math.max(1, Math.round(b.roomCount || 1));
  const perDayBasePaise = rooms * b.ratePerRoomPaise;
  const perDaySgstPaise = Math.round((perDayBasePaise * b.sgstRate) / 100);
  const perDayCgstPaise = Math.round((perDayBasePaise * b.cgstRate) / 100);
  const perDayTotalPaise = perDayBasePaise + perDaySgstPaise + perDayCgstPaise;
  const baseTotalPaise = perDayBasePaise * days;
  const sgstTotalPaise = perDaySgstPaise * days;
  const cgstTotalPaise = perDayCgstPaise * days;
  const roomGrandTotalPaise = perDayTotalPaise * days;
  const netAmountPaise = Math.max(0, roomGrandTotalPaise + b.otherDuesPaise - b.allowancePaise);
  const totalReceivablePaise = Math.max(0, netAmountPaise - b.advancePaise);
  return {
    perDayBasePaise,
    perDaySgstPaise,
    perDayCgstPaise,
    perDayTotalPaise,
    baseTotalPaise,
    sgstTotalPaise,
    cgstTotalPaise,
    roomGrandTotalPaise,
    netAmountPaise,
    totalReceivablePaise,
  };
}

function esc(value: string): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function money(paise: number): string {
  return (paise / 100).toFixed(2);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatLongDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  if (!m) return iso || "";
  const month = MONTHS[Number(m[2]) - 1] ?? m[2];
  return `${m[3]} ${month} ${m[1]}`;
}

function formatSlashDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  if (!m) return iso || "";
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function addDaysIso(iso: string, offset: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  if (!m) return iso || "";
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + offset));
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${da}`;
}

const ONES = [
  "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
  "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
  "Seventeen", "Eighteen", "Nineteen",
];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function twoDigitWords(n: number): string {
  if (n < 20) return ONES[n];
  const t = Math.floor(n / 10);
  const o = n % 10;
  return o ? `${TENS[t]} ${ONES[o]}` : TENS[t];
}

function threeDigitWords(n: number): string {
  const h = Math.floor(n / 100);
  const rem = n % 100;
  const parts: string[] = [];
  if (h) parts.push(`${ONES[h]} Hundred`);
  if (rem) parts.push(twoDigitWords(rem));
  return parts.join(" ");
}

export function amountInWordsIndian(paise: number): string {
  const rupees = Math.round(paise / 100);
  if (rupees <= 0) return "Zero Only";
  const parts: string[] = [];
  const crore = Math.floor(rupees / 10000000);
  const lakh = Math.floor((rupees % 10000000) / 100000);
  const thousand = Math.floor((rupees % 100000) / 1000);
  const rest = rupees % 1000;
  if (crore) parts.push(`${twoDigitWords(crore)} Crore`);
  if (lakh) parts.push(`${twoDigitWords(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigitWords(thousand)} Thousand`);
  if (rest) parts.push(threeDigitWords(rest));
  return `${parts.join(" ")} Only`;
}

function mopLabel(mode: string): string {
  const up = (mode || "CASH").toUpperCase();
  if (up === "CASH") return "Cash";
  if (up === "BANK TRANSFER") return "Bank Transfer";
  if (up === "CARD") return "Card";
  if (up === "UPI") return "UPI";
  return mode;
}

function buildInvoiceBody(booking: HotelBookingRecord, pageIndex = 1, totalPages = 1): string {
  const totals = computeHotelBillTotals(booking);
  const days = Math.max(1, Math.round(booking.days || 1));
  const rooms = Math.max(1, Math.round(booking.roomCount || 1));
  const dayRows: string[] = [];
  for (let i = 0; i < days; i++) {
    const trnDate = formatSlashDate(addDaysIso(booking.arrivalDate, i));
    const chargeLabel = rooms > 1 ? `Room Charge (${rooms} Rooms)` : "Room Charge";
    dayRows.push(`
      <tr>
        <td class="col-date">${esc(trnDate)}</td>
        <td class="col-ref"></td>
        <td class="col-sac"><b>996311</b></td>
        <td class="col-part">
          <div class="part-flex">
            <span><b>${esc(chargeLabel)}</b></span>
            <span><b>${esc(booking.roomNo)}</b></span>
          </div>
        </td>
        <td class="col-amt"><b>${money(totals.perDayBasePaise)}</b></td>
      </tr>
      <tr>
        <td></td><td></td><td></td>
        <td class="col-part">State GST : ${booking.sgstRate.toFixed(2)}%</td>
        <td class="col-amt">${money(totals.perDaySgstPaise)}</td>
      </tr>
      <tr>
        <td></td><td></td><td></td>
        <td class="col-part">Central GST : ${booking.cgstRate.toFixed(2)} %</td>
        <td class="col-amt">${money(totals.perDayCgstPaise)}</td>
      </tr>
      <tr class="day-total-row">
        <td colspan="4" class="right"><b>Day ${i + 1} Total</b></td>
        <td class="col-amt"><b>${money(totals.perDayTotalPaise)}</b></td>
      </tr>
    `);
  }

  const invoiceDateLong = formatLongDate(booking.departureDate);
  const invoiceDateSlash = formatSlashDate(booking.departureDate);
  const arrivalLine = `${formatLongDate(booking.arrivalDate)}${booking.arrivalTime ? ` &nbsp;&nbsp; ${esc(booking.arrivalTime)}` : ""}`;
  const departureLine = `${formatLongDate(booking.departureDate)}${booking.departureTime ? ` &nbsp;&nbsp; ${esc(booking.departureTime)}` : ""}`;
  const payableWhole = Math.round(totals.totalReceivablePaise / 100);

  return `
  <div class="invoice-page">
    <div class="inv-header">
      <div class="inv-title">Tax Invoice</div>
      <div class="inv-brand">THE BOSS</div>
      <div class="inv-sub">(A UNIT OF BROTZEIT95)</div>
      <div class="inv-addr">9TH &amp; 10TH FLOOR, THE GRAND WALK, LAXMI MANDIR TIRAHA, TONK ROAD JAIPUR - 302015</div>
      <div class="inv-meta">TIN NO. 08694753852</div>
      <div class="inv-meta">GSTIN: 08ABFFB3127P1Z7</div>
      <div class="inv-meta">PH : 7900890041</div>
    </div>

    <div class="inv-box">
      <table class="info-table">
        <tr>
          <td class="info-half">
            <table class="kv">
              <tr><td class="k">Bill No.</td><td class="c">:</td><td class="v"><b>${esc(booking.billNo)}</b></td></tr>
              <tr><td class="k">Guest Name</td><td class="c">:</td><td class="v"><b>${esc(booking.guestName.toUpperCase())}</b></td></tr>
              <tr><td class="k">Bill To.</td><td class="c">:</td><td class="v">${esc(booking.billTo)}</td></tr>
              <tr><td class="k">Company Name</td><td class="c">:</td><td class="v">${esc(booking.companyName)}</td></tr>
              <tr><td class="k">Company Address</td><td class="c">:</td><td class="v">${esc(booking.companyAddress)}</td></tr>
              <tr><td class="k">GSTIN</td><td class="c">:</td><td class="v">${esc(booking.gstin)}</td></tr>
              <tr><td class="k">Address</td><td class="c">:</td><td class="v">${esc(booking.address)}</td></tr>
              <tr><td class="k">City</td><td class="c">:</td><td class="v">${esc(booking.city)}</td></tr>
              <tr><td class="k">Nationality</td><td class="c">:</td><td class="v">${esc(booking.nationality || "INDIAN")}</td></tr>
            </table>
          </td>
          <td class="info-half">
            <table class="kv">
              <tr><td class="k">Date of invoice</td><td class="c">:</td><td class="v"><b>${esc(invoiceDateLong)}</b></td></tr>
              <tr><td class="k">G.R. No.</td><td class="c">:</td><td class="v">${esc(booking.grNo)}</td></tr>
              <tr><td class="k">Plan Type</td><td class="c">:</td><td class="v">${esc(booking.planType || "EP")}</td></tr>
              <tr><td class="k">No. of Person.</td><td class="c">:</td><td class="v">${esc(booking.noOfPerson)}</td></tr>
              <tr><td class="k">Date of Arrival</td><td class="c">:</td><td class="v">${arrivalLine}</td></tr>
              <tr><td class="k">Date of Departure</td><td class="c">:</td><td class="v">${departureLine}</td></tr>
              <tr><td class="k">Source</td><td class="c">:</td><td class="v">${esc(booking.source || "Direct")}</td></tr>
              <tr><td class="k">Room No.</td><td class="c">:</td><td class="v"><b>${esc(booking.roomNo)}</b></td></tr>
              <tr><td class="k">Room Category</td><td class="c">:</td><td class="v">${esc(booking.roomCategory || "DELUXE")}</td></tr>
            </table>
          </td>
        </tr>
      </table>

      <table class="items-table">
        <thead>
          <tr>
            <th class="col-date">TRN. Date</th>
            <th class="col-ref">REF. No.</th>
            <th class="col-sac">SAC NO.</th>
            <th class="col-part center">PARTICULARS</th>
            <th class="col-amt">BALANCE</th>
          </tr>
        </thead>
        <tbody>
          ${dayRows.join("")}
          <tr class="grand-row">
            <td colspan="4" class="right"><b>Total :</b></td>
            <td class="col-amt"><b>${money(totals.roomGrandTotalPaise)}</b></td>
          </tr>
        </tbody>
      </table>

      <table class="bottom-table">
        <tr>
          <td class="settle-cell">
            <div class="settle-title">[ Settlement Detail ]</div>
            <table class="settle-grid">
              <thead>
                <tr>
                  <th>Receipt No</th>
                  <th>MOP</th>
                  <th>Date</th>
                  <th class="right">Amount</th>
                  <th>MOP1</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>${booking.receiptNo}</td>
                  <td>${esc((booking.paymentMode || "CASH").toUpperCase())}</td>
                  <td>${esc(invoiceDateSlash)}</td>
                  <td class="right">${money(totals.totalReceivablePaise)}</td>
                  <td>${esc(mopLabel(booking.paymentMode))}</td>
                </tr>
              </tbody>
            </table>
          </td>
          <td class="summary-cell">
            <table class="sum-kv">
              <tr><td>Other Room Dues</td><td class="right">${money(booking.otherDuesPaise)}</td></tr>
              <tr><td>Allowance</td><td class="right">${money(booking.allowancePaise)}</td></tr>
              <tr><td><b>Net Amount</b></td><td class="right"><b>${money(totals.netAmountPaise)}</b></td></tr>
              <tr><td>Advance Received</td><td class="right">${money(booking.advancePaise)}</td></tr>
              <tr class="receivable-row"><td><b>Total Receivable</b></td><td class="right"><b>${payableWhole}</b></td></tr>
            </table>
          </td>
        </tr>
      </table>

      <div class="words-box">
        <div class="words-line">${esc(amountInWordsIndian(totals.totalReceivablePaise))}</div>
        <div class="key-note">PLEASE DEPOSIT YOUR ROOM KEY</div>
        <div class="decl">
          I AGREE THAT I AM RESPONSIBLE FOR THE FULL PAYMENT OF THE BILL IN THE EVENT IT IS NOT PAID BY THE<br />
          COMPANY, ORGANISATION OR PERSON INDICATED
        </div>
      </div>

      <div class="sig-row">
        <div><b>User I'd</b> &nbsp; ${esc(booking.createdBy || "adminRD")}</div>
        <div><b>Front office Manager</b></div>
        <div><b>Guest Signature</b></div>
      </div>
    </div>

    <div class="page-foot">Page ${pageIndex} of ${totalPages}</div>
  </div>`;
}

const STYLES = `
  @page { size: A4 portrait; margin: 12mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 0;
    font-family: Arial, Helvetica, sans-serif;
    font-size: 11px;
    color: #000;
    background: #fff;
  }
  .invoice-page {
    width: 100%;
    max-width: 190mm;
    margin: 0 auto;
    page-break-after: always;
  }
  .invoice-page:last-child { page-break-after: auto; }
  .inv-header {
    text-align: center;
    margin-bottom: 10px;
    line-height: 1.35;
  }
  .inv-title { font-size: 12px; font-weight: 700; }
  .inv-brand { font-size: 18px; font-weight: 800; text-decoration: underline; letter-spacing: 0.5px; margin-top: 2px; }
  .inv-sub { font-size: 11px; font-weight: 700; }
  .inv-addr { font-size: 11px; font-weight: 700; margin-top: 2px; }
  .inv-meta { font-size: 11px; font-weight: 700; }

  .inv-box {
    border: 1px solid #000;
  }
  .info-table {
    width: 100%;
    border-collapse: collapse;
    border-bottom: 1px solid #000;
  }
  .info-half {
    width: 50%;
    vertical-align: top;
    padding: 6px 8px;
  }
  .kv { width: 100%; border-collapse: collapse; }
  .kv td { padding: 1.5px 2px; vertical-align: top; font-size: 11px; }
  .kv td.k { width: 110px; font-weight: 600; white-space: nowrap; }
  .kv td.c { width: 10px; text-align: center; }
  .kv td.v { word-break: break-word; }

  .items-table {
    width: 100%;
    border-collapse: collapse;
    border-bottom: 1px solid #000;
  }
  .items-table th {
    border-bottom: 1px solid #000;
    padding: 4px 6px;
    font-size: 10.5px;
    text-align: left;
  }
  .items-table td {
    padding: 3px 6px;
    font-size: 11px;
    vertical-align: top;
  }
  .col-date { width: 82px; }
  .col-ref { width: 56px; }
  .col-sac { width: 64px; }
  .col-amt { width: 90px; text-align: right !important; }
  .part-flex { display: flex; justify-content: space-between; padding-right: 40px; }
  .center { text-align: center !important; }
  .right { text-align: right !important; }
  .day-total-row td { border-top: 1px solid #ccc; padding-top: 4px; padding-bottom: 4px; }
  .grand-row td { border-top: 1px solid #000; padding: 4px 6px; }

  .bottom-table {
    width: 100%;
    border-collapse: collapse;
    border-bottom: 1px solid #000;
  }
  .settle-cell {
    width: 68%;
    vertical-align: top;
    border-right: 1px solid #000;
    padding: 4px 0 8px 0;
  }
  .settle-title {
    text-align: center;
    font-weight: 700;
    font-size: 11px;
    padding-bottom: 4px;
    border-bottom: 1px solid #000;
  }
  .settle-grid {
    width: 100%;
    border-collapse: collapse;
  }
  .settle-grid th {
    border-bottom: 1px solid #000;
    padding: 3px 6px;
    font-size: 10.5px;
    text-align: left;
    font-weight: 600;
  }
  .settle-grid td {
    padding: 4px 6px;
    font-size: 11px;
  }
  .summary-cell {
    width: 32%;
    vertical-align: top;
    padding: 4px 6px;
  }
  .sum-kv { width: 100%; border-collapse: collapse; }
  .sum-kv td { padding: 3px 4px; font-size: 11px; }
  .receivable-row td { border-top: 1px solid #000; padding-top: 5px; }

  .words-box {
    text-align: center;
    padding: 8px 10px 14px 10px;
  }
  .words-line {
    font-size: 11.5px;
    text-decoration: underline;
    margin-bottom: 4px;
  }
  .key-note {
    font-size: 11.5px;
    font-weight: 700;
    margin-bottom: 4px;
  }
  .decl {
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1.35;
  }

  .sig-row {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    padding: 28px 14px 10px 14px;
    font-size: 11px;
  }
  .page-foot {
    margin-top: 8px;
    font-size: 10px;
  }
`;

export function renderHotelInvoiceHtml(booking: HotelBookingRecord): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Tax Invoice - ${esc(booking.billNo)} - ${esc(booking.guestName)}</title>
  <style>${STYLES}</style>
</head>
<body>
  ${buildInvoiceBody(booking, 1, 1)}
</body>
</html>`;
}

export function renderHotelInvoicesBulkHtml(bookings: HotelBookingRecord[]): string {
  const total = bookings.length;
  const pages = bookings.map((b, idx) => buildInvoiceBody(b, idx + 1, total)).join("\n");
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Hotel Tax Invoices (${total})</title>
  <style>${STYLES}</style>
</head>
<body>
  ${pages}
</body>
</html>`;
}
