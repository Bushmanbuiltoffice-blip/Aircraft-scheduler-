/** @jsxImportSource hono/jsx */
import type { Context, Hono } from "hono";
import { getReservation, getUserById, listFlightLogEdits, listInstructors, saveFlightLogCorrection } from "./db";
import { getFlightLog } from "./db";
import { field, readForm, viewerOf } from "./http";
import {
  PAID_AMOUNT_MESSAGE,
  amountsChanged,
  editNote,
  flightAmountsLocked,
  instructorForEdit,
  parseLogEdit,
  type LogEditForm,
} from "./log_edit";
import { LogEditPage } from "./pages_log_edit";
import { fuelInputValue, formatGroundHours, formatMeter, oilInputValue } from "./format";
import { getZonedParts, todayInZone } from "./time";
import type { AppEnv, FlightLogView, User } from "./types";
import { document, SimpleMessage } from "./ui";

export function registerLogEdits(app: Hono<AppEnv>): void {
  app.get("/logs/:id/edit", async (c) => {
    const user = mustUser(c);
    if (user.role !== "admin") return forbidden(c);
    const log = await getFlightLog(c.env.DB, c.req.param("id"));
    if (!log) return c.notFound();
    const reservation = await getReservation(c.env.DB, log.reservationId);
    if (!reservation) return c.notFound();
    return renderEditor(c, user, log, formFromFlight(log, reservation.startsAt, reservation.endsAt), []);
  });

  app.post("/logs/:id/edit", async (c) => {
    const user = mustUser(c);
    if (user.role !== "admin") return forbidden(c);
    const id = c.req.param("id");
    const log = await getFlightLog(c.env.DB, id);
    if (!log) return c.notFound();
    const reservation = await getReservation(c.env.DB, log.reservationId);
    if (!reservation) return c.notFound();
    const form = formFromPost(await readForm(c));
    const instructors = await instructorChoices(c, log);
    const chosen = form.instructorId ? instructors.find((item) => item.id === form.instructorId) ?? null : null;
    const instructor = instructorForEdit(
      chosen ? { id: chosen.id, instructorRateCents: chosen.instructorRateCents } : null,
      { id: log.instructorId, instructorRateCents: log.instructorRateCents },
    );
    const parsed = parseLogEdit(form, {
      today: todayInZone(),
      billingStatus: log.billingStatus,
      aircraftRateCents: log.aircraftRateCents,
      instructor,
      instructorWasChosen: form.instructorId !== "",
    });
    if (!parsed.ok) return renderEditor(c, user, log, form, parsed.errors);
    const draft = parsed.value;
    if (
      flightAmountsLocked(log)
      && amountsChanged(log, { hobbsOut: draft.hobbsOut, hobbsIn: draft.hobbsIn, instructorId: draft.instructorId, groundHours: draft.groundHours })
    ) {
      return renderEditor(c, user, log, form, [PAID_AMOUNT_MESSAGE]);
    }
    const afterName = draft.instructorId ? instructors.find((item) => item.id === draft.instructorId)?.name ?? log.instructorName : null;
    const note = editNote(
      {
        startsAt: reservation.startsAt,
        endsAt: reservation.endsAt,
        hobbsOut: log.hobbsOut,
        hobbsIn: log.hobbsIn,
        tachOut: log.tachOut,
        tachIn: log.tachIn,
        instructorName: log.instructorName,
        groundHours: log.groundHours,
        fuelAddedGal: log.fuelAddedGal,
        oilAddedQt: log.oilAddedQt,
        notes: log.notes,
      },
      {
        startsAt: draft.startsAt,
        endsAt: draft.endsAt,
        hobbsOut: draft.hobbsOut,
        hobbsIn: draft.hobbsIn,
        tachOut: draft.tachOut,
        tachIn: draft.tachIn,
        instructorName: afterName,
        groundHours: draft.groundHours,
        fuelAddedGal: draft.fuelAddedGal,
        oilAddedQt: draft.oilAddedQt,
        notes: draft.notes,
      },
    );
    await saveFlightLogCorrection(c.env.DB, {
      logId: log.id,
      reservationId: log.reservationId,
      ...draft,
      editedBy: user.id,
      note,
    });
    return c.redirect(`/logs/${log.id}?notice=flight-edited`, 303);
  });
}

function localInput(iso: string): string {
  const parts = getZonedParts(new Date(iso));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function formFromFlight(log: FlightLogView, startsAt: string, endsAt: string): LogEditForm {
  return {
    startsAt: localInput(startsAt),
    endsAt: localInput(endsAt),
    hobbsOut: formatMeter(log.hobbsOut),
    hobbsIn: formatMeter(log.hobbsIn),
    tachOut: log.tachOut == null ? "" : formatMeter(log.tachOut),
    tachIn: log.tachIn == null ? "" : formatMeter(log.tachIn),
    instructorId: log.instructorId ?? "",
    groundHours: log.groundHours == null ? "" : formatGroundHours(log.groundHours),
    fuelAddedGal: fuelInputValue(log.fuelAddedGal),
    oilAddedQt: oilInputValue(log.oilAddedQt),
    notes: log.notes ?? "",
  };
}

function formFromPost(data: Record<string, string>): LogEditForm {
  return {
    startsAt: field(data, "starts_at"),
    endsAt: field(data, "ends_at"),
    hobbsOut: field(data, "hobbs_out"),
    hobbsIn: field(data, "hobbs_in"),
    tachOut: field(data, "tach_out"),
    tachIn: field(data, "tach_in"),
    instructorId: field(data, "instructor_id"),
    groundHours: field(data, "ground_hours"),
    fuelAddedGal: field(data, "fuel_added_gal"),
    oilAddedQt: field(data, "oil_added_qt"),
    notes: field(data, "notes"),
  };
}

async function instructorChoices(c: Context<AppEnv>, log: FlightLogView): Promise<User[]> {
  const instructors = await listInstructors(c.env.DB);
  if (log.instructorId && !instructors.some((item) => item.id === log.instructorId)) {
    const current = await getUserById(c.env.DB, log.instructorId);
    if (current) instructors.push(current);
  }
  return instructors;
}

async function renderEditor(c: Context<AppEnv>, user: User, log: FlightLogView, values: LogEditForm, errors: string[]): Promise<Response> {
  const [instructors, edits] = await Promise.all([
    instructorChoices(c, log),
    listFlightLogEdits(c.env.DB, log.id),
  ]);
  return c.html(
    document(
      <LogEditPage
        viewer={viewerOf(user)}
        usingDevSecret={c.get("usingDevSecret")}
        log={log}
        instructors={instructors}
        values={values}
        amountsLocked={flightAmountsLocked(log)}
        edits={edits}
        errors={errors}
      />,
    ),
    errors.length ? 422 : 200,
  );
}

function mustUser(c: Context<AppEnv>): User {
  const user = c.get("user");
  if (!user) throw new Error("Sign-in required.");
  return user;
}

function forbidden(c: Context<AppEnv>) {
  return c.html(document(<SimpleMessage title="Not allowed" message="Your role cannot do that." />), 403);
}
