import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { api, ApiError } from "./api";
import { AlertBox, ConfirmAsk } from "./BillDialogs";
import { businessDate } from "../shared/businessDate";
import "./HotelBooking.css";

type Booking = {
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
  arrivalDate: string;
  arrivalTime: string;
  departureDate: string;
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
  totals: { netAmountPaise: number; totalReceivablePaise: number; roomGrandTotalPaise: number };
};

type FieldKey =
  | "guestName" | "billTo" | "companyName" | "companyAddress" | "gstin" | "address" | "city"
  | "nationality" | "mobile" | "purpose" | "noOfPerson"
  | "roomNo" | "roomCategory" | "planType" | "source"
  | "arrivalDate" | "arrivalTime" | "departureDate" | "departureTime"
  | "rate" | "sgst" | "cgst" | "otherDues" | "allowance" | "advance" | "paymentMode";

type Form = Record<FieldKey, string>;

const PAYMENT_MODES = ["CASH", "BANK TRANSFER", "CARD", "UPI"];

function blankForm(): Form {
  const today = businessDate();
  return {
    guestName: "", billTo: "", companyName: "", companyAddress: "", gstin: "", address: "", city: "",
    nationality: "INDIAN", mobile: "", purpose: "stay", noOfPerson: "",
    roomNo: "", roomCategory: "DELUXE", planType: "EP", source: "Direct",
    arrivalDate: today, arrivalTime: "", departureDate: today, departureTime: "",
    rate: "7500", sgst: "9", cgst: "9", otherDues: "0", allowance: "0", advance: "0",
    paymentMode: "CASH",
  };
}

function toForm(b: Booking): Form {
  const rupees = (p: number) => (p / 100).toFixed(2);
  return {
    guestName: b.guestName, billTo: b.billTo, companyName: b.companyName, companyAddress: b.companyAddress,
    gstin: b.gstin, address: b.address, city: b.city, nationality: b.nationality, mobile: b.mobile,
    purpose: b.purpose, noOfPerson: b.noOfPerson, roomNo: b.roomNo, roomCategory: b.roomCategory,
    planType: b.planType, source: b.source, arrivalDate: b.arrivalDate, arrivalTime: b.arrivalTime,
    departureDate: b.departureDate, departureTime: b.departureTime,
    rate: rupees(b.ratePerRoomPaise), sgst: String(b.sgstRate), cgst: String(b.cgstRate),
    otherDues: rupees(b.otherDuesPaise), allowance: rupees(b.allowancePaise), advance: rupees(b.advancePaise),
    paymentMode: b.paymentMode,
  };
}

function toPaise(value: string): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : 0;
}

function rupees(paise: number): string {
  return (paise / 100).toFixed(2);
}

function countRooms(roomNo: string): number {
  return Math.max(1, roomNo.split(/[,/&]+/).map((s) => s.trim()).filter(Boolean).length);
}

