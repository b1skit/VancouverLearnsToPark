// stream.js — Live, progressive viewport streaming for Vancouver Learns to Park.
// Replaces the manual "pick one database + date range + Visualize button" flow with:
//   * A dual-thumb year-range slider (snaps to years; handles may not overlap: minimum 1 year apart)
//   * Automatic data streaming on pan/zoom (debounced moveend), chunked per (dataset, street, year)
//     so no single portal query can exceed the OpenData 10,000 row hard cap (queries that hit the
//     cap are recursively subdivided by street, then by month, so nothing is silently dropped)
//   * A persistent IndexedDB cache (historic tickets are immutable, so cache entries never expire)
//   * Automatic discovery of the City's parking-ticket datasets via the portal catalog API, so
//     newly published years are picked up with no code changes

const MIN_LOAD_ZOOM 				= 14;	// Below this zoom the viewport contains too many streets to stream usefully
const STREAM_BATCH_STREETS 			= 8;		// Streets per portal request (results are split back into per-street cache entries)
const STREAM_MAX_CONCURRENT 			= 4;		// Parallel portal requests (adaptive: drops under failure, recovers on success)
const STREAM_CHUNK_TIMEOUT_MS 			= 45000;	// Hard per-request timeout (portal measured ~19s worst under 12-way load; phones stall sooner)
const STREAM_MONTH_CONCURRENCY 			= 2;		// Month-subdivision requests in flight at once
const STREAM_LAUNCH_STAGGER_MS 		= 250;		// Minimum spacing between request launches
const STREAM_RETRY_DELAY_MS 			= 3000;
const STREAM_REDRAW_DEBOUNCE_MS 		= 350;
const STREAM_SLIDER_DEBOUNCE_MS 		= 400;
const STREAM_MOVEEND_DEBOUNCE_MS 		= 350;
const MAX_STREETS_PER_VIEW 			= 120;	// Missing streets queued per view (nearest-to-center first); guards mobile data volume
const STREAM_MAX_TICKETS 			= 600000;	// Soft memory ceiling: evict least-recently-seen off-screen streets above this
const STREAM_EVICT_TO 				= 400000;
const STREAM_FAIL_RETRY_MS 			= 15000;	// Global cooldown before failed chunks are retried

var _stream = 
{
	viewGen 				: 0,				// Incremented on year-range change; stale work aborts itself
	chunkGenKeys 				: {},			// (legacy) kept for compatibility
	pendingAppends 				: [],
	inFlight 				: {},			// "ds|street|year" -> true (dedupe within a generation)
	pendingJobs 				: [],
	runningCount 				: 0,
	totalJobsThisView 				: 0,
	doneJobsThisView 				: 0,
	redrawScheduled 				: false,
	moveendTimer 				: null,
	sliderTimer 				: null,
	streetsCacheByKey 				: {},		// quantized bounds key -> streetNames[] (session; IDB-backed)
	datasetForYear 				: null,		// { year -> datasetId } for the current catalog
	datasetURLForId 				: {},		// datasetId -> v1 search URL
	catchAllDatasetId 				: null,	// "parking-tickets" (current/future-year dataset)
	idb 						: null,
	hintControl 					: null,
	firstStreamDone 					: false,

	// Additive streaming state:
	doneStreetYears 				: {},		// "STREET|year" -> true once tickets are in dict/cache (persists across pans)
	visibleStreets 				: null,	// { street: true } for the current viewport (scopes the header chart)
	streetLastSeen 				: {},		// street -> timestamp in view (LRU eviction)
	streetCenter 				: {},		// street -> [lat,lng] centroid (center-first ordering)
	totalAppended 				: 0,		// rough live ticket count (memory ceiling)
	lastRange 					: null,	// [lo,hi] of the last applied year range
	retryDelay 					: 3000,	// exponential backoff for portal-unreachable retries
	retryTimer 					: null,
	failedJobs 					: [],		// jobs that failed twice; retried on global cooldown
	failRetryTimer 					: null,
	runningMonthFetches 				: 0,		// month-subdivision concurrency (max 4)
};

// Fallback dataset map if the catalog API is unreachable (kept in sync with the portal as of Dec 2026)
const _STREAM_FALLBACK_DATASETS = 
[
	{ id: "parking-tickets-2010-2013", min: 2010, max: 2013 },
	{ id: "parking-tickets-2014-2016", min: 2014, max: 2016 },
	{ id: "parking-tickets-2017-2019", min: 2017, max: 2019 },
	{ id: "parking-tickets-2020-2025", min: 2020, max: 2025 },
];
const _STREAM_FALLBACK_CATCHALL = "parking-tickets";


// ---------- Dataset discovery ----------

async function DiscoverParkingTicketDatasets()
{
	var catalogURL = "https://opendata.vancouver.ca/api/explore/v2.1/catalog/datasets?where=" + encodeURIComponent('search(dataset_id,"parking-tickets")') + "&select=dataset_id&limit=50";

	var datasets = [];
	var catchAll = _STREAM_FALLBACK_CATCHALL;

	try
	{
		var response = await fetch(catalogURL);
		var catalog = await response.json();

		for (var i = 0; i < (catalog.results || []).length; i++)
		{
			var dsID = catalog.results[i].dataset_id;
			var yearMatch = dsID.match(/parking-tickets-(\d{4})-(\d{4})$/);
			if (yearMatch)
			{
				datasets.push({ id: dsID, min: Number(yearMatch[1]), max: Number(yearMatch[2]) });
			}
			else if (dsID == _STREAM_FALLBACK_CATCHALL)
			{
				catchAll = dsID;
			}
		}
	}
	catch (err)
	{
		console.warn("stream.js: catalog discovery failed, using fallback dataset map:", err);
	}

	if (datasets.length == 0)
	{
		datasets = _STREAM_FALLBACK_DATASETS;
	}

	datasets.sort(function(a, b) { return a.min - b.min; });

	_stream.datasetURLForId = {};
	_stream.datasetForYear = {};

	for (var d = 0; d < datasets.length; d++)
	{
		_stream.datasetURLForId[datasets[d].id] = "https://opendata.vancouver.ca/api/records/1.0/search/?dataset=" + datasets[d].id;
		for (var y = datasets[d].min; y <= datasets[d].max; y++)
		{
			_stream.datasetForYear[y] = datasets[d].id;
		}
	}

	_stream.catchAllDatasetId = catchAll;
	_stream.datasetURLForId[catchAll] = "https://opendata.vancouver.ca/api/records/1.0/search/?dataset=" + catchAll;
}


