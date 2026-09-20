// ---------------------------------------------------------------------
// Ask Ken Fern — Dye edition — client-side logic
// No backend: geocoding via Nominatim, spatial lookup via a static
// SQLite file queried through HTTP range requests (sql.js-httpvfs).
// ---------------------------------------------------------------------

const RESOLUTION = 5;              // must match the resolution used when building the DB
const SEARCH_RING = 1;             // 0 = exact cell only, 1 = cell + immediate neighbours
const DB_URL_PREFIX = "./ask_ken_fern_dye_v2.sqlite.";
const DB_CHUNK_SIZE = 64 * 1024 * 1024;
const WORKER_URL = "./sqlite.worker.js";
const WASM_URL = "./sql-wasm.wasm";

const PAGE_SIZE = 20;
let currentPage = 1;
let currentSpecies = [];
let currentPlace = "";

const form = document.getElementById("search-form");
const input = document.getElementById("place-input");
const button = document.getElementById("search-button");
const statusEl = document.getElementById("status");
const resultsEl = document.getElementById("results");

let dbWorkerPromise = null;
const geocodeCache = new Map();

// --- form submit ----------------------------------------------------

const inputError = document.getElementById("input-error");

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const place = input.value.trim();

  if (!place) {
    inputError.textContent =
      "Please, tell me where you are, then I'll look for dye plants.";
    input.classList.add("input--error");
    input.focus();
    return;
  }

  inputError.textContent = "";
  input.classList.remove("input--error");

  button.disabled = true;
  resultsEl.innerHTML = "";

  setStatus("Looking up that place…");

  try {
    const location = await geocode(place);

    if (!location) {
      setStatus(
        `Couldn't find "${place}". Try a nearby city or a more specific name.`,
        "error"
      );
      return;
    }

    setStatus(`Searching dye-plant records near ${location.displayName}…`);

    const species = await findSpeciesNear(location.lat, location.lon);

    setStatus("");

    renderResults(location.displayName, species);

    scrollToResultsOnMobile();
  } catch (err) {
    console.error(err);
    setStatus(err.message || "Something went wrong. Please try again.", "error");
  } finally {
    button.disabled = false;
  }
});

// --- DB worker (sql.js-httpvfs, chunked) --------------------------------

async function getChunkLength(url) {
  const res = await fetch(url, {
    cache: "no-store",
    headers: {
      Range: "bytes=0-0",
    },
  });

  if (!res.ok && res.status !== 206) {
    throw new Error(
      `Unable to read database chunk: HTTP ${res.status} ${res.statusText}`
    );
  }

  const contentRange = res.headers.get("Content-Range");

  if (contentRange) {
    const match = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/);

    if (match) {
      return Number(match[1]);
    }
  }

  const contentLength = res.headers.get("Content-Length");

  if (contentLength) {
    return Number(contentLength);
  }

  return null;
}

async function detectDatabaseLength() {
  let total = 0;
  let chunkIndex = 0;

  while (true) {
    const url = DB_URL_PREFIX + chunkIndex;
    const length = await getChunkLength(url);

    console.log(
      `Database chunk ${chunkIndex}:`,
      length,
      "bytes"
    );

    if (!length) {
      throw new Error(
        `Couldn't determine the size of database chunk ${chunkIndex}.`
      );
    }

    total += length;
    if (length < DB_CHUNK_SIZE) {
      break;
    }

    chunkIndex++;
  }

  console.log(
    "Total SQLite database size:",
    total,
    "bytes"
  );

  return total;
}

function getDbWorker() {
  if (!dbWorkerPromise) {
    dbWorkerPromise = (async () => {
      const chunkUrl = DB_URL_PREFIX + "0";
      const databaseLengthBytes = await detectDatabaseLength();
      if (!databaseLengthBytes) {
        throw new Error(
          "Couldn't determine the database file size from the server."
        );
      }
      console.log(
        "SQLite database size detected:",
        databaseLengthBytes,
        "bytes"
      );
      return createDbWorker(
        [
          {
            from: "url",
            config: {
              serverMode: "chunked",
              urlPrefix: DB_URL_PREFIX,
              suffixLength: 1,
              serverChunkSize: DB_CHUNK_SIZE,
              databaseLengthBytes,
              requestChunkSize: 4096,
            },
          },
        ],
        WORKER_URL,
        WASM_URL
      );
    })();
  }

  return dbWorkerPromise;
}

// --- species image hover preview (desktop) ------------------------------

const speciesImagePreview = document.getElementById("species-image-preview");
const speciesImagePreviewImg = document.getElementById("species-image-preview-img");
const speciesImagePreviewCredit = document.getElementById("species-image-preview-credit");

