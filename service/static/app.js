/*
 * The browser form for the geocoding service: one tab per endpoint (POST
 * /geocode, POST /check, POST /place-distance), each sending that endpoint's
 * request fields and showing its response under the JSON field names. Every
 * vocabulary comes from GET /options. The only logic of its own is parsing
 * the pasted text into coordinates and, if asked, listing the repairs of a
 * coordinate for /place-distance to measure.
 */

const $ = (id) => document.getElementById(id);

const TABS = ["geocode", "check", "place-distance"];

const GRADE_COLOURS = {
  ok: "#1a7f37",
  error: "#c0392b",
  uncheckable: "#8a6d1f",
};
const TYPE_COLOURS = {
  land: "#2f6fb5",
  sea: "#157f86",
  unknown: "#a04a1a",
};
const GREY = "#9aa3ab";

/** Ways a coordinate gets broken, as the fix that undoes each. */
const REPAIRS = [
  { name: "as given", fix: (lat, lon) => [lat, lon] },
  { name: "longitude negated", fix: (lat, lon) => [lat, -lon] },
  { name: "latitude negated", fix: (lat, lon) => [-lat, lon] },
  { name: "both negated", fix: (lat, lon) => [-lat, -lon] },
  { name: "swapped", fix: (lat, lon) => [lon, lat] },
  { name: "swapped, latitude negated", fix: (lat, lon) => [-lon, lat] },
  { name: "swapped, longitude negated", fix: (lat, lon) => [lon, -lat] },
  { name: "swapped, both negated", fix: (lat, lon) => [-lon, -lat] },
];

/** Below this a point or line candidate counts as near, not as a hit. */
const NEAR_M = 25000;

/** /place-distance's limit on coordinates per place (MAX_COORDINATES_PER_PLACE). */
const MAX_COORDINATES_PER_PLACE = 64;

/** Polls for names the service is still looking up, and the pause between. */
const PENDING_RETRIES = 8;
const PENDING_PAUSE_MS = 3000;

/* ---------------------------------------------------------------- map ---- */

const map = L.map("map", { worldCopyJump: true }).setView([20, 0], 1);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 18,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

const drawn = L.layerGroup().addTo(map);

// Clicking the map appends a coordinate rather than replacing the box.
map.on("click", (event) => {
  const lat = event.latlng.lat.toFixed(4);
  const lon = ((((event.latlng.lng + 180) % 360) + 360) % 360 - 180).toFixed(4);
  const pair = $("order").value === "lonlat" ? `${lon}\t${lat}` : `${lat}\t${lon}`;
  const box = $("coords");
  box.value = box.value.replace(/\s*$/, "") + (box.value.trim() ? "\n" : "") + pair + "\n";
});

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function marker(lat, lon, colour, html, small = false) {
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const layer = L.circleMarker([lat, lon], {
    radius: small ? 4 : 6,
    color: small ? colour : "#fff",
    weight: small ? 1 : 2,
    fillColor: colour,
    fillOpacity: small ? 0.7 : 0.95,
  }).bindPopup(html);
  drawn.addLayer(layer);
  return [lat, lon];
}

function fit(points) {
  points = points.filter(Boolean);
  if (points.length === 1) map.setView(points[0], Math.max(map.getZoom(), 6));
  else if (points.length) map.fitBounds(L.latLngBounds(points).pad(0.25));
}

/* --------------------------------------------------------------- tabs ---- */

function activeTab() {
  const wanted = location.hash.slice(1);
  return TABS.includes(wanted) ? wanted : "geocode";
}

function showTab(tab) {
  for (const button of document.querySelectorAll("[data-tab]")) {
    button.setAttribute("aria-selected", String(button.dataset.tab === tab));
  }
  for (const panel of document.querySelectorAll("[data-panel]")) {
    panel.hidden = panel.dataset.panel !== tab;
  }
  $("submit").textContent = `POST /${tab}`;
  drawn.clearLayers();
  $("error").hidden = true;
  $("rawjson").textContent = "";
}

for (const button of document.querySelectorAll("[data-tab]")) {
  button.addEventListener("click", () => {
    history.replaceState(null, "", `#${button.dataset.tab}`);
    showTab(button.dataset.tab);
  });
}
window.addEventListener("hashchange", () => showTab(activeTab()));

/* ------------------------------------------------------------ options ---- */