function DatasetIDForYear(year)
{
	if (_stream.datasetForYear && _stream.datasetForYear[year])
	{
		return _stream.datasetForYear[year];
	}

	// Years at/after the newest dated dataset live in the catch-all current-year dataset
	return _stream.catchAllDatasetId || _STREAM_FALLBACK_CATCHALL;
}


// ---------- IndexedDB cache (immutable historic data: entries never expire) ----------

function OpenStreamCache()
{
	return new Promise(function(resolve) 
	{
		try
		{
			var request = indexedDB.open("vltp-stream-cache", 1);
			request.onupgradeneeded = function(e) 
			{
				var db = e.target.result;
				if (!db.objectStoreNames.contains("chunks")) { db.createObjectStore("chunks"); }
				if (!db.objectStoreNames.contains("streets")) { db.createObjectStore("streets"); }
			};
			request.onsuccess = function(e) { _stream.idb = e.target.result; resolve(true); };
			request.onerror = function() { _stream.idb = null; resolve(false); };
			request.onblocked = function() { _stream.idb = null; resolve(false); };
		}
		catch (err)
		{
			_stream.idb = null;
			resolve(false);
		}
	});
}

function IDBGet(store, key)
{
	return new Promise(function(resolve) 
	{
		if (!_stream.idb) { resolve(undefined); return; }
		try
		{
			var tx = _stream.idb.transaction(store, "readonly");
			var req = tx.objectStore(store).get(key);
			req.onsuccess = function() { resolve(req.result); };
			req.onerror = function() { resolve(undefined); };
		}
		catch (err) { resolve(undefined); }
	});
}

function IDBPut(store, key, value)
{
	if (!_stream.idb) { return; }
	try
	{
		var tx = _stream.idb.transaction(store, "readwrite");
		tx.objectStore(store).put(value, key);
	}
	catch (err) { /* Cache is best-effort */ }
}


// ---------- Portal chunk fetch ----------

// One portal query: up to STREAM_BATCH_STREETS streets, one calendar year (or one month, when month != null)
async function StreamFetchChunk(dsID, streetNames, year, month, signal)
{
	var searchQuery = "&q=";
	for (var i = 0; i < streetNames.length; i++)
	{
		searchQuery += "\"" + streetNames[i] + " \"";	// Exact-match form used by the original app (note trailing space)
		if (i != streetNames.length - 1) { searchQuery += " OR "; }
	}

	var slash = "%2F";
	var refineString;
	if (month != null)
	{
		refineString = "&refine.entrydate=" + year + slash + month;		// Facet form: YYYY%2FM (proven format, no zero-padding)
	}
	else
	{
		refineString = "&refine.entrydate=" + year;						// Whole-year facet
	}

	// The drinking-water bylaw (12086) is noise in every dataset that contains it (2017+):
	var bylawString = (year >= 2017) ? "&exclude.bylaw=12086" : "";

	var url = _stream.datasetURLForId[dsID] + searchQuery + "&rows=" + MAX_SEARCH_ROWS + refineString + bylawString;

	// Hard timeout: without one, a stalled connection (cellular handoff, portal gateway hang) parks a queue
	// slot for minutes with no message. Timeout is window-overridable for testing.
	// IMPORTANT: the timer stays armed through response.json() too — a stalled BODY download is the
	// common mobile failure, and clearing on headers would leave it unguarded.
	var timeoutMs = (typeof window.STREAM_CHUNK_TIMEOUT_MS === "number") ? window.STREAM_CHUNK_TIMEOUT_MS : STREAM_CHUNK_TIMEOUT_MS;
	var timeoutController = new AbortController();
	var timer = setTimeout(function() { timeoutController.__timedOut = true; timeoutController.abort(); }, timeoutMs);
	var outerAbort = function() { timeoutController.abort(); };
	if (signal) { signal.addEventListener("abort", outerAbort, { once: true }); }

	var jsonResult;
	try
	{
		var response = await fetch(url, { signal: timeoutController.signal });
		if (!response.ok)
		{
			var he = new Error("portal HTTP " + response.status + " for " + dsID);
			he.__status = response.status;
			var ra = response.headers ? response.headers.get("Retry-After") : null;
			if (ra && /^\d+$/.test(ra)) { he.__retryAfter = parseInt(ra, 10) * 1000; }
			throw he;
		}
		jsonResult = await response.json();
	}
	catch (fetchErr)
	{
		if (timeoutController.__timedOut && !fetchErr.__status)
		{
			var te = new Error("portal timeout after " + Math.round(timeoutMs / 1000) + "s");
			te.__timeout = true;
			throw te;
		}
		throw fetchErr;
	}
	finally
	{
		clearTimeout(timer);
		if (signal) { signal.removeEventListener("abort", outerAbort); }
	}

	if (typeof jsonResult.nhits !== "number" || !Array.isArray(jsonResult.records))
	{
		throw new Error("portal returned an unexpected response shape for " + dsID + " " + refineString);
	}

	return jsonResult;
}

// Splits portal records into per-street arrays (same name-cleansing the app uses for joins)
function SplitRecordsByStreet(records)
{
	var perStreet = {};
	for (var i = 0; i < records.length; i++)
	{
		var simpleName = GetSimpleStreetName(CleanseStreetNameString(records[i].fields.street));
		if (!perStreet[simpleName]) { perStreet[simpleName] = []; }
		perStreet[simpleName].push(records[i]);
	}
	return perStreet;
}

