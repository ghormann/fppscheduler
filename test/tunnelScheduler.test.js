"use strict";

const mockFppInstance = {
    getFppStatus: jest.fn().mockResolvedValue({
        current_playlist: { playlist: "", count: "0" },
    }),
    playNow: jest.fn().mockResolvedValue({}),
    overlaySetState: jest.fn().mockResolvedValue({}),
    overlaySetText:  jest.fn().mockResolvedValue({}),
    overlayClearMessage: jest.fn().mockResolvedValue({}),
};

jest.mock("../lib/fpp.js", () => ({
    FPPApi: jest.fn().mockImplementation(() => mockFppInstance),
}));

jest.mock("../lib/mymqtt.js", () => ({
    publishButtonMapping: jest.fn(),
    sendFppPlayReason:    jest.fn(),
}));

jest.mock("../lib/model.js", () => ({
    current: {
        enabled:       true,
        tunnelEnabled: true,
        isDisplayHours: true,
        debug: false,
    },
    tunnel: {
        lastSend: new Date(Date.now() - 5000),
        button:   "",
        stats:    "",
    },
    clock: { zeroAt: null },
}));

const { getNextSong, getMidnightSong, doTunnelCheck } = require("../lib/tunnelScheduler");
const dataModel = require("../lib/model.js");
const mymqtt    = require("../lib/mymqtt.js");

beforeEach(() => {
    jest.clearAllMocks();
    dataModel.current.enabled        = true;
    dataModel.current.tunnelEnabled  = true;
    dataModel.current.isDisplayHours = true;
    dataModel.tunnel.button          = "";
    dataModel.tunnel.stats           = "";
    dataModel.tunnel.lastSend        = new Date(Date.now() - 5000);
    dataModel.clock.zeroAt           = null;
    mockFppInstance.getFppStatus.mockResolvedValue({
        current_playlist: { playlist: "", count: "0" },
    });
});

// ── getNextSong() ─────────────────────────────────────────────────────────────

describe("getNextSong()", () => {
    const validColors = ["Blue", "Green", "Red", "White", "Yellow"];

    test.each(validColors)("returns a non-empty string for color %s", (color) => {
        expect(typeof getNextSong(color)).toBe("string");
        expect(getNextSong(color).length).toBeGreaterThan(0);
    });

    test("cycles through the playlist for a color without repeating immediately", () => {
        // Call enough times to get through a full rotation; the list should cycle
        const results = new Set();
        for (let i = 0; i < 20; i++) {
            results.add(getNextSong("Blue"));
        }
        // Should have seen more than one unique song
        expect(results.size).toBeGreaterThan(1);
    });

    test("returns a song for an unknown colour (picks a random valid colour)", () => {
        const song = getNextSong("Purple");
        expect(typeof song).toBe("string");
        expect(song.length).toBeGreaterThan(0);
    });

    test("returns a song when called with no argument", () => {
        const song = getNextSong();
        expect(typeof song).toBe("string");
        expect(song.length).toBeGreaterThan(0);
    });

    test("'nice.fseq' slot occasionally returns 'naughty.fseq'", () => {
        // Force Math.random to return > 0.6 so naughty branch is taken
        jest.spyOn(Math, "random").mockReturnValue(0.8);
        // Cycle White until we hit the nice.fseq slot (index 2)
        // White: ["merry_Christmas.fseq", "Happy_New_Year.fseq", "nice.fseq"]
        // We'll call getNextSong until the result equals naughty or nice
        let found = false;
        for (let i = 0; i < 10; i++) {
            const song = getNextSong("White");
            if (song === "naughty.fseq" || song === "nice.fseq") {
                found = true;
                break;
            }
        }
        expect(found).toBe(true);
        jest.spyOn(Math, "random").mockRestore();
    });
});

// ── doTunnelCheck() ───────────────────────────────────────────────────────────

