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
const STREAM_MAX_CONCURRENT 			= 4;		// Parallel portal requests (kept polite: the portal rate-limits aggressively)
const STREAM_LAUNCH_STAGGER_MS 		= 250;		// Minimum spacing between request launches
const STREAM_RETRY_DELAY_MS 			= 3000;
const STREAM_REDRAW_DEBOUNCE_MS 		= 350;
const STREAM_SLIDER_DEBOUNCE_MS 		= 400;
const STREAM_MOVEEND_DEBOUNCE_MS 		= 350;

var _stream = 
{
	viewGen 				: 0,				// Incremented on every refresh; stale work aborts itself
	chunkGenKeys 				: {},			// "street|year" -> viewGen that already appended it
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

	var response = await fetch(url, { signal: signal });
	if (!response.ok)
	{
		throw new Error("portal HTTP " + response.status + " for " + dsID);
	}
	var jsonResult = await response.json();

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

		// Hit the cap: subdivide. Prefer halving the street batch; fall back to months; then accept (impossible in practice).
		if (batchStreets.length > 1 && depth < 8)
		{
			var half = Math.ceil(batchStreets.length / 2);
			var leftResult = await fetchComplete(batchStreets.slice(0, half), month, depth + 1);
			var rightResult = await fetchComplete(batchStreets.slice(half), month, depth + 1);
			if (!leftResult || !rightResult) { return null; }
			return { records: leftResult.records.concat(rightResult.records), nhits: leftResult.nhits + rightResult.nhits, _complete: true };
		}
		else if (month == null && batchStreets.length == 1)
		{
			var allRecords = [];
			for (var m = 1; m <= 12; m++)
			{
				var monthResult = await fetchComplete(batchStreets, m, depth + 1);
				if (!monthResult) { return null; }
				allRecords = allRecords.concat(monthResult.records);
			}
			return { records: allRecords, nhits: allRecords.length, _complete: true };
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
	}
}


// ---------- Rendering orchestration ----------