// Ensures the cache holds complete ticket data for every street in `streets` for `year`.
// Subdivides on cap hit: streets halve first, then months. Returns nothing; cache is the output.
async function StreamEnsureYear(streets, year, gen, signal)
{
	var dsID = DatasetIDForYear(year);

	async function fetchComplete(batchStreets, month, depth)
	{
		if (signal.aborted || gen != _stream.viewGen) { return null; }

		var result = await StreamFetchChunk(dsID, batchStreets, year, month, signal);

		if (result.nhits < MAX_SEARCH_ROWS)
		{
			return result;	// Complete: below the cap
		}

		// Hit the cap: subdivide. Months FIRST (12 requests keep all 8 streets batched, vs street-halving
		// exploding to 8x12 = 96 requests per busy batch — the old order was the request-storm the portal throttles).
		// Street-halving only inside a month that STILL caps (rare); then accept partial (practically impossible).
		if (month == null && depth < 8)
		{
			// Month subdivisions run 4-at-a-time: a sequential 12-month loop cost ~15 s for one busy street-year
			// Promise-based semaphore (NOT setTimeout polling: backgrounded tabs throttle timers to
			// ~1/min, which froze month dispatch entirely — verified in testing).
			var semWaiting = [];
			var semActive = 0;
			function semAcquire()
			{
				if (semActive < STREAM_MONTH_CONCURRENCY) { semActive++; return Promise.resolve(); }
				return new Promise(function(res) { semWaiting.push(res); });
			}
			function semRelease()
			{
				var next = semWaiting.shift();
				if (next) { next(); } else { semActive--; }
			}
			var monthPromises = [];
			for (var m = 1; m <= 12; m++)
			{
				(function(mo) 
				{
					var p = (async function() 
					{
						await semAcquire();
						try 
						{
							var mr = await fetchComplete(batchStreets, mo, depth + 1);
							// Render each month as it lands (dedup makes the final full append idempotent):
							if (mr && mr.records.length > 0 && gen == _stream.viewGen)
							{
								_stream.pendingAppends.push({ records: mr.records });
								StreamFlushPendingAppends(gen);
							}
							return mr;
						}
						finally { semRelease(); }
					})();
					monthPromises.push(p);
				})(m);
			}
			var monthResults = await Promise.all(monthPromises);
			var allRecords = [];
			for (var mi = 0; mi < monthResults.length; mi++)
			{
				if (!monthResults[mi]) { return null; }
				allRecords = allRecords.concat(monthResults[mi].records);
			}
			return { records: allRecords, nhits: allRecords.length, _complete: true };
		}
		else if (batchStreets.length > 1 && depth < 8)
		{
			var half = Math.ceil(batchStreets.length / 2);
			var leftResult = await fetchComplete(batchStreets.slice(0, half), month, depth + 1);
			var rightResult = await fetchComplete(batchStreets.slice(half), month, depth + 1);
			if (!leftResult || !rightResult) { return null; }
			return { records: leftResult.records.concat(rightResult.records), nhits: leftResult.nhits + rightResult.nhits, _complete: true };
		}

		console.warn("stream.js: single street-month still exceeds the row cap; partial data accepted", batchStreets, year, month);
		return result;
	}

	var complete = await fetchComplete(streets, null, 0);
	if (!complete) { return; }

	var perStreet = SplitRecordsByStreet(complete.records);

	for (var s = 0; s < streets.length; s++)
	{
		var cacheKey = dsID + "|" + streets[s] + "|" + year;
		var streetRecords = perStreet[streets[s]] || [];	// Absent streets genuinely have no tickets in the (complete) result
		IDBPut("chunks", cacheKey, streetRecords);
		_stream.pendingAppends.push({ records: streetRecords });
		_stream.totalAppended += streetRecords.length;
		if (gen == _stream.viewGen) { _stream.doneStreetYears[streets[s] + "|" + year] = true; }
	}
}


// ---------- Rendering orchestration ----------

function StreamScheduleRedraw()
{
	if (_stream.redrawScheduled) { return; }
	_stream.redrawScheduled = true;

	setTimeout(function() 
	{
		// Never rebuild mid-drag/mid-zoom; retry shortly after the gesture settles
		if (_stream.interacting)
		{
			_stream.redrawScheduled = false;
			setTimeout(function() { StreamScheduleRedraw(); }, 200);
			return;
		}
		// Never rebuild layers while a popup is open (the rebuild would yank it shut); retry until it closes
		if (document.querySelector('.leaflet-popup-content'))
		{
			_stream.redrawScheduled = false;
			setTimeout(function() { StreamScheduleRedraw(); }, 500);
			return;
		}
		_stream.redrawScheduled = false;
		ComputeAssembledResultsStats();
		DrawAllLayers();
	}, STREAM_REDRAW_DEBOUNCE_MS);
}

function StreamUpdateStatus(text)
{
	var el = document.getElementById("streamStatus");
	if (el) { el.textContent = text; }
}

function StreamShowHint(text)
{
	if (!_stream.hintControl)
	{
		_stream.hintControl = L.control({ position: "topright" });
		_stream.hintControl.onAdd = function() 
		{
			var div = L.DomUtil.create("div", "stream-hint");
			div.id = "streamHint";
			return div;
		};
		_stream.hintControl.addTo(theMap);
	}
	var el = document.getElementById("streamHint");
	if (el) { el.innerHTML = text; }
}


