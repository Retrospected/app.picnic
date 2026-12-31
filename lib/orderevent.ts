// The decision logic behind Picnic's /api/15/deliveries/summary response and
// what the app schedules off it, kept free of Homey APIs so it can be reasoned
// about and unit tested on its own.

import type { PicnicJson } from './picnicjson';

// What happened to the order since the previous poll. The moments in it are
// Picnic's own, passed on as they came.
export type OrderEvent =
  | { event: "groceries_ordered", price: number, eta1_start: string, eta1_end: string }
  | { event: "delivery_announced" | "delivery_eta_updated", eta2_start: string, eta2_end: string }
  | { event: "groceries_delivered", delivery_time: string };

// What is known about the delivery whatever happened to it.
export interface OrderFacts {
  cutOffTime: string | null;
  deliveryId: string | null;
}

// The API leaves keys out when they do not apply, but has been seen to null
// them as well, so both count as "not there".
function isSet<T>(value: T): value is NonNullable<T> {
  return value !== undefined && value !== null;
}

// delivery_time is an object with a start and an end, but accept a plain
// timestamp too so a future API change does not turn the token into "[object Object]".
function deliveryTimestamp(deliveryTime: PicnicJson): string | undefined {
  if (!isSet(deliveryTime)) return undefined;
  if (typeof deliveryTime == 'string') return deliveryTime;
  return deliveryTime["start"];
}

// Whether the app had an order in hand when this poll came back. Anything else
// - a fresh install, a sign-in on an account between deliveries, a state that
// was reset - means there is nothing for a delivery to be the end of.
function wasFollowingAnOrder(previousStatus: string | null | undefined): boolean {
  return previousStatus == "groceries_ordered" || previousStatus == "delivery_announced";
}

function idOf(delivery: PicnicJson): string | null {
  const id = isSet(delivery) ? delivery["delivery_id"] : null;
  return typeof id == 'string' && id != "" ? id : null;
}

// The moment a delivery is due: the window Picnic announced for it, or the
// slot that was booked. One that does not say sorts after all that do.
function dueAt(delivery: PicnicJson): number {
  const eta2 = delivery["eta2"];
  const slot = delivery["slot"];
  const due = Date.parse((isSet(eta2) && eta2["start"]) || (isSet(slot) && slot["window_start"]) || "");

  return isNaN(due) ? Infinity : due;
}

/**
 * The deliveries that still have to come, the first one due first. Picnic
 * lists them by when they were ordered, which says nothing about that.
 */
export function openDeliveries(summary: unknown): PicnicJson[] {
  if (!Array.isArray(summary)) return [];

  return summary
    .filter((delivery: PicnicJson) => isSet(delivery) && !isSet(delivery["delivery_time"]))
    .map((delivery: PicnicJson) => ({ delivery, due: dueAt(delivery) }))
    // two unknown moments are equal, where Infinity - Infinity is not a number
    .sort((a, b) => a.due === b.due ? 0 : a.due - b.due)
    .map(entry => entry.delivery);
}

// The delivery the app is about: the first one due. The end of the delivery it
// was following comes before that, or the next one would take its place
// without anyone hearing that the groceries arrived.
function currentDelivery(summary: PicnicJson[], previousStatus?: string | null, followedId?: string | null): PicnicJson {
  const followed = followedId ? summary.find(delivery => idOf(delivery) === followedId) : undefined;

  if (followedId && wasFollowingAnOrder(previousStatus)) {
    if (followed !== undefined && isSet(followed["delivery_time"])) return followed;

    // dropped out of the summary, which is how a delivery ends. Only an answer
    // that names every delivery can be said not to have it.
    if (followed === undefined && summary.every(delivery => idOf(delivery) !== null)) return undefined;
  }

  const open = openDeliveries(summary);

  // two due at the same moment do not take turns
  if (followed !== undefined && open.length > 0 && open.indexOf(followed) != -1 && dueAt(followed) === dueAt(open[0])) return followed;

  return open[0] || followed || summary[0];
}

/**
 * What a placed order says about itself, for the groceries ordered trigger.
 */
export function orderedEvent(delivery: PicnicJson): Extract<OrderEvent, { event: "groceries_ordered" }> {
  const slot = delivery["slot"] || {};
  var total_amount = 0;
  (delivery["orders"] || []).forEach(function (order: PicnicJson) { total_amount = total_amount + order["total_price"] });

  return {
    "event": "groceries_ordered",
    "price": total_amount / 100,
    "eta1_start": slot["window_start"],
    "eta1_end": slot["window_end"]
  };
}

/**
 * Translates a summary response into the event the app should act on.
 *
 * @param summary the parsed response body
 * @param previousStatus the order_status stored during the previous poll
 * @param previousEta the delivery window stored during the previous poll
 * @param now the moment of this poll, used when Picnic does not say when it delivered
 * @param followedId the delivery_id the previous status is about, when known
 * @returns the event to handle, or null when nothing changed
 */
