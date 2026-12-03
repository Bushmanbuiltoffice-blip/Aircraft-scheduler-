/** @jsxImportSource hono/jsx */
import type { FlightLogEditView } from "./db";
import { formatMoney, roleLabel } from "./format";
import { formatDateTime } from "./time";
import type { LogEditForm } from "./log_edit";
import { PAID_AMOUNT_MESSAGE } from "./log_edit";
import type { FlightLogView, User } from "./types";
import { Errors, Layout, PageHead, type Viewer } from "./ui";

export function LogEditPage(props: {
  viewer: Viewer;
  usingDevSecret: boolean;
  log: FlightLogView;
  instructors: User[];
  values: LogEditForm;
  amountsLocked: boolean;
  edits: FlightLogEditView[];
  errors?: string[];
}) {
  const log = props.log;
  return (
    <Layout title={`Edit ${log.tailNumber} flight`} user={props.viewer} path="/logs" usingDevSecret={props.usingDevSecret}>
      <PageHead title={`Edit ${log.tailNumber}`} lede={`${log.pilotName} · ${formatDateTime(log.createdAt)}`}>
        <a class="btn secondary" href={`/logs/${log.id}`}>Back to this flight</a>
      </PageHead>
      <Errors errors={props.errors} />
      {props.amountsLocked ? <p class="alert" role="status">{PAID_AMOUNT_MESSAGE}</p> : null}
      <form id="edit-flight-form" method="post" action={`/logs/${log.id}/edit`} class="card card-pad stack">
        <div class="fields">
          <label>
            Starts (Pacific)
            <input type="datetime-local" name="starts_at" required value={props.values.startsAt} />
          </label>
          <label>
            Ends (Pacific)
            <input type="datetime-local" name="ends_at" required value={props.values.endsAt} />
            <small>Today or earlier. Bills and the flight record use this start.</small>
          </label>
          <label>
            Hobbs out
            <input name="hobbs_out" inputmode="decimal" required value={props.values.hobbsOut} />
          </label>
          <label>
            Hobbs in
            <input name="hobbs_in" inputmode="decimal" required value={props.values.hobbsIn} />
            <small>Hobbs is the billed time. In can equal out and cannot be lower.</small>
          </label>
          <label>
            Tach out
            <input name="tach_out" inputmode="decimal" value={props.values.tachOut} placeholder="Blank if not recorded" />
          </label>
          <label>
            Tach in
            <input name="tach_in" inputmode="decimal" value={props.values.tachIn} placeholder="Blank if not recorded" />
            <small>Maintenance only. Not billed, and not sent to TBX. The airplane's current meters stay as they are.</small>
          </label>
          <label>
            Instructor
            <select name="instructor_id">
              <option value="" selected={props.values.instructorId === ""}>Solo / no instructor</option>
              {props.instructors.map((instructor) => (
                <option value={instructor.id} selected={instructor.id === props.values.instructorId}>
                  {instructor.name} · {roleLabel(instructor.role)} · {formatMoney(instructor.instructorRateCents ?? 0)}/hr
                </option>
              ))}
            </select>
          </label>
          <label>
            Ground instruction hours
            <input name="ground_hours" inputmode="decimal" value={props.values.groundHours} placeholder="Blank if none" />
          </label>
          <label>
            Fuel added (gallons)
            <input name="fuel_added_gal" inputmode="decimal" value={props.values.fuelAddedGal} placeholder="Blank if not recorded" />
          </label>
          <label>
            Oil added (quarts)
            <input name="oil_added_qt" inputmode="decimal" value={props.values.oilAddedQt} placeholder="Blank if not recorded" />
          </label>
          <label class="wide">
            Notes / route
            <textarea name="notes" maxlength={2000}>{props.values.notes}</textarea>
          </label>
        </div>
        <p class="muted">
          {log.billingStatus === "external"
            ? "This flight was settled outside the app. Saving keeps the charge at $0."
            : `Unpaid charges use the saved aircraft rate of ${formatMoney(log.aircraftRateCents)}/hr. A paid flight can change its date without changing that charge.`}
        </p>
        <div class="actions">
          <button class="btn" type="submit">Save flight</button>
        </div>
      </form>
      {props.edits.length ? (
        <section class="card card-pad" id="flight-edits">
          <h2>Edits</h2>
          <ul class="plain">
            {props.edits.map((edit) => (
              <li>
                <strong>{formatDateTime(edit.editedAt)}</strong>
                {edit.editedByName ? ` · ${edit.editedByName}` : ""}
                <div>{edit.note}</div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </Layout>
  );
}