async function StreamRefreshView(rangeChanged)
{
	var gen = _stream.viewGen;

	if (_stream.retryTimer) { clearTimeout(_stream.retryTimer); _stream.retryTimer = null; }

	if (theMap.getZoom() < MIN_LOAD_ZOOM)
	{
		StreamShowHint("<b>Zoom in to stream parking-ticket data</b><br>Every year, every street &mdash; loads live as you pan");
		StreamUpdateStatus("");
		return;
	}
	StreamShowHint("");

	// Never rebuild while a popup is open (it would yank the popup shut mid-read; popup autoPan moves the map,
	// which can itself trip this refresh). Queue the refresh for when the popup closes instead.
	if (!rangeChanged && document.querySelector('.leaflet-popup-content'))
	{
		_stream.pendingRefreshWhilePopup = true;
		return;
	}

	// Nothing new can possibly load: viewport sits inside the footprint we already processed.
	if (!rangeChanged && _stream.lastProcessedBounds && _stream.lastProcessedZoom == theMap.getZoom() &&
		_stream.lastProcessedBounds.contains(theMap.getBounds()))
	{
		return;
	}

	// Additive: data for streets already loaded stays on the map; this refresh only computes what's MISSING for the view.
	// (A year-range change is the only event that removes tickets, by pruning the out-of-range years.)

	if (!assembledResults || !assembledResults.streetResults)
	{
		_dateHasChanged = true;
		InitializeResultsDict();
	}


	try
	{
		// 1) Streets in view (session + IDB cached geometry, merged into the results dict additively):
		var bounds = theMap.getBounds();
		var boundsKey = theMap.getZoom() + "|" +
			bounds.getSouth().toFixed(4) + "|" + bounds.getWest().toFixed(4) + "|" +
			bounds.getNorth().toFixed(4) + "|" + bounds.getEast().toFixed(4);

		var streetNames;
		if (_stream.streetsCacheByKey[boundsKey])
		{
			streetNames = _stream.streetsCacheByKey[boundsKey];
			var cachedGeometry = await IDBGet("streets", boundsKey);
			if (cachedGeometry) { AssembleStreetGeometry(cachedGeometry); }
		}
		else
		{
			var streetCenters = await GetStreetLatLngs("", GetBoundsAsSearchString());
			AssembleStreetGeometry(streetCenters);
			streetNames = _stream.lastStreetNames || [];
			_stream.streetsCacheByKey[boundsKey] = streetNames;
			IDBPut("streets", boundsKey, streetCenters);
		}

		// Visibility bookkeeping for the header chart scope + LRU eviction:
		var now = Date.now();
		_stream.visibleStreets = {};
		for (var v = 0; v < streetNames.length; v++)
		{
			_stream.visibleStreets[streetNames[v]] = true;
			_stream.streetLastSeen[streetNames[v]] = now;
		}

		// 2) Year range change: prune tickets outside the range (in-range pins persist), invalidate stale work:
		var yearLow = StreamSliderLow(), yearHigh = StreamSliderHigh();
		if (!_stream.lastRange || _stream.lastRange[0] != yearLow || _stream.lastRange[1] != yearHigh)
		{
			gen = ++_stream.viewGen;
			_stream.pendingJobs = [];
			_stream.failedJobs = [];
			StreamPruneYears(yearLow, yearHigh);
			_stream.lastRange = [yearLow, yearHigh];
		}

		// 3) One batched IndexedDB probe for every (street, year) missing from the dict:
		var missingProbes = [];
		for (var year = yearLow; year <= yearHigh; year++)
		{
			var dsID = DatasetIDForYear(year);
			for (var s = 0; s < streetNames.length; s++)
			{
				var streetYearKey = streetNames[s] + "|" + year;
				if (_stream.doneStreetYears[streetYearKey]) { continue; }
				missingProbes.push({ idbKey: dsID + "|" + streetYearKey, streetYearKey: streetYearKey, street: streetNames[s], year: year });
			}
		}

		var found = missingProbes.length > 0 ? await IDBGetMany("chunks", missingProbes.map(function(m) { return m.idbKey; })) : {};

		var missingYearsByStreet = {};
		var warmFromCache = 0;
		for (var p = 0; p < missingProbes.length; p++)
		{
			var probe = missingProbes[p];
			var cached = found[probe.idbKey];
			if (cached !== undefined)
			{
				_stream.doneStreetYears[probe.streetYearKey] = true;
				_stream.pendingAppends.push({ records: cached });
				_stream.totalAppended += cached.length;
				warmFromCache++;
			}
			else
			{
				if (!missingYearsByStreet[probe.street]) { missingYearsByStreet[probe.street] = []; }
				missingYearsByStreet[probe.street].push(probe.year);
			}
		}

		// 4) Queue nearest-to-center streets first; cap per view (tall phone viewports otherwise pull ~100 MB):
		var missingNames = Object.keys(missingYearsByStreet);
		missingNames.sort(function(a, b) { return StreamCenterDist(a) - StreamCenterDist(b); });
		var omittedStreets = 0;
		if (missingNames.length > MAX_STREETS_PER_VIEW)
		{
			omittedStreets = missingNames.length - MAX_STREETS_PER_VIEW;
			missingNames = missingNames.slice(0, MAX_STREETS_PER_VIEW);
		}
		_stream.omittedNote = omittedStreets > 0 ? (omittedStreets + " farther streets not loaded \u2014 zoom in for detail") : "";

		var allJobs = [];
		for (var year2 = yearLow; year2 <= yearHigh; year2++)
		{
			var yearStreets = [];
			for (var n = 0; n < missingNames.length; n++)
			{
				if (missingYearsByStreet[missingNames[n]].indexOf(year2) != -1) { yearStreets.push(missingNames[n]); }
			}
			for (var b = 0; b < yearStreets.length; b += STREAM_BATCH_STREETS)
			{
				allJobs.push({ streets: yearStreets.slice(b, b + STREAM_BATCH_STREETS), year: year2 });
			}
		}

		// Drop queued work for streets that panned far away since it was queued (completed work in flight still counts):
		var keepBounds = bounds.pad(1.0);
		_stream.pendingJobs = _stream.pendingJobs.filter(function(entry)
		{
			for (var q = 0; q < entry.job.streets.length; q++)
			{
				var c = StreamStreetCenter(entry.job.streets[q]);
				if (c && keepBounds.contains(L.latLng(c[0], c[1]))) { return true; }
			}
			return false;
		});

		_stream.totalJobsThisView = allJobs.length;
		_stream.doneJobsThisView = 0;

		// Cached streets render before any network work:
		StreamFlushPendingAppends(gen);

		_stream.lastProcessedBounds = bounds.pad(0.2);
		_stream.lastProcessedZoom = theMap.getZoom();
		_stream.retryDelay = 3000;

		if (allJobs.length == 0)
		{
			var idleParts = [];
			if (warmFromCache > 0 || _stream.firstStreamDone) { idleParts.push("All data cached \u2014 instant"); }
			if (omittedStreets > 0) { idleParts.push(omittedStreets + " farther streets not loaded \u2014 zoom in for detail"); }
			StreamUpdateStatus(idleParts.join(" \u00b7 "));
		}
		else
		{
			var parts = ["Loading " + allJobs.length + " data chunks"];
			if (omittedStreets > 0) { parts.push(omittedStreets + " farther streets not loaded \u2014 zoom in for detail"); }
			StreamUpdateStatus(parts.join(" \u00b7 "));

			for (var j = 0; j < allJobs.length; j++)
			{
				_stream.pendingJobs.push({ gen: gen, job: allJobs[j] });
			}
			StreamPumpJobQueue();
		}

		_stream.firstStreamDone = true;
		StreamEvictIfNeeded();
	}
	catch (err)
	{
		// The portal is unreachable (network, WAF, gateway hiccup): honest message + exponential auto-retry.
		// Previously this rejection escaped silently and users saw an endless loading indicator with nothing on the map.
		console.warn("stream.js: view refresh failed", String(err).slice(0, 140));
		_stream.lastChunkError = err;
		if (err && (err.__timeout || err.__status == 429 || err.__status == 503 || err.__status == 403))
		{
			StreamShedConcurrency(err);
		}
		var delay = _stream.retryDelay;
		if (err && err.__retryAfter) { delay = Math.max(delay, err.__retryAfter); }
		StreamUpdateStatus(StreamPortalMessage(err, delay));
		_stream.retryDelay = Math.min(_stream.retryDelay * 2, 60000);
		_stream.retryTimer = setTimeout(function() { _stream.retryTimer = null; StreamRefreshView(false); }, delay);
	}
}


