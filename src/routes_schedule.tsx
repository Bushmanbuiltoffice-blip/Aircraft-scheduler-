/** @jsxImportSource hono/jsx */
import type { Context, Hono } from "hono";
import { RESOURCE_TONES, buildDayBoard, buildMonthCalendar, buildWeekBoard, type BoardEvent, type BoardResource, type MonthEntry } from "./board";
import { booksOnlySelf, canBookDespiteEligibility, computeFlightCost, eligibilityAllowsBooking, medicalWaivedByInstructor, meterWarnings, pilotEligibility, soloCheckoutNeedsInsurance, validateReservationWindow } from "./domain";
import { agreementAllowsCheckout, agreementCheckoutMessage, agreementStatus, getAgreement } from "./agreement";
import { canAdjustGround, canPrintAircraftBill, canPrintInstructorBill, externalBillReason, groundInstructionCents, instructorBillBlockedReason, parseBillPaymentMethod, parseGroundHours } from "./bills";
import { AircraftBillPage, InstructorBillPage, NoBillPage } from "./pages_bills";
import { ensureInsuranceExpiration } from "./documents";
import { createEmailSender, reservationMessage, safeSend } from "./email";
import { formatMoney, parseFuelGallons, parseMeter, parseOilQuarts } from "./format";
import { buildIcal, type IcalEvent } from "./ical";
import { STUDENT_SOLO_WARNING, clashMessage, pageNotice, soloInsuranceMissingMessage } from "./copy";
import {
  billingByPilot,
  clearRentalPayment,
  saveBillPaymentMethod,
  updateFlightLogOil,
  updateFlightLogFuel,
  updateFlightLogGround,
  cancelReservation,
  checkInReservation,
  checkoutReservation,
  findBookingClash,
  getAircraft,
  getCheckout,
  getFlightLog,
  getFlightLogByReservation,
  getScheduleEntry,
  getUserByIcalToken,
  getUserById,
  insertReservationIfFree,
  listAircraft,
  listCheckoutsForUser,
  listFlightLogEdits,
  listFlightLogs,
  listInstructors,
  listMaintenance,
  listComingUpForParticipant,
  listReservationsOverlapping,
  listUpcoming,
  listUsers,
  monthTotals,
  updateReservationIfFree,
} from "./db";
import { checked, field, isUuid, readForm, viewerOf } from "./http";
import { DASHBOARD_LOG_LIMIT, DashboardPage } from "./pages_dash";
import { FlightRecordPage } from "./pages_flight_record";
import { aircraftBillLines, aircraftPdfName, flightRecordLines, flightRecordPdfName, instructorBillLines, instructorPdfName } from "./printable";
import { textPdf } from "./text_pdf";
import { LogDetailPage, LogsPage } from "./pages_logs";
import { ReservationPage } from "./pages_reservation";
import { ReservationFormPage, SchedulePage, type ReservationFormValues } from "./pages_schedule";
import { document, SimpleMessage } from "./ui";
import { canMarkPaid, safeReturnPath, withNotice } from "./payment";
import {
  addDays,
  defaultBookingWindow,
  formatDateTime,
  formatDayKey,
  formatLongDay,
  formatTime,
  hourInZone,
  monthGrid,
  monthRange,
  parseDay,
  parseLocalDateTime,
  startOfWeek,
  todayInZone,
  zonedTimeToUtc,
} from "./time";
import type { Aircraft, AppEnv, MaintenanceBlock, RateBasis, ReservationStatus, ScheduleEntry, User } from "./types";
import { registerLogEdits } from "./routes_log_edit";
import { registerPastFlights } from "./routes_past_flight";
import { ORG_NAME, TIME_ZONE } from "./types";