function setupSpeciesImageHover(card, species) {
  const thumbnail = species.gbif_image_thumbnail_url;
  if (!thumbnail) return;

  card.addEventListener("mouseenter", () => {
    speciesImagePreviewImg.src = thumbnail;
    speciesImagePreviewImg.alt = species.scientific_name || species.common_name || "";

    /* const creditParts = [];
    if (species.gbif_image_credit) creditParts.push(species.gbif_image_credit);
    if (species.gbif_image_license) creditParts.push(species.gbif_image_license);
    speciesImagePreviewCredit.textContent = creditParts.join(" · ");
    */

    speciesImagePreview.classList.add("is-visible");
    speciesImagePreview.setAttribute("aria-hidden", "false");
  });

  card.addEventListener("mousemove", (event) => {
    positionSpeciesPreview(event.clientX, event.clientY);
  });

  card.addEventListener("mouseleave", () => {
    speciesImagePreview.classList.remove("is-visible");
    speciesImagePreview.setAttribute("aria-hidden", "true");
  });
}

function positionSpeciesPreview(mouseX, mouseY) {
  const gap = 18;
  const width = speciesImagePreview.offsetWidth || 192;
  const height = speciesImagePreview.offsetHeight || 250;

  let left = mouseX + gap;
  let top = mouseY + gap;

  if (left + width > window.innerWidth - 10) left = mouseX - width - gap;
  if (top + height > window.innerHeight - 10) top = mouseY - height - gap;

  left = Math.max(10, Math.min(left, window.innerWidth - width - 10));
  top = Math.max(10, Math.min(top, window.innerHeight - height - 10));

  speciesImagePreview.style.left = `${left}px`;
  speciesImagePreview.style.top = `${top}px`;
}

// --- species image preview (mobile, via IntersectionObserver) ----------

let mobileSpeciesObserver = null;
let mobileVisibleSpecies = new Map();

function setupMobileSpeciesImageObserver() {
  if (window.innerWidth > 480) return;

  if (mobileSpeciesObserver) mobileSpeciesObserver.disconnect();
  mobileVisibleSpecies.clear();

  const cards = resultsEl.querySelectorAll(".species");
  if (!cards.length) {
    hideMobileSpeciesPreview();
    return;
  }

  mobileSpeciesObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const card = entry.target;
        if (entry.isIntersecting) {
          mobileVisibleSpecies.set(card, entry.intersectionRatio);
        } else {
          mobileVisibleSpecies.delete(card);
        }
      }
      updateMobileSpeciesPreview();
    },
    { root: null, rootMargin: "-20% 0px -20% 0px", threshold: [0, 0.25, 0.5, 0.75, 1] }
  );

  cards.forEach((card) => mobileSpeciesObserver.observe(card));
  updateMobileSpeciesPreview();
}

function updateMobileSpeciesPreview() {
  if (window.innerWidth > 480) return;

  let bestCard = null;
  let bestRatio = 0;

  for (const [card, ratio] of mobileVisibleSpecies.entries()) {
    if (ratio > bestRatio) {
      bestRatio = ratio;
      bestCard = card;
    }
  }

  if (!bestCard) {
    hideMobileSpeciesPreview();
    return;
  }

  const thumbnail = bestCard.dataset.imageThumbnail;
  const credit = bestCard.dataset.imageCredit || "";
  const license = bestCard.dataset.imageLicense || "";

  if (!thumbnail) {
    hideMobileSpeciesPreview();
    return;
  }

  showMobileSpeciesPreview(thumbnail, bestCard.dataset.imageAlt || "", credit, license);
}

function showMobileSpeciesPreview(thumbnail, alt, credit, license) {
  if (!speciesImagePreview) return;

  speciesImagePreviewImg.src = thumbnail;
  speciesImagePreviewImg.alt = alt;

  const creditParts = [];
  if (credit) creditParts.push(credit);
  if (license) creditParts.push(license);
  speciesImagePreviewCredit.textContent = creditParts.join(" · ");

  speciesImagePreview.classList.add("is-mobile-visible");
  speciesImagePreview.setAttribute("aria-hidden", "false");
}

function hideMobileSpeciesPreview() {
  if (!speciesImagePreview) return;
  speciesImagePreview.classList.remove("is-mobile-visible");
  speciesImagePreview.setAttribute("aria-hidden", "true");
}

function cleanupMobileSpeciesImageObserver() {
  if (mobileSpeciesObserver) {
    mobileSpeciesObserver.disconnect();
    mobileSpeciesObserver = null;
  }
  mobileVisibleSpecies.clear();
}

window.addEventListener("resize", () => {
  if (window.innerWidth <= 480) {
    setupMobileSpeciesImageObserver();
  } else {
    cleanupMobileSpeciesImageObserver();
    hideMobileSpeciesPreview();
  }
});

function setStatus(message, tone) {
  statusEl.textContent = message || "";
  if (tone) statusEl.setAttribute("data-tone", tone);
  else statusEl.removeAttribute("data-tone");
}

