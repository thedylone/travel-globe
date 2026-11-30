import { describe, expect, it } from "vitest";
import { type FlightCache, flightNumber, handleFlight, readFlights } from "./flights";
import { fakeServer } from "./fake";

const leg = (from: string, to: string, leaves: string, lands: string) => ({
    number: "SQ 636",
    airline: { name: "Singapore Airlines" },
    departure: { airport: { iata: from, shortName: from + " airport", municipalityName: from }, scheduledTime: { utc: "x", local: leaves }, terminal: "3" },
    arrival: { airport: { iata: to, shortName: to + " airport" }, scheduledTime: { local: lands } },
});

const memoryCache = (): FlightCache & { size: () => number } => {
    const m = new Map<string, Response>();
    return { match: async (k) => m.get(k)?.clone(), put: async (k, r) => void m.set(k, r), size: () => m.size };
};

const ask = (q: string) => new Request(`https://sync.example.com/flight?${q}`, { headers: { Origin: "https://travel.example.com" } });

describe("flight look-up", () => {
    it("reads flight numbers however they're typed", () => {
        expect(flightNumber("sq 636")).toBe("SQ636");
        expect(flightNumber("6E-2041")).toBe("6E2041");
        expect(flightNumber("U2 8001")).toBe("U28001");
        expect(flightNumber("SQ")).toBeUndefined();
        expect(flightNumber("hello")).toBeUndefined();
    });

    it("reads AeroDataBox's answer as legs at local times", () => {
        const legs = readFlights([leg("SIN", "HND", "2026-12-20 23:55+08:00", "2026-12-21 07:50+09:00"), { departure: {} }]);
        expect(legs).toEqual([
            {
                number: "SQ 636",
                airline: "Singapore Airlines",
                from: { code: "SIN", name: "SIN airport", city: "SIN" },
                to: { code: "HND", name: "HND airport", city: "" },
                departDate: "2026-12-20",
                departTime: "23:55",
                arriveDate: "2026-12-21",
                arriveTime: "07:50",
                departTerminal: "3",
            },
        ]);
        expect(readFlights("nope")).toEqual([]);
    });

    it("looks a flight up once, then answers from the cache", async () => {
        const cache = memoryCache();
        let calls = 0;
        const fetch = (async (url: string, init: RequestInit) => {
            calls++;
            expect(url).toContain("/flights/number/SQ636/2026-12-20");
            expect((init.headers as Record<string, string>)["X-RapidAPI-Key"]).toBe("k");
            return new Response(JSON.stringify([leg("SIN", "HND", "2026-12-20 23:55+08:00", "2026-12-21 07:50+09:00")]));
        }) as typeof globalThis.fetch;
        const first = await handleFlight(ask("number=sq%20636&date=2026-12-20"), { FLIGHTS_KEY: "k" }, { "Access-Control-Allow-Origin": "o" }, { fetch, cache });
        expect(first.status).toBe(200);
        expect(((await first.json()) as { flights: unknown[] }).flights).toHaveLength(1);
        const again = await handleFlight(ask("number=SQ636&date=2026-12-20"), { FLIGHTS_KEY: "k" }, { "Access-Control-Allow-Origin": "o" }, { fetch, cache });
        expect(again.status).toBe(200);
        expect(again.headers.get("Access-Control-Allow-Origin")).toBe("o");
        expect(calls).toBe(1);
    });

    it("says what went wrong instead of breaking", async () => {
        const env = { FLIGHTS_KEY: "k" };
        const answer = (res: Response | Error) => ({ fetch: (async () => (res instanceof Error ? Promise.reject(res) : res)) as typeof fetch, cache: memoryCache() });
        expect((await handleFlight(ask("number=SQ636&date=2026-12-20"), {}, {}, answer(new Response("[]")))).status).toBe(501);
        expect((await handleFlight(ask("number=nope&date=2026-12-20"), env, {}, answer(new Response("[]")))).status).toBe(400);
        expect((await handleFlight(ask("number=SQ636&date=2026-12-20"), env, {}, answer(new Response(null, { status: 204 })))).status).toBe(404);
        expect((await handleFlight(ask("number=SQ636&date=2026-12-20"), env, {}, answer(new Response("", { status: 429 })))).status).toBe(429);
        expect((await handleFlight(ask("number=SQ636&date=2026-12-20"), env, {}, answer(new Response("", { status: 500 })))).status).toBe(502);
        expect((await handleFlight(ask("number=SQ636&date=2026-12-20"), env, {}, answer(new Error("timed out")))).status).toBe(504);
        expect((await handleFlight(ask("number=SQ636&date=2026-12-20"), env, {}, answer(new Response("not json")))).status).toBe(502);
    });

    it("fills in a flight too far ahead from the same weekday's latest one", async () => {
        const asked: string[] = [];
        const fetch = (async (url: string) => {
            const day = /\/(\d{4}-\d{2}-\d{2})\?/.exec(url)![1];
            asked.push(day);
            // Schedules only up to 18 Apr.
            if (day > "2027-04-18") return new Response(null, { status: 204 });
            return new Response(JSON.stringify([leg("HND", "SIN", `${day} 23:30+09:00`, `${day.slice(0, 8)}${String(+day.slice(8) + 1).padStart(2, "0")} 06:10+08:00`)]));
        }) as typeof globalThis.fetch;
        const cache = memoryCache();
        const now = () => Date.parse("2026-11-30T13:00:00Z");
        const res = await handleFlight(ask("number=SQ635&date=2027-05-23"), { FLIGHTS_KEY: "k" }, {}, { fetch, cache, now });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { flights: { departDate: string; arriveDate: string; departTime: string }[]; estimatedFrom: string };
        // 23 May is 174 days ahead: tries 18 Apr (5 weeks back, within 140 days) first.
        expect(asked).toEqual(["2027-05-23", "2027-04-18"]);
        expect(body.estimatedFrom).toBe("2027-04-18");
        expect(body.flights[0]).toMatchObject({ departDate: "2027-05-23", arriveDate: "2027-05-24", departTime: "23:30" });

        // Asked again: all from the cache.
        await handleFlight(ask("number=SQ635&date=2027-05-23"), { FLIGHTS_KEY: "k" }, {}, { fetch, cache, now });
        expect(asked).toHaveLength(2);
    });

    it("doesn't look further back for a flight within the schedules, and stops after a few weeks", async () => {
        const asked: string[] = [];
        const fetch = (async (url: string) => {
            asked.push(/\/(\d{4}-\d{2}-\d{2})\?/.exec(url)![1]);
            return new Response(null, { status: 204 });
        }) as typeof globalThis.fetch;
        const now = () => Date.parse("2026-11-30T13:00:00Z");
        expect((await handleFlight(ask("number=SQ635&date=2027-01-10"), { FLIGHTS_KEY: "k" }, {}, { fetch, now })).status).toBe(404);
        expect(asked).toEqual(["2027-01-10"]);
        asked.length = 0;
        expect((await handleFlight(ask("number=SQ635&date=2027-05-23"), { FLIGHTS_KEY: "k" }, {}, { fetch, now })).status).toBe(404);
        expect(asked).toEqual(["2027-05-23", "2027-04-18", "2027-04-11", "2027-04-04"]);
    });

    it("is only for the planner's own pages", async () => {
        const server = fakeServer();
        expect((await server(new Request("https://sync.example.com/flight?number=SQ636&date=2026-12-20"))).status).toBe(403);
        expect((await server(new Request("https://sync.example.com/flight?number=SQ636&date=2026-12-20", { headers: { Origin: "https://evil.example.com" } }))).status).toBe(403);
        // No key in the fake: it gets as far as saying so.
        expect((await server(ask("number=SQ636&date=2026-12-20"))).status).toBe(501);
    });
});