async function loadOptions() {
  const health = await fetch("/health").then((r) => r.json());
  $("status").textContent = `v${health.version} · ${health.vocabulary_size ?? "no"} marine names`;

  const options = await fetch("/options").then((r) => r.json());

  for (const name of [...options.seas, ...options.countries]) {
    $("places").appendChild(new Option(name, name));
  }

  for (const type of options.geocode_types) {
    $("geocode-type").appendChild(new Option(type, type, type === "both", type === "both"));
  }

  const notes = { full: "full hierarchy", truncated: "truncated", none: "no hierarchy rows" };
  for (const entry of options.location_resolutions) {
    $("check-resolution").appendChild(new Option(`${entry.value} — ${notes[entry.hierarchy]}`, entry.value));
  }

  for (const value of options.artificial_no_location) {
    $("artificials").appendChild(new Option(value, value));
  }
  $("artificial-hint").textContent =
    `Only ${options.artificial_no_location.join(" and ")} change anything: ` +
    "they have no field location, so their coordinate contributes no hierarchy rows.";
}

/* ------------------------------------------------------------- parsing --- */

const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`;
const ROW = new RegExp(`^(${NUMBER})[\\s,;]+(${NUMBER})\\s*[,;\\t]?\\s*(.*)$`);

/** Read the textarea into one entry per non-comment line. */
function parseRows(text, lonFirst) {
  const rows = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const raw = line.trim();
    if (!raw || raw.startsWith("#")) return;
    const match = raw.match(ROW);
    if (!match) {
      rows.push({ line: index + 1, raw, error: "could not read two numbers" });
      return;
    }
    const first = parseFloat(match[1]);
    const second = parseFloat(match[2]);
    rows.push({
      line: index + 1,
      raw,
      latitude: lonFirst ? second : first,
      longitude: lonFirst ? first : second,
      // Trailing text is this row's own geographic_location or name, so a
      // pasted list of named sites can be sent without retyping the names.
      label: match[3].trim(),
    });
  });
  return rows;
}

/* ------------------------------------------------------------ requests --- */

/** Every request and response of the last Send, for the raw view. */
let exchanges = [];

async function post(endpoint, body) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  exchanges.push({ request: `POST ${endpoint}`, body, status: response.status, response: payload });
  if (!response.ok) {
    throw new Error(payload.error || `${endpoint} returned ${response.status}`);
  }
  return payload;
}

/* ------------------------------------------------------------- tables ---- */

function cellText(value) {
  if (value == null) return "";
  if (Array.isArray(value)) return value.join("; ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Fill ``node`` with ``rows``. A cell is a value or ``{text, className}``;
 * a row may carry ``className`` for the whole row.
 */
function table(node, columns, rows, emptyMessage) {
  node.innerHTML = "";
  if (!rows.length) {
    const td = node.insertRow().insertCell();
    td.className = "empty";
    td.textContent = emptyMessage;
    return;
  }
  const head = node.insertRow();
  for (const column of columns) {
    const th = document.createElement("th");
    th.textContent = column;
    head.appendChild(th);
  }
  for (const row of rows) {
    const tr = node.insertRow();
    if (row.className) tr.className = row.className;
    for (const cell of row.cells ?? row) {
      const td = tr.insertCell();
      if (cell && typeof cell === "object" && !Array.isArray(cell)) {
        td.textContent = cellText(cell.text);
        if (cell.className) td.className = cell.className;
      } else {
        td.textContent = cellText(cell);
        if (typeof cell === "number") td.className = "num";
      }
    }
  }
}

/**
 * The union of the objects' keys: ``first`` (the order api.md documents)
 * where present, then the rest in first-seen order. Flask sorts keys, so the
 * response's own order is alphabetical.
 */
function keysOf(objects, first = []) {
  const seen = new Set(objects.flatMap((object) => Object.keys(object || {})));
  const keys = first.filter((k) => seen.has(k));
  for (const object of objects) {
    for (const k of Object.keys(object || {})) if (!keys.includes(k)) keys.push(k);
  }
  return keys;
}

function gradeCell(grade) {
  return { text: grade, className: `grade-${String(grade).replace(/\s+/g, "-")}` };
}

function key(lat, lon) {
  return `${lat},${lon}`;
}

/* ------------------------------------------------------------ /geocode --- */

async function runGeocode(rows) {
  const type = $("geocode-type").value;
  const location = $("geocode-location").value.trim();
  const body = { coordinates: rows.map((row) => [row.latitude, row.longitude]), type };
  if (type === "auto" && location) body.geographic_location = location;
  const response = await post("/geocode", body);

  const lines = new Map(rows.map((row) => [key(row.latitude, row.longitude), row.line]));
  const results = response.results;
  const resultKeys = keysOf(results.map((entry) => entry.result), ["type"]);
  table(
    $("geocode-results"),
    ["#", "latitude", "longitude", "requested_type", "error", ...resultKeys.map((k) => `result.${k}`)],
    results.map((entry) => [
      lines.get(key(entry.latitude, entry.longitude)) ?? "",
      entry.latitude,
      entry.longitude,
      entry.requested_type,
      entry.error ? { text: entry.error, className: "grade-error" } : "",
      ...resultKeys.map((k) => (entry.result ? entry.result[k] : "")),
    ]),
    "No results.",
  );

  // One marker per coordinate, coloured by what the lookups found.
  const byCoordinate = new Map();
  for (const entry of results) {
    const id = key(entry.latitude, entry.longitude);
    if (!byCoordinate.has(id)) byCoordinate.set(id, []);
    byCoordinate.get(id).push(entry);
  }
  const points = [];
  for (const entries of byCoordinate.values()) {
    const { latitude, longitude } = entries[0];
    const found = entries.find((e) => e.result && e.result.type !== "unknown");
    const colour = entries.some((e) => e.error) ? TYPE_COLOURS.unknown
      : TYPE_COLOURS[found ? found.result.type : "unknown"];
    const html = [`<b>${esc(latitude)}, ${esc(longitude)}</b>`, ...entries.map(entryHtml)].join("");
    points.push(marker(latitude, longitude, colour, html));
    // How far the nearest polygon was, to scale: a fallback names the nearest
    // unit, not the one the point is in.
    const distances = entries
      .map((e) => e.result && e.result.fallback_distance_m)
      .filter((m) => typeof m === "number" && isFinite(m));
    if (distances.length && points[points.length - 1]) {
      drawn.addLayer(L.circle([latitude, longitude], {
        radius: Math.max(...distances), color: colour, weight: 1, fillOpacity: 0.06,
      }));
    }
  }
  fit(points);
}

function entryHtml(entry) {
  const body = entry.error
    ? `<dd>${esc(entry.error)}</dd>`
    : Object.entries(entry.result).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  return `<dl><dt><b>${esc(entry.requested_type)}</b></dt><dd></dd>${body}</dl>`;
}

/* -------------------------------------------------------------- /check --- */

async function runCheck(rows) {
  const fallback = $("check-location").value.trim();
  const resolution = $("check-resolution").value;
  const artificial = $("check-artificial").value.trim();
  // /check takes distinct coordinates and samples that point into them.
  const index = new Map();
  const coordinates = [];
  for (const row of rows) {
    const id = key(row.latitude, row.longitude);
    if (!index.has(id)) {
      index.set(id, coordinates.length);
      coordinates.push([row.latitude, row.longitude]);
    }
  }
  const samples = rows.map((row) => {
    const sample = { id: `line ${row.line}`, coord: index.get(key(row.latitude, row.longitude)) };
    const claim = row.label || fallback;
    if (claim) sample.geographic_location = claim;
    if (resolution) sample.location_resolution = resolution;
    if (artificial) sample.artificial = artificial;
    return sample;
  });
  const response = await post("/check", { coordinates, samples });

  const verdicts = response.verdicts;
  const verdictKeys = keysOf(verdicts, ["id", "grade", "code", "reason"]);
  table(
    $("check-verdicts"),
    [...verdictKeys, "sample.geographic_location"],
    verdicts.map((verdict, i) => [
      ...verdictKeys.map((k) => (k === "grade" ? gradeCell(verdict[k]) : verdict[k])),
      samples[i].geographic_location ?? "",
    ]),
    "No verdicts.",
  );

  const hierarchy = response.location_hierarchy;
  const hierarchyKeys = ["latitude", "longitude", "location_resolution", "scheme", "level", "key", "value"];
  table(
    $("check-hierarchy"),
    hierarchyKeys,
    hierarchy.map((row) => hierarchyKeys.map((k) => row[k] ?? "")),
    "No rows: no sample has a coordinate whose location_resolution publishes a hierarchy.",
  );

  fit(rows.map((row, i) => {
    const verdict = verdicts[i];
    const html = `<b>${esc(row.latitude)}, ${esc(row.longitude)}</b>` +
      `<div class="grade-${esc(verdict.grade.replace(/\s+/g, "-"))}">${esc(verdict.grade)} · ${esc(verdict.code)}</div>` +
      (verdict.reason ? `<div>${esc(verdict.reason)}</div>` : "") +
      `<div>${esc(samples[i].geographic_location ?? "")}</div>`;
    return marker(row.latitude, row.longitude, GRADE_COLOURS[verdict.grade] || "#6b7580", html);
  }));
}

/* ----------------------------------------------------- /place-distance --- */

/**
 * The distinct, possible repairs of a row's coordinate. A zero makes some of
 * them coincide (negating 0 changes nothing); a latitude past 90 cannot be.
 */
function repairsOf(row) {
  const seen = new Set();
  const out = [];
  for (const repair of REPAIRS) {
    const [lat, lon] = repair.fix(row.latitude, row.longitude);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const id = key(lat, lon);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ row, repair: repair.name, latitude: lat, longitude: lon });
  }
  return out;
}

function distanceText(metres) {
  if (metres == null) return "";
  if (metres === 0) return "inside";
  return metres < 1000 ? `${metres.toFixed(0)} m`
    : `${(metres / 1000).toLocaleString(undefined, { maximumFractionDigits: 0 })} km`;
}

/** The candidate nearest coordinate ``j``, and how a hit on it should read. */
function nearest(place, j) {
  let best = null;
  for (const candidate of place.candidates) {
    const d = candidate.distances_m[j];
    if (d == null) continue;
    if (!best || d < best.distance) best = { candidate, distance: d };
  }
  if (!best) return null;
  const inside = best.distance === 0 && best.candidate.geometry === "polygon";
  best.className = inside ? "fit" : best.distance <= NEAR_M ? "near" : "";
  return best;
}

async function runPlaceDistance(rows) {
  const fallback = $("place-name").value.trim();
  const country = $("place-country").value.trim().toUpperCase();
  const withRepairs = $("repairs").checked;

  // One place per distinct name, holding its rows' coordinates (or repairs).
  const byName = new Map();
  const unnamed = [];
  for (const row of rows) {
    const name = row.label || fallback;
    if (!name) {
      unnamed.push(row.line);
      continue;
    }
    if (!byName.has(name)) byName.set(name, []);
    const points = withRepairs ? repairsOf(row)
      : [{ row, repair: null, latitude: row.latitude, longitude: row.longitude }];
    byName.get(name).push(...points);
  }
  if (!byName.size) throw new Error("no name: give one in the name field or after a coordinate");
  for (const [name, points] of byName) {
    if (points.length > MAX_COORDINATES_PER_PLACE) {
      throw new Error(`${name}: ${points.length} coordinates, at most ${MAX_COORDINATES_PER_PLACE} per place`);
    }
  }

  const requests = [...byName].map(([name, points]) => ({
    points,
    place: {
      name,
      coordinates: points.map((p) => [p.latitude, p.longitude]),
      ...(country && { country }),
    },
  }));

  // Ask again for names the service is still looking up.
  const answers = new Map();
  let attribution = null;
  let todo = requests;
  for (let attempt = 0; todo.length && attempt <= PENDING_RETRIES; attempt++) {
    if (attempt) {
      $("place-note").textContent = `Still looking up ${todo.length} name(s)…`;
      await new Promise((done) => setTimeout(done, PENDING_PAUSE_MS));
    } else {
      $("place-note").textContent = "Looking up names…";
    }
    const response = await post("/place-distance", { places: todo.map((r) => r.place) });
    attribution = response.attribution || attribution;
    response.places.forEach((place, i) => answers.set(todo[i], place));
    todo = todo.filter((r) => answers.get(r).status === "pending");
  }

  table(
    $("place-places"),
    ["name", "status", "interpreted_as", "message", "candidates"],
    requests.map((r) => {
      const place = answers.get(r);
      return [
        place.name,
        { text: place.status, className: place.status === "resolved" ? "" : "grade-uncheckable" },
        place.interpreted_as,
        place.message,
        place.candidates.length,
      ];
    }),
    "No places.",
  );

  const candidateKeys = [
    "source", "id", "label", "kind", "geometry", "area_km2", "country_code",
    "qualifiers_matched", "qualifiers_unchecked",
  ];
  table(
    $("place-candidates"),
    ["name", ...candidateKeys],
    requests.flatMap((r) => answers.get(r).candidates.map((c) => [r.place.name, ...candidateKeys.map((k) => c[k])])),
    "No candidates.",
  );

  const distanceRows = [];
  const notes = [];
  const points = [];
  for (const r of requests) {
    const place = answers.get(r);
    const fits = new Map();
    r.points.forEach((p, j) => {
      const best = place.status === "resolved" ? nearest(place, j) : null;
      if (best && best.className === "fit") {
        if (!fits.has(p.row.line)) fits.set(p.row.line, []);
        fits.get(p.row.line).push(p.repair);
      }
      const first = !p.repair || p.repair === "as given";
      distanceRows.push({
        className: withRepairs && first ? "variant-original" : "",
        cells: [
          p.row.line,
          place.name,
          ...(withRepairs ? [p.repair] : []),
          p.latitude,
          p.longitude,
          { text: distanceText(place.min_distance_m[j]), className: `num ${best ? best.className : ""}` },
          best ? best.candidate.label : "",
        ],
      });
      const colour = !best ? GREY : best.className === "fit" ? GRADE_COLOURS.ok
        : best.className === "near" ? GRADE_COLOURS.uncheckable : GREY;
      points.push(marker(
        p.latitude, p.longitude, colour,
        `<b>line ${esc(p.row.line)}${p.repair ? `: ${esc(p.repair)}` : ""}</b><br>` +
          `${esc(p.latitude)}, ${esc(p.longitude)}<br>${esc(place.name)}` +
          (best ? `<br>${esc(distanceText(best.distance))} · ${esc(best.candidate.label)}` : ""),
        !first,
      ));
    });
    // A pointer, not a verdict: the caller decides what counts as evidence.
    if (withRepairs) {
      for (const [line, names] of fits) {
        if (names.includes("as given")) notes.push(`line ${line}: the coordinate as given is inside ${place.name}`);
        else if (names.length === 1) notes.push(`line ${line}: only "${names[0]}" lands inside ${place.name}`);
        else notes.push(`line ${line}: ${names.length} versions land inside ${place.name}`);
      }
    }
  }
  table(
    $("place-distances"),
    ["#", "name", ...(withRepairs ? ["repair"] : []), "latitude", "longitude", "min_distance_m", "nearest candidate"],
    distanceRows,
    "No distances.",
  );
  $("place-note").textContent = [
    notes.length ? notes.join("; ") + "." : "",
    unnamed.length ? `Not sent, no name: line(s) ${unnamed.join(", ")}.` : "",
    "Inside a polygon is shown in green; within 25 km of a point or line in amber.",
    attribution || "",
  ].filter(Boolean).join(" ");
  fit(points);
}

/* ------------------------------------------------------------- submit ---- */

const RUN = { geocode: runGeocode, check: runCheck, "place-distance": runPlaceDistance };

async function run(event) {
  event.preventDefault();
  const button = $("submit");
  button.disabled = true;
  $("error").hidden = true;
  drawn.clearLayers();
  exchanges = [];

  try {
    // An empty box sends the grey example, written into the box so the line
    // numbers in the tables point at something visible.
    const box = $("coords");
    if (!box.value.trim()) box.value = box.placeholder + "\n";
    const rows = parseRows(box.value, $("order").value === "lonlat");
    const usable = rows.filter((row) => !row.error);
    if (!usable.length) {
      throw new Error(rows.length ? "no line held two numbers" : "no coordinates given");
    }
    await RUN[activeTab()](usable);

    const unparsed = rows.filter((row) => row.error);
    if (unparsed.length) {
      showError(
        `Skipped ${unparsed.length} line(s): ` +
          unparsed.map((row) => `${row.line} (${row.raw})`).join(", "),
      );
    }
  } catch (failure) {
    showError(failure.message);
  } finally {
    $("rawjson").textContent = exchanges
      .map((x) => `${x.request}\n${JSON.stringify(x.body, null, 2)}\n\n→ ${x.status}\n${JSON.stringify(x.response, null, 2)}`)
      .join("\n\n");
    button.disabled = false;
  }
}

function showError(message) {
  const box = $("error");
  box.textContent = message;
  box.hidden = false;
}

$("form").addEventListener("submit", run);

// Draw the tables empty so their placeholders say what each one shows.
table($("geocode-results"), [], [], "Nothing sent yet.");
table($("check-verdicts"), [], [], "Nothing sent yet.");
table($("check-hierarchy"), [], [], "Nothing sent yet.");
table($("place-places"), [], [], "Nothing sent yet.");
table($("place-distances"), [], [], "Nothing sent yet.");
table($("place-candidates"), [], [], "Nothing sent yet.");
showTab(activeTab());

loadOptions().catch((failure) => {
  $("status").textContent = `service unreachable: ${failure.message}`;
  $("status").classList.add("down");
});