export function registerSchedule(app: Hono<AppEnv>): void {
  registerPastFlights(app);
  registerLogEdits(app);
  app.get("/", async (c) => {
    const user = mustUser(c);
    const now = new Date();
    const today = todayInZone(now);
    const day = dayBounds(today);
    const month = monthRange(today, TIME_ZONE);
    const monthLabel = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, month: "long" }).format(now);
    const [aircraft, maintenance, todayAll, dispatchOrPersonal, ownComingUp, logs, billing, totals, checkouts] = await Promise.all([
      listAircraft(c.env.DB),
      listMaintenance(c.env.DB, day.startIso, day.endIso),
      listReservationsOverlapping(c.env.DB, day.startIso, day.endIso),
      user.role === "admin"
        ? listUpcoming(c.env.DB, day.endIso, 12)
        : listComingUpForParticipant(c.env.DB, user.id, now.toISOString(), 30),
      user.role === "admin" && user.instructorRateCents != null
        ? listComingUpForParticipant(c.env.DB, user.id, now.toISOString(), 30)
        : Promise.resolve([]),
      listFlightLogs(
        c.env.DB,
        user.role === "admin"
          ? { limit: DASHBOARD_LOG_LIMIT }
          : user.role === "instructor"
            ? { instructorOrPilotId: user.id, limit: DASHBOARD_LOG_LIMIT }
            : { pilotId: user.id, limit: DASHBOARD_LOG_LIMIT },
      ),
      user.role === "admin" ? billingByPilot(c.env.DB) : Promise.resolve([]),
      monthTotals(c.env.DB, month.startIso, month.endIso),
      listCheckoutsForUser(c.env.DB, user.id),
    ]);
    const upcomingAll = mergeOwnComingUp(dispatchOrPersonal, ownComingUp);
    const todayItems = user.role === "admin" ? todayAll : todayAll.filter((item) => item.pilotId === user.id || item.instructorId === user.id);
    const tails = new Map(aircraft.map((item) => [item.id, item.tailNumber]));
    const medicalBanner = medicalBannerFor(user, today);
    return c.html(
      document(
        <DashboardPage
          viewer={viewerOf(user)}
          path="/"
          notice={pageNotice(c.req.query("notice"))}
          usingDevSecret={c.get("usingDevSecret")}
          todayLabel={formatLongDay(today)}
          today={todayItems}
          upcoming={upcomingAll}
          aircraft={aircraft}
          maintenance={maintenance.filter((block) => block.startsAt <= now.toISOString() && block.endsAt > now.toISOString())}
          logs={logs}
          billing={billing}
          month={{ ...totals, label: monthLabel }}
          medicalBanner={medicalBanner}
          checkouts={checkouts.map((checkout) => ({ ...checkout, tail: tails.get(checkout.aircraftId) ?? "Aircraft" }))}
        />,
      ),
    );
  });

  app.get("/schedule", async (c) => {
    const user = mustUser(c);
    const today = todayInZone();
    const anchor = parseDay(c.req.query("date") ?? "") ?? today;
    const requested = c.req.query("view");
    const view = requested === "week" || requested === "month" ? requested : "day";
    const board = c.req.query("board") === "instructors" ? "instructors" : "aircraft";
    const weekStart = startOfWeek(anchor);
    const days = Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
    const weeks = view === "month" ? monthGrid(anchor).weeks : [];
    const rangeStart = view === "month"
      ? dayBounds(weeks[0]?.[0] ?? anchor).startIso
      : view === "week"
        ? dayBounds(days[0]!).startIso
        : dayBounds(anchor).startIso;
    const rangeEnd = view === "month"
      ? dayBounds(addDays(weeks.at(-1)?.at(-1) ?? anchor, 1)).startIso
      : view === "week"
        ? dayBounds(addDays(days[6]!, 1)).startIso
        : dayBounds(anchor).endIso;
    const [aircraft, instructors, reservations, maintenance] = await Promise.all([
      listAircraft(c.env.DB),
      listInstructors(c.env.DB),
      listReservationsOverlapping(c.env.DB, rangeStart, rangeEnd),
      listMaintenance(c.env.DB, rangeStart, rangeEnd),
    ]);
    const resources = board === "aircraft" ? aircraftResources(aircraft, anchor) : instructorResources(instructors, anchor);
    const events = boardEvents(board, reservations, maintenance, aircraft);
    const dayBoard = buildDayBoard(anchor, resources, events, anchor === today ? new Date() : null);
    const weekRows = buildWeekBoard(days, resources, events);
    return c.html(
      document(
        <SchedulePage
          viewer={viewerOf(user)}
          path="/schedule"
          notice={pageNotice(c.req.query("notice"))}
          usingDevSecret={c.get("usingDevSecret")}
          view={view}
          board={board}
          anchor={anchor}
          today={today}
          nowHour={anchor === today ? hourInZone() : null}
          lanes={dayBoard.lanes}
          nowPct={dayBoard.nowPct}
          weekDays={days}
          weekRows={weekRows}
          monthWeeks={buildMonthCalendar(weeks, anchor.slice(0, 7), monthEntries(reservations, maintenance, aircraft))}
        />,
      ),
    );
  });

  app.get("/reservations/new", async (c) => {
    const user = mustUser(c);
    const now = new Date();
    const today = todayInZone(now);
    const date = parseDay(c.req.query("date") ?? "") ?? today;
    const window = defaultBookingWindow(date, today, now, c.req.query("start"));
    const aircraft = await listAircraft(c.env.DB);
    const requestedAircraft = c.req.query("aircraft") ?? "";
    // Preselect the requested airplane, or the first one in service (N1561Y today).
    const selected =
      aircraft.find((item) => item.id === requestedAircraft) ?? aircraft.find((item) => item.status !== "grounded");
    return renderBookingForm(c, {
      mode: "create",
      action: "/reservations",
      cancelHref: "/schedule",
      values: {
        aircraftId: selected?.id ?? "",
        pilotId: booksOnlySelf(user.role) ? user.id : "",
        instructorId: c.req.query("instructor") ?? "",
        startsAt: window.startsAt,
        endsAt: window.endsAt,
        rateBasis: selected?.defaultRate ?? "wet",
        notes: "",
        override: false,
      },
      errors: [],
      warnings: [],
      aircraft,
      pilots: await bookablePilots(c, user),
      instructors: await listInstructors(c.env.DB),
    });
  });

  app.post("/reservations", async (c) => saveBooking(c, null));

  app.get("/reservations/:id", async (c) => renderReservation(c, c.req.param("id"), null));

  app.get("/reservations/:id/edit", async (c) => {
    const user = mustUser(c);
    const entry = await getScheduleEntry(c.env.DB, c.req.param("id"));
    if (!entry) return c.notFound();
    if (!canManage(user, entry) || entry.status !== "scheduled") return c.redirect(`/reservations/${entry.id}`);
    return renderBookingForm(c, {
      mode: "edit",
      action: `/reservations/${entry.id}`,
      cancelHref: `/reservations/${entry.id}`,
      values: valuesFromEntry(entry),
      errors: [],
      warnings: [],
      aircraft: await listAircraft(c.env.DB),
      pilots: await bookablePilots(c, user),
      instructors: await listInstructors(c.env.DB),
    });
  });

  app.post("/reservations/:id", async (c) => saveBooking(c, c.req.param("id")));

  app.post("/reservations/:id/cancel", async (c) => {
    const user = mustUser(c);
    const entry = await getScheduleEntry(c.env.DB, c.req.param("id"));
    if (!entry) return c.notFound();
    if (!canManage(user, entry)) return forbidden(c);
    if (entry.status === "checked_in" || entry.status === "cancelled") {
      return renderReservation(c, entry.id, "This reservation can no longer be cancelled.");
    }
    if (entry.status === "checked_out" && user.role !== "admin") {
      return renderReservation(c, entry.id, "Check the flight in, or ask an admin to cancel a checked-out flight.");
    }
    const reason = field(await readForm(c), "reason");
    const notes = [entry.notes, reason ? `Cancelled: ${reason}` : ""].filter(Boolean).join("\n") || null;
    const ok = await cancelReservation(c.env.DB, entry.id, notes, new Date().toISOString(), user.role === "admin");
    if (!ok) return renderReservation(c, entry.id, "This reservation changed. Reload and try again.");
    const fresh = await getScheduleEntry(c.env.DB, entry.id);
    if (fresh) await notify(c.env.DB, fresh, "cancelled");
    return c.redirect("/schedule?notice=cancelled", 303);
  });

  app.post("/reservations/:id/checkout", async (c) => {
    const user = mustUser(c);
    const entry = await getScheduleEntry(c.env.DB, c.req.param("id"));
    if (!entry) return c.notFound();
    if (!canManage(user, entry)) return forbidden(c);
    const agreement = await getAgreement(c.env.DB, entry.pilotId);
    if (!agreementAllowsCheckout(agreement)) {
      return renderReservation(c, entry.id, agreementCheckoutMessage(entry.pilotName, agreementStatus(agreement)));
    }
    if (soloCheckoutNeedsInsurance(entry.instructorId)) {
      const insurance = await ensureInsuranceExpiration(c.env.DB, entry.pilotId);
      if (!insurance) return renderReservation(c, entry.id, soloInsuranceMissingMessage(entry.pilotName));
    }
    const data = await readForm(c);
    const hobbsRaw = field(data, "hobbs_out");
    const tachRaw = field(data, "tach_out");
    const hobbs = parseMeter(hobbsRaw);
    const tach = parseMeter(tachRaw);
    if (!hobbsRaw || !tachRaw) return renderReservation(c, entry.id, "Enter both Hobbs out and tach out from the airplane's meters.");
    if (hobbs == null || tach == null) return renderReservation(c, entry.id, "Enter Hobbs and tach out with at most one decimal.");
    if (!checked(data, "meters_confirmed")) {
      return renderReservation(c, entry.id, "Confirm that you read Hobbs and tach on the airplane before checking out.");
    }
    const ok = await checkoutReservation(c.env.DB, entry.id, hobbs, tach, new Date().toISOString());
    if (!ok) return renderReservation(c, entry.id, "Only a scheduled reservation can be checked out.");
    return c.redirect(`/reservations/${entry.id}?notice=checked-out`, 303);
  });

  app.post("/reservations/:id/checkin", async (c) => {
    const user = mustUser(c);
    const entry = await getScheduleEntry(c.env.DB, c.req.param("id"));
    if (!entry) return c.notFound();
    if (!canManage(user, entry)) return forbidden(c);
    if (entry.status !== "checked_out" || entry.hobbsOut == null || entry.tachOut == null) {
      return renderReservation(c, entry.id, "Check the aircraft out before checking it in.");
    }
    const data = await readForm(c);
    const hobbsInRaw = field(data, "hobbs_in");
    const tachInRaw = field(data, "tach_in");
    if (!hobbsInRaw || !tachInRaw) return renderReservation(c, entry.id, "Enter both Hobbs in and tach in from the airplane's meters.");
    const hobbsIn = parseMeter(hobbsInRaw);
    const tachIn = parseMeter(tachInRaw);
    if (hobbsIn == null || tachIn == null) return renderReservation(c, entry.id, "Enter Hobbs and tach in with at most one decimal.");
    const oil = parseOilQuarts(field(data, "oil_added_qt"));
    if (!oil.ok) return renderReservation(c, entry.id, oil.error);
    const fuel = parseFuelGallons(field(data, "fuel_added_gal"));
    if (!fuel.ok) return renderReservation(c, entry.id, fuel.error);
    const groundParsed = parseGroundHours(field(data, "ground_hours"));
    if (!groundParsed.ok) return renderReservation(c, entry.id, groundParsed.error);
    if (!entry.instructorId && groundParsed.value != null) {
      return renderReservation(c, entry.id, "Ground instruction is only for a flight with an instructor.");
    }
    const aircraft = await getAircraft(c.env.DB, entry.aircraftId);
    if (!aircraft) return c.notFound();
    const instructor = entry.instructorId ? await getUserById(c.env.DB, entry.instructorId) : null;
    const cost = computeFlightCost({
      hobbsOut: entry.hobbsOut,
      hobbsIn,
      tachOut: entry.tachOut,
      tachIn,
      rateBasis: entry.rateBasis,
      wetCents: aircraft.hourlyWetCents,
      dryCents: aircraft.hourlyDryCents,
      instructorRateCents: instructor ? instructor.instructorRateCents ?? 0 : null,
    });
    if (!cost.ok) return renderReservation(c, entry.id, cost.error);
    const groundHours = entry.instructorId ? (groundParsed.value ?? 0) : null;
    const groundRateCents = groundHours == null ? null : cost.value.instructorRateCents;
    const groundCostCents = groundHours == null || groundRateCents == null ? null : groundInstructionCents(groundHours, groundRateCents);
    const now = new Date().toISOString();
    const logId = crypto.randomUUID();
    const saved = await checkInReservation(c.env.DB, {
      id: logId,
      reservationId: entry.id,
      pilotId: entry.pilotId,
      instructorId: entry.instructorId,
      aircraftId: entry.aircraftId,
      ...cost.value,
      totalCostCents: cost.value.totalCostCents + (groundCostCents ?? 0),
      oilAddedQt: oil.value,
      fuelAddedGal: fuel.value,
      groundHours,
      groundRateCents,
      groundCostCents,
      createdAt: now,
    });
    if (!saved) return renderReservation(c, entry.id, "Check-in could not be saved. Reload and try again.");
    const fresh = await getScheduleEntry(c.env.DB, entry.id);
    const hobbsTotal = formatMoney(cost.value.totalCostCents);
    const combinedTotal = formatMoney(cost.value.totalCostCents + (groundCostCents ?? 0));
    if (fresh) {
      await notify(c.env.DB, fresh, "checked_in", hobbsTotal, groundCostCents ? { ground: formatMoney(groundCostCents), combined: combinedTotal } : undefined);
    }
    return c.redirect(`/logs/${logId}?notice=checked-in`, 303);
  });

  app.get("/logs", async (c) => {
    const user = mustUser(c);
    const pilotId = user.role === "admin" ? c.req.query("pilot") ?? "" : "";
    const logs = await listFlightLogs(
      c.env.DB,
      user.role === "admin"
        ? { pilotId: pilotId || null, limit: 100 }
        : user.role === "instructor"
          ? { instructorOrPilotId: user.id, limit: 100 }
          : { pilotId: user.id, limit: 100 },
    );
    const pilots = user.role === "admin" ? await listUsers(c.env.DB) : [];
    return c.html(
      document(
        <LogsPage
          viewer={viewerOf(user)}
          path="/logs"
          usingDevSecret={c.get("usingDevSecret")}
          logs={logs}
          pilots={pilots}
          pilotId={pilotId}
        />,
      ),
    );
  });

  app.get("/logs/:id", async (c) => renderLog(c, c.req.param("id"), null));

  app.get("/logs/:id/record", async (c) => renderFlightRecord(c, c.req.param("id")));
  app.get("/logs/:id/record.pdf", async (c) => renderFlightRecordPdf(c, c.req.param("id")));

  app.get("/logs/:id/bill/aircraft", async (c) => renderAircraftBill(c, c.req.param("id")));
  app.get("/logs/:id/bill/instructor", async (c) => renderInstructorBill(c, c.req.param("id")));
  app.get("/logs/:id/bill/aircraft.pdf", async (c) => renderAircraftPdf(c, c.req.param("id")));
  app.get("/logs/:id/bill/instructor.pdf", async (c) => renderInstructorPdf(c, c.req.param("id")));

  app.post("/logs/:id/oil", async (c) => {
    const user = mustUser(c);
    if (user.role !== "admin") return forbidden(c);
    const id = c.req.param("id");
    const log = await getFlightLog(c.env.DB, id);
    if (!log) return c.notFound();
    const parsed = parseOilQuarts(field(await readForm(c), "oil_added_qt"));
    if (!parsed.ok) return renderLog(c, id, parsed.error);
    const saved = await updateFlightLogOil(c.env.DB, id, parsed.value);
    if (!saved) return c.notFound();
    return c.redirect(`/logs/${id}?notice=oil-saved`, 303);
  });

  app.post("/logs/:id/fuel", async (c) => {
    const user = mustUser(c);
    if (user.role !== "admin") return forbidden(c);
    const id = c.req.param("id");
    const log = await getFlightLog(c.env.DB, id);
    if (!log) return c.notFound();
    const parsed = parseFuelGallons(field(await readForm(c), "fuel_added_gal"));
    if (!parsed.ok) return renderLog(c, id, parsed.error);
    const saved = await updateFlightLogFuel(c.env.DB, id, parsed.value);
    if (!saved) return c.notFound();
    return c.redirect(`/logs/${id}?notice=fuel-saved`, 303);
  });

  app.post("/logs/:id/ground", async (c) => {
    const user = mustUser(c);
    const id = c.req.param("id");
    const log = await getFlightLog(c.env.DB, id);
    if (!log) return c.notFound();
    if (!canReadLog(user, log)) return forbidden(c);
    if (user.role !== "admin" && user.role !== "instructor") return forbidden(c);
    if (!canAdjustGround(user, log)) {
      return renderLog(c, id, log.billingStatus === "external"
        ? "This historical flight was billed outside the app. Ground instruction is not added to a new bill."
        : "Ground instruction can be recorded only on a flight with an instructor.");
    }
    const parsed = parseGroundHours(field(await readForm(c), "ground_hours"));
    if (!parsed.ok) return renderLog(c, id, parsed.error);
    if (parsed.value == null) return renderLog(c, id, "Enter ground instruction hours, or 0 if none was given.");
    const saved = await updateFlightLogGround(c.env.DB, {
      id,
      hours: parsed.value,
      rateCents: log.instructorRateCents,
      costCents: groundInstructionCents(parsed.value, log.instructorRateCents),
    });
    if (!saved) return renderLog(c, id, "Ground instruction was not saved.");
    const notice = log.paid ? "ground-saved-paid" : "ground-saved";
    return c.redirect(`/logs/${id}?notice=${notice}`, 303);
  });

  app.post("/logs/:id/paid", async (c) => {
    const user = mustUser(c);
    if (!canMarkPaid(user.role)) return forbidden(c);
    const id = c.req.param("id");
    const log = await getFlightLog(c.env.DB, id);
    if (!log) return c.notFound();
    const data = await readForm(c);
    const back = safeReturnPath(data.next, `/logs/${id}`);
    if (log.billingStatus === "external") {
      return c.html(
        document(<SimpleMessage title="Billed outside the app" message="This historical flight was paid outside the app. Its status cannot be changed here." />),
        409,
      );
    }
    if (data.paid !== "0") {
      return c.html(
        document(<SimpleMessage title="Choose cash or check" message="Mark the aircraft bill or the instructor bill paid, and choose cash or check on that bill. This page does not pick a method." />),
        422,
      );
    }
    await clearRentalPayment(c.env.DB, id);
    return c.redirect(back, 303);
  });

  app.post("/logs/:id/bill/:bill/payment", async (c) => {
    const user = mustUser(c);
    if (!canMarkPaid(user.role)) return forbidden(c);
    const id = c.req.param("id");
    const bill = c.req.param("bill");
    if (bill !== "aircraft" && bill !== "instructor") return c.notFound();
    const log = await getFlightLog(c.env.DB, id);
    if (!log) return c.notFound();
    const data = await readForm(c);
    const back = safeReturnPath(data.next, bill === "aircraft" ? `/logs/${id}/bill/aircraft` : `/logs/${id}/bill/instructor`);
    if (log.billingStatus === "external") {
      return c.html(
        document(<SimpleMessage title="Billed outside the app" message="This historical flight was paid outside the app. Its bills cannot be marked here." />),
        409,
      );
    }
    if (data.action === "clear") {
      const cleared = await saveBillPaymentMethod(c.env.DB, {
        id,
        bill,
        method: null,
        by: user.id,
        instructorBill: canPrintInstructorBill(log),
      });
      if (!cleared) return renderBillPaymentError(c, id, bill, "That bill could not be marked unpaid.");
      return c.redirect(withNotice(back, "bill-unpaid"), 303);
    }
    if (data.action !== "record") {
      return renderBillPaymentError(c, id, bill, "Choose cash or check before recording payment.");
    }
    const method = parseBillPaymentMethod(data.method);
    if (!method) {
      return renderBillPaymentError(c, id, bill, "Choose cash or check. The bill was not marked paid.");
    }
    const saved = await saveBillPaymentMethod(c.env.DB, {
      id,
      bill,
      method,
      by: user.id,
      instructorBill: canPrintInstructorBill(log),
    });
    if (!saved) {
      return c.html(
        document(<SimpleMessage title="Bill not saved" message={bill === "instructor" ? "There is no instructor bill on this flight." : "That bill could not be saved."} />),
        422,
      );
    }
    return c.redirect(withNotice(back, `bill-paid-${method}`), 303);
  });

  app.get("/ical/:token", async (c) => {
    const owner = await getUserByIcalToken(c.env.DB, c.req.param("token"));
    if (!owner) return c.text("Calendar not found.", 404);
    const start = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const end = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const entries = (await listReservationsOverlapping(c.env.DB, start, end)).filter(
      (entry) => entry.pilotId === owner.id || entry.instructorId === owner.id,
    );
    const events: IcalEvent[] = entries.map((entry) => ({
      uid: `${entry.id}@rampboard`,
      stamp: entry.updatedAt,
      start: entry.startsAt,
      end: entry.endsAt,
      summary: entry.instructorName ? `${entry.tailNumber} dual · ${entry.instructorName}` : `${entry.tailNumber} · ${entry.pilotName}`,
      description: [`Status: ${entry.status}`, entry.notes ?? ""].filter(Boolean).join("\n"),
      status: "CONFIRMED" as const,
    }));
    return c.body(buildIcal(events, `${owner.name} · ${ORG_NAME}`), 200, {
      "content-type": "text/calendar; charset=utf-8",
      "cache-control": "private, max-age=300",
    });
  });
}