function scrollToResultsOnMobile() {
  requestAnimationFrame(() => {
    const top = resultsEl.getBoundingClientRect().top + window.scrollY - 20;
    window.scrollTo({ top, behavior: "smooth" });
  });
}

function scrollToResults() {
  resultsEl.scrollIntoView({ behavior: "smooth", block: "start" });
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

// --- geocoding (OpenStreetMap Nominatim) --------------------------------

async function geocode(place) {
  const key = place.trim().toLowerCase();
  if (geocodeCache.has(key)) return geocodeCache.get(key);

  const url =
    "https://nominatim.openstreetmap.org/search?format=json&limit=1&accept-language=en&q=" +
    encodeURIComponent(place);

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error("Location search is temporarily unavailable. Please try again shortly.");
  }
  const data = await res.json();
  if (!data.length) return null;

  const result = {
    lat: parseFloat(data[0].lat),
    lon: parseFloat(data[0].lon),
    displayName: data[0].display_name,
  };
  geocodeCache.set(key, result);
  return result;
}

// --- H3 grid helpers -----------------------------------------------------

// H3 cell indexes are 64-bit and exceed JS's safe integer range (2^53).
// We keep them as BigInt and interpolate them as literal integers directly
// into the SQL text, never through a bound parameter that could coerce
// them to a lossy JS Number.
function hexCellToDecimalString(h3HexIndex) {
  return BigInt("0x" + h3HexIndex).toString();
}

function cellsAroundLocation(lat, lon) {
  const centerCell = h3.latLngToCell(lat, lon, RESOLUTION);
  const ring = h3.gridDisk(centerCell, SEARCH_RING);
  return ring.map(hexCellToDecimalString);
}

// --- data lookup ------------------------------------------------------

async function findSpeciesNear(lat, lon) {
  const worker = await getDbWorker();
  const cellIds = cellsAroundLocation(lat, lon);

  const cellRows = await worker.db.query(
    `SELECT species_json
     FROM cell_species
     WHERE h3_cell IN (${cellIds.join(",")})`
  );

  // Merge species across the returned cells:
  // sum occurrence counts and keep the most recent sighting year.
  const merged = new Map();

  for (const row of cellRows) {
    const entries = JSON.parse(row.species_json);

    for (const entry of entries) {
      const existing = merged.get(entry.id);

      if (existing) {
        existing.count += entry.n;
        if (entry.y && (!existing.year || entry.y > existing.year)) {
          existing.year = entry.y;
        }
      } else {
        merged.set(entry.id, { count: entry.n, year: entry.y || null });
      }
    }
  }

  if (merged.size === 0) return [];

  const plantIds = [...merged.keys()];

  const [speciesRows, dyeRows] = await Promise.all([
    worker.db.query(
      `SELECT
         plant_id,
         scientific_name,
         common_name,
         family,
         source_url,
         dye_rating,
         gbif_image_url,
         gbif_image_thumbnail_url,
         gbif_image_credit,
         gbif_image_license
       FROM species
       WHERE plant_id IN (${plantIds.join(",")})`
    ),

    worker.db.query(
      `SELECT
         plant_id,
         part,
         colour,
         mordant,
         preparation,
         description
       FROM dye_details
       WHERE plant_id IN (${plantIds.join(",")})`
    ),
  ]);

  const detailsByPlant = new Map();

  for (const row of dyeRows) {
    if (!detailsByPlant.has(row.plant_id)) {
      detailsByPlant.set(row.plant_id, []);
    }
    detailsByPlant.get(row.plant_id).push(row);
  }

  const results = speciesRows.map((s) => ({
    ...s,
    occurrenceCount: merged.get(s.plant_id).count,
    lastSeenYear: merged.get(s.plant_id).year,
    details: detailsByPlant.get(s.plant_id) || [],
    randomFactor: Math.random(),
  }));

  sortResults(results);

  return results;
}

/* -----------------------------
   Text helpers
----------------------------- */

function cleanText(text) {
  return (text || "").replace(/\s+/g, " ").replace(/\s+\./g, ".").trim();
}