function StreamPortalMessage(err, delayMs)
{
	// Name the actual failure: an unreachable network, a rate limiter and a slow portal need
	// different user expectations. Previously every error claimed "can't reach", which was wrong
	// most of the time (the portal answers; it is just slow under load).
	var secs = Math.max(1, Math.round((delayMs || _stream.retryDelay) / 1000));
	if (err && err.__timeout) { return "\u26A0 City portal is slow (it is busy) \u2014 retrying in " + secs + "s"; }
	if (err && (err.__status == 429 || err.__status == 503)) { return "\u26A0 City portal is rate-limiting us \u2014 pausing " + secs + "s"; }
	if (err && err.__status == 403) { return "\u26A0 City portal temporarily blocked us \u2014 retrying in " + secs + "s"; }
	return "\u26A0 Can\u2019t reach the city portal \u2014 retrying in " + secs + "s";
}


function StreamShedConcurrency(err)
{
	// The portal degrades badly under concurrency (2.5s -> ~19s per request at 12-way load), and phones
	// then time out — the app was causing its own failures. Drop one slot per incident (floor 1),
	// recover one slot per clean 30s window.
	var cur = _stream.maxConcurrent || STREAM_MAX_CONCURRENT;
	_stream.maxConcurrent = Math.max(1, cur - 1);
	if (_stream.concurrencyRecoverTimer) { clearTimeout(_stream.concurrencyRecoverTimer); }
	_stream.concurrencyRecoverTimer = setTimeout(function()
	{
		_stream.concurrencyRecoverTimer = null;
		if (_stream.maxConcurrent && _stream.maxConcurrent < STREAM_MAX_CONCURRENT)
		{
			_stream.maxConcurrent++;
			StreamPumpJobQueue();
		}
	}, 30000);
}


// ---------- Additive-streaming helpers ----------

function StreamHeavyBusy()
{
	// True whenever heavy O(all-tickets) rebuilds (heat layer, header chart) should be skipped:
	// network queue busy, appends waiting, or the user is mid-drag/mid-zoom.
	return StreamQueueBusy() || (_stream.pendingAppends && _stream.pendingAppends.length > 0) || _stream.interacting === true;
}


function StreamQueueBusy()
{
	return _stream.runningCount > 0 || _stream.pendingJobs.length > 0 ||
		_stream.retryTimer != null || _stream.failRetryTimer != null || _stream.failedJobs.length > 0;
}

function IDBGetMany(store, keys)
{
	return new Promise(function(resolve)
	{
		if (!_stream.idb || keys.length == 0) { resolve({}); return; }
		var out = {};
		try
		{
			var tx = _stream.idb.transaction(store, "readonly");
			var pending = keys.length;
			for (var i = 0; i < keys.length; i++)
			{
				(function(key) 
				{
					var req = tx.objectStore(store).get(key);
					req.onsuccess = function() { if (req.result !== undefined) { out[key] = req.result; } if (--pending == 0) { resolve(out); } };
					req.onerror = function() { if (--pending == 0) { resolve(out); } };
				})(keys[i]);
			}
			tx.onabort = function() { resolve(out); };
		}
		catch (err) { resolve({}); }
	});
}

function StreamStreetCenter(street)
{
	if (_stream.streetCenter[street]) { return _stream.streetCenter[street]; }
	var sr = assembledResults.streetResults[street];
	if (!sr) { return null; }
	var latSum = 0, lngSum = 0, n = 0;
	for (var block in sr.block)
	{
		var pts = sr.block[block].latLngs || [];
		for (var p = 0; p < pts.length; p++) { latSum += pts[p][0] || pts[p].lat; lngSum += pts[p][1] || pts[p].lng; n++; }
		if (n > 40) { break; }	// Centroid of the first few blocks is close enough for ordering
	}
	if (n == 0) { return null; }
	_stream.streetCenter[street] = [latSum / n, lngSum / n];
	return _stream.streetCenter[street];
}