function dayBounds(day: string): { startIso: string; endIso: string } {
  return {
    startIso: zonedTimeToUtc(`${day}T00:00`).toISOString(),
    endIso: zonedTimeToUtc(`${addDays(day, 1)}T00:00`).toISOString(),
  };
}

function mustUser(c: Context<AppEnv>): User {
  const user = c.get("user");
  if (!user) throw new Error("Sign-in required.");
  return user;
}

function forbidden(c: Context<AppEnv>) {
  return c.html(document(<SimpleMessage title="Not allowed" message="Your role cannot do that." />), 403);
}

function canManage(user: User, entry: { pilotId: string; instructorId: string | null; createdBy: string | null }): boolean {
  if (user.role === "admin") return true;
  if (entry.pilotId === user.id || entry.instructorId === user.id) return true;
  return user.role === "instructor" && entry.createdBy === user.id;
}

function medicalBannerFor(user: User, today: string): string | null {
  const withInstructor = booksOnlySelf(user.role) ? " You can still book a flight with an instructor aboard." : "";
  if (!user.medicalExpiration) return `Your medical expiration is not on file. Add it under Account before you book solo.${withInstructor}`;
  if (user.medicalExpiration < today) return `Your medical expired on ${user.medicalExpiration}. You cannot book solo until it is updated.${withInstructor}`;
  return null;
}

