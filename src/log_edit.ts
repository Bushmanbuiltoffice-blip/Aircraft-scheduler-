import { groundInstructionCents, parseGroundHours } from "./bills";
import { parseFuelGallons, parseMeter, parseOilQuarts } from "./format";
import { formatDateTime, formatTime, parseLocalDateTime, zonedTimeToUtc } from "./time";

export const PAID_AMOUNT_MESSAGE =
  "This flight is marked paid. Mark it unpaid before changing Hobbs, the instructor, or ground instruction. Date, times, tach, fuel, oil, and notes can still be saved.";

export type LogEditForm = {
  startsAt: string;
  endsAt: string;
  hobbsOut: string;
  hobbsIn: string;
  tachOut: string;
  tachIn: string;
  instructorId: string;
  groundHours: string;
  fuelAddedGal: string;
  oilAddedQt: string;
  notes: string;
};

export type LogEditDraft = {
  startsAt: string;
  endsAt: string;
  hobbsOut: number;
  hobbsIn: number;
  tachOut: number | null;
  tachIn: number | null;
  flightHours: number;
  instructorId: string | null;
  instructorRateCents: number;
  instructorHours: number;
  instructorCostCents: number;
  aircraftCostCents: number;
  groundHours: number | null;
  groundRateCents: number | null;
  groundCostCents: number | null;
  totalCostCents: number;
  fuelAddedGal: number | null;
  oilAddedQt: number | null;
  notes: string | null;
};

export type AmountBaseline = {
  hobbsOut: number;
  hobbsIn: number;
  instructorId: string | null;
  groundHours: number | null;
};

/** In-app flights that already have a paid mark or a cash/check choice. External rows have no bill to lock. */
export function flightAmountsLocked(input: {
  billingStatus: string;
  paid: boolean;
  aircraftPaymentMethod: string | null;
  instructorPaymentMethod: string | null;
}): boolean {
  if (input.billingStatus === "external") return false;
  return input.paid || input.aircraftPaymentMethod != null || input.instructorPaymentMethod != null;
}

export function amountsChanged(before: AmountBaseline, after: AmountBaseline): boolean {
  return !sameTenth(before.hobbsOut, after.hobbsOut)
    || !sameTenth(before.hobbsIn, after.hobbsIn)
    || (before.instructorId ?? null) !== (after.instructorId ?? null)
    || !sameHundredth(before.groundHours, after.groundHours);
}

function sameTenth(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return a == null && b == null;
  return Math.round(a * 10) === Math.round(b * 10);
}

function sameHundredth(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return a == null && b == null;
  return Math.round(a * 100) === Math.round(b * 100);
}

function tenths(value: number): number {
  return Math.round(value * 10);
}

/**
 * Date and times, meters, instructor, ground, fuel, and oil for one finished flight.
 * A future calendar date is rejected. Charges are recalculated only for an in-app flight.
 */
export function parseLogEdit(
  form: LogEditForm,
  ctx: {
    today: string;
    billingStatus: "in_app" | "external";
    aircraftRateCents: number;
    instructor: { id: string; instructorRateCents: number | null } | null;
    instructorWasChosen: boolean;
  },
): { ok: true; value: LogEditDraft } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const startLocal = parseLocalDateTime(form.startsAt);
  const endLocal = parseLocalDateTime(form.endsAt);
  if (!startLocal || !endLocal) errors.push("Enter a start and end.");
  else {
    if (startLocal.slice(0, 10) > ctx.today || endLocal.slice(0, 10) > ctx.today) {
      errors.push("That date is in the future. The flight has to start and end today or earlier.");
    }
    if (zonedTimeToUtc(endLocal).getTime() <= zonedTimeToUtc(startLocal).getTime()) {
      errors.push("The end has to be after the start.");
    }
  }
  const hobbsOut = parseMeter(form.hobbsOut);
  const hobbsIn = parseMeter(form.hobbsIn);
  if (hobbsOut == null || hobbsIn == null) errors.push("Enter Hobbs out and Hobbs in with at most one decimal.");
  else if (hobbsIn < hobbsOut) errors.push("Hobbs in cannot be less than Hobbs out.");
  const tachBlank = !form.tachOut.trim() && !form.tachIn.trim();
  const tachOut = tachBlank ? null : parseMeter(form.tachOut);
  const tachIn = tachBlank ? null : parseMeter(form.tachIn);
  if (!tachBlank && (tachOut == null || tachIn == null)) errors.push("Enter both tach out and tach in, or leave both blank.");
  else if (tachOut != null && tachIn != null && tachIn < tachOut) errors.push("Tach in cannot be less than tach out.");
  if (ctx.instructorWasChosen && !ctx.instructor) errors.push("Choose an instructor from the list, or leave the flight solo.");
  const ground = parseGroundHours(form.groundHours);
  if (!ground.ok) errors.push(ground.error);
  else if (ground.value != null && !ctx.instructor) errors.push("Ground instruction needs an instructor on the flight.");
  const oil = parseOilQuarts(form.oilAddedQt);
  if (!oil.ok) errors.push(oil.error);
  const fuel = parseFuelGallons(form.fuelAddedGal);
  if (!fuel.ok) errors.push(fuel.error);
  if (form.notes.length > 2000) errors.push("Notes are too long.");
  if (errors.length || !startLocal || !endLocal || hobbsOut == null || hobbsIn == null || !ground.ok || !oil.ok || !fuel.ok) {
    return { ok: false, errors };
  }

  const flightTenths = tenths(hobbsIn) - tenths(hobbsOut);
  const flightHours = flightTenths / 10;
  const external = ctx.billingStatus === "external";
  const instructor = ctx.instructor;
  const appliedInstructorRate = !instructor || external ? 0 : instructor.instructorRateCents ?? 0;
  const aircraftCostCents = external ? 0 : Math.round((flightTenths * ctx.aircraftRateCents) / 10);
  const instructorCostCents = external || !instructor ? 0 : Math.round((flightTenths * appliedInstructorRate) / 10);
  const groundHours = ground.value;
  const groundRateCents = groundHours == null ? null : external || !instructor ? 0 : appliedInstructorRate;
  const groundCostCents = groundHours == null
    ? null
    : external || !instructor
      ? 0
      : groundInstructionCents(groundHours, appliedInstructorRate);
  return {
    ok: true,
    value: {
      startsAt: zonedTimeToUtc(startLocal).toISOString(),
      endsAt: zonedTimeToUtc(endLocal).toISOString(),
      hobbsOut: tenths(hobbsOut) / 10,
      hobbsIn: tenths(hobbsIn) / 10,
      tachOut,
      tachIn,
      flightHours,
      instructorId: instructor?.id ?? null,
      instructorRateCents: appliedInstructorRate,
      instructorHours: instructor ? flightHours : 0,
      instructorCostCents,
      aircraftCostCents,
      groundHours,
      groundRateCents,
      groundCostCents,
      totalCostCents: aircraftCostCents + instructorCostCents + (groundCostCents ?? 0),
      fuelAddedGal: fuel.value,
      oilAddedQt: oil.value,
      notes: form.notes.trim() ? form.notes.trim() : null,
    },
  };
}