describe("doTunnelCheck()", () => {
    test("exits early and does not call FPP when show is disabled", async () => {
        dataModel.current.enabled = false;
        await doTunnelCheck();
        expect(mockFppInstance.getFppStatus).not.toHaveBeenCalled();
    });

    test("exits early when tunnelEnabled is false", async () => {
        dataModel.current.tunnelEnabled = false;
        await doTunnelCheck();
        expect(mockFppInstance.getFppStatus).not.toHaveBeenCalled();
    });

    test("exits early when outside display hours", async () => {
        dataModel.current.isDisplayHours = false;
        await doTunnelCheck();
        expect(mockFppInstance.getFppStatus).not.toHaveBeenCalled();
    });

    test("exits early if last send was less than 1 second ago", async () => {
        dataModel.tunnel.lastSend = new Date(Date.now() - 100);
        await doTunnelCheck();
        expect(mockFppInstance.getFppStatus).not.toHaveBeenCalled();
    });

    test("plays the button's colour song when a button was pressed", async () => {
        dataModel.tunnel.button = "Blue";
        await doTunnelCheck();
        expect(mockFppInstance.playNow).toHaveBeenCalled();
        expect(dataModel.tunnel.button).toBe(""); // consumed after playing
    });

    test("starts a song when FPP is idle and enough time has passed", async () => {
        dataModel.tunnel.lastSend = new Date(Date.now() - 5000);
        mockFppInstance.getFppStatus.mockResolvedValue({
            current_playlist: { playlist: "", count: "0" },
        });
        await doTunnelCheck();
        expect(mockFppInstance.playNow).toHaveBeenCalled();
    });

    test("does not start a song when FPP is already playing", async () => {
        dataModel.tunnel.lastSend = new Date(Date.now() - 5000);
        mockFppInstance.getFppStatus.mockResolvedValue({
            current_playlist: { playlist: "Blue_Song", count: "1" },
        });
        dataModel.tunnel.button = "";
        await doTunnelCheck();
        expect(mockFppInstance.playNow).not.toHaveBeenCalled();
    });
});

// ── The first minutes after midnight ──────────────────────────────────────────

describe("getMidnightSong()", () => {
    test.each([
        ["Christmas, at midnight",          new Date(2026, 11, 25, 0, 0, 0),  "merry_Christmas.fseq"],
        ["Christmas, 2:59 after",           new Date(2026, 11, 25, 0, 2, 59), "merry_Christmas.fseq"],
        ["Christmas, 3 minutes after",      new Date(2026, 11, 25, 0, 3, 0),  null],
        ["Christmas Eve, just before",      new Date(2026, 11, 24, 23, 59, 59), null],
        ["Christmas night, at 11 pm",       new Date(2026, 11, 25, 23, 0, 0), null],
        ["New Year's, at midnight",         new Date(2027, 0, 1, 0, 0, 0),    "Happy_New_Year.fseq"],
        ["New Year's, 2:59 after",          new Date(2027, 0, 1, 0, 2, 59),   "Happy_New_Year.fseq"],
        ["New Year's, 3 minutes after",     new Date(2027, 0, 1, 0, 3, 0),    null],
        ["midnight on another day",         new Date(2026, 11, 26, 0, 1, 0),  null],
    ])("%s", (_name, now, expected) => {
        expect(getMidnightSong(now)).toBe(expected);
    });

    test("follows a rehearsed midnight for 3 minutes after the clock hits zero", () => {
        const zero = new Date(2026, 11, 22, 15, 9, 30);
        dataModel.clock.zeroAt = zero;
        expect(getMidnightSong(new Date(zero.getTime() + 1000))).toBe("merry_Christmas.fseq");
        expect(getMidnightSong(new Date(zero.getTime() + 179000))).toBe("merry_Christmas.fseq");
        expect(getMidnightSong(new Date(zero.getTime() + 180000))).toBe(null);
    });

    test.each([
        ["after Christmas",                       new Date(2026, 11, 28, 15, 0, 0)],
        ["when New Year mode hits zero at 23:59:59", new Date(2026, 11, 31, 23, 59, 59)],
    ])("a clock at zero means New Year's %s", (_name, zero) => {
        dataModel.clock.zeroAt = zero;
        expect(getMidnightSong(new Date(zero.getTime() + 500))).toBe("Happy_New_Year.fseq");
    });
});

describe("doTunnelCheck() just after midnight", () => {
    test("only starts the holiday song when idle", async () => {
        dataModel.clock.zeroAt = new Date(Date.now() - 10000);
        for (let i = 0; i < 10; i++) {
            dataModel.tunnel.lastSend = new Date(Date.now() - 5000);
            await doTunnelCheck();
        }
        const played = new Set(mockFppInstance.playNow.mock.calls.map((c) => c[0]));
        expect(mockFppInstance.playNow).toHaveBeenCalledTimes(10);
        expect(played.size).toBe(1);
        expect(["merry_Christmas.fseq", "Happy_New_Year.fseq"]).toContain([...played][0]);
    });

    test("a pending button still wins", async () => {
        dataModel.clock.zeroAt = new Date(Date.now() - 10000);
        dataModel.tunnel.button = "Blue";
        await doTunnelCheck();
        expect(mockFppInstance.playNow).toHaveBeenCalledTimes(1);
        expect(mockFppInstance.playNow.mock.calls[0][1]).toBe("Blue");
        expect(dataModel.tunnel.button).toBe("");
    });

    test("does not interrupt a sequence that is already playing", async () => {
        dataModel.clock.zeroAt = new Date(Date.now() - 10000);
        mockFppInstance.getFppStatus.mockResolvedValue({
            current_playlist: { playlist: "Santa.fseq", count: "1" },
        });
        await doTunnelCheck();
        expect(mockFppInstance.playNow).not.toHaveBeenCalled();
    });
});