async function bookablePilots(c: Context<AppEnv>, user: User): Promise<User[]> {
  if (booksOnlySelf(user.role)) return [user];
  return listUsers(c.env.DB);
}

function valuesFromEntry(entry: ScheduleEntry): ReservationFormValues {
  return {
    aircraftId: entry.aircraftId,
    pilotId: entry.pilotId,
    instructorId: entry.instructorId ?? "",
    startsAt: parseLocalFromIso(entry.startsAt),
    endsAt: parseLocalFromIso(entry.endsAt),
    rateBasis: entry.rateBasis,
    notes: entry.notes ?? "",
    override: false,
  };
}

function parseLocalFromIso(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(iso));
  const map: Record<string, string> = {};
  for (const part of parts) if (part.type !== "literal") map[part.type] = part.value;
  const hour = map.hour === "24" ? "00" : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}`;
}

async function renderBookingForm(
  c: Context<AppEnv>,
  input: {
    mode: "create" | "edit";
    action: string;
    cancelHref: string;
    values: ReservationFormValues;
    errors: string[];
    warnings: string[];
    aircraft: Aircraft[];
    pilots: User[];
    instructors: User[];
  },
): Promise<Response> {
  const user = mustUser(c);
  return c.html(
    document(
      <ReservationFormPage
        viewer={viewerOf(user)}
        path="/schedule"
        usingDevSecret={c.get("usingDevSecret")}
        mode={input.mode}
        action={input.action}
        cancelHref={input.cancelHref}
        values={input.values}
        errors={input.errors}
        warnings={input.warnings}
        aircraft={input.aircraft}
        pilots={input.pilots}
        instructors={input.instructors}
        lockPilot={booksOnlySelf(user.role)}
      />,
    ),
    input.errors.length ? 422 : 200,
  );
}

async function renderReservation(c: Context<AppEnv>, id: string, actionError: string | null): Promise<Response> {
  const user = mustUser(c);
  if (!isUuid(id)) return c.notFound();
  const entry = await getScheduleEntry(c.env.DB, id);
  if (!entry) return c.notFound();
  if (!canManage(user, entry)) return forbidden(c);
  const needsInsurance = entry.status === "scheduled" && soloCheckoutNeedsInsurance(entry.instructorId);
  const agreement = entry.status === "scheduled" ? await getAgreement(c.env.DB, entry.pilotId) : null;
  const agreementState = agreementStatus(agreement);
  const [aircraft, pilot, checkout, log, insurance] = await Promise.all([
    getAircraft(c.env.DB, entry.aircraftId),
    getUserById(c.env.DB, entry.pilotId),
    getCheckout(c.env.DB, entry.pilotId, entry.aircraftId),
    getFlightLogByReservation(c.env.DB, entry.id),
    entry.status === "scheduled" ? ensureInsuranceExpiration(c.env.DB, entry.pilotId) : Promise.resolve(null),
  ]);
  const eligibility =
    entry.status === "scheduled" && pilot && aircraft
      ? pilotEligibility({
          medicalExpiration: pilot.medicalExpiration,
          checkout,
          today: formatDayKey(new Date(entry.startsAt)),
          aircraftTail: aircraft.tailNumber,
          instructorAboard: medicalWaivedByInstructor(pilot.role, Boolean(entry.instructorId)),
        })
      : null;
  const warnings = eligibility ? eligibility.blocks.concat(eligibility.warnings) : [];
  // While the airplane is out, compare the check-out readings with what the airplane last recorded.
  const meterNotes =
    entry.status === "checked_out" && aircraft && entry.hobbsOut != null && entry.tachOut != null && !log
      ? meterWarnings({ stage: "checkout", hobbsFrom: aircraft.hobbs, hobbsTo: entry.hobbsOut, tachFrom: aircraft.tach, tachTo: entry.tachOut })
      : [];
  if (pilot?.role === "student" && !entry.instructorId && entry.status !== "cancelled") warnings.push(STUDENT_SOLO_WARNING);
  return c.html(
    document(
      <ReservationPage
        viewer={viewerOf(user)}
        path="/schedule"
        notice={pageNotice(c.req.query("notice"))}
        usingDevSecret={c.get("usingDevSecret")}
        entry={entry}
        canManage={canManage(user, entry)}
        warnings={entry.status === "scheduled" ? warnings : meterNotes}
        aircraftHobbs={aircraft?.hobbs ?? null}
        aircraftTach={aircraft?.tach ?? null}
        log={log}
        hobbsSuggestion={aircraft?.hobbs == null ? "" : aircraft.hobbs.toFixed(1)}
        tachSuggestion={aircraft?.tach == null ? "" : aircraft.tach.toFixed(1)}
        aircraftRateCents={entry.rateBasis === "dry" ? aircraft?.hourlyDryCents ?? null : aircraft?.hourlyWetCents ?? null}
        instructorRateCents={entry.instructorId ? (await instructorRate(c, entry.instructorId)) : null}
        actionError={actionError}
        soloInsurance={
          needsInsurance
            ? {
                onFile: Boolean(insurance),
                uploadHref: insurance
                  ? null
                  : user.id === entry.pilotId
                    ? "/account#insurance"
                    : user.role === "admin"
                      ? `/pilots/${entry.pilotId}#insurance`
                      : null,
                pilotName: entry.pilotName,
              }
            : null
        }
        agreementGate={
          entry.status === "scheduled" && agreementState !== "complete"
            ? {
                pilotName: entry.pilotName,
                status: agreementState,
                signHref: user.id === entry.pilotId ? "/agreement" : null,
              }
            : null
        }
        insuranceFlag={
          insurance
            ? {
                pilotName: entry.pilotName,
                date: insurance.expirationDate,
                source: insurance.expirationSource,
              }
            : null
        }
      />,
    ),
    actionError ? 422 : 200,
  );
}

