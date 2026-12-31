import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { hashPassword, newToken } from "../src/auth";
import { insertAircraft, insertUser } from "../src/db";
import { replaceInsurancePdf } from "../src/documents";
import { giveSignedAgreement } from "./agreement_fixture";
import { amountsChanged, flightAmountsLocked, parseLogEdit } from "../src/log_edit";
import { addDays, formatDateTime, todayInZone, zonedTimeToUtc } from "../src/time";
import { pdfText } from "../src/text_pdf";
import type { Aircraft, User } from "../src/types";

const db = () => (env as unknown as { DB: D1Database }).DB;
const BASE = "https://rampboard.test";

async function reset(): Promise<void> {
  await db().exec(`
    DELETE FROM email_outbox;
    DELETE FROM tbx_entries;
    DELETE FROM flight_log_edits;
    DELETE FROM flight_logs;
    DELETE FROM reservations;
    DELETE FROM agreement_signatures;
    DELETE FROM user_document_chunks;
    DELETE FROM user_documents;
    DELETE FROM sessions;
    DELETE FROM aircraft;
    DELETE FROM users;
  `);
}

async function makeUser(partial: Partial<User> & Pick<User, "email" | "name" | "role">): Promise<User> {
  const user: User = {
    id: partial.id ?? crypto.randomUUID(),
    email: partial.email,
    passwordHash: await hashPassword("Pattern123!"),
    name: partial.name,
    role: partial.role,
    phone: null,
    certificateType: "private",
    certificateNumber: null,
    medicalClass: "third",
    medicalExpiration: addDays(todayInZone(), 200),
    instructorRateCents: partial.instructorRateCents === undefined ? (partial.role === "instructor" ? 7500 : null) : partial.instructorRateCents,
    icalToken: newToken(),
    createdAt: new Date().toISOString(),
    deletedAt: null,
  };
  await insertUser(db(), user);
  return user;
}

async function makeAircraft(): Promise<Aircraft> {
  const aircraft: Aircraft = {
    id: crypto.randomUUID(),
    tailNumber: "N1561Y",
    make: "Cessna",
    model: "172C",
    year: 1962,
    hourlyWetCents: 15500,
    hourlyDryCents: null,
    defaultRate: "wet",
    status: "available",
    hobbs: 400,
    tach: 300,
    notes: null,
    createdAt: new Date().toISOString(),
  };
  await insertAircraft(db(), aircraft);
  return aircraft;
}

async function post(path: string, fields: Record<string, string>, cookie = ""): Promise<Response> {
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded", origin: BASE });
  if (cookie) headers.set("cookie", cookie);
  return SELF.fetch(`${BASE}${path}`, { method: "POST", headers, body: new URLSearchParams(fields), redirect: "manual" });
}

async function get(path: string, cookie = ""): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, { headers: cookie ? { cookie } : {}, redirect: "manual" });
}

function sessionCookie(response: Response): string {
  const cookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie") ?? ""];
  const token = cookies.map((cookie) => /rampboard_session=([^;]+)/.exec(cookie)?.[1]).find(Boolean);
  if (!token) throw new Error("Missing session cookie");
  return `rampboard_session=${token}`;
}

async function login(email: string | null): Promise<string> {
  if (!email) throw new Error("no email");
  const response = await post("/login", { email, password: "Pattern123!" });
  expect(response.status).toBe(303);
  return sessionCookie(response);
}