function splitValues(value) {
  return (value || "")
    .split(/[;,]/)
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

function humanizePart(part) {
  const labels = {
    bark: "Bark",
    leaf: "Leaves",
    leaves: "Leaves",
    root: "Roots",
    flower: "Flowers",
    fruit: "Fruit",
    seed: "Seeds",
    shoot: "Shoots",
    stem: "Stems",
    "whole plant": "Whole plant",
    wood: "Wood",
    berry: "Berries",
    berries: "Berries",
    heartwood: "Heartwood",
    rhizome: "Rhizomes",
    hull: "Hulls",
    other: "Not specified",
  };

  return splitValues(part)
    .map((p) => labels[p] || p.charAt(0).toUpperCase() + p.slice(1))
    .join(" + ");
}

function humanizeMordant(mordant) {
  return splitValues(mordant).join(" · ");
}

/* -----------------------------
   Colour name → CSS colour
----------------------------- */

// theferns.info dye colour descriptions are free text (e.g. "yellow-brown",
// "brown/tan", "pinkish red"). We resolve them to a representative CSS
// colour by keyword matching, falling back to a neutral tan.
const COLOUR_KEYWORDS = [
  ["black", "#2b2620"],
  ["grey", "#8c8478"],
  ["gray", "#8c8478"],
  ["silver", "#b9b3a6"],
  ["white", "#f2ede2"],
  ["cream", "#f0e4c4"],
  ["gold", "#cf9c2e"],
  ["yellow", "#e0b93b"],
  ["orange", "#d97e2b"],
  ["rust", "#a5522c"],
  ["red", "#b23a34"],
  ["pink", "#d98aa0"],
  ["magenta", "#b23a7c"],
  ["purple", "#6c4a8e"],
  ["violet", "#7a5ba6"],
  ["lavender", "#9b8bc4"],
  ["blue", "#3c6e9e"],
  ["indigo", "#2f3a6e"],
  ["teal", "#2f7d78"],
  ["green", "#5c7a3a"],
  ["olive", "#767a3a"],
  ["khaki", "#a89968"],
  ["tan", "#c8a06a"],
  ["fawn", "#c8a06a"],
  ["beige", "#d9c6a0"],
  ["brown", "#7a5230"],
  ["chestnut", "#6b3d24"],
  ["mahogany", "#5c2e1e"],
  ["cinnamon", "#8a5a2e"],
  ["copper", "#a9662f"],
  ["bronze", "#8a6220"],
  ["maroon", "#6e2a2a"],
];

const FALLBACK_COLOUR = "#c8a06a";

function resolveColour(colourText) {
  const text = (colourText || "").toLowerCase();
  for (const [keyword, hex] of COLOUR_KEYWORDS) {
    if (text.includes(keyword)) return hex;
  }
  return FALLBACK_COLOUR;
}

function getDistinctColours(details) {
  const seen = new Map(); // hex -> original label, keeps first label per hex

  for (const detail of details || []) {
    if (!detail.colour) continue;
    const hex = resolveColour(detail.colour);
    if (!seen.has(hex)) {
      seen.set(hex, cleanText(detail.colour));
    }
  }

  return [...seen.entries()].map(([hex, label]) => ({ hex, label }));
}

/* -----------------------------
   Yarn swatch (twisted thread sample)
----------------------------- */

// Builds one sinusoidal strand path, vertically, inside a size×size box.
function buildYarnStrandPath(size, amplitude, periods, phase, steps) {
  let d = "";
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * size;
    const x = size / 2 + amplitude * Math.sin((t / size) * periods * 2 * Math.PI + phase);
    d += (i === 0 ? "M " : "L ") + x.toFixed(1) + " " + t.toFixed(1) + " ";
  }
  return d.trim();
}

