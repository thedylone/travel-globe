// Fills in a flight from its number and day, through the sync server (worker/src/flights.ts), which
// keeps the look-up's key. Anything going wrong just says so, and the flight can be typed in by hand.
import type { Booking } from "./plan";
import { SYNC_URL } from "./sync";

export interface FlightLeg {
    number: string;
    airline: string;
    from: { code: string; name: string; city: string };
    to: { code: string; name: string; city: string };
    departDate: string;
    departTime: string;
    arriveDate: string;
    arriveTime: string;
    departTerminal?: string;
    arriveTerminal?: string;
}

/** `estimatedFrom`: too far ahead for a schedule yet, so these are that day's times, moved to this day. */
export type Lookup = { legs: FlightLeg[]; estimatedFrom?: string } | { error: string };

/** Whether flights can be looked up: only with a sync server. */
export const canLookUp = () => !!SYNC_URL;

/** "sq 636" -> "SQ636", or undefined if it doesn't look like a flight number (yet). */
export const flightNumber = (text: string) => {
    const n = text.replace(/[\s-]+/g, "").toUpperCase();
    return /^([A-Z][A-Z0-9]|[A-Z0-9][A-Z])[A-Z]?\d{1,4}[A-Z]?$/.test(n) ? n : undefined;
};

const MESSAGES: Record<number, string> = {
    404: "Couldn't find that flight on that day. Check the number and date, or fill it in below.",
    429: "Out of free flight look-ups for now. Fill it in below.",
    501: "Flight look-up isn't set up on the sync server yet.",
};

/** Asked this session, so opening the same flight again doesn't ask again. */
const asked = new Map<string, Promise<Lookup>>();

export const lookUpFlight = (number: string, date: string, server = SYNC_URL): Promise<Lookup> => {
    const key = `${number}/${date}`;
    if (!asked.has(key)) {
        const p = (async (): Promise<Lookup> => {
            try {
                const res = await fetch(`${server}/flight?number=${encodeURIComponent(number)}&date=${encodeURIComponent(date)}`, { signal: AbortSignal.timeout(12000) });
                if (res.ok) {
                    const { flights, estimatedFrom } = (await res.json()) as { flights?: FlightLeg[]; estimatedFrom?: string };
                    if (flights?.length) return estimatedFrom ? { legs: flights, estimatedFrom } : { legs: flights };
                }
                return { error: MESSAGES[res.status] ?? MESSAGES[res.ok ? 404 : 0] ?? "The flight look-up isn't answering. Fill it in below." };
            } catch {
                return { error: "The flight look-up isn't answering. Fill it in below." };
            }
        })();
        asked.set(key, p);
        // Only keep answers; a failure can be tried again.
        p.then((r) => "error" in r && asked.delete(key));
    }
    return asked.get(key)!;
};

/** What a leg fills in on the booking. */
export const fromLeg = (leg: FlightLeg): Partial<Booking> => ({
    from: leg.from.code,
    to: leg.to.code,
    start: leg.departDate,
    time: leg.departTime,
    end: leg.arriveDate !== leg.departDate ? leg.arriveDate : "",
    arrive: leg.arriveTime,
});

/** "Singapore Airlines · Singapore Changi T3 → Manchester T2" */
export const legLine = (leg: FlightLeg) => {
    const end = (a: FlightLeg["from"], t?: string) => [a.name || a.city || a.code, t && `T${t.replace(/^T(erminal)?\s*/i, "")}`].filter(Boolean).join(" ");
    return [leg.airline, `${end(leg.from, leg.departTerminal)} → ${end(leg.to, leg.arriveTerminal)}`].filter(Boolean).join(" · ");
};