function stayDays(arrival: string, departure: string): number {
  const a = Date.parse(`${arrival}T00:00:00Z`);
  const d = Date.parse(`${departure}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(d)) return 1;
  return Math.max(1, Math.round((d - a) / 86400000));
}

/** Same arithmetic as the server (`computeHotelBillTotals`), used only for the live preview. */
function previewTotals(f: Form) {
  const rooms = countRooms(f.roomNo);
  const days = stayDays(f.arrivalDate, f.departureDate);
  const rate = toPaise(f.rate);
  const base = rooms * rate;
  const sgst = Math.round((base * (Number(f.sgst) || 0)) / 100);
  const cgst = Math.round((base * (Number(f.cgst) || 0)) / 100);
  const perDay = base + sgst + cgst;
  const roomTotal = perDay * days;
  const net = Math.max(0, roomTotal + toPaise(f.otherDues) - toPaise(f.allowance));
  const receivable = Math.max(0, net - toPaise(f.advance));
  return { rooms, days, perDay, roomTotal, net, receivable };
}

const FORM_FIELDS: Array<{ key: FieldKey; label: string; type?: string; wide?: boolean }> = [
  { key: "guestName", label: "Guest Name" },
  { key: "billTo", label: "Bill To" },
  { key: "companyName", label: "Company Name" },
  { key: "companyAddress", label: "Company Address" },
  { key: "gstin", label: "GSTIN" },
  { key: "address", label: "Address" },
  { key: "city", label: "City" },
  { key: "nationality", label: "Nationality" },
  { key: "mobile", label: "Mobile No" },
  { key: "purpose", label: "Purpose" },
  { key: "noOfPerson", label: "No. of Person" },
];

const STAY_FIELDS: Array<{ key: FieldKey; label: string; type?: string }> = [
  { key: "roomNo", label: "Room No (e.g. 906, 908)" },
  { key: "roomCategory", label: "Room Category" },
  { key: "planType", label: "Plan Type" },
  { key: "source", label: "Source" },
  { key: "arrivalDate", label: "Date of Arrival", type: "date" },
  { key: "arrivalTime", label: "Arrival Time" },
  { key: "departureDate", label: "Billing / Departure Date", type: "date" },
  { key: "departureTime", label: "Departure Time" },
];

const CHARGE_FIELDS: Array<{ key: FieldKey; label: string }> = [
  { key: "rate", label: "Room Rate / Day (₹)" },
  { key: "sgst", label: "State GST %" },
  { key: "cgst", label: "Central GST %" },
  { key: "otherDues", label: "Other Room Dues (₹)" },
  { key: "allowance", label: "Allowance (₹)" },
  { key: "advance", label: "Advance Received (₹)" },
];

function downloadBlob(bytes: Uint8Array, name: string) {
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: "application/pdf" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "X-POS-Client": "1" } });
  if (!res.ok) throw new Error("Could not build the bill");
  return res.text();
}

/** Downloads a PDF through Electron; in a plain browser, opens the bill for Print > Save as PDF. */
async function saveBillPdf(html: string, name: string) {
  const bridge = window.bossPrint?.exportHtmlPdf;
  if (!bridge) {
    const w = window.open("", "_blank");
    if (!w) throw new Error("Allow pop-ups to print the bill");
    w.document.write(html);
    w.document.close();
    w.focus();
    w.print();
    return;
  }
  const raw = await bridge(html, { landscape: false });
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(Array.isArray(raw?.data) ? raw.data : []);
  if (!bytes.byteLength) throw new Error("PDF was empty");
  downloadBlob(bytes, name);
}

export function HotelBookingScreen({ onExit }: { onExit: () => void }) {
  const [form, setForm] = useState<Form>(blankForm);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saved, setSaved] = useState<Booking | null>(null);
  const [rows, setRows] = useState<Booking[]>([]);
  const [selected, setSelected] = useState(0);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [search, setSearch] = useState("");
  const [alertText, setAlertText] = useState("");
  const [askDelete, setAskDelete] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const guestRef = useRef<HTMLInputElement>(null);

  const filterQs = useMemo(() => {
    const qs = new URLSearchParams();
    if (from) qs.set("from", from);
    if (to) qs.set("to", to);
    if (search.trim()) qs.set("search", search.trim());
    const s = qs.toString();
    return s ? `?${s}` : "";
  }, [from, to, search]);

  async function loadRows(): Promise<Booking[]> {
    const data = await api.get<{ bookings: Booking[] }>(`/api/hotel-bookings${filterQs}`);
    setRows(data.bookings);
    return data.bookings;
  }

  useEffect(() => {
    loadRows().catch((e) => setAlertText(e instanceof Error ? e.message : "Could not load bookings"));
    guestRef.current?.focus();
    // Initial load only; filters reload from the Show button or Enter in a filter box.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const preview = useMemo(() => previewTotals(form), [form]);
  const selectedRow = rows[selected] ?? null;

  function setField(key: FieldKey, value: string) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function newBooking() {
    setForm(blankForm());
    setEditingId(null);
    setSaved(null);
    requestAnimationFrame(() => guestRef.current?.focus());
  }

  function loadIntoForm(b: Booking) {
    setForm(toForm(b));
    setEditingId(b.id);
    setSaved(b);
  }

  async function save() {
    if (!form.guestName.trim()) return setAlertText("Guest Name is required");
    if (!form.roomNo.trim()) return setAlertText("Room No is required");
    const { rate, sgst, cgst, otherDues, allowance, advance, ...text } = form;
    const body = {
      ...text,
      ratePerRoomPaise: toPaise(rate),
      sgstRate: Number(sgst) || 0,
      cgstRate: Number(cgst) || 0,
      otherDuesPaise: toPaise(otherDues),
      allowancePaise: toPaise(allowance),
      advancePaise: toPaise(advance),
    };
    try {
      const res = editingId
        ? await api.put<{ booking: Booking }>(`/api/hotel-bookings/${editingId}`, body)
        : await api.post<{ booking: Booking }>("/api/hotel-bookings", body);
      setSaved(res.booking);
      setEditingId(res.booking.id);
      setForm(toForm(res.booking));
      await loadRows();
    } catch (e) {
      setAlertText(e instanceof ApiError || e instanceof Error ? e.message : "Save failed");
    }
  }

  async function deleteSelected() {
    setAskDelete(false);
    if (!editingId) return;
    try {
      await api.del(`/api/hotel-bookings/${editingId}`);
      newBooking();
      await loadRows();
    } catch (e) {
      setAlertText(e instanceof Error ? e.message : "Delete failed");
    }
  }

  async function billPdf(b: Booking | null = saved) {
    if (!b) return setAlertText("Select or save a booking first");
    try {
      const html = await fetchHtml(`/api/hotel-bookings/${b.id}/invoice-html`);
      await saveBillPdf(html, `Bill-${b.billNo.replace(/[^\w-]+/g, "_")}.pdf`);
    } catch (e) {
      setAlertText(e instanceof Error ? e.message : "Could not download the bill");
    }
  }

  async function allPdf() {
    if (!rows.length) return setAlertText("No bookings in this list");
    try {
      const html = await fetchHtml(`/api/hotel-bookings/bulk-invoice-html${filterQs}`);
      const label = `${from || "all"}_${to || "all"}`;
      await saveBillPdf(html, `Hotel-Bills-${label}.pdf`);
    } catch (e) {
      setAlertText(e instanceof Error ? e.message : "Could not download the bills");
    }
  }

  // Window-level keys, same as the billing screen: F-keys and Escape work from any field.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (alertText || askDelete) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onExit();
        return;
      }
      const map: Record<string, () => void> = {
        F3: newBooking,
        F4: () => editingId && setAskDelete(true),
        F5: () => void save(),
        F6: () => void billPdf(),
        F7: () => void allPdf(),
      };
      const run = map[e.key];
      if (run) {
        e.preventDefault();
        e.stopPropagation();
        run();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  // Enter moves to the next field in tab order; Enter on a button presses it.
  function onFormKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Enter") return;
    const target = e.target as HTMLElement;
    if (target.tagName === "BUTTON") return;
    e.preventDefault();
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-hf]"));
    const idx = items.indexOf(target);
    (items[idx + 1] ?? items[0])?.focus();
  }

  // Up/Down pick a booking; Enter loads it into the form.
  function onListKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((i) => Math.min(Math.max(0, rows.length - 1), Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter" && selectedRow) {
      e.preventDefault();
      loadIntoForm(selectedRow);
    }
  }

  useEffect(() => {
    listRef.current?.querySelector(".hb-row.on")?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const totalReceivable = rows.reduce((sum, r) => sum + r.totals.totalReceivablePaise, 0);

  return (
    <div className="hb-screen">
      <div className="hb-head">
        <b>Hotel Room Booking</b>
        <span>THE BOSS · Room billing</span>
      </div>

      <div className="hb-body">
        <div className="hb-form" onKeyDown={onFormKey}>
          <fieldset>
            <legend>Guest</legend>
            {FORM_FIELDS.map((f) => (
              <div className="um-field" key={f.key}>
                <span>{f.label}</span>
                <input
                  ref={f.key === "guestName" ? guestRef : undefined}
                  className="win"
                  data-hf
                  type={f.type ?? "text"}
                  value={form[f.key]}
                  onChange={(e) => setField(f.key, e.target.value)}
                />
              </div>
            ))}
          </fieldset>

          <fieldset>
            <legend>Room &amp; Stay</legend>
            {STAY_FIELDS.map((f) => (
              <div className="um-field" key={f.key}>
                <span>{f.label}</span>
                <input
                  className="win"
                  data-hf
                  type={f.type ?? "text"}
                  value={form[f.key]}
                  onChange={(e) => setField(f.key, e.target.value)}
                />
              </div>
            ))}
          </fieldset>

          <fieldset>
            <legend>Charges</legend>
            {CHARGE_FIELDS.map((f) => (
              <div className="um-field" key={f.key}>
                <span>{f.label}</span>
                <input
                  className="win"
                  data-hf
                  inputMode="decimal"
                  value={form[f.key]}
                  onChange={(e) => setField(f.key, e.target.value)}
                />
              </div>
            ))}
            <div className="um-field">
              <span>Payment Mode</span>
              <select className="win" data-hf value={form.paymentMode} onChange={(e) => setField("paymentMode", e.target.value)}>
                {PAYMENT_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
          </fieldset>
        </div>

        <div className="hb-right">
          <div className="hb-filter">
            <label>From <input className="win" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
            <label>To <input className="win" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
            <label>Search <input className="win" value={search} placeholder="name / room / bill" onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void loadRows(); } }} /></label>
            <button type="button" className="fn" onClick={() => void loadRows()}>Show</button>
          </div>

          <div className="hb-grid" ref={listRef} tabIndex={0} onKeyDown={onListKey}>
            <table className="hb-table">
              <thead>
                <tr>
                  <th>Bill No</th>
                  <th>GR No</th>
                  <th>Guest Name</th>
                  <th>Room</th>
                  <th>Arrival</th>
                  <th>Billing Date</th>
                  <th>Days</th>
                  <th className="num">Receivable</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr
                    key={r.id}
                    className={`hb-row${i === selected ? " on" : ""}`}
                    onClick={() => setSelected(i)}
                    onDoubleClick={() => loadIntoForm(r)}
                  >
                    <td>{r.billNo}</td>
                    <td>{r.grNo}</td>
                    <td>{r.guestName}</td>
                    <td>{r.roomNo}</td>
                    <td>{r.arrivalDate}</td>
                    <td>{r.departureDate}</td>
                    <td>{r.days}</td>
                    <td className="num">{rupees(r.totals.totalReceivablePaise)}</td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr><td colSpan={8} className="hb-empty">No bookings</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="hb-foot">
            {rows.length} booking(s) · Total receivable ₹{rupees(totalReceivable)} · Up/Down pick, Enter load, double-click load
          </div>
        </div>
      </div>

      <div className="hb-bar">
        <div className="hb-preview-bar">
          <span>Rooms <b>{preview.rooms}</b> · Days <b>{preview.days}</b> · Per day <b>₹{rupees(preview.perDay)}</b></span>
          <span>Net <b>₹{rupees(preview.net)}</b> · Receivable <b>₹{rupees(preview.receivable)}</b></span>
          {saved && <span>Bill <b>{saved.billNo}</b></span>}
        </div>
        <div className="hb-actions">
          <button type="button" className="fn" onClick={newBooking}>New (F3)</button>
          <button type="button" className="fn" onClick={() => void save()}>{editingId ? "Update (F5)" : "Save (F5)"}</button>
          <button type="button" className="fn" disabled={!editingId} onClick={() => setAskDelete(true)}>Delete (F4)</button>
          <button type="button" className="fn" disabled={!saved} onClick={() => void billPdf()}>Bill PDF (F6)</button>
          <button type="button" className="fn" onClick={() => void allPdf()}>All PDF (F7)</button>
          <button type="button" className="fn" onClick={onExit}>Exit (Esc)</button>
        </div>
      </div>

      {alertText && <AlertBox message={alertText} onClose={() => setAlertText("")} />}
      {askDelete && (
        <ConfirmAsk
          message="Delete this room booking?"
          onYes={() => void deleteSelected()}
          onNo={() => setAskDelete(false)}
        />
      )}
    </div>
  );
}
