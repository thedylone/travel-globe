// Flight look-up for the planner: a flight number and a day in, where it leaves from and lands, and
// when, out. It asks AeroDataBox (through RapidAPI, whose free Basic plan has 400 units a month, about
// 200 look-ups), with the key kept here as the FLIGHTS_KEY secret so the site never sees it. Answers
// are cached, so the same flight asked again (or by the other phone) costs nothing.
//
// GET /flight?number=SQ636&date=2026-12-20  -> { flights: [FlightLeg, …], estimatedFrom? }  (one per leg, usually one)
//   estimatedFrom: too far ahead to have a schedule yet, so it's that day's flight moved to this one
//   400 bad number or date · 404 no such flight that day · 501 no key set · 502/504 the look-up failed

/** One leg of a flight, at the airports' own times. */
export interface FlightLeg {
    /** "SQ 636" */
    number: string;
    airline: string;
    from: Airport;
    to: Airport;
    /** "YYYY-MM-DD" and "HH:MM", local to the airport. */
    departDate: string;
    departTime: string;
    arriveDate: string;
    arriveTime: string;
    departTerminal?: string;
    arriveTerminal?: string;
}

export interface Airport {
    /** "SIN", or the ICAO code if it has no IATA one. */
    code: string;
    name: string;
    city: string;
}

export interface FlightEnv {
    /** The RapidAPI key for AeroDataBox: `npx wrangler@4 secret put FLIGHTS_KEY`. */
    FLIGHTS_KEY?: string;
}

/** Where cached answers go: the Worker's own cache, or a fake in tests. */
export interface FlightCache {
    match(key: string): Promise<Response | undefined>;
    put(key: string, res: Response): Promise<void>;
}

export interface FlightDeps {
    fetch: typeof fetch;
    cache?: FlightCache;
    /** Today, in tests. */
    now?: () => number;
}

const HOST = "aerodatabox.p.rapidapi.com";
/** Schedules change now and then, so a found flight is asked again after a day. */
const FOUND_FOR = 24 * 3600;
/** A flight that wasn't there (a typo, or not on sale yet) is asked again sooner. */
const MISSING_FOR = 6 * 3600;
const TIMEOUT_MS = 8000;

/** "sq 636", "SQ636", "6E 2041", "U2 8001" -> "SQ636"; undefined if it isn't a flight number. */
export const flightNumber = (text: string) => {
    const n = text.replace(/[\s-]+/g, "").toUpperCase();
    return /^([A-Z][A-Z0-9]|[A-Z0-9][A-Z])[A-Z]?\d{1,4}[A-Z]?$/.test(n) ? n : undefined;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** "2026-12-20 09:05+08:00" (or with a T) -> ["2026-12-20", "09:05"]. */
const localTime = (t: unknown): [string, string] | undefined => {
    const m = typeof t === "string" ? /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(t) : null;
    return m ? [m[1], m[2]] : undefined;
};

type Raw = Record<string, any>;

const airport = (a: Raw | undefined): Airport => ({
    code: a?.iata || a?.icao || "",
    name: a?.shortName || a?.name || "",
    city: a?.municipalityName || "",
});

/** AeroDataBox's answer, as legs; legs without both airports and times are left out. */
export const readFlights = (raw: unknown): FlightLeg[] => {
    if (!Array.isArray(raw)) return [];
    const legs: FlightLeg[] = [];
    for (const f of raw as Raw[]) {
        const dep = f?.departure, arr = f?.arrival;
        const leaves = localTime(dep?.scheduledTime?.local ?? dep?.scheduledTimeLocal);
        const lands = localTime(arr?.scheduledTime?.local ?? arr?.scheduledTimeLocal);
        const from = airport(dep?.airport), to = airport(arr?.airport);
        if (!leaves || !lands || !from.code || !to.code) continue;
        legs.push({
            number: typeof f.number === "string" ? f.number : "",
            airline: f.airline?.name ?? "",
            from,
            to,
            departDate: leaves[0],
            departTime: leaves[1],
            arriveDate: lands[0],
            arriveTime: lands[1],
            ...(dep.terminal ? { departTerminal: String(dep.terminal) } : {}),
            ...(arr.terminal ? { arriveTerminal: String(arr.terminal) } : {}),
        });
    }
    return legs;
};

const reply = (body: unknown, status: number, headers: Record<string, string>, maxAge = 0) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store", ...headers },
    });

/** The Worker's cache (caches.default), where there is one. */
export const workerCache = (): FlightCache | undefined => {
    const c = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    if (!c) return undefined;
    return {
        match: async (key) => (await c.match(key)) ?? undefined,
        put: (key, res) => c.put(key, res),
    };
};

