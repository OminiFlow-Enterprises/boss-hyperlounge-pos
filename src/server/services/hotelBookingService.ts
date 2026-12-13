import type Database from "better-sqlite3";
import { nextSequence, uuid } from "../lib/ids.js";
import { AppError } from "../lib/errors.js";
import { computeHotelBillTotals, type HotelBookingRecord, type HotelBillTotals } from "../hardware/hotelInvoiceHtml.js";

export interface HotelBookingWithTotals extends HotelBookingRecord {
  totals: HotelBillTotals;
}

export interface HotelBookingInput {
  billNo?: string;
  grNo?: string;
  receiptNo?: number;
  guestName: string;
  billTo?: string;
  companyName?: string;
  companyAddress?: string;
  gstin?: string;
  address?: string;
  city?: string;
  nationality?: string;
  mobile?: string;
  purpose?: string;
  noOfPerson?: string;
  roomNo: string;
  roomCategory?: string;
  planType?: string;
  source?: string;
  arrivalDate: string;
  arrivalTime?: string;
  departureDate: string;
  departureTime?: string;
  days?: number;
  roomCount?: number;
  ratePerRoomPaise?: number;
  sgstRate?: number;
  cgstRate?: number;
  otherDuesPaise?: number;
  allowancePaise?: number;
  advancePaise?: number;
  paymentMode?: string;
  createdBy?: string;
}

interface HotelBookingRow {
  id: string;
  bill_no: string;
  gr_no: string;
  receipt_no: number;
  guest_name: string;
  bill_to: string;
  company_name: string;
  company_address: string;
  gstin: string;
  address: string;
  city: string;
  nationality: string;
  mobile: string;
  purpose: string;
  no_of_person: string;
  room_no: string;
  room_category: string;
  plan_type: string;
  source: string;
  arrival_date: string;
  arrival_time: string;
  departure_date: string;
  departure_time: string;
  days: number;
  room_count: number;
  rate_per_room_paise: number;
  sgst_rate: number;
  cgst_rate: number;
  other_dues_paise: number;
  allowance_paise: number;
  advance_paise: number;
  payment_mode: string;
  created_by: string;
  created_at: string;
}

export function countRooms(roomNo: string): number {
  const parts = String(roomNo || "")
    .split(/[,/&]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return Math.max(1, parts.length);
}

export function calcStayDays(arrivalDate: string, departureDate: string): number {
  const a = /^(\d{4})-(\d{2})-(\d{2})/.exec(arrivalDate || "");
  const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(departureDate || "");
  if (!a || !d) return 1;
  const t1 = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3]));
  const t2 = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]));
  const diff = Math.round((t2 - t1) / 86400000);
  return Math.max(1, diff);
}

function financialYearParts(isoDate: string): { shortFy: string; fullFy: string } {
  const m = /^(\d{4})-(\d{2})/.exec(isoDate || "");
  const year = m ? Number(m[1]) : new Date().getFullYear();
  const month = m ? Number(m[2]) : new Date().getMonth() + 1;
  const startYear = month >= 4 ? year : year - 1;
  const endTwo = String((startYear + 1) % 100).padStart(2, "0");
  const startTwo = String(startYear % 100).padStart(2, "0");
  return { shortFy: `${startTwo}-${endTwo}`, fullFy: `${startYear}-${endTwo}` };
}

function mapRow(row: HotelBookingRow): HotelBookingWithTotals {
  const record: HotelBookingRecord = {
    id: row.id,
    billNo: row.bill_no,
    grNo: row.gr_no,
    receiptNo: row.receipt_no,
    guestName: row.guest_name,
    billTo: row.bill_to,
    companyName: row.company_name,
    companyAddress: row.company_address,
    gstin: row.gstin,
    address: row.address,
    city: row.city,
    nationality: row.nationality,
    mobile: row.mobile,
    purpose: row.purpose,
    noOfPerson: row.no_of_person,
    roomNo: row.room_no,
    roomCategory: row.room_category,
    planType: row.plan_type,
    source: row.source,
    arrivalDate: row.arrival_date,
    arrivalTime: row.arrival_time,
    departureDate: row.departure_date,
    departureTime: row.departure_time,
    days: row.days,
    roomCount: row.room_count,
    ratePerRoomPaise: row.rate_per_room_paise,
    sgstRate: row.sgst_rate,
    cgstRate: row.cgst_rate,
    otherDuesPaise: row.other_dues_paise,
    allowancePaise: row.allowance_paise,
    advancePaise: row.advance_paise,
    paymentMode: row.payment_mode,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
  return { ...record, totals: computeHotelBillTotals(record) };
}

export function listHotelBookings(
  db: Database.Database,
  filters: { from?: string; to?: string; search?: string } = {},
): HotelBookingWithTotals[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.from) {
    where.push("departure_date >= ?");
    params.push(filters.from);
  }
  if (filters.to) {
    where.push("departure_date <= ?");
    params.push(filters.to);
  }
  if (filters.search?.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    where.push("(lower(guest_name) LIKE ? OR lower(room_no) LIKE ? OR lower(bill_no) LIKE ? OR lower(mobile) LIKE ?)");
    params.push(q, q, q, q);
  }
  const sql = `SELECT * FROM hotel_bookings ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY departure_date ASC, receipt_no ASC, created_at ASC`;
  const rows = db.prepare(sql).all(...params) as HotelBookingRow[];
  return rows.map(mapRow);
}