async function insertCheckedIn(input: {
  aircraftId: string;
  pilotId: string;
  instructorId: string | null;
  createdBy: string;
  startsAt: string;
  endsAt: string;
  external?: boolean;
}): Promise<{ logId: string; reservationId: string }> {
  const reservationId = crypto.randomUUID();
  const logId = crypto.randomUUID();
  const now = "2026-06-01T12:00:00.000Z";
  await db()
    .prepare(
      `INSERT INTO reservations (
         id, aircraft_id, pilot_id, instructor_id, starts_at, ends_at, status, rate_basis,
         hobbs_out, tach_out, hobbs_in, tach_in, notes, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'checked_in', 'wet', 100, 80, 101.4, 81, 'Original route', ?, ?, ?)`,
    )
    .bind(reservationId, input.aircraftId, input.pilotId, input.instructorId, input.startsAt, input.endsAt, input.createdBy, now, now)
    .run();
  await db()
    .prepare(
      `INSERT INTO flight_logs (
         id, reservation_id, pilot_id, instructor_id, aircraft_id, hobbs_out, hobbs_in, tach_out, tach_in, flight_hours,
         aircraft_rate_cents, aircraft_cost_cents, instructor_rate_cents, instructor_hours, instructor_cost_cents,
         ground_hours, ground_rate_cents, ground_cost_cents, total_cost_cents, rate_basis, created_at,
         fuel_added_gal, oil_added_qt, paid, billing_status, billing_note
       ) VALUES (?, ?, ?, ?, ?, 100, 101.4, 80, 81, 1.4, ?, ?, ?, 1.4, ?, 1.5, ?, ?, ?, 'wet', ?, 5, 1, 0, ?, ?)`,
    )
    .bind(
      logId,
      reservationId,
      input.pilotId,
      input.instructorId,
      input.aircraftId,
      input.external ? 0 : 15500,
      input.external ? 0 : 21700,
      input.external ? 0 : 7500,
      input.external ? 0 : 10500,
      input.external ? 0 : 7500,
      input.external ? 0 : 11250,
      input.external ? 0 : 43450,
      input.startsAt,
      input.external ? "external" : "in_app",
      input.external ? "Already settled outside the app. No new bill is created." : null,
    )
    .run();
  return { logId, reservationId };
}

function comingUp(html: string): string {
  const start = html.indexOf('id="dash-coming-up"');
  const end = html.indexOf('id="dash-aircraft"');
  return html.slice(start, end);
}

beforeEach(reset);

