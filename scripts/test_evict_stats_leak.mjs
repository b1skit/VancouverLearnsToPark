// Regression test for the LRU-evict / _statsCache retention leak (follow-up to PR #19).
//
// StreamEvictIfNeeded (custom/stream.js) drops off-screen streets from
// assembledResults.streetResults. Each _statsCache tally stores `owner` = the street
// OBJECT it tallied (added in #19 for invalidation correctness). If the evictor does
// not also delete the street's _statsCache entry, that owner reference pins the whole
// evicted street - every ticket array included - forever. totalAppended is decremented
// so the evictor keeps firing: every cycle strands another ~200k tickets. Ceiling = floor.
//
// The test extracts the REAL StreamEvictIfNeeded + NewStreetTally source from the app
// files (no hand-copied logic that could drift from what ships) and asserts, with a
// WeakRef + forced GC, that an evicted street becomes unreachable.
//
// Run:  node --expose-gc scripts/test_evict_stats_leak.mjs
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

if (typeof globalThis.gc !== "function") {
  console.error("FAIL: run with  node --expose-gc  (GC-based assertion)");
  process.exit(1);
}

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// Slice a top-level (column-0 closing brace) function out of a source file.
function sliceFn(file, name) {
  const src = readFileSync(path.join(root, file), "utf8");
  const start = src.indexOf("function " + name + "(");
  if (start < 0) { throw new Error(`${name} not found in ${file}`); }
  const end = src.indexOf("\n}\n", start);
  if (end < 0) { throw new Error(`${name} closing brace not found in ${file}`); }
  return src.slice(start, end + 3);
}

const streamSrc =
  sliceFn("custom/stream.js", "StreamEvictIfNeeded") + "\n" +
  sliceFn("custom/stream.js", "StreamStreetTicketCount");
const visSrc = sliceFn("custom/visualization.js", "NewStreetTally");

// Shared sandbox state the sliced functions close over.
const ctx = {
  assembledResults: { streetResults: {} },
  _statsCache: {},
  _stream: { totalAppended: 0, visibleStreets: {}, streetLastSeen: {}, doneStreetYears: {} },
  STREAM_MAX_TICKETS: 100,
  STREAM_EVICT_TO: 50,
  StreamScheduleRedraw: () => { ctx.redraws++; },
  redrads: 0,
};
const factory = new Function(
  "env",
  `with (env) { ${visSrc}\n${streamSrc}
     return { StreamEvictIfNeeded, NewStreetTally }; }`
);
const { StreamEvictIfNeeded, NewStreetTally } = factory(ctx);

function buildStreet(nTickets) {
  const obj = { fullName: "ROBSON ST", block: {} };
  obj.block["b1"] = {
    infractions: new Array(nTickets).fill(0).map((_, i) =>
      ({ id: i, weekday: i % 7, bylaw: "31", status: "I", year: 2024, section: "16(1)", infractiontext: "x" })),
    latLngs: [[]],
  };
  return obj;
}

async function collect() { for (let i = 0; i < 5; i++) { globalThis.gc(); await new Promise(r => setTimeout(r, 10)); } }

let failures = 0;
function check(name, ok) { console.log((ok ? "PASS" : "FAIL") + "  " + name); if (!ok) { failures++; } }

// --- Scenario: one off-screen street, over the ceiling, gets evicted ---------------
const street = "ROBSON ST";
let streetObj = buildStreet(120);
ctx.assembledResults.streetResults[street] = streetObj;
ctx._statsCache[street] = NewStreetTally(streetObj);          // exactly what ComputeAssembledResultsStats does
ctx._stream.totalAppended = 120;
ctx._stream.streetLastSeen[street] = 1;                        // not visible, oldest seen
const ref = new WeakRef(streetObj);
streetObj = null;   // drop every strong handle the test itself holds - only pins under test may remain

StreamEvictIfNeeded();

check("eviction fired (street removed from streetResults)", !ctx.assembledResults.streetResults[street]);
check("_statsCache entry deleted on evict", !ctx._statsCache[street]);
check("totalAppended decremented", ctx._stream.totalAppended === 0);

await collect();
check("evicted street object is COLLECTABLE (no owner pin)", ref.deref() === undefined);

// --- Behavioral: revisit with a fresh street object recounts cleanly ---------------
const fresh = buildStreet(30);
ctx.assembledResults.streetResults[street] = fresh;
ctx._statsCache[street] = NewStreetTally(fresh);               // StreetTallyFresh path rebuilds it
check("revisit tally counts fresh tickets", ctx._statsCache[street].owner === fresh);

process.exit(failures ? 1 : 0);