function StreamCenterDist(street)
{
	var c = StreamStreetCenter(street);
	if (!c) { return Number.MAX_VALUE; }
	var mid = theMap.getBounds().getCenter();
	var dLat = c[0] - mid.lat, dLng = (c[1] - mid.lng) * Math.cos(mid.lat * Math.PI / 180);
	return dLat * dLat + dLng * dLng;
}

// Remove tickets outside [lo, hi] after a year-range change; in-range tickets and geometry stay put.
function StreamPruneYears(lo, hi)
{
	var removed = 0;
	for (var street in assembledResults.streetResults)
	{
		var blocks = assembledResults.streetResults[street].block;
		for (var block in blocks)
		{
			var inf = blocks[block].infractions;
			if (!inf || inf.length == 0) { continue; }
			var keep = [];
			for (var i = 0; i < inf.length; i++)
			{
				var y = Number(inf[i].year);
				if (y >= lo && y <= hi) { keep.push(inf[i]); }
			}
			if (keep.length != inf.length)
			{
				removed += inf.length - keep.length;
				blocks[block].infractions = keep;
				blocks[block]._idSet = {};
				for (var k = 0; k < keep.length; k++) { blocks[block]._idSet[keep[k].id] = true; }
			}
		}
	}
	for (var key in _stream.doneStreetYears)
	{
		var pipe = key.lastIndexOf("|");
		var year = Number(key.slice(pipe + 1));
		if (year < lo || year > hi) { delete _stream.doneStreetYears[key]; }
	}
	_stream.totalAppended = Math.max(0, _stream.totalAppended - removed);
}

// Soft memory ceiling: off-screen streets whose tickets we haven't looked at longest lose their ticket arrays.
// Geometry stays (white streets), IndexedDB keeps the data, and a revisit reloads it instantly.
function StreamEvictIfNeeded()
{
	if (_stream.totalAppended <= STREAM_MAX_TICKETS) { return; }

	var candidates = [];
	for (var street in assembledResults.streetResults)
	{
		if (_stream.visibleStreets && _stream.visibleStreets[street]) { continue; }
		candidates.push({ street: street, seen: _stream.streetLastSeen[street] || 0, count: StreamStreetTicketCount(street) });
	}
	candidates.sort(function(a, b) { return a.seen - b.seen; });

	var evicted = false;
	for (var c = 0; c < candidates.length && _stream.totalAppended > STREAM_EVICT_TO; c++)
	{
		delete assembledResults.streetResults[candidates[c].street];
		delete _statsCache[candidates[c].street];	// the tally's owner field pins the evicted street object (and through it every ticket array) - without this the LRU ceiling is a floor: each eviction cycle strands ~200k tickets for the whole session
		_stream.totalAppended -= candidates[c].count;
		evicted = true;
	}
	if (evicted)
	{
		for (var key in _stream.doneStreetYears)
		{
			var name = key.slice(0, key.lastIndexOf("|"));
			if (!assembledResults.streetResults[name]) { delete _stream.doneStreetYears[key]; }
		}
		StreamScheduleRedraw();
	}
}

function StreamStreetTicketCount(street)
{
	var total = 0;
	var blocks = assembledResults.streetResults[street] ? assembledResults.streetResults[street].block : null;
	if (!blocks) { return 0; }
	for (var block in blocks) { total += blocks[block].infractions ? blocks[block].infractions.length : 0; }
	return total;
}
function StreamFlushPendingAppends(gen)
{
	// Never touch the results dict / layers mid-drag: frames would fight the rebuild.
	// Records stay in pendingAppends (idempotent) and flush on dragend.
	if (_stream.interacting) { return; }
	if (!_stream.pendingAppends || _stream.pendingAppends.length == 0) { return; }

	var flushList = _stream.pendingAppends;
	_stream.pendingAppends = [];

	var records = [];
	for (var f = 0; f < flushList.length; f++) { records = records.concat(flushList[f].records); }

	if (records.length > 0 && gen == _stream.viewGen)
	{
		AppendTicketsToResults(records);
		StreamScheduleRedraw();
	}
}


function StreamPumpJobQueue()
{
	while (_stream.runningCount < (_stream.maxConcurrent || STREAM_MAX_CONCURRENT) && _stream.pendingJobs.length > 0)
	{
		var entry = _stream.pendingJobs.shift();

		if (entry.gen != _stream.viewGen) { continue; }	// Stale generation: skip entirely

		_stream.runningCount++;
		var launchDelay = (_stream.lastLaunchAt && (Date.now() - _stream.lastLaunchAt < STREAM_LAUNCH_STAGGER_MS)) ? (STREAM_LAUNCH_STAGGER_MS - (Date.now() - _stream.lastLaunchAt)) : 0;
		_stream.lastLaunchAt = Date.now() + launchDelay;

		(function(entry, launchDelay) 
		{
			setTimeout(async function() 
			{
				if (entry.gen != _stream.viewGen) { _stream.runningCount--; StreamPumpJobQueue(); return; }

				var requeued = false;
				var controller = new AbortController();
				try
				{
					await StreamEnsureYear(entry.job.streets, entry.job.year, entry.gen, controller.signal);
				}
				catch (err)
				{
					if (err.name != "AbortError")
					{
						// The portal degrades hard under concurrency (2.5s -> 19s at 12-way). Slow/429/403 responses
						// mean we are the cause: shed concurrency for a cooldown instead of hammering it.
						if (err.__timeout || err.__status == 429 || err.__status == 503 || err.__status == 403)
						{
							StreamShedConcurrency(err);
						}
						_stream.lastChunkError = err;
						if (!entry.retried)
						{
							entry.retried = true;
							requeued = true;
							setTimeout(function() { if (entry.gen == _stream.viewGen) { _stream.pendingJobs.unshift(entry); } StreamPumpJobQueue(); }, STREAM_RETRY_DELAY_MS);
						}
						else
						{
							console.warn("stream.js: chunk permanently failed after retry", entry.job, String(err).slice(0,120));
							_stream.failedJobs.push({ gen: entry.gen, job: entry.job });
						}
					}
				}

				_stream.runningCount--;
				_stream.cleanStreak = (_stream.cleanStreak || 0) + 1;
				if (_stream.cleanStreak >= 8 && _stream.maxConcurrent && _stream.maxConcurrent < STREAM_MAX_CONCURRENT)
				{
					_stream.cleanStreak = 0;
					_stream.maxConcurrent++;
				}
				if (!requeued && entry.gen == _stream.viewGen)
				{
					_stream.doneJobsThisView++;
					StreamFlushPendingAppends(entry.gen);
					if (_stream.doneJobsThisView >= _stream.totalJobsThisView)
					{
						StreamUpdateStatus(_stream.omittedNote || "");
					}
					else
					{
						StreamUpdateStatus("Loading " + Math.min(_stream.doneJobsThisView + 1, _stream.totalJobsThisView) + "/" + _stream.totalJobsThisView + " data chunks..." + (_stream.omittedNote ? " \u00b7 " + _stream.omittedNote : ""));
					}
				}
				StreamPumpJobQueue();
				StreamOnQueueDrained();
			}, launchDelay);
		})(entry, launchDelay);
	}

	StreamOnQueueDrained();
}