describe("admin edit of a finished flight", () => {
  it("rejects a future date before saving", () => {
    const today = "2026-11-12";
    const parsed = parseLogEdit(
      {
        startsAt: "2026-11-13T09:00",
        endsAt: "2026-11-13T11:00",
        hobbsOut: "100.0",
        hobbsIn: "101.4",
        tachOut: "80.0",
        tachIn: "81.0",
        instructorId: "",
        groundHours: "",
        fuelAddedGal: "",
        oilAddedQt: "",
        notes: "",
      },
      { today, billingStatus: "in_app", aircraftRateCents: 15500, instructor: null, instructorWasChosen: false },
    );
    expect(parsed.ok).toBe(false);
    expect(flightAmountsLocked({ billingStatus: "in_app", paid: true, aircraftPaymentMethod: null, instructorPaymentMethod: null })).toBe(true);
    expect(amountsChanged(
      { hobbsOut: 100, hobbsIn: 101.4, instructorId: "cfi", groundHours: 1.5 },
      { hobbsOut: 100, hobbsIn: 101.4, instructorId: "cfi", groundHours: 1.5 },
    )).toBe(false);
  });

  it("lets an admin change the date without touching charges, and syncs the reservation", async () => {
    const admin = await makeUser({ email: "kyle@example.com", name: "Kyle Bushman", role: "admin" });
    const juan = await makeUser({ email: "juan@example.com", name: "Juan Valdivia", role: "admin", instructorRateCents: 7500 });
    const instructor = await makeUser({ email: "cfi@example.com", name: "CFI One", role: "instructor" });
    const renter = await makeUser({ email: "renter@example.com", name: "Rita Renter", role: "renter" });
    const aircraft = await makeAircraft();
    const originalStart = zonedTimeToUtc(`${addDays(todayInZone(), -2)}T09:00`).toISOString();
    const originalEnd = zonedTimeToUtc(`${addDays(todayInZone(), -2)}T11:00`).toISOString();
    const flight = await insertCheckedIn({
      aircraftId: aircraft.id,
      pilotId: renter.id,
      instructorId: juan.id,
      createdBy: admin.id,
      startsAt: originalStart,
      endsAt: originalEnd,
    });
    const adminCookie = await login(admin.email);
    for (const person of [instructor, renter]) {
      const cookie = await login(person.email);
      expect((await get(`/logs/${flight.logId}/edit`, cookie)).status).toBe(403);
      expect((await post(`/logs/${flight.logId}/edit`, { starts_at: `${addDays(todayInZone(), -5)}T09:00`, ends_at: `${addDays(todayInZone(), -5)}T11:00` }, cookie)).status).toBe(403);
      expect(await (await get(`/logs/${flight.logId}`, cookie)).text()).not.toContain(`/logs/${flight.logId}/edit`);
    }
    const detail = await (await get(`/logs/${flight.logId}`, adminCookie)).text();
    expect(detail).toContain("Edit this flight");
    const editor = await (await get(`/logs/${flight.logId}/edit`, adminCookie)).text();
    expect(editor).toContain("Save flight");
    expect(editor).toContain("Juan Valdivia");

    const correctedDay = addDays(todayInZone(), -10);
    const saved = await post(
      `/logs/${flight.logId}/edit`,
      {
        starts_at: `${correctedDay}T09:00`,
        ends_at: `${correctedDay}T11:00`,
        hobbs_out: "100.0",
        hobbs_in: "101.4",
        tach_out: "80.0",
        tach_in: "81.0",
        instructor_id: juan.id,
        ground_hours: "1.5",
        fuel_added_gal: "5",
        oil_added_qt: "1",
        notes: "Original route",
      },
      adminCookie,
    );
    expect(saved.status).toBe(303);
    const row = await db()
      .prepare(
        `SELECT created_at, aircraft_cost_cents, instructor_cost_cents, ground_cost_cents, total_cost_cents, paid, aircraft_rate_cents, flight_hours
         FROM flight_logs WHERE id = ?`,
      )
      .bind(flight.logId)
      .first<{
        created_at: string;
        aircraft_cost_cents: number;
        instructor_cost_cents: number;
        ground_cost_cents: number;
        total_cost_cents: number;
        paid: number;
        aircraft_rate_cents: number;
        flight_hours: number;
      }>();
    expect(row).toMatchObject({
      aircraft_cost_cents: 21700,
      instructor_cost_cents: 10500,
      ground_cost_cents: 11250,
      total_cost_cents: 43450,
      paid: 0,
      aircraft_rate_cents: 15500,
    });
    expect(row?.flight_hours).toBeCloseTo(1.4);
    expect(formatDateTime(row?.created_at ?? "")).toContain("9:00");
    const reservation = await db()
      .prepare("SELECT starts_at, ends_at, status, created_at FROM reservations WHERE id = ?")
      .bind(flight.reservationId)
      .first<{ starts_at: string; ends_at: string; status: string; created_at: string }>();
    expect(reservation?.starts_at).toBe(row?.created_at);
    expect(reservation?.status).toBe("checked_in");
    expect(reservation?.created_at).toBe("2026-06-01T12:00:00.000Z");
    expect(formatDateTime(reservation?.ends_at ?? "")).toContain("11:00");
    const bill = await (await get(`/logs/${flight.logId}/bill/aircraft`, adminCookie)).text();
    expect(bill).toContain(formatDateTime(row?.created_at ?? ""));
    const pdf = pdfText(new Uint8Array(await (await get(`/logs/${flight.logId}/record.pdf`, adminCookie)).arrayBuffer()));
    expect(pdf).toContain(formatDateTime(row?.created_at ?? ""));
    expect((await db().prepare("SELECT hobbs, tach FROM aircraft WHERE id = ?").bind(aircraft.id).first())).toEqual({ hobbs: 400, tach: 300 });
    expect((await db().prepare("SELECT COUNT(*) AS n FROM tbx_entries").first<{ n: number }>())?.n).toBe(0);
    const audit = await db().prepare("SELECT note, edited_by FROM flight_log_edits WHERE flight_log_id = ?").bind(flight.logId).first<{ note: string; edited_by: string }>();
    expect(audit?.edited_by).toBe(admin.id);
    expect(audit?.note).toContain("Date");
    expect(audit?.note).toContain("->");
    expect(comingUp(await (await get("/", adminCookie)).text())).not.toContain(flight.reservationId);

    const future = await post(
      `/logs/${flight.logId}/edit`,
      {
        starts_at: `${addDays(todayInZone(), 1)}T09:00`,
        ends_at: `${addDays(todayInZone(), 1)}T11:00`,
        hobbs_out: "100.0",
        hobbs_in: "101.4",
        tach_out: "80.0",
        tach_in: "81.0",
        instructor_id: juan.id,
        ground_hours: "1.5",
        fuel_added_gal: "5",
        oil_added_qt: "1",
        notes: "Original route",
      },
      adminCookie,
    );
    expect(future.status).toBe(422);
    expect(await future.text()).toContain("in the future");

    await db().prepare("UPDATE flight_logs SET paid = 1, aircraft_payment_method = 'cash', instructor_payment_method = 'check' WHERE id = ?").bind(flight.logId).run();
    const blocked = await post(
      `/logs/${flight.logId}/edit`,
      {
        starts_at: `${correctedDay}T09:00`,
        ends_at: `${correctedDay}T11:00`,
        hobbs_out: "100.0",
        hobbs_in: "102.0",
        tach_out: "80.0",
        tach_in: "81.0",
        instructor_id: juan.id,
        ground_hours: "1.5",
        fuel_added_gal: "5",
        oil_added_qt: "1",
        notes: "Original route",
      },
      adminCookie,
    );
    expect(blocked.status).toBe(422);
    expect(await blocked.text()).toContain("Mark it unpaid");
    expect((await db().prepare("SELECT aircraft_cost_cents, paid FROM flight_logs WHERE id = ?").bind(flight.logId).first())).toMatchObject({
      aircraft_cost_cents: 21700,
      paid: 1,
    });

    const outside = await insertCheckedIn({
      aircraftId: aircraft.id,
      pilotId: renter.id,
      instructorId: null,
      createdBy: admin.id,
      startsAt: originalStart,
      endsAt: originalEnd,
      external: true,
    });
    const outsideDay = addDays(todayInZone(), -12);
    const outsideSaved = await post(
      `/logs/${outside.logId}/edit`,
      {
        starts_at: `${outsideDay}T08:00`,
        ends_at: `${outsideDay}T10:00`,
        hobbs_out: "100.0",
        hobbs_in: "103.0",
        tach_out: "",
        tach_in: "",
        instructor_id: "",
        ground_hours: "",
        fuel_added_gal: "",
        oil_added_qt: "",
        notes: "Imported day",
      },
      adminCookie,
    );
    expect(outsideSaved.status).toBe(303);
    const outsideRow = await db()
      .prepare("SELECT total_cost_cents, billing_status, flight_hours, created_at FROM flight_logs WHERE id = ?")
      .bind(outside.logId)
      .first<{ total_cost_cents: number; billing_status: string; flight_hours: number; created_at: string }>();
    expect(outsideRow?.billing_status).toBe("external");
    expect(outsideRow?.total_cost_cents).toBe(0);
    expect(outsideRow?.flight_hours).toBeCloseTo(3);
    const outsideReservation = await db().prepare("SELECT starts_at FROM reservations WHERE id = ?").bind(outside.reservationId).first<{ starts_at: string }>();
    expect(outsideReservation?.starts_at).toBe(outsideRow?.created_at);
  });

  it("moves the airplane meters up when an edit raises Hobbs or tach, and does not roll them back", async () => {
    const admin = await makeUser({ email: "kyle@example.com", name: "Kyle Bushman", role: "admin" });
    const renter = await makeUser({ email: "renter@example.com", name: "Rita Renter", role: "renter" });
    const aircraft = await makeAircraft();
    const day = addDays(todayInZone(), -2);
    const flight = await insertCheckedIn({
      aircraftId: aircraft.id,
      pilotId: renter.id,
      instructorId: null,
      createdBy: admin.id,
      startsAt: zonedTimeToUtc(`${day}T09:00`).toISOString(),
      endsAt: zonedTimeToUtc(`${day}T11:00`).toISOString(),
      external: true,
    });
    const adminCookie = await login(admin.email);
    const raised = await post(
      `/logs/${flight.logId}/edit`,
      {
        starts_at: `${day}T09:00`,
        ends_at: `${day}T11:00`,
        hobbs_out: "400.0",
        hobbs_in: "412.5",
        tach_out: "300.0",
        tach_in: "310.2",
        instructor_id: "",
        ground_hours: "",
        fuel_added_gal: "",
        oil_added_qt: "",
        notes: "Corrected meters",
      },
      adminCookie,
    );
    expect(raised.status).toBe(303);
    expect(await db().prepare("SELECT hobbs, tach FROM aircraft WHERE id = ?").bind(aircraft.id).first()).toEqual({ hobbs: 412.5, tach: 310.2 });
    expect(await (await get("/aircraft", adminCookie)).text()).toContain("Hobbs 412.5 · Tach 310.2");

    const older = await insertCheckedIn({
      aircraftId: aircraft.id,
      pilotId: renter.id,
      instructorId: null,
      createdBy: admin.id,
      startsAt: zonedTimeToUtc(`${addDays(todayInZone(), -6)}T09:00`).toISOString(),
      endsAt: zonedTimeToUtc(`${addDays(todayInZone(), -6)}T11:00`).toISOString(),
      external: true,
    });
    const olderDay = addDays(todayInZone(), -6);
    const lowered = await post(
      `/logs/${older.logId}/edit`,
      {
        starts_at: `${olderDay}T09:00`,
        ends_at: `${olderDay}T11:00`,
        hobbs_out: "100.0",
        hobbs_in: "101.4",
        tach_out: "80.0",
        tach_in: "81.0",
        instructor_id: "",
        ground_hours: "",
        fuel_added_gal: "",
        oil_added_qt: "",
        notes: "Older flight",
      },
      adminCookie,
    );
    expect(lowered.status).toBe(303);
    expect(await db().prepare("SELECT hobbs, tach FROM aircraft WHERE id = ?").bind(aircraft.id).first()).toEqual({ hobbs: 412.5, tach: 310.2 });

    await giveSignedAgreement(db(), renter);
    await replaceInsurancePdf(db(), {
      userId: renter.id,
      fileName: "sample-insurance.pdf",
      bytes: new TextEncoder().encode("%PDF-1.4\n"),
      uploadedBy: renter.id,
    });
    const reservationId = crypto.randomUUID();
    const now = new Date().toISOString();
    await db()
      .prepare(
        `INSERT INTO reservations (id, aircraft_id, pilot_id, instructor_id, starts_at, ends_at, status, rate_basis, notes, created_by, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?, 'scheduled', 'wet', NULL, ?, ?, ?)`,
      )
      .bind(reservationId, aircraft.id, renter.id, `${addDays(todayInZone(), 1)}T18:00:00.000Z`, `${addDays(todayInZone(), 1)}T20:00:00.000Z`, admin.id, now, now)
      .run();
    const checkout = await (await get(`/reservations/${reservationId}`, adminCookie)).text();
    expect(checkout).toContain('name="hobbs_out"');
    expect(checkout).toContain('value="412.5"');
    expect(checkout).toContain('value="310.2"');
    expect((await db().prepare("SELECT COUNT(*) AS n FROM tbx_entries").first<{ n: number }>())?.n).toBe(0);
  });
});