/** Shifts a "YYYY-MM-DD" by whole days. */
const addDays = (date: string, days: number) => new Date(Date.parse(date + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);

/**
 * Far ahead, AeroDataBox's schedules have gaps: on 2026-11-30 it had SQ 636 for May 2027 but SQ 635 only up
 * to late April. Up to this many days ahead its schedules are fairly complete, so a miss there is a typo or
 * a day the flight doesn't fly; past it, a miss may only mean the airline's times aren't in yet.
 */
const LOADED_FOR = 140;
/** How many earlier weeks to try for such a flight, each costing a look-up (once, as they're cached). */
const WEEKS_BACK = 3;

/** The same flight on another day, moved to `date`: the times stay, the days shift with it. */
const moveTo = (legs: FlightLeg[], from: string, date: string): FlightLeg[] => {
    const shift = Math.round((Date.parse(date) - Date.parse(from)) / 86400000);
    return legs.map((l) => ({ ...l, departDate: addDays(l.departDate, shift), arriveDate: addDays(l.arriveDate, shift) }));
};

type Found = { legs: FlightLeg[] } | { error: Response };

/** One look-up of a flight on a day, from the cache when it's been asked before (cache answers keep their status). */
const lookUp = async (number: string, date: string, env: FlightEnv, cors: Record<string, string>, deps: FlightDeps): Promise<Found> => {
    // Cached by flight and day only, whoever asks.
    const key = `https://flight-cache.internal/${number}/${date}`;
    const cached = await deps.cache?.match(key).catch(() => undefined);
    if (cached) {
        const body = (await cached.json().catch(() => ({}))) as { flights?: FlightLeg[] };
        return { legs: body.flights ?? [] };
    }

    let res: Response;
    try {
        res = await deps.fetch(`https://${HOST}/flights/number/${number}/${date}?withAircraftImage=false&withLocation=false&dateLocalRole=Departure`, {
            headers: { "X-RapidAPI-Key": env.FLIGHTS_KEY!, "X-RapidAPI-Host": HOST },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch {
        return { error: reply({ error: "the flight look-up didn't answer" }, 504, cors) };
    }
    if (res.status === 429) return { error: reply({ error: "the flight look-up is out of free searches for now" }, 429, cors) };
    // AeroDataBox answers 204 (or 404) for a flight it doesn't know on that day.
    let legs: FlightLeg[] = [];
    if (res.ok && res.status !== 204) {
        try {
            legs = readFlights(await res.json());
        } catch {
            return { error: reply({ error: "the flight look-up sent something odd" }, 502, cors) };
        }
    } else if (res.status !== 204 && res.status !== 404) {
        return { error: reply({ error: `the flight look-up said ${res.status}` }, 502, cors) };
    }

    const found = legs.length > 0;
    const body = found ? { flights: legs } : { error: "no such flight that day" };
    await deps.cache?.put(key, reply(body, found ? 200 : 404, {}, found ? FOUND_FOR : MISSING_FOR)).catch(() => undefined);
    return { legs };
};

/**
 * GET /flight: looks the flight up, from the cache if it's been asked before. A far-off flight
 * AeroDataBox doesn't have yet is filled in from the same weekday's flight on the latest week
 * it has, answered with `estimatedFrom` (that day), as airlines mostly fly the same times each week.
 */
export const handleFlight = async (request: Request, env: FlightEnv, cors: Record<string, string>, deps: FlightDeps): Promise<Response> => {
    if (request.method !== "GET") return reply({ error: "method not allowed" }, 405, cors);
    const url = new URL(request.url);
    const number = flightNumber(url.searchParams.get("number") ?? "");
    const date = url.searchParams.get("date") ?? "";
    if (!number || !DATE.test(date) || Number.isNaN(Date.parse(date))) return reply({ error: "give a flight number and a date" }, 400, cors);
    if (!env.FLIGHTS_KEY) return reply({ error: "flight look-up isn't set up" }, 501, cors);

    const first = await lookUp(number, date, env, cors, deps);
    if ("error" in first) return first.error;
    if (first.legs.length) return reply({ flights: first.legs }, 200, cors);

    // Too far ahead to trust a miss: the same weekday, on the latest weeks that should be loaded.
    const today = new Date(deps.now?.() ?? Date.now()).toISOString().slice(0, 10);
    const ahead = Math.round((Date.parse(date) - Date.parse(today)) / 86400000);
    if (ahead > LOADED_FOR) {
        const weeks = Math.ceil((ahead - LOADED_FOR) / 7);
        for (let w = weeks; w < weeks + WEEKS_BACK; w++) {
            const day = addDays(date, -7 * w);
            const tried = await lookUp(number, day, env, cors, deps);
            if ("error" in tried) break;
            if (tried.legs.length) return reply({ flights: moveTo(tried.legs, day, date), estimatedFrom: day }, 200, cors);
        }
    }
    return reply({ error: "no such flight that day" }, 404, cors);
};