export function deriveOrderEvent(
  summary: unknown,
  previousStatus: string | null | undefined,
  previousEta?: { start?: string | null, end?: string | null } | null,
  now?: string,
  followedId?: string | null
): OrderEvent | null {
  if (!Array.isArray(summary)) return null;

  const deliveredAt = now || new Date().toISOString();

  const delivery = currentDelivery(summary, previousStatus, followedId);

  // The delivery is no longer there. For an app that was following one, this is the
  // usual way a delivery ends: the summary is asked for CURRENT deliveries
  // only, so a delivered one drops out of the response entirely and takes its
  // delivery_time with it, and this poll is then the closest thing to the
  // moment it arrived that the app has.
  //
  // For an app that was following nothing, the very same answer means nothing
  // is going on. Reading it as a delivery is how a fresh install used to
  // announce groceries that were never ordered, to the widget and to every
  // flow on the delivered trigger.
  if (delivery == undefined) {
    if (!wasFollowingAnOrder(previousStatus)) return null;
    return { "event": "groceries_delivered", "delivery_time": deliveredAt };
  }

  if (isSet(delivery["delivery_time"])) {
    if (previousStatus == "groceries_delivered") return null;

    const arrived = deliveryTimestamp(delivery["delivery_time"]);

    // Picnic naming the moment is what makes this a delivery rather than an
    // app catching up, so without one only a followed order has delivered
    if (!isSet(arrived) && !wasFollowingAnOrder(previousStatus)) return null;

    return { "event": "groceries_delivered", "delivery_time": arrived || deliveredAt };
  }

  // an order that is due before the one being followed takes its place, and
  // what is known about that one says nothing about this one
  if (followedId && idOf(delivery) !== null && idOf(delivery) !== followedId) previousStatus = null;

  if (isSet(delivery["eta2"])) {
    const eta2_start = delivery["eta2"]["start"];
    const eta2_end = delivery["eta2"]["end"];

    if (previousStatus != "delivery_announced") {
      return { "event": "delivery_announced", "eta2_start": eta2_start, "eta2_end": eta2_end };
    }

    // Picnic keeps refining the window while the van is on the road, so an
    // already announced delivery can still move.
    const previous: { start?: string | null, end?: string | null } = previousEta || {};
    if (eta2_start != previous["start"] || eta2_end != previous["end"]) {
      return { "event": "delivery_eta_updated", "eta2_start": eta2_start, "eta2_end": eta2_end };
    }

    return null;
  }

  if (previousStatus != "groceries_ordered") {
    return orderedEvent(delivery);
  }

  return null;
}

/**
 * Whether the triggers that mark the start and the end of the announced window
 * still have something to say once the groceries have been delivered.
 *
 * They are about the window Picnic announced rather than about the van, so a
 * delivery inside the window leaves them alone. A delivery before the window
 * even starts is different: that window never became real, so marking its start
 * and end afterwards would be noise.
 *
 * @param etaStart the start of the announced window
 * @param deliveredAt the moment the delivery was seen, defaults to now
 */
export function windowTriggersStillApply(etaStart: unknown, deliveredAt?: string | null): boolean {
  // new Date(null) is the epoch rather than an invalid date, so an unset
  // setting would otherwise read as a window that started long ago
  if (typeof etaStart != 'string' || etaStart == "") return false;

  const start = new Date(etaStart);
  if (isNaN(start.getTime())) return false;

  const delivered = isSet(deliveredAt) ? new Date(deliveredAt) : new Date();
  // an unreadable delivery moment says nothing about the window, so keep what
  // was planned rather than throwing it away on a guess
  if (isNaN(delivered.getTime())) return true;

  return start <= delivered;
}

/**
 * The facts about the current delivery that do not depend on what changed
 * since the last poll, so they are read on every poll rather than off an event
 * that only fires once. Picnic leaves out what does not apply, so anything
 * missing comes back as null and leaves that part of the widget empty.
 *
 * @param summary the parsed response body
 * @param previousStatus the order_status stored during the previous poll
 * @param followedId the delivery_id that status is about, when known
 * @returns what is known about the delivery
 */
export function deriveOrderFacts(summary: unknown, previousStatus?: string | null, followedId?: string | null): OrderFacts {
  const nothing: OrderFacts = { "cutOffTime": null, "deliveryId": null };

  if (!Array.isArray(summary)) return nothing;

  const delivery = currentDelivery(summary, previousStatus, followedId);
  if (!isSet(delivery)) return nothing;

  // what the delivery can be asked about by once it has dropped out of the
  // summary, which is the moment there is most to ask: when it arrived, and
  // what came back in deposit
  const deliveryId = idOf(delivery);

  const slot = delivery["slot"];
  if (!isSet(slot)) return Object.assign({}, nothing, { "deliveryId": deliveryId });

  const cutOff = slot["cut_off_time"];

  return { "cutOffTime": typeof cutOff == 'string' && cutOff != "" ? cutOff : null, "deliveryId": deliveryId };
}
