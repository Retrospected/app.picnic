// When to ask Picnic where the van is, for the live arrival token and the flows
// about the van, and when those flows are due. Kept free of Homey APIs so it can be unit tested on its
// own, like the rest of the decision logic in this folder.

import type { Position } from './positionresponse';

const MINUTE = 60 * 1000;

// How long before its window a delivery is watched for the van leaving, and
// how long after it the app gives up on one Picnic never says has been made.
export const WATCH_BEFORE = 3 * 60 * MINUTE;
export const WATCH_AFTER = 3 * 60 * MINUTE;

export const WATCH_INTERVAL = MINUTE;

// While a flow is waiting for the minutes before the arrival, and the van is
// due: as often as Picnic's own app asks.
export const WATCH_INTERVAL_CLOSE = 10 * 1000;

// A van this close is due whatever the window says, which is how one that is
// early does not get past the flows.
const CLOSE_WITHIN = 10 * MINUTE;

// An arrival that has only just gone by is still worth its flow; one from
// longer ago is not a van that is about to arrive.
const ARRIVED_WITHIN = MINUTE;

function moment(iso: unknown): number | null {
  if (typeof iso != 'string' || iso == "") return null;

  const parsed = Date.parse(iso);
  return isNaN(parsed) ? null : parsed;
}

/**
 * The moment the van arrives, as Picnic expects it now: the moment it names,
 * and the start of the live window when it names none. Null until the van is on
 * the road, since until then it is a plan.
 */
export function arrivalOf(position: Partial<Position> | null | undefined): string | null {
  if (!position || position["inProgress"] !== true) return null;
  if (moment(position["eta"]) !== null) return position["eta"] as string;

  return moment(position["etaStart"]) !== null ? position["etaStart"] as string : null;
}

/**
 * What to do about the van now.
 *
 * @param etaStart the start of the delivery window
 * @param etaEnd the end of it
 * @param arrival when the van arrives, as far as that is known
 * @param countingDown whether a flow is waiting for the minutes before that
 * @param now the moment to decide for, in milliseconds
 * @returns how long until the watch opens, or how long until Picnic is to be
 *          asked again while it is open, or null when there is nothing to watch
 */
export function planWatch(etaStart: unknown, etaEnd: unknown, arrival: unknown, countingDown: boolean, now: number): { opensIn: number } | { interval: number } | null {
  const start = moment(etaStart);
  if (start === null) return null;

  const end = moment(etaEnd) ?? start;
  if (now > end + WATCH_AFTER) return null;
  if (now < start - WATCH_BEFORE) return { "opensIn": start - WATCH_BEFORE - now };

  const arrives = moment(arrival);
  const close = now >= start || (arrives !== null && arrives - now <= CLOSE_WITHIN);

  return { "interval": countingDown && close ? WATCH_INTERVAL_CLOSE : WATCH_INTERVAL };
}

/**
 * How long until a flow that wants to know this many minutes before the
 * arrival is due. 0 when that moment is here or has gone by with the van still
 * to come, and null when the van has been.
 */
export function dueIn(arrival: string, minutes: number, now: number): number | null {
  const arrives = moment(arrival);
  if (arrives === null || now - arrives > ARRIVED_WITHIN) return null;

  return Math.max(0, arrives - minutes * MINUTE - now);
}

// The minutes that are left, for the flow to say.
export function minutesLeft(arrival: string, now: number): number {
  return Math.max(0, Math.round((Date.parse(arrival) - now) / MINUTE));
}