export function getHotelBooking(db: Database.Database, id: string): HotelBookingWithTotals {
  const row = db.prepare("SELECT * FROM hotel_bookings WHERE id = ?").get(id) as HotelBookingRow | undefined;
  if (!row) throw new AppError("Hotel booking not found", 404, "NOT_FOUND");
  return mapRow(row);
}

export function createHotelBooking(db: Database.Database, input: HotelBookingInput): HotelBookingWithTotals {
  const guestName = String(input.guestName ?? "").trim();
  const roomNo = String(input.roomNo ?? "").trim();
  const arrivalDate = String(input.arrivalDate ?? "").trim();
  const departureDate = String(input.departureDate ?? "").trim();
  if (!guestName) throw new AppError("Guest Name is required", 400, "VALIDATION");
  if (!roomNo) throw new AppError("Room No is required", 400, "VALIDATION");
  if (!arrivalDate) throw new AppError("Date of Arrival is required", 400, "VALIDATION");
  if (!departureDate) throw new AppError("Date of Departure (Billing Date) is required", 400, "VALIDATION");

  const seq = nextSequence(db, "hotel_bill", 51);
  const receiptSeq = input.receiptNo && Number.isFinite(input.receiptNo)
    ? Math.round(input.receiptNo)
    : nextSequence(db, "hotel_receipt", 54);
  const fy = financialYearParts(departureDate);
  const billNo = String(input.billNo ?? "").trim() || `${fy.shortFy}/${seq}`;
  const grNo = String(input.grNo ?? "").trim() || `${fy.fullFy}/${seq}`;
  const roomCount = input.roomCount && input.roomCount > 0 ? Math.round(input.roomCount) : countRooms(roomNo);
  const days = input.days && input.days > 0 ? Math.round(input.days) : calcStayDays(arrivalDate, departureDate);
  const ratePerRoomPaise = Number.isFinite(input.ratePerRoomPaise) && (input.ratePerRoomPaise ?? 0) >= 0
    ? Math.round(input.ratePerRoomPaise!)
    : 750000;
  const sgstRate = Number.isFinite(input.sgstRate) ? Number(input.sgstRate) : 9;
  const cgstRate = Number.isFinite(input.cgstRate) ? Number(input.cgstRate) : 9;

  const id = uuid();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO hotel_bookings (
      id, bill_no, gr_no, receipt_no, guest_name, bill_to, company_name, company_address,
      gstin, address, city, nationality, mobile, purpose, no_of_person, room_no,
      room_category, plan_type, source, arrival_date, arrival_time, departure_date, departure_time,
      days, room_count, rate_per_room_paise, sgst_rate, cgst_rate,
      other_dues_paise, allowance_paise, advance_paise, payment_mode, created_by, created_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?
    )
  `).run(
    id,
    billNo,
    grNo,
    receiptSeq,
    guestName,
    String(input.billTo ?? "").trim(),
    String(input.companyName ?? "").trim(),
    String(input.companyAddress ?? "").trim(),
    String(input.gstin ?? "").trim(),
    String(input.address ?? "").trim(),
    String(input.city ?? "").trim(),
    String(input.nationality ?? "INDIAN").trim() || "INDIAN",
    String(input.mobile ?? "").trim(),
    String(input.purpose ?? "stay").trim(),
    String(input.noOfPerson ?? "").trim(),
    roomNo,
    String(input.roomCategory ?? "DELUXE").trim() || "DELUXE",
    String(input.planType ?? "EP").trim() || "EP",
    String(input.source ?? "Direct").trim() || "Direct",
    arrivalDate,
    String(input.arrivalTime ?? "").trim(),
    departureDate,
    String(input.departureTime ?? "").trim(),
    days,
    roomCount,
    ratePerRoomPaise,
    sgstRate,
    cgstRate,
    Math.round(input.otherDuesPaise ?? 0),
    Math.round(input.allowancePaise ?? 0),
    Math.round(input.advancePaise ?? 0),
    String(input.paymentMode ?? "CASH").trim() || "CASH",
    String(input.createdBy ?? "adminRD").trim() || "adminRD",
    now,
  );
  return getHotelBooking(db, id);
}

export function updateHotelBooking(db: Database.Database, id: string, input: Partial<HotelBookingInput>): HotelBookingWithTotals {
  const existing = getHotelBooking(db, id);
  const guestName = String(input.guestName ?? existing.guestName).trim();
  const roomNo = String(input.roomNo ?? existing.roomNo).trim();
  const arrivalDate = String(input.arrivalDate ?? existing.arrivalDate).trim();
  const departureDate = String(input.departureDate ?? existing.departureDate).trim();
  if (!guestName) throw new AppError("Guest Name is required", 400, "VALIDATION");
  if (!roomNo) throw new AppError("Room No is required", 400, "VALIDATION");
  if (!arrivalDate) throw new AppError("Date of Arrival is required", 400, "VALIDATION");
  if (!departureDate) throw new AppError("Date of Departure (Billing Date) is required", 400, "VALIDATION");

  const roomCount = input.roomCount && input.roomCount > 0 ? Math.round(input.roomCount) : countRooms(roomNo);
  const days = input.days && input.days > 0 ? Math.round(input.days) : calcStayDays(arrivalDate, departureDate);

  db.prepare(`
    UPDATE hotel_bookings SET
      bill_no = ?, gr_no = ?, receipt_no = ?, guest_name = ?, bill_to = ?,
      company_name = ?, company_address = ?, gstin = ?, address = ?, city = ?,
      nationality = ?, mobile = ?, purpose = ?, no_of_person = ?, room_no = ?,
      room_category = ?, plan_type = ?, source = ?, arrival_date = ?, arrival_time = ?,
      departure_date = ?, departure_time = ?, days = ?, room_count = ?,
      rate_per_room_paise = ?, sgst_rate = ?, cgst_rate = ?,
      other_dues_paise = ?, allowance_paise = ?, advance_paise = ?, payment_mode = ?
    WHERE id = ?
  `).run(
    String(input.billNo ?? existing.billNo).trim() || existing.billNo,
    String(input.grNo ?? existing.grNo).trim() || existing.grNo,
    input.receiptNo && Number.isFinite(input.receiptNo) ? Math.round(input.receiptNo) : existing.receiptNo,
    guestName,
    String(input.billTo ?? existing.billTo).trim(),
    String(input.companyName ?? existing.companyName).trim(),
    String(input.companyAddress ?? existing.companyAddress).trim(),
    String(input.gstin ?? existing.gstin).trim(),
    String(input.address ?? existing.address).trim(),
    String(input.city ?? existing.city).trim(),
    String(input.nationality ?? existing.nationality).trim() || "INDIAN",
    String(input.mobile ?? existing.mobile).trim(),
    String(input.purpose ?? existing.purpose).trim(),
    String(input.noOfPerson ?? existing.noOfPerson).trim(),
    roomNo,
    String(input.roomCategory ?? existing.roomCategory).trim() || "DELUXE",
    String(input.planType ?? existing.planType).trim() || "EP",
    String(input.source ?? existing.source).trim() || "Direct",
    arrivalDate,
    String(input.arrivalTime ?? existing.arrivalTime).trim(),
    departureDate,
    String(input.departureTime ?? existing.departureTime).trim(),
    days,
    roomCount,
    Number.isFinite(input.ratePerRoomPaise) ? Math.round(input.ratePerRoomPaise!) : existing.ratePerRoomPaise,
    Number.isFinite(input.sgstRate) ? Number(input.sgstRate) : existing.sgstRate,
    Number.isFinite(input.cgstRate) ? Number(input.cgstRate) : existing.cgstRate,
    Number.isFinite(input.otherDuesPaise) ? Math.round(input.otherDuesPaise!) : existing.otherDuesPaise,
    Number.isFinite(input.allowancePaise) ? Math.round(input.allowancePaise!) : existing.allowancePaise,
    Number.isFinite(input.advancePaise) ? Math.round(input.advancePaise!) : existing.advancePaise,
    String(input.paymentMode ?? existing.paymentMode).trim() || "CASH",
    id,
  );
  return getHotelBooking(db, id);
}

export function deleteHotelBooking(db: Database.Database, id: string): void {
  const res = db.prepare("DELETE FROM hotel_bookings WHERE id = ?").run(id);
  if (res.changes === 0) throw new AppError("Hotel booking not found", 404, "NOT_FOUND");
}

/** Seed the 10 entries from hotel.pdf on initial migration. */
export function seedInitialHotelBookings(db: Database.Database): void {
  const existing = db.prepare("SELECT COUNT(*) AS c FROM hotel_bookings").get() as { c: number };
  if (existing.c > 0) return;

  const entries: HotelBookingInput[] = [
    {
      arrivalDate: "2026-11-22",
      arrivalTime: "8.40 pm",
      roomNo: "907",
      guestName: "Mannu Meena",
      address: "jaipur",
      mobile: "9116699917",
      purpose: "stay",
      noOfPerson: "3-male",
      departureDate: "2026-11-23",
      departureTime: "2.15 am",
    },
    {
      arrivalDate: "2026-11-24",
      arrivalTime: "5.00 pm",
      roomNo: "907",
      guestName: "Ishika bansal",
      address: "Ajmer",
      mobile: "9929099987",
      purpose: "stay",
      noOfPerson: "1-male, 1-female",
      departureDate: "2026-11-25",
      departureTime: "9.40 am",
    },
    {
      arrivalDate: "2026-11-25",
      arrivalTime: "1.30 pm",
      roomNo: "906, 907, 908",
      guestName: "Ramesh ji",
      address: "Bhilwara",
      mobile: "9318305787",
      purpose: "stay",
      noOfPerson: "3-male",
      departureDate: "2026-11-26",
      departureTime: "11.50 am",
    },
    {
      arrivalDate: "2026-11-26",
      arrivalTime: "2.15 pm",
      roomNo: "906, 908",
      guestName: "Harender Kumar",
      address: "delhi",
      mobile: "9318305787",
      purpose: "stay",
      noOfPerson: "8-male",
      departureDate: "2026-11-27",
      departureTime: "6.00 am",
    },
    {
      arrivalDate: "2026-11-26",
      arrivalTime: "5.40 pm",
      roomNo: "901, 907",
      guestName: "Ashu ji",
      address: "delhi",
      mobile: "9722863314",
      purpose: "stay",
      noOfPerson: "2-male",
      departureDate: "2026-11-23",
      departureTime: "11.00 pm, 8.15 pm",
    },
    {
      arrivalDate: "2026-11-27",
      arrivalTime: "4.30 pm",
      roomNo: "906, 908",
      guestName: "yogi ji dj",
      address: "delhi",
      mobile: "",
      purpose: "stay",
      noOfPerson: "2-male",
      departureDate: "2026-11-28",
      departureTime: "6.00 am",
    },
    {
      arrivalDate: "2026-11-27",
      arrivalTime: "8.20 pm",
      roomNo: "911",
      guestName: "suraj kumar",
      address: "krishan vihar delhi",
      mobile: "8005424853",
      purpose: "music artist",
      noOfPerson: "1-male, 3-female",
      departureDate: "2026-11-28",
      departureTime: "1.00 am",
    },
    {
      arrivalDate: "2026-11-27",
      arrivalTime: "8.40 pm",
      roomNo: "910",
      guestName: "Yesh Sharma",
      address: "Chandpole Bazar jaipur",
      mobile: "9782310168",
      purpose: "stay",
      noOfPerson: "1",
      departureDate: "2026-11-28",
      departureTime: "1.30 pm",
    },
    {
      arrivalDate: "2026-11-28",
      arrivalTime: "9.30 pm",
      roomNo: "910",
      guestName: "Sandeep Patni",
      address: "Bagru Jaipur",
      mobile: "9024620824",
      purpose: "stay",
      noOfPerson: "1-male, 1-female",
      departureDate: "2026-11-29",
      departureTime: "10.30 am",
    },
    {
      arrivalDate: "2026-11-29",
      arrivalTime: "11.55 pm",
      roomNo: "908",
      guestName: "laky",
      address: "delhi",
      mobile: "9795138820",
      purpose: "stay",
      noOfPerson: "1-male",
      departureDate: "2026-11-30",
      departureTime: "11.00 am",
    },
  ];

  for (const entry of entries) {
    createHotelBooking(db, {
      ...entry,
      ratePerRoomPaise: 750000,
      sgstRate: 9,
      cgstRate: 9,
      paymentMode: "CASH",
      createdBy: "adminRD",
    });
  }
}