// Renders a small "yarn sample" swatch: up to 3 twisted strands, each in
// one of the distinct dye colours found for the species. With a single
// colour it reads as one wavy thread; with 2–3 it reads as a twisted cord.
function renderYarnSwatch(colours, size = 72) {
  if (!colours.length) return null;

  // Usiamo al massimo 3 colori distinti, come nel campione tessile.
  const palette = colours.slice(0, 3).map(c => c.hex);

  // Se abbiamo un solo colore, tutti i filamenti saranno dello stesso colore.
  // Con 2 colori li alterniamo.
  // Con 3 colori creiamo una sequenza più simile a un piccolo campione.
  const threadColours = [
    palette[0],
    palette[1] || palette[0],
    palette[2] || palette[0],
    palette[1] || palette[0],
    palette[0]
  ];

  return `
    <svg
      viewBox="215 350 165 145"
      width="${size}"
      height="${size}"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Yarn sample showing the natural dye colours"
      preserveAspectRatio="xMidYMid meet"
    >

      <!-- Sample holder / outline -->
      <g
        fill="none"
        stroke="#9b6b84"
        stroke-width="2"
        stroke-miterlimit="10"
        opacity="1"
      >
        <polyline points="
          298,364.4
          227.9,364.4
          227.9,413.3
          255.6,421.4
          227.9,431.2
          227.9,478.4
          298,478.4
        "/>

        <polyline points="
          298,478.4
          368.1,478.4
          368.1,429.4
          340.4,421.4
          368.1,411.6
          368.1,364.4
          298,364.4
        "/>
      </g>

      <!-- Subtle yarn shadow -->
      <g
        fill="none"
        stroke="#000"
        stroke-width="7"
        stroke-linecap="round"
        opacity="0.10"
        transform="translate(0 3)"
      >
        <path d="
          M254.3,422.9
          c4.8,4.3,10.7,8.9,17,10.6
          c4.4,1.2,9.6,-0.1,14,-0.8
          c14.7,-2.1,29.3,-4.7,43.9,-7.3
          c3.9,-0.7,7.8,-1.4,11.6,-2.1
        "/>

        <path d="
          M257.2,422.1
          c1.2,-4.1,3.8,-8.1,7.1,-10.8
          c5.8,-4.8,13,-4.3,19.9,-3.2
          c15,2.5,29.7,7,44.2,11.5
        "/>
      </g>

      <!-- Yarn strands -->
      <g>
        <path
          d="M254.3,422.9c4.8,4.3,10.7,8.9,17,10.6c4.4,1.2,9.6,-0.1,14,-0.8c14.7,-2.1,29.3,-4.7,43.9,-7.3c3.9,-0.7,7.8,-1.4,11.6,-2.1c2.2,-0.4,1.3,-3.7,-0.9,-3.3c-9.6,1.7,-19.1,3.4,-28.7,5c-7.4,1.3,-14.7,2.5,-22.1,3.6c-4.6,0.7,-9.3,1.7,-14,1.8c-4,0.1,-7.9,-2.3,-11.1,-4.5c-2.5,-1.7,-5,-3.5,-7.3,-5.6C255.1,419,252.7,421.4,254.3,422.9Z"
          fill="${threadColours[0]}"
        />

        <path
          d="M257.2,422.1c1.2,-4.1,3.8,-8.1,7.1,-10.8c5.8,-4.8,13,-4.3,19.9,-3.2c15,2.5,29.7,7,44.2,11.5c3.9,1.2,7.7,2.4,11.6,3.7c2.1,0.7,3,-2.6,0.9,-3.3c-11,-3.7,-22.2,-7,-33.4,-10c-7.8,-2.1,-15.7,-4.1,-23.7,-5.4c-7.2,-1.1,-14.5,-1.3,-20.7,3.3c-4.3,3.2,-7.8,8.1,-9.2,13.3C253.3,423.3,256.6,424.3,257.2,422.1Z"
          fill="${threadColours[1]}"
        />

        <path
          d="M256,423.3c9.8,-3.1,19.6,-5.9,29.5,-8.6c6.4,-1.7,12.9,-3.4,19.4,-4.5c6.6,-1.1,12.5,0.9,18.5,3.7c5.6,2.6,11,5.7,16.1,9.1c1.8,1.2,3.6,-1.7,1.7,-3c-4.5,-3,-9.3,-5.8,-14.1,-8.2c-6.1,-3,-12.9,-6.1,-19.8,-5.4c-6.2,0.6,-12.3,2.2,-18.4,3.8c-7.3,1.8,-14.5,3.9,-21.7,6c-4.1,1.2,-8.2,2.4,-12.2,3.7C253,420.7,253.9,424,256,423.3Z"
          fill="${threadColours[2]}"
        />

        <path
          d="M255.1,423.3c10.5,2.1,21,4.2,31.5,6c6.5,1.2,13,2.3,19.5,3.1c5.8,0.7,11,-0.4,16.5,-2.2c6.3,-2,12.6,-4.5,18.7,-7.1c2,-0.9,0.3,-3.9,-1.7,-3c-5,2.2,-10.1,4.2,-15.3,5.9c-5.6,1.9,-11.1,3.7,-17.1,3.1c-13.2,-1.5,-26.3,-4.3,-39.4,-6.8c-3.9,-0.8,-7.9,-1.5,-11.8,-2.3C253.9,419.6,252.9,422.9,255.1,423.3Z"
          fill="${threadColours[3]}"
        />

        <path
          d="M255.6,423.4c14,-0.1,27.6,-4.2,41.6,-4.6c6.8,-0.2,13.8,1.3,20.5,2.2c7.5,1.1,15.2,2.3,22.8,2.4c2.2,0,2.2,-3.4,0,-3.5c-7.9,-0.1,-15.7,-1.4,-23.5,-2.5c-6.5,-0.9,-13.2,-2.3,-19.8,-2.1c-13.9,0.4,-27.6,4.5,-41.6,4.6C253.3,419.9,253.3,423.4,255.6,423.4Z"
          fill="${threadColours[4]}"
        />
      </g>

      <!-- Fine highlight, to make the yarn feel slightly fibrous -->
      <g
        fill="none"
        stroke="#ffffff"
        stroke-width="1.8"
        stroke-linecap="round"
        opacity="0.22"
      >
        <path d="M257,421.5 C270,427 285,425 302,421"/>
        <path d="M258,420 C275,414 292,411 310,417"/>
      </g>

    </svg>
  `;
}