function canReadLog(user: User, log: { pilotId: string; instructorId: string | null }): boolean {
  return user.role === "admin" || log.pilotId === user.id || log.instructorId === user.id;
}

async function privateHtml(body: Response | Promise<Response>): Promise<Response> {
  const response = await body;
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

function privatePdf(bytes: Uint8Array, filename: string): Response {
  return new Response(bytes, {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="${filename}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function renderAircraftPdf(c: Context<AppEnv>, id: string): Promise<Response> {
  const user = mustUser(c);
  const log = await getFlightLog(c.env.DB, id);
  if (!log) return c.notFound();
  if (!canReadLog(user, log)) return forbidden(c);
  if (!canPrintAircraftBill(log)) return c.text(externalBillReason(log) ?? "No aircraft bill.", 404);
  return privatePdf(textPdf(aircraftBillLines(log)), aircraftPdfName(log.id));
}

async function renderInstructorPdf(c: Context<AppEnv>, id: string): Promise<Response> {
  const user = mustUser(c);
  const log = await getFlightLog(c.env.DB, id);
  if (!log) return c.notFound();
  if (!canReadLog(user, log)) return forbidden(c);
  const blocked = instructorBillBlockedReason(log);
  if (blocked || !canPrintInstructorBill(log)) return c.text(blocked ?? "No instructor bill.", 404);
  return privatePdf(textPdf(instructorBillLines(log)), instructorPdfName(log.id));
}

async function renderFlightRecordPdf(c: Context<AppEnv>, id: string): Promise<Response> {
  const user = mustUser(c);
  const log = await getFlightLog(c.env.DB, id);
  if (!log) return c.notFound();
  if (!canReadLog(user, log)) return forbidden(c);
  return privatePdf(textPdf(flightRecordLines(log)), flightRecordPdfName(log.id));
}

async function renderFlightRecord(c: Context<AppEnv>, id: string): Promise<Response> {
  const user = mustUser(c);
  const log = await getFlightLog(c.env.DB, id);
  if (!log) return c.notFound();
  if (!canReadLog(user, log)) return forbidden(c);
  return privateHtml(c.html(document(
    <FlightRecordPage viewer={viewerOf(user)} usingDevSecret={c.get("usingDevSecret")} log={log} />,
  )));
}

async function renderAircraftBill(c: Context<AppEnv>, id: string, error: string | null = null): Promise<Response> {
  const user = mustUser(c);
  const log = await getFlightLog(c.env.DB, id);
  if (!log) return c.notFound();
  if (!canReadLog(user, log)) return forbidden(c);
  const blocked = externalBillReason(log);
  if (blocked || !canPrintAircraftBill(log)) {
    return privateHtml(c.html(document(
      <NoBillPage viewer={viewerOf(user)} usingDevSecret={c.get("usingDevSecret")} title="No aircraft bill" reason={blocked ?? "No aircraft bill."} />,
    )));
  }
  return privateHtml(c.html(document(
    <AircraftBillPage
      viewer={viewerOf(user)}
      usingDevSecret={c.get("usingDevSecret")}
      log={log}
      canMark={canMarkPaid(user.role)}
      notice={pageNotice(c.req.query("notice"))}
      error={error}
    />,
  ), error ? 422 : 200));
}

async function renderInstructorBill(c: Context<AppEnv>, id: string, error: string | null = null): Promise<Response> {
  const user = mustUser(c);
  const log = await getFlightLog(c.env.DB, id);
  if (!log) return c.notFound();
  if (!canReadLog(user, log)) return forbidden(c);
  const blocked = instructorBillBlockedReason(log);
  if (blocked || !canPrintInstructorBill(log)) {
    return privateHtml(c.html(document(
      <NoBillPage viewer={viewerOf(user)} usingDevSecret={c.get("usingDevSecret")} title="No instructor bill" reason={blocked ?? "No instructor bill."} />,
    )));
  }
  return privateHtml(c.html(document(
    <InstructorBillPage
      viewer={viewerOf(user)}
      usingDevSecret={c.get("usingDevSecret")}
      log={log}
      canMark={canMarkPaid(user.role)}
      notice={pageNotice(c.req.query("notice"))}
      error={error}
    />,
  ), error ? 422 : 200));
}

function renderBillPaymentError(c: Context<AppEnv>, id: string, bill: "aircraft" | "instructor", message: string): Promise<Response> {
  return bill === "aircraft" ? renderAircraftBill(c, id, message) : renderInstructorBill(c, id, message);
}

async function renderLog(c: Context<AppEnv>, id: string, error: string | null): Promise<Response> {
  const user = mustUser(c);
  const log = await getFlightLog(c.env.DB, id);
  if (!log) return c.notFound();
  if (user.role !== "admin" && log.pilotId !== user.id && log.instructorId !== user.id) return forbidden(c);
  const edits = await listFlightLogEdits(c.env.DB, id);
  return c.html(
    document(
      <LogDetailPage
        viewer={viewerOf(user)}
        path="/logs"
        notice={pageNotice(c.req.query("notice"))}
        usingDevSecret={c.get("usingDevSecret")}
        log={log}
        edits={edits}
        error={error}
      />,
    ),
    error ? 422 : 200,
  );
}

async function instructorRate(c: Context<AppEnv>, id: string): Promise<number> {
  const instructor = await getUserById(c.env.DB, id);
  return instructor?.instructorRateCents ?? 0;
}

async function saveBooking(c: Context<AppEnv>, existingId: string | null): Promise<Response> {
  const user = mustUser(c);
  const data = await readForm(c);
  const aircraftList = await listAircraft(c.env.DB);
  const instructors = await listInstructors(c.env.DB);
  const pilots = await bookablePilots(c, user);
  const existing = existingId ? await getScheduleEntry(c.env.DB, existingId) : null;
  if (existingId && !existing) return c.notFound();
  if (existing && (!canManage(user, existing) || existing.status !== "scheduled")) {
    return renderReservation(c, existing.id, "Only a scheduled reservation you are on can be edited.");
  }
  const values: ReservationFormValues = {
    aircraftId: field(data, "aircraft_id"),
    pilotId: booksOnlySelf(user.role) ? user.id : field(data, "pilot_id"),
    instructorId: field(data, "instructor_id"),
    startsAt: field(data, "starts_at").slice(0, 16),
    endsAt: field(data, "ends_at").slice(0, 16),
    rateBasis: field(data, "rate_basis") === "dry" ? "dry" : "wet",
    notes: field(data, "notes"),
    override: field(data, "override_eligibility") === "yes",
  };
  const fail = async (errors: string[], warnings: string[] = []) =>
    renderBookingForm(c, {
      mode: existing ? "edit" : "create",
      action: existing ? `/reservations/${existing.id}` : "/reservations",
      cancelHref: existing ? `/reservations/${existing.id}` : "/schedule",
      values,
      errors,
      warnings,
      aircraft: aircraftList,
      pilots,
      instructors,
    });
  const errors: string[] = [];
  const aircraft = aircraftList.find((item) => item.id === values.aircraftId);
  const pilot = pilots.find((item) => item.id === values.pilotId) ?? (await getUserById(c.env.DB, values.pilotId));
  if (!aircraft) errors.push("Choose an aircraft.");
  if (!pilot || pilot.deletedAt || (booksOnlySelf(user.role) && pilot.id !== user.id)) errors.push("Choose a pilot.");
  let instructor: User | null = null;
  if (values.instructorId) {
    instructor = instructors.find((item) => item.id === values.instructorId) ?? null;
    if (!instructor) errors.push("Choose an instructor from the list, or leave the flight solo.");
    if (instructor && pilot && instructor.id === pilot.id) errors.push("The instructor and the pilot have to be different people.");
  }
  const startsLocal = parseLocalDateTime(values.startsAt);
  const endsLocal = parseLocalDateTime(values.endsAt);
  if (!startsLocal || !endsLocal) errors.push("Enter a start and end in Pacific Time.");
  if (aircraft && values.rateBasis === "dry" && aircraft.hourlyDryCents == null) {
    errors.push(`${aircraft.tailNumber} does not have a dry rate. Choose wet, or set a dry rate on the aircraft.`);
  }
  if (values.notes.length > 2000) errors.push("Notes are too long.");
  if (errors.length || !aircraft || !pilot || !startsLocal || !endsLocal) return fail(errors);
  const startsAt = zonedTimeToUtc(startsLocal);
  const endsAt = zonedTimeToUtc(endsLocal);
  const windowError = validateReservationWindow(startsAt, endsAt);
  if (windowError) return fail([windowError]);
  const checkout = await getCheckout(c.env.DB, pilot.id, aircraft.id);
  const eligibility = pilotEligibility({
    medicalExpiration: pilot.medicalExpiration,
    checkout,
    today: formatDayKey(startsAt),
    aircraftTail: aircraft.tailNumber,
    instructorAboard: medicalWaivedByInstructor(pilot.role, Boolean(instructor)),
  });
  const decision = eligibilityAllowsBooking(eligibility, canBookDespiteEligibility(user.role, values.override && user.role === "admin"));
  if (!decision.ok) return fail(decision.blocks, decision.warnings);
  const startsIso = startsAt.toISOString();
  const endsIso = endsAt.toISOString();
  const clash = await findBookingClash(c.env.DB, {
    aircraftId: aircraft.id,
    pilotId: pilot.id,
    instructorId: instructor?.id ?? null,
    startsAt: startsIso,
    endsAt: endsIso,
    excludeId: existing?.id ?? null,
  });
  if (clash) return fail([clashMessage(clash)], decision.warnings);
  const now = new Date().toISOString();
  const id = existing?.id ?? crypto.randomUUID();
  const payload = {
    id,
    aircraftId: aircraft.id,
    pilotId: pilot.id,
    instructorId: instructor?.id ?? null,
    startsAt: startsIso,
    endsAt: endsIso,
    rateBasis: values.rateBasis as RateBasis,
    notes: values.notes || null,
    createdBy: existing?.createdBy ?? user.id,
    createdAt: now,
  };
  const saved = existing ? await updateReservationIfFree(c.env.DB, payload) : await insertReservationIfFree(c.env.DB, payload);
  if (!saved) {
    const again = await findBookingClash(c.env.DB, {
      aircraftId: aircraft.id,
      pilotId: pilot.id,
      instructorId: instructor?.id ?? null,
      startsAt: startsIso,
      endsAt: endsIso,
      excludeId: existing?.id ?? null,
    });
    return fail([again ? clashMessage(again) : "That time was just taken. Pick another slot."]);
  }
  const fresh = await getScheduleEntry(c.env.DB, id);
  if (fresh) await notify(c.env.DB, fresh, existing ? "updated" : "booked");
  return c.redirect(`/reservations/${id}?notice=${existing ? "updated" : "booked"}`, 303);
}

async function notify(
  db: D1Database,
  entry: ScheduleEntry,
  kind: "booked" | "updated" | "cancelled" | "checked_in",
  total?: string,
  extra?: { ground?: string; combined?: string },
): Promise<void> {
  const sender = createEmailSender(db);
  const when = `${formatDateTime(entry.startsAt)}–${formatTime(entry.endsAt)}`;
  const recipients: Array<{ email: string; name: string }> = [];
  const pilot = await getUserById(db, entry.pilotId);
  if (pilot?.email) recipients.push({ email: pilot.email, name: pilot.name });
  if (entry.instructorId) {
    const instructor = await getUserById(db, entry.instructorId);
    if (instructor?.email && instructor.id !== pilot?.id) recipients.push({ email: instructor.email, name: instructor.name });
  }
  for (const recipient of recipients) {
    const message = reservationMessage({
      recipientName: recipient.name,
      tail: entry.tailNumber,
      when,
      pilotName: entry.pilotName,
      instructorName: entry.instructorName,
      kind,
      total,
      ground: extra?.ground,
      combined: extra?.combined,
    });
    await safeSend(sender, { ...message, to: recipient.email });
  }
}

function aircraftResources(aircraft: Aircraft[], day: string): BoardResource[] {
  return aircraft.map((item, index) => ({
    id: item.id,
    title: item.tailNumber,
    subtitle: item.status === "grounded" ? `${item.model} · grounded` : item.model,
    href: `/aircraft/${item.id}`,
    bookHref: `/reservations/new?aircraft=${item.id}&date=${day}`,
    tone: RESOURCE_TONES[index % RESOURCE_TONES.length] ?? "#1d4e89",
    grounded: item.status === "grounded",
  }));
}

/** Dispatch Coming up stays intact. Flights where an admin-instructor is assigned are added if that list missed them. */
function mergeOwnComingUp(dispatch: ScheduleEntry[], own: ScheduleEntry[]): ScheduleEntry[] {
  if (own.length === 0) return dispatch;
  const seen = new Set(dispatch.map((item) => item.id));
  const extra = own.filter((item) => !seen.has(item.id));
  if (extra.length === 0) return dispatch;
  return [...dispatch, ...extra].sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id));
}

function instructorResources(instructors: User[], day: string): BoardResource[] {
  return instructors.map((item, index) => ({
    id: item.id,
    title: item.name,
    subtitle: "Instructor",
    href: `/pilots/${item.id}`,
    bookHref: `/reservations/new?instructor=${item.id}&date=${day}`,
    tone: RESOURCE_TONES[index % RESOURCE_TONES.length] ?? "#1d4e89",
    grounded: false,
  }));
}

function monthEntries(reservations: ScheduleEntry[], maintenance: MaintenanceBlock[], aircraft: Aircraft[]): MonthEntry[] {
  const tails = new Map(aircraft.map((item) => [item.id, item.tailNumber]));
  const flights: MonthEntry[] = reservations.map((entry) => {
    const time = `${formatTime(entry.startsAt)}–${formatTime(entry.endsAt)}`;
    const who = entry.instructorName ? `${entry.pilotName} with ${entry.instructorName}` : entry.pilotName;
    return {
      href: `/reservations/${entry.id}`,
      startsAt: entry.startsAt,
      endsAt: entry.endsAt,
      className: blockClass(entry.status),
      title: entry.pilotName,
      detail: entry.instructorName ?? "",
      tail: entry.tailNumber,
      aria: `${entry.tailNumber}, ${time}, ${who}`,
    };
  });
  const downtime: MonthEntry[] = maintenance.map((block) => {
    const tail = tails.get(block.aircraftId) ?? "Aircraft";
    const time = `${formatTime(block.startsAt)}–${formatTime(block.endsAt)}`;
    return {
      href: `/aircraft/${block.aircraftId}`,
      startsAt: block.startsAt,
      endsAt: block.endsAt,
      className: "maint",
      title: "Maintenance",
      detail: block.reason,
      tail,
      aria: `${tail} maintenance ${time}, ${block.reason}`,
    };
  });
  return [...flights, ...downtime];
}

function boardEvents(board: "aircraft" | "instructors", reservations: ScheduleEntry[], maintenance: MaintenanceBlock[], aircraft: Aircraft[]): BoardEvent[] {
  const tails = new Map(aircraft.map((item) => [item.id, item.tailNumber]));
  const events: BoardEvent[] = [];
  for (const entry of reservations) {
    const time = `${formatTime(entry.startsAt)} to ${formatTime(entry.endsAt)}`;
    if (board === "aircraft") {
      events.push({
        id: entry.id,
        resourceId: entry.aircraftId,
        href: `/reservations/${entry.id}`,
        startsAt: entry.startsAt,
        endsAt: entry.endsAt,
        className: blockClass(entry.status),
        label: entry.pilotName,
        detail: entry.instructorName ?? "Solo",
        aria: `${entry.tailNumber}, ${entry.pilotName}, ${time}`,
      });
    } else if (entry.instructorId) {
      events.push({
        id: entry.id,
        resourceId: entry.instructorId,
        href: `/reservations/${entry.id}`,
        startsAt: entry.startsAt,
        endsAt: entry.endsAt,
        className: blockClass(entry.status),
        label: entry.pilotName,
        detail: entry.tailNumber,
        aria: `${entry.instructorName ?? "Instructor"} with ${entry.pilotName} on ${entry.tailNumber}, ${time}`,
      });
    }
  }
  if (board === "aircraft") {
    for (const block of maintenance) {
      const tail = tails.get(block.aircraftId) ?? "Aircraft";
      events.push({
        id: block.id,
        resourceId: block.aircraftId,
        href: `/aircraft/${block.aircraftId}`,
        startsAt: block.startsAt,
        endsAt: block.endsAt,
        className: "maint",
        label: "Maintenance",
        detail: block.reason,
        aria: `${tail} maintenance, ${block.reason}`,
      });
    }
  }
  return events;
}

function blockClass(status: ReservationStatus): string {
  if (status === "checked_out") return "out";
  if (status === "checked_in") return "in";
  return "scheduled";
}