function StreamScheduleRedraw()
{
	if (_stream.redrawScheduled) { return; }
	_stream.redrawScheduled = true;

	setTimeout(function() 
	{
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


async function StreamRefreshView(forceRefresh)
{
	var gen = _stream.viewGen;

	if (theMap.getZoom() < MIN_LOAD_ZOOM)
	{
		_stream.viewGen++;	// Invalidate in-flight work
		StreamShowHint("<b>Zoom in to stream parking-ticket data</b><br>Every year, every street &mdash; loads live as you pan");
		StreamUpdateStatus("");
		_dateHasChanged = true;
		InitializeResultsDict();
		ComputeAssembledResultsStats();
		DrawAllLayers();
		_stream.lastProcessedBounds = null;
		_stream.lastProcessedZoom = null;
		return;
	}
	StreamShowHint("");

	// Skip redundant rebuilds: small pans (popup autoPan, bounce) inside an already-loaded padded area need no work.
	// The slider passes forceRefresh because the year set changed while bounds stayed the same.
	if (!forceRefresh && _stream.lastProcessedBounds && _stream.lastProcessedZoom == theMap.getZoom() &&
		_stream.lastProcessedBounds.contains(theMap.getBounds()))
	{
		return;
	}

	// Never rebuild while a popup is open (it would yank the popup shut mid-read; popup autoPan moves the map,
	// which can itself trip this refresh). Queue the refresh for when the popup closes instead.
	if (!forceRefresh && document.querySelector('.leaflet-popup-content'))
	{
		_stream.pendingRefreshWhilePopup = true;
		return;
	}

	gen = ++_stream.viewGen;	// We're doing a real rebuild: invalidate prior in-flight work

	theMap.spin(true);

	// 1) Streets in view (session-cached by quantized bounds):
	var bounds = theMap.getBounds();
	var boundsKey = theMap.getZoom() + "|" +
		bounds.getSouth().toFixed(4) + "|" + bounds.getWest().toFixed(4) + "|" +
		bounds.getNorth().toFixed(4) + "|" + bounds.getEast().toFixed(4);

	// Reset results for the new view (geometry + stats):
	_dateHasChanged = true;
	InitializeResultsDict();
	_stream.chunkGenKeys = {};
	_stream.pendingAppends = [];
	_stream.doneJobsThisView = 0;
	_stream.totalJobsThisView = 0;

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
		if (gen != _stream.viewGen) { return; }	// Superseded by a newer pan/zoom
		AssembleStreetGeometry(streetCenters);
		streetNames = _stream.lastStreetNames || [];
		_stream.streetsCacheByKey[boundsKey] = streetNames;
		IDBPut("streets", boundsKey, streetCenters);
	}

	DrawAllLayers();	// Geometry immediately (white streets), tickets stream in on top

	// Remember the loaded footprint (padded) so small pans don't trigger redundant rebuilds:
	_stream.lastProcessedBounds = bounds.pad(0.2);
	_stream.lastProcessedZoom = theMap.getZoom();

	if (streetNames.length == 0)
	{
		theMap.spin(false);
		return;
	}

	// 2) Build the chunk job list: every year in the slider range, grouped street batches:
	var yearLow = StreamSliderLow(), yearHigh = StreamSliderHigh();
	_stream.totalJobsThisView = 0;

	var allJobs = [];
	for (var year = yearLow; year <= yearHigh; year++)
	{
		var missingStreets = [];
		var dsID = DatasetIDForYear(year);
		for (var s = 0; s < streetNames.length; s++)
		{
			var cacheKey = dsID + "|" + streetNames[s] + "|" + year;
			var cached = await IDBGet("chunks", cacheKey);
			if (cached === undefined)
			{
				missingStreets.push(streetNames[s]);
			}
			else
			{
				_stream.chunkGenKeys[streetNames[s] + "|" + year] = gen;
				_stream.pendingAppends.push({ records: cached });
			}
		}

		for (var b = 0; b < missingStreets.length; b += STREAM_BATCH_STREETS)
		{
			allJobs.push({ streets: missingStreets.slice(b, b + STREAM_BATCH_STREETS), year: year });
		}
	}

	_stream.totalJobsThisView = allJobs.length;
	StreamUpdateStatus(_stream.totalJobsThisView == 0 ? "All data cached — instant" : "Loading " + _stream.totalJobsThisView + " data chunks...");

	// Flush cached data first so the map fills instantly on revisits:
	StreamFlushPendingAppends(gen);

	// 3) Run missing-chunk jobs with bounded parallelism:
	for (var j = 0; j < allJobs.length; j++)
	{
		_stream.pendingJobs.push({ gen: gen, job: allJobs[j] });
	}
	StreamPumpJobQueue();
}


function StreamFlushPendingAppends(gen)
{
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
	while (_stream.runningCount < STREAM_MAX_CONCURRENT && _stream.pendingJobs.length > 0)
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
						if (!entry.retried)
						{
							entry.retried = true;
							requeued = true;
							setTimeout(function() { if (entry.gen == _stream.viewGen) { _stream.pendingJobs.unshift(entry); } StreamPumpJobQueue(); }, STREAM_RETRY_DELAY_MS);
						}
						else
						{
							console.warn("stream.js: chunk permanently failed after retry", entry.job, String(err).slice(0,120));
							StreamUpdateStatus("Some data could not load \u2014 the city portal may be busy. Pan again to retry.");
						}
					}
				}

				_stream.runningCount--;
				if (!requeued && entry.gen == _stream.viewGen)
				{
					_stream.doneJobsThisView++;
					StreamFlushPendingAppends(entry.gen);
					StreamUpdateStatus("Loading " + Math.min(_stream.doneJobsThisView + 1, _stream.totalJobsThisView) + "/" + _stream.totalJobsThisView + " data chunks...");

					if (_stream.doneJobsThisView >= _stream.totalJobsThisView)
					{
						StreamUpdateStatus("");
						theMap.spin(false);
					}
				}
				StreamPumpJobQueue();
			}, launchDelay);
		})(entry, launchDelay);
	}

	if (_stream.runningCount == 0 && _stream.pendingJobs.length == 0 && _stream.totalJobsThisView == 0)
	{
		theMap.spin(false);
	}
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
