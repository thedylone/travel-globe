import { describe, expect, it } from "vitest";
import { fromLeg, legLine } from "./flights";

const leg = {
    number: "SQ 636",
    airline: "Singapore Airlines",
    from: { code: "SIN", name: "Singapore Changi", city: "Singapore" },
    to: { code: "HND", name: "Tokyo Haneda", city: "Tokyo" },
    departDate: "2026-12-20",
    departTime: "23:55",
    arriveDate: "2026-12-21",
    arriveTime: "07:50",
    departTerminal: "3",
};

describe("flight look-up in the planner", () => {
    it("fills in the airports, times and the day it lands", () => {
        expect(fromLeg(leg)).toEqual({ from: "SIN", to: "HND", start: "2026-12-20", time: "23:55", end: "2026-12-21", arrive: "07:50" });
        expect(fromLeg({ ...leg, arriveDate: "2026-12-20" }).end).toBe("");
    });

    it("says what it found", () => {
        expect(legLine(leg)).toBe("Singapore Airlines · Singapore Changi T3 → Tokyo Haneda");
    });
});