/** Uses the saved rate when the instructor did not change. */
export function instructorForEdit(
  chosen: { id: string; instructorRateCents: number | null } | null,
  kept: { id: string | null; instructorRateCents: number },
): { id: string; instructorRateCents: number | null } | null {
  if (!chosen) return null;
  if (chosen.id === kept.id) return { id: chosen.id, instructorRateCents: kept.instructorRateCents };
  return chosen;
}

export function editNote(before: {
  startsAt: string;
  endsAt: string;
  hobbsOut: number;
  hobbsIn: number;
  tachOut: number | null;
  tachIn: number | null;
  instructorName: string | null;
  groundHours: number | null;
  fuelAddedGal: number | null;
  oilAddedQt: number | null;
  notes: string | null;
}, after: {
  startsAt: string;
  endsAt: string;
  hobbsOut: number;
  hobbsIn: number;
  tachOut: number | null;
  tachIn: number | null;
  instructorName: string | null;
  groundHours: number | null;
  fuelAddedGal: number | null;
  oilAddedQt: number | null;
  notes: string | null;
}): string {
  const parts: string[] = [];
  if (before.startsAt !== after.startsAt || before.endsAt !== after.endsAt) {
    parts.push(`Date ${formatDateTime(before.startsAt)}–${formatTime(before.endsAt)} -> ${formatDateTime(after.startsAt)}–${formatTime(after.endsAt)}`);
  }
  if (!sameTenth(before.hobbsOut, after.hobbsOut) || !sameTenth(before.hobbsIn, after.hobbsIn)) {
    parts.push(`Hobbs ${before.hobbsOut}–${before.hobbsIn} -> ${after.hobbsOut}–${after.hobbsIn}`);
  }
  if (!sameTenth(before.tachOut, after.tachOut) || !sameTenth(before.tachIn, after.tachIn)) {
    parts.push(`Tach ${before.tachOut ?? "blank"}–${before.tachIn ?? "blank"} -> ${after.tachOut ?? "blank"}–${after.tachIn ?? "blank"}`);
  }
  if ((before.instructorName ?? "Solo") !== (after.instructorName ?? "Solo")) {
    parts.push(`Instructor ${before.instructorName ?? "Solo"} -> ${after.instructorName ?? "Solo"}`);
  }
  if (!sameHundredth(before.groundHours, after.groundHours)) {
    parts.push(`Ground ${before.groundHours ?? "blank"} -> ${after.groundHours ?? "blank"}`);
  }
  if (!sameHundredth(before.fuelAddedGal, after.fuelAddedGal)) {
    parts.push(`Fuel ${before.fuelAddedGal ?? "blank"} -> ${after.fuelAddedGal ?? "blank"}`);
  }
  if (!sameHundredth(before.oilAddedQt, after.oilAddedQt)) {
    parts.push(`Oil ${before.oilAddedQt ?? "blank"} -> ${after.oilAddedQt ?? "blank"}`);
  }
  if ((before.notes ?? "") !== (after.notes ?? "")) parts.push("Notes updated");
  return parts.join(". ");
}
