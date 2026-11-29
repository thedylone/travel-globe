// Flight look-up for the planner: a flight number and a day in, where it leaves from and lands, and
// when, out. It asks AeroDataBox (through RapidAPI, whose free Basic plan has 400 units a month, about
// 200 look-ups), with the key kept here as the FLIGHTS_KEY secret so the site never sees it. Answers
// are cached, so the same flight asked again (or by the other phone) costs nothing.
//
// GET /flight?number=SQ636&date=2026-12-20  -> { flights: [FlightLeg, …] }  (one per leg, usually one)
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

/** GET /flight: looks the flight up, from the cache if it's been asked before. */
export const handleFlight = async (request: Request, env: FlightEnv, cors: Record<string, string>, deps: FlightDeps): Promise<Response> => {
    if (request.method !== "GET") return reply({ error: "method not allowed" }, 405, cors);
    const url = new URL(request.url);
    const number = flightNumber(url.searchParams.get("number") ?? "");
    const date = url.searchParams.get("date") ?? "";
    if (!number || !DATE.test(date)) return reply({ error: "give a flight number and a date" }, 400, cors);
    if (!env.FLIGHTS_KEY) return reply({ error: "flight look-up isn't set up" }, 501, cors);

    // Cached by flight and day only, whoever asks.
    const key = `https://flight-cache.internal/${number}/${date}`;
    const cached = await deps.cache?.match(key).catch(() => undefined);
    if (cached) {
        const res = new Response(cached.body, cached);
        for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
        return res;
    }

    let res: Response;
    try {
        res = await deps.fetch(`https://${HOST}/flights/number/${number}/${date}?withAircraftImage=false&withLocation=false&dateLocalRole=Departure`, {
            headers: { "X-RapidAPI-Key": env.FLIGHTS_KEY, "X-RapidAPI-Host": HOST },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch {
        return reply({ error: "the flight look-up didn't answer" }, 504, cors);
    }
    if (res.status === 429) return reply({ error: "the flight look-up is out of free searches for now" }, 429, cors);
    // AeroDataBox answers 204 (or 404) for a flight it doesn't know on that day.
    let legs: FlightLeg[] = [];
    if (res.ok && res.status !== 204) {
        try {
            legs = readFlights(await res.json());
        } catch {
            return reply({ error: "the flight look-up sent something odd" }, 502, cors);
        }
    } else if (res.status !== 204 && res.status !== 404) {
        return reply({ error: `the flight look-up said ${res.status}` }, 502, cors);
    }

    const found = legs.length > 0;
    const body = found ? { flights: legs } : { error: "no such flight that day" };
    const maxAge = found ? FOUND_FOR : MISSING_FOR;
    await deps.cache?.put(key, reply(body, found ? 200 : 404, {}, maxAge)).catch(() => undefined);
    return reply(body, found ? 200 : 404, cors);
};