function renderYarnDecoration() {
  const colours = [
    "#7b5e3b",
    "#b8893c",
    "#c8a06a",
    "#8f9a58",
    "#a85c3a",
    "#6f7f91",
    "#9b6b84",
    "#d1b35a",
    "#8b7355",
    "#a66a4c",
    "#78875a",
    "#b58b57"
  ];

  const samples = Array.from(
    document.querySelectorAll(".yarn-decoration")
  );

  if (!samples.length) return "";

  const container = samples[0];
  const width = container.clientWidth || 600;
  const sampleWidth = 54;
  const count = Math.ceil(width / sampleWidth) + 1;
  const shuffled = [...colours].sort(() => Math.random() - 0.5);

  return `
  <div class="yarn-decoration__samples">
    ${Array.from({ length: count }, (_, i) => {
    const colour = shuffled[i % shuffled.length];

    return `
      <svg
        class="yarn-decoration__sample"
        viewBox="0 0 114 140"
        xmlns="http://www.w3.org/2000/svg"
        preserveAspectRatio="xMidYMid meet"
        style="color:${colour}"
      >

        <g
          fill="none"
          stroke="#9b6b84"
          stroke-width="1"
          stroke-miterlimit="10"
        >
          <polyline points="
            114,70.1
            114,0
            65.1,0
            57,27.7
            47.2,0
            0,0
            0,70.1
          "/>

          <polyline points="
            0,70.1
            0,140.2
            49,140.2
            57,112.5
            66.8,140.2
            114,140.2
            114,70.1
          "/>
        </g>

        <path
          fill="${colour}"
          d="M55.5,26.4c-4.3,4.8-8.9,10.7-10.6,17c-1.2,4.4,0.1,9.6,0.8,14c2.1,14.7,4.7,29.3,7.3,43.9c0.7,3.9,1.4,7.8,2.1,11.6c0.4,2.2,3.7,1.3,3.3-0.9c-1.7-9.6-3.4-19.1-5-28.7c-1.3-7.4-2.5-14.7-3.6-22.1c-0.7-4.6-1.7-9.3-1.8-14c-0.1-4,2.3-7.9,4.5-11.1c1.7-2.5,3.5-5,5.6-7.3C59.4,27.2,57,24.8,55.5,26.4L55.5,26.4z"
        />

        <path
          fill="${colour}"
          d="M56.3,29.3c4.1,1.2,8.1,3.8,10.8,7.1c4.8,5.8,4.3,13,3.2,19.9c-2.5,15-7,29.7-11.5,44.2c-1.2,3.9-2.4,7.7-3.7,11.6c-0.7,2.1,2.6,3,3.3,0.9c3.7-11,7-22.2,10-33.4c2.1-7.8,4.1-15.7,5.4-23.7c1.1-7.2,1.3-14.5-3.3-20.7c-3.2-4.3-8.1-7.8-13.3-9.2C55.1,25.4,54.1,28.7,56.3,29.3L56.3,29.3z"
        />

        <path
          fill="${colour}"
          d="M55.1,28.1c3.1,9.8,5.9,19.6,8.6,29.5c1.7,6.4,3.4,12.9,4.5,19.4c1.1,6.6-0.9,12.5-3.7,18.5c-2.6,5.6-5.7,11-9.1,16.1c-1.2,1.8,1.7,3.6,3,1.7c3-4.5,5.8-9.3,8.2-14.1c3-6.1,6.1-12.9,5.4-19.8c-0.6-6.2-2.2-12.3-3.8-18.4c-1.8-7.3-3.9-14.5-6-21.7c-1.2-4.1-2.4-8.2-3.7-12.2C57.7,25.1,54.4,26,55.1,28.1L55.1,28.1z"
        />

        <path
          fill="${colour}"
          d="M55.1,27.2c-2.1,10.5-4.2,21-6,31.5c-1.2,6.5-2.3,13-3.1,19.5c-0.7,5.8,0.4,11,2.2,16.5c2,6.3,4.5,12.6,7.1,18.7c0.9,2,3.9,0.3,3-1.7c-2.2-5-4.2-10.1-5.9-15.3c-1.9-5.6-3.7-11.1-3.1-17.1c1.5-13.2,4.3-26.3,6.8-39.4c0.8-3.9,1.5-7.9,2.3-11.8C58.8,26,55.5,25,55.1,27.2L55.1,27.2z"
        />

        <path
          fill="${colour}"
          d="M55,27.7c0.1,14,4.2,27.6,4.6,41.6c0.2,6.8-1.3,13.8-2.2,20.5c-1.1,7.5-2.3,15.2-2.4,22.8c0,2.2,3.4,2.2,3.5,0c0.1-7.9,1.4-15.7,2.5-23.5c0.9-6.5,2.3-13.2,2.1-19.8c-0.4-13.9-4.5-27.6-4.6-41.6C58.5,25.4,55,25.4,55,27.7L55,27.7z"
        />

      </svg>
    `;
  }).join("")}
  </div>
`;
}