// Spinner reflects the queue, not a single view: it goes off only when nothing is in flight, queued, or waiting
// on a backoff retry; failed chunks get one global-cooldown retry pass before it goes off.
function StreamOnQueueDrained()
{
	if (_stream.runningCount > 0 || _stream.pendingJobs.length > 0) { return; }

	if (_stream.failRetryTimer) { return; }

	if (_stream.failedJobs.length > 0)
	{
		var retryList = _stream.failedJobs;
		_stream.failedJobs = [];
		_stream.failAttempt = Math.min((_stream.failAttempt || 0) + 1, 3);
		var failDelay = Math.min(STREAM_FAIL_RETRY_MS * _stream.failAttempt, 90000) + Math.round(Math.random() * 1500);
		if (_stream.lastChunkError && (_stream.lastChunkError.__timeout || _stream.lastChunkError.__status))
		{
			var kind = _stream.lastChunkError.__timeout ? "portal is slow" :
				(_stream.lastChunkError.__status == 429 || _stream.lastChunkError.__status == 503 ? "portal is rate-limiting" :
				(_stream.lastChunkError.__status == 403 ? "portal blocked us" : "portal HTTP " + _stream.lastChunkError.__status));
			StreamUpdateStatus("\u26A0 " + retryList.length + " data chunks failed (" + kind + ") \u2014 retrying in " + Math.round(failDelay / 1000) + "s");
		}
		else
		{
			StreamUpdateStatus("\u26A0 " + retryList.length + " data chunks failed \u2014 retrying in " + Math.round(failDelay / 1000) + "s");
		}
		_stream.failRetryTimer = setTimeout(function()
		{
			_stream.failRetryTimer = null;
			for (var r = 0; r < retryList.length; r++)
			{
				if (retryList[r].gen == _stream.viewGen)
				{
					retryList[r].retried = false;
					_stream.pendingJobs.push(retryList[r]);
					}
				}
			StreamPumpJobQueue();
		}, failDelay);
		return;
	}

	if (_stream.retryTimer) { return; }	// unreachable-portal backoff owns its own countdown message

	// All quiet: a clean drain resets the failure escalation ladder.
	_stream.failAttempt = 0;
	_stream.lastChunkError = null;

	// All quiet: rebuild the heavy layers (heat + header chart) that per-flush redraws skipped while streaming.
	ComputeAssembledResultsStats();
	DrawAllLayers(true);
}


// ---------- Year-range slider UI ----------
// Custom pointer-event slider (div thumbs, not input[type=range]): the usual
// "two overlapped range inputs with pointer-events on the thumb pseudo-element"
// trick is dead on iOS Safari (thumbs render but can't be dragged by touch).
// Pointer Events give identical mouse/touch/pen behaviour on every platform.

var _streamSlider = { lo: 0, hi: 0 };

function StreamSliderLow()  { return _streamSlider.lo; }
function StreamSliderHigh() { return _streamSlider.hi; }