function updateYarnDecoration() {
  const yarnDecoration = document.querySelector(".yarn-decoration");

  if (!yarnDecoration) return;

  yarnDecoration.innerHTML = renderYarnDecoration();
}

window.addEventListener("DOMContentLoaded", updateYarnDecoration);
window.addEventListener("resize", updateYarnDecoration);

/* -----------------------------
   Dye-detail grouping by part
----------------------------- */

function groupDetailsByPart(details) {
  const groups = new Map();

  for (const detail of details || []) {
    const parts = splitValues(detail.part);
    const partKey = parts.length ? parts.join(" + ") : "other";

    if (!groups.has(partKey)) groups.set(partKey, []);
    groups.get(partKey).push(detail);
  }

  return groups;
}

/* -----------------------------
   Ranking
----------------------------- */

function getRankingScore(species) {
  const rating = Number(species.dye_rating) || 0;
  const occurrence = Math.max(0, Number(species.occurrenceCount) || 0);
  const colours = getDistinctColours(species.details);

  /*
   * 1. DYE RATING
   * Higher "Other Uses Rating" (proxy for dye usefulness) -> lower penalty.
   */
  const ratingScore = Math.max(0, 5 - rating) * 1.5;

  /*
   * 2. RARITY — favour species that are less common in the dataset,
   * so the same handful of ubiquitous species don't dominate every result.
   */
  const rarityScore = 4 / Math.sqrt(occurrence + 1);

  /*
   * 3. GEOGRAPHICAL PRESENCE — but confirmed local presence still counts.
   */
  const frequencyScore = 0.35 * Math.log1p(occurrence);

  /*
   * 4. COLOUR DIVERSITY — a plant yielding several distinct colours is
   * more interesting for a dyer than one that only gives a single shade.
   */
  const colourDiversityBonus = Math.min(colours.length, 4) * 0.9;

  /*
   * 5. RANDOMIZATION — keeps results from feeling too static across visits.
   */
  const randomBonus = (species.randomFactor ?? 0.5) * 1.2;

  return ratingScore + rarityScore + frequencyScore + colourDiversityBonus + randomBonus;
}

function sortResults(results) {
  return results.sort((a, b) => {
    const scoreDiff = getRankingScore(b) - getRankingScore(a);
    if (Math.abs(scoreDiff) > 0.001) return scoreDiff;
    return (b.occurrenceCount || 0) - (a.occurrenceCount || 0);
  });
}

/* -----------------------------
   Compact part pills (e.g. "Root + bark + stem ●")
----------------------------- */

function buildPillTitle(partDetails) {
  // Full detail (colour name, mordant, preparation) surfaces as a native
  // tooltip on the pill, so nothing is lost by compacting the display.
  const lines = [];
  const seen = new Set();

  for (const detail of partDetails) {
    const bits = [cleanText(detail.colour) || "colour unspecified"];
    const mordant = humanizeMordant(detail.mordant);
    if (mordant) bits.push(`mordant: ${mordant}`);
    if (detail.preparation) bits.push(cleanText(detail.preparation));

    const line = bits.join(" · ");
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }

  return lines.join("\n");
}

function renderPartPills(details) {
  const container = document.createElement("div");
  container.className = "part-pills";

  const groups = groupDetailsByPart(details);

  for (const [partKey, partDetails] of groups.entries()) {
    const pill = document.createElement("span");
    pill.className = "part-pill";
    pill.title = buildPillTitle(partDetails);

    const label = document.createElement("span");
    label.className = "part-pill__label";
    label.textContent = humanizePart(partKey);
    pill.appendChild(label);

    const groupColours = getDistinctColours(partDetails);

    for (const c of groupColours) {
      const dot = document.createElement("span");
      dot.className = "part-pill__dot";
      dot.style.backgroundColor = c.hex;
      pill.appendChild(dot);
    }

    container.appendChild(pill);
  }

  return container;
}

// --- rendering ----------------------------------------------------------

function renderResults(place, species, page = 1) {
  resultsEl.innerHTML = "";

  currentSpecies = species || [];
  currentPlace = place;
  currentPage = page;

  if (currentSpecies.length === 0) {
    resultsEl.innerHTML = `
      <p class="result-meta">
        No natural dye species have been recorded near
        ${escapeHtml(place)}
        yet in this dataset.
        That doesn't mean nothing grows there. GBIF's coverage varies by region and the results are limited to Europe.
      </p>
    `;
    return;
  }

  const totalResults = currentSpecies.length;
  const totalPages = Math.ceil(totalResults / PAGE_SIZE);
  currentPage = Math.max(1, Math.min(currentPage, totalPages));

  const start = (currentPage - 1) * PAGE_SIZE;
  const end = start + PAGE_SIZE;

  const visibleResults = currentSpecies.slice(start, end);
  preloadSpeciesImages(visibleResults);

  const meta = document.createElement("p");
  meta.className = "result-meta";

  meta.textContent =
    totalPages > 1
      ? `Showing ${start + 1}–${Math.min(end, totalResults)} of ${totalResults} dye species recorded near ${place}.`
      : `${totalResults} dye species recorded near ${place}.`;

  resultsEl.appendChild(meta);

  for (const s of visibleResults) {
    const card = document.createElement("article");
    card.className = "species";

    if (s.gbif_image_thumbnail_url) {
      setupSpeciesImageHover(card, s);
      card.dataset.imageThumbnail = s.gbif_image_thumbnail_url;
      card.dataset.imageCredit = s.gbif_image_credit || "";
      card.dataset.imageLicense = s.gbif_image_license || "";
      card.dataset.imageAlt = s.scientific_name || s.common_name || "";
    }

    const colours = getDistinctColours(s.details);

    if (colours.length) {
      const swatchBox = document.createElement("div");
      swatchBox.className = "species__swatch";
      swatchBox.innerHTML = renderYarnSwatch(colours) || "";
      card.appendChild(swatchBox);
    }

    const body = document.createElement("div");
    body.className = "species__body";

    const nameBlock = document.createElement("div");

    const name = document.createElement("h3");
    name.className = "species__name";
    name.textContent = s.common_name || s.scientific_name;
    nameBlock.appendChild(name);

    const sci = document.createElement("p");
    sci.className = "species__sci";
    sci.textContent = s.common_name
      ? `${s.scientific_name}${s.family ? " · " + s.family : ""}`
      : s.family || "";
    nameBlock.appendChild(sci);

    body.appendChild(nameBlock);

    if (s.details.length) {
      body.appendChild(renderPartPills(s.details));
    }

    if (s.source_url) {
      const link = document.createElement("a");
      link.className = "species__link";
      link.href = s.source_url;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "Full profile on Plants For A Future →";
      body.appendChild(link);
    }

    card.appendChild(body);

    resultsEl.appendChild(card);
  }

  if (totalPages > 1) {
    resultsEl.appendChild(renderPagination(totalPages));
  }

  if (window.innerWidth <= 480) {
    requestAnimationFrame(() => setupMobileSpeciesImageObserver());
  }
}

function preloadSpeciesImages(species) {
  for (const s of species.slice(0, 5)) {
    const url = s.gbif_image_thumbnail_url;
    if (!url) continue;
    const img = new Image();
    img.src = url;
  }
}

function renderPagination(totalPages) {
  const nav = document.createElement("nav");
  nav.className = "pagination";
  nav.setAttribute("aria-label", "Results pagination");

  const previous = document.createElement("button");
  previous.type = "button";
  previous.className = "pagination__button";
  previous.textContent = "← Previous";
  previous.disabled = currentPage === 1;
  previous.addEventListener("click", () => {
    if (currentPage > 1) {
      renderResults(currentPlace, currentSpecies, currentPage - 1);
      scrollToResults();
    }
  });
  nav.appendChild(previous);

  const pages = getPaginationPages(currentPage, totalPages);

  for (const page of pages) {
    if (page === "...") {
      const ellipsis = document.createElement("span");
      ellipsis.className = "pagination__ellipsis";
      ellipsis.textContent = "…";
      nav.appendChild(ellipsis);
      continue;
    }

    const pageButton = document.createElement("button");
    pageButton.type = "button";
    pageButton.className = "pagination__button";
    pageButton.textContent = page;

    if (page === currentPage) {
      pageButton.classList.add("is-active");
      pageButton.setAttribute("aria-current", "page");
    }

    pageButton.addEventListener("click", () => {
      renderResults(currentPlace, currentSpecies, page);
      scrollToResults();
    });

    nav.appendChild(pageButton);
  }

  const next = document.createElement("button");
  next.type = "button";
  next.className = "pagination__button";
  next.textContent = "Next →";
  next.disabled = currentPage === totalPages;
  next.addEventListener("click", () => {
    if (currentPage < totalPages) {
      renderResults(currentPlace, currentSpecies, currentPage + 1);
      scrollToResults();
    }
  });
  nav.appendChild(next);

  return nav;
}

function getPaginationPages(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);

  const pages = [1];
  if (current > 4) pages.push("...");

  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  for (let i = start; i <= end; i++) pages.push(i);

  if (current < total - 3) pages.push("...");
  pages.push(total);

  return pages;
}

// Warm up the DB worker as soon as the page loads, so the first search
// doesn't pay the WASM initialization cost.
getDbWorker().catch((err) => console.error("DB init failed:", err));