function StreamSetupSlider()
{
	var wrap = document.getElementById("yearRangeSlider");
	var lowThumb = document.getElementById("yearRangeLow");
	var highThumb = document.getElementById("yearRangeHigh");
	var label = document.getElementById("yearRangeLabel");

	var thisYear = moment().year();
	var minYear = 2010;
	if (_stream.datasetForYear)
	{
		var knownYears = Object.keys(_stream.datasetForYear).map(Number);
		minYear = Math.min.apply(null, knownYears);
	}
	var span = thisYear - minYear;

	// Default: the previous year plus the current year so far (keeps first-visit portal load small)
	_streamSlider.lo = thisYear - 1;
	_streamSlider.hi = thisYear;

	lowThumb.setAttribute("aria-valuemin", minYear);
	lowThumb.setAttribute("aria-valuemax", thisYear);
	highThumb.setAttribute("aria-valuemin", minYear);
	highThumb.setAttribute("aria-valuemax", thisYear);

	function yearFromClientX(clientX)
	{
		var r = wrap.getBoundingClientRect();
		var f = (clientX - r.left) / r.width;
		f = Math.max(0, Math.min(1, f));
		return minYear + Math.round(f * span);
	}

	function layout()
	{
		var lo = _streamSlider.lo, hi = _streamSlider.hi;
		var pctLo = (lo - minYear) / span * 100;
		var pctHi = (hi - minYear) / span * 100;

		lowThumb.style.left = pctLo + "%";
		highThumb.style.left = pctHi + "%";
		lowThumb.firstElementChild.textContent = lo;
		highThumb.firstElementChild.textContent = hi;
		lowThumb.setAttribute("aria-valuenow", lo);
		highThumb.setAttribute("aria-valuenow", hi);

		// When handles are 1 year apart their year bubbles anchor away from each other instead of overlapping:
		wrap.classList.toggle("tight", hi - lo <= 1);

		// The handle nearer the far (crowded) end rides on top so it can always be grabbed:
		lowThumb.style.zIndex = (lo > (minYear + thisYear) / 2) ? 6 : 4;
		highThumb.style.zIndex = 5;

		label.textContent = lo + " \u2013 " + hi;
		document.body.style.setProperty("--stream-pct-lo", pctLo + "%");
		document.body.style.setProperty("--stream-pct-hi", pctHi + "%");
	}

	function setYears(which, year, skipRefresh)
	{
		// Handles may never overlap or cross: they stop at the other's neighbouring year
		if (which == "lo") { _streamSlider.lo = Math.max(minYear, Math.min(year, _streamSlider.hi - 1)); }
		else               { _streamSlider.hi = Math.min(thisYear, Math.max(year, _streamSlider.lo + 1)); }
		layout();
		if (skipRefresh) { return; }
		clearTimeout(_stream.sliderTimer);
		_stream.sliderTimer = setTimeout(function() { StreamRefreshView(true); }, STREAM_SLIDER_DEBOUNCE_MS);
	}
	_stream.setSliderYears = setYears;	// test hook

	function attachDrag(thumb, which)
	{
		thumb.addEventListener("pointerdown", function(downEv) 
		{
			downEv.preventDefault();
			try { thumb.setPointerCapture(downEv.pointerId); } catch (e) {}

			function onMove(moveEv) { setYears(which, yearFromClientX(moveEv.clientX)); }
			function onUp(upEv) 
			{
				thumb.removeEventListener("pointermove", onMove);
				thumb.removeEventListener("pointerup", onUp);
				thumb.removeEventListener("pointercancel", onUp);
				try { thumb.releasePointerCapture(upEv.pointerId); } catch (e) {}
			}
			thumb.addEventListener("pointermove", onMove);
			thumb.addEventListener("pointerup", onUp);
			thumb.addEventListener("pointercancel", onUp);
		});

		thumb.addEventListener("keydown", function(keyEv) 
		{
			var cur = which == "lo" ? _streamSlider.lo : _streamSlider.hi;
			if (keyEv.key == "ArrowLeft")  { setYears(which, cur - 1); keyEv.preventDefault(); }
			else if (keyEv.key == "ArrowRight") { setYears(which, cur + 1); keyEv.preventDefault(); }
			else if (keyEv.key == "Home")  { setYears(which, minYear); keyEv.preventDefault(); }
			else if (keyEv.key == "End")   { setYears(which, thisYear); keyEv.preventDefault(); }
		});
	}
	attachDrag(lowThumb, "lo");
	attachDrag(highThumb, "hi");

	// Tapping/clicking an empty part of the track moves the nearest handle there:
	wrap.addEventListener("pointerdown", function(ev) 
	{
		if (ev.target != wrap) { return; }
		var y = yearFromClientX(ev.clientX);
		setYears(Math.abs(y - _streamSlider.lo) <= Math.abs(y - _streamSlider.hi) ? "lo" : "hi", y);
	});

	layout();
}


// ---------- Street search → fly-to (replaces the old search-and-requery) ----------

async function StreamSearchJump(streetName)
{
	var streetCenters = await GetStreetLatLngs(streetName);	// Unbounded search for the named street
	if (!streetCenters.records || streetCenters.records.length == 0)
	{
		StreamUpdateStatus("No street found for \u201C" + streetName + "\u201D \u2014 try \u201CRobson St\u201D (the city portal matches street abbreviations)");
		return;
	}

	var latLngs = [];
	for (var i = 0; i < Math.min(streetCenters.records.length, 40); i++)
	{
		var coords = streetCenters.records[i].fields.geom.coordinates;
		for (var c = 0; c < coords.length; c++) { latLngs.push([coords[c][1], coords[c][0]]); }
	}

	theMap.fitBounds(L.latLngBounds(latLngs).pad(0.4), { maxZoom: 16, animate: false });
	if (theMap.getZoom() < 15)
	{
		theMap.setZoom(15, {animate: false});	// Ensure we're above MIN_LOAD_ZOOM for long streets
	}
	// moveend fires and triggers the normal stream refresh
}


// ---------- Map event wiring ----------

function StreamBindMapEvents()
{
	theMap.on("dragstart zoomstart", function() { _stream.interacting = true; });
	theMap.on("dragend zoomend", function()
	{
		setTimeout(function()
		{
			_stream.interacting = false;
			StreamFlushPendingAppends(_stream.viewGen);
			StreamScheduleRedraw();
		}, 120);
	});
	theMap.on("moveend zoomend", function() 
	{
		clearTimeout(_stream.moveendTimer);
		_stream.moveendTimer = setTimeout(function() { StreamRefreshView(); }, STREAM_MOVEEND_DEBOUNCE_MS);
	});

	// A refresh deferred because a popup was open runs as soon as it closes:
	theMap.on("popupclose", function() 
	{
		if (_stream.pendingRefreshWhilePopup)
		{
			_stream.pendingRefreshWhilePopup = false;
			setTimeout(function() 
			{
				// If another popup opened in the meantime, stay deferred (the new popupclose will fire)
				if (!_stream.pendingRefreshWhilePopup) { StreamRefreshView(); }
			}, 50);
		}
	});
}


// ---------- Init ----------

(async function StreamInit() 
{
	await OpenStreamCache();
	await DiscoverParkingTicketDatasets();
	StreamSetupSlider();
	StreamBindMapEvents();
	AddBylawLegend();
	StreamRefreshView();
})();