import type {
  BackorderDecisionResult,
  CantFindReason,
  CantFindRequest,
  CreateReturnRequest,
  CreateReturnResult,
  RelatedReturns,
  ReturnableLine,
  ReturnLink,
  LocationOption,
  Picking,
  PickingLine,
  PickLocationOptions,
  PickingStatusFilter,
  PickingTypeGroup,
  ScanResult,
  ScanRules,
  ValidatePickingResult,
} from "@khanico/shared";
import { apiErrorMessage, apiGet, apiPost } from "../lib/api-client";
import { HidScanner } from "../lib/scanner/hid-scanner";
import { createCameraScanner, type CameraScanner } from "../lib/scanner/camera-scanner";
import { icon } from "../lib/icons";
import { transferTileBody } from "../lib/transfer-tile";
import { openProductInfoModal } from "./product-info-modal";
import { openBinPicker, type BinPicker } from "./bin-picker-modal";
import { partNumberHtml, splitProductDisplayName } from "../lib/part-number";

/** Part number chip for a line, when Odoo's display name carries one. */
function lineCodeHtml(displayName: string): string {
  const { code } = splitProductDisplayName(displayName);
  return code ? `<div class="line-part-number">${partNumberHtml(code)}</div>` : "";
}

function escapeHtml(value: string): string {
  const div = document.createElement("div");
  div.textContent = value;
  return div.innerHTML;
}

function navigateTo(path: string) {
  window.location.hash = path;
}

export function mountPickingRoute(root: HTMLElement, segments: string[]) {
  const [typeId, pickingId] = segments;
  if (!typeId) {
    loadCategoryList(root);
  } else if (!pickingId) {
    loadPickingListByTypeId(root, Number(typeId));
  } else {
    loadPickingDetailById(root, Number(typeId), Number(pickingId));
  }
}

/** Completed/cancelled transfers show when they finished; anything still open shows its scheduled date. */
function pickingDisplayDate(p: Picking): string | null {
  return p.dateDone ?? p.scheduledDate;
}

/** Warning above the lines when khanico_pick_main_first flags products as short in / not from Main. */
function renderPickMainFirstBanner(lines: PickingLine[]): string {
  const count = (filter: (l: PickingLine) => boolean) => new Set(lines.filter(filter).map((l) => l.productId)).size;
  const toSelect = count((l) => Boolean(l.needsLocation));
  if (toSelect > 0) {
    return `<div class="pick-warning">${toSelect} product${toSelect === 1 ? " is" : "s are"} short in Main.
      Tap "Select location" on the line to take the rest from elsewhere, or validate to backorder it.</div>`;
  }
  const notMain = count((l) => Boolean(l.pickStatus));
  if (notMain > 0) {
    return `<div class="pick-warning">${notMain} product${notMain === 1 ? " is" : "s are"} not (fully) in Main.
      Check the locations on ${notMain === 1 ? "that line" : "those lines"} before picking.</div>`;
  }
  return "";
}

/** Transfer detail header: source document, partner, date, and source → destination location. */
function renderPickingHeaderMeta(picking: Picking): string {
  const dateLabel = picking.dateDone ? "Done" : "Scheduled";
  return `
      <div class="picking-header-meta muted">
        <div>Source: ${escapeHtml(picking.origin ?? "—")} · ${escapeHtml(picking.partnerName ?? "—")}</div>
        <div>${dateLabel}: ${escapeHtml(formatDateTime(pickingDisplayDate(picking)))}</div>
        <div>${escapeHtml(picking.locationName ?? "—")} → ${escapeHtml(picking.locationDestName ?? "—")}</div>
        <div data-related-returns></div>
      </div>`;
}

function returnLinkHtml(link: ReturnLink): string {
  return `<a href="#/picking/${link.pickingTypeId}/${link.id}">${escapeHtml(link.name)}</a>
    <span class="state-pill state-${escapeHtml(link.state)}">${escapeHtml(STATE_LABELS[link.state] ?? link.state)}</span>`;
}

/** "Return of …" on a return, "Returned in …" on a transfer that has returns; each links to the other transfer. */
async function showRelatedReturns(root: HTMLElement, picking: Picking) {
  let related: RelatedReturns;
  try {
    related = await apiGet<RelatedReturns>(`/pickings/${picking.id}/related-returns`);
  } catch {
    return; // only extra info: the transfer itself still works without it
  }
  const slot = root.querySelector<HTMLElement>("[data-related-returns]");
  if (!slot) return;
  slot.innerHTML = [
    related.returnOf ? `<div class="related-return">Return of ${returnLinkHtml(related.returnOf)}</div>` : "",
    related.returns.length
      ? `<div class="related-return">Returned in ${related.returns.map(returnLinkHtml).join(", ")}</div>`
      : "",
  ].join("");
}

function renderPickingRow(p: Picking): string {
  return `
    <div class="result-row" data-picking-id="${p.id}">
      <div class="product-card-top">
        <strong>${escapeHtml(p.name)}</strong>
        <span class="state-pill state-${escapeHtml(p.state)}">${escapeHtml(STATE_LABELS[p.state] ?? p.state)}</span>
      </div>
      <div class="product-meta">
        <span>${escapeHtml(p.origin ?? "—")}</span>
        <span>${escapeHtml(p.partnerName ?? "—")}</span>
      </div>
      <div class="muted">${escapeHtml(formatDateTime(pickingDisplayDate(p)))}</div>
    </div>`;
}

/**
 * Shows the move's "Description of Picking" on pack-step transfers (WH/PACK/…), and on lines that
 * came from a purchase order, where it carries the PO line's description — styled like the sale
 * order description (x_studio_desc_on_order). Skipped when it only repeats the product name.
 */
function renderPickingDescription(picking: Picking, line: PickingLine): string {
  if (line.purchaseDescription) {
    if (line.purchaseDescription.trim() === line.productDescription?.trim()) return "";
    return `<div class="line-description line-picking-description">${escapeHtml(line.purchaseDescription)}</div>`;
  }
  const description = line.pickingDescription?.trim();
  if (!description || !picking.name.startsWith("WH/PACK")) return "";
  return `<div class="line-picking-description">${escapeHtml(description)}</div>`;
}

async function loadCategoryList(root: HTMLElement) {
  root.innerHTML = `<section class="page"><p class="muted loading">Loading transfer types…</p></section>`;

  let groups: PickingTypeGroup[] = [];
  try {
    groups = await apiGet<PickingTypeGroup[]>("/pickings/grouped");
  } catch {
    root.innerHTML = `<section class="page"><p class="error">Failed to load transfer types.</p></section>`;
    return;
  }

  root.innerHTML = `
    <section class="page">
      <h2>Transfers</h2>
      <input
        id="transfer-search-input"
        type="search"
        placeholder="Search by transfer #, source doc, or name"
        autocomplete="off"
      />
      <div id="category-results" class="task-tiles"></div>
      <div id="search-results" class="results hidden"></div>
    </section>
  `;

  const searchInput = root.querySelector<HTMLInputElement>("#transfer-search-input")!;
  const categoryResultsEl = root.querySelector<HTMLDivElement>("#category-results")!;
  const searchResultsEl = root.querySelector<HTMLDivElement>("#search-results")!;

  function renderCategories() {
    categoryResultsEl.innerHTML =
      groups
        .map(
          (g) => `
            <div class="task-tile" data-picking-type-id="${g.pickingTypeId}">${transferTileBody(g)}</div>`
        )
        .join("") || `<p class="muted">No open transfers.</p>`;

    categoryResultsEl.querySelectorAll<HTMLElement>("[data-picking-type-id]").forEach((row) => {
      row.addEventListener("click", () => {
        navigateTo(`/picking/${row.dataset.pickingTypeId}`);
      });
    });
  }

  function bindSearchResultClicks(pickings: Picking[]) {
    searchResultsEl.querySelectorAll<HTMLElement>("[data-picking-id]").forEach((row) => {
      row.addEventListener("click", () => {
        const picking = pickings.find((p) => p.id === Number(row.dataset.pickingId))!;
        navigateTo(`/picking/${picking.pickingTypeId}/${picking.id}`);
      });
    });
  }

  renderCategories();

  let debounce: ReturnType<typeof setTimeout> | undefined;
  searchInput.addEventListener("input", () => {
    const query = searchInput.value;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(async () => {
      if (!query.trim()) {
        categoryResultsEl.classList.remove("hidden");
        searchResultsEl.classList.add("hidden");
        return;
      }
      categoryResultsEl.classList.add("hidden");
      searchResultsEl.classList.remove("hidden");
      try {
        const pickings = await apiGet<Picking[]>(`/pickings?q=${encodeURIComponent(query)}`);
        searchResultsEl.innerHTML =
          pickings.map(renderPickingRow).join("") || `<p class="muted">No matching transfers.</p>`;
        bindSearchResultClicks(pickings);
      } catch {
        searchResultsEl.innerHTML = `<p class="error">Search failed.</p>`;
      }
    }, 250);
  });
}

const STATUS_FILTERS: { value: PickingStatusFilter; label: string }[] = [
  { value: "ready", label: "Ready" },
  { value: "waiting", label: "Waiting" },
  { value: "done", label: "Done" },
  { value: "all", label: "All" },
];

/** Odoo's own names for transfer states, as shown in its Inventory app. */
const STATE_LABELS: Record<string, string> = {
  draft: "Draft",
  waiting: "Waiting Another Operation",
  confirmed: "Waiting",
  assigned: "Ready",
  done: "Done",
  cancel: "Cancelled",
};

/** Ready/Waiting tabs filter the open transfers already loaded with the group; Done/All are fetched. */
function filterOpenPickings(pickings: Picking[], status: PickingStatusFilter): Picking[] {
  if (status === "ready") return pickings.filter((p) => p.state === "assigned");
  if (status === "waiting") return pickings.filter((p) => p.state !== "assigned");
  return pickings;
}

async function loadPickingListByTypeId(root: HTMLElement, pickingTypeId: number) {
  root.innerHTML = `<section class="page"><p class="muted loading">Loading…</p></section>`;

  let groups: PickingTypeGroup[] = [];
  try {
    groups = await apiGet<PickingTypeGroup[]>("/pickings/grouped");
  } catch {
    root.innerHTML = `<section class="page"><p class="error">Failed to load transfers.</p></section>`;
    return;
  }

  const group = groups.find((g) => g.pickingTypeId === pickingTypeId);
  if (!group) {
    root.innerHTML = `<section class="page"><p class="error">Transfer type not found.</p></section>`;
    return;
  }

  loadPickingList(root, group);
}

function loadPickingList(root: HTMLElement, group: PickingTypeGroup) {
  root.innerHTML = `
    <section class="page">
      <button id="back-to-categories" type="button" class="link-btn">← Back to transfer types</button>
      <h2>${escapeHtml(group.pickingTypeName)}</h2>
      <div class="status-filter-row">
        ${STATUS_FILTERS.map((f) => {
          const count = f.value === "ready" ? group.readyCount : f.value === "waiting" ? group.waitingCount : null;
          return `<button type="button" class="status-filter-btn ${f.value === "ready" ? "active" : ""}" data-status="${
            f.value
          }">${f.label}${count !== null ? ` (${count})` : ""}</button>`;
        }).join("")}
      </div>
      <input
        id="group-search-input"
        type="search"
        placeholder="Search by transfer #, source doc, or name"
        autocomplete="off"
      />
      <div id="group-results" class="results"></div>
    </section>
  `;

  const searchInput = root.querySelector<HTMLInputElement>("#group-search-input")!;
  const resultsEl = root.querySelector<HTMLDivElement>("#group-results")!;
  const filterButtons = root.querySelectorAll<HTMLButtonElement>("[data-status]");

  let currentPickings: Picking[] = filterOpenPickings(group.pickings, "ready");
  let currentStatus: PickingStatusFilter = "ready";

  function renderInto(pickings: Picking[]) {
    resultsEl.innerHTML =
      pickings.map(renderPickingRow).join("") || `<p class="muted">No matching transfers.</p>`;

    resultsEl.querySelectorAll<HTMLElement>("[data-picking-id]").forEach((row) => {
      row.addEventListener("click", () => {
        navigateTo(`/picking/${group.pickingTypeId}/${row.dataset.pickingId}`);
      });
    });
  }

  function applySearch() {
    const query = searchInput.value.trim().toLowerCase();
    if (!query) {
      renderInto(currentPickings);
      return;
    }
    const filtered = currentPickings.filter(
      (p) =>
        p.name.toLowerCase().includes(query) ||
        (p.origin ?? "").toLowerCase().includes(query) ||
        (p.partnerName ?? "").toLowerCase().includes(query)
    );
    renderInto(filtered);
  }

  renderInto(currentPickings);

  root.querySelector<HTMLButtonElement>("#back-to-categories")!.addEventListener("click", () => {
    history.back();
  });

  searchInput.addEventListener("input", applySearch);

  filterButtons.forEach((btn) => {
    btn.addEventListener("click", async () => {
      const status = btn.dataset.status as PickingStatusFilter;
      if (status === currentStatus) return;
      currentStatus = status;
      filterButtons.forEach((b) => b.classList.toggle("active", b === btn));

      if (status === "ready" || status === "waiting") {
        currentPickings = filterOpenPickings(group.pickings, status);
        applySearch();
        return;
      }

      resultsEl.innerHTML = `<p class="muted loading">Loading…</p>`;
      try {
        currentPickings = await apiGet<Picking[]>(
          `/pickings?picking_type_id=${group.pickingTypeId}&status=${status}`
        );
        applySearch();
      } catch {
        resultsEl.innerHTML = `<p class="error">Failed to load transfers.</p>`;
      }
    });
  });
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso.replace(" ", "T") + "Z");
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

async function loadPickingDetailById(root: HTMLElement, pickingTypeId: number, pickingId: number) {
  root.innerHTML = `<section class="page"><p class="muted loading">Loading…</p></section>`;

  let groups: PickingTypeGroup[] = [];
  try {
    groups = await apiGet<PickingTypeGroup[]>("/pickings/grouped");
  } catch {
    root.innerHTML = `<section class="page"><p class="error">Failed to load transfer.</p></section>`;
    return;
  }

  const group = groups.find((g) => g.pickingTypeId === pickingTypeId);
  let picking = group?.pickings.find((p) => p.id === pickingId);

  if (!picking) {
    // Not in the pending set (e.g. already done/cancelled, or filtered) — fetch directly.
    try {
      const all = await apiGet<Picking[]>(`/pickings?picking_type_id=${pickingTypeId}&status=all`);
      picking = all.find((p) => p.id === pickingId);
    } catch {
      // fall through to not-found below
    }
  }

  if (!picking) {
    root.innerHTML = `<section class="page"><p class="error">Transfer not found.</p></section>`;
    return;
  }

  mountPickingDetail(root, picking);
}

/** States where Odoo hasn't reserved stock yet, so the transfer has no move lines to scan against. */
const NOT_READY_STATES = ["draft", "waiting", "confirmed"];

function renderStatusBanner(picking: Picking): string {
  if (NOT_READY_STATES.includes(picking.state)) {
    const detail =
      picking.state === "waiting"
        ? "Waiting on another operation to finish first."
        : picking.state === "draft"
          ? "This transfer is still a draft."
          : "Waiting for stock to be reserved.";
    return `
      <div class="completed-banner waiting">
        <div class="completed-icon">${icon("clock")}</div>
        <div>
          <div class="completed-title">Not ready yet</div>
          <div class="completed-detail">${detail} You can see what's coming, but it can't be picked until it's Ready.</div>
        </div>
      </div>`;
  }
  const isCancelled = picking.state === "cancel";
  return `
    <div class="completed-banner ${isCancelled ? "cancelled" : ""}">
      <div class="completed-icon">${isCancelled ? icon("x") : icon("check")}</div>
      <div>
        <div class="completed-title">${isCancelled ? "Transfer cancelled" : "Validated"}</div>
        ${!isCancelled ? `<div class="completed-detail">${escapeHtml(formatDateTime(picking.dateDone))}</div>` : ""}
      </div>
    </div>`;
}

/**
 * Read-only view: done/cancelled transfers (their move lines), and transfers that aren't Ready
 * yet (their demand, since Odoo hasn't created move lines for them).
 */
async function mountReadOnlyPickingDetail(root: HTMLElement, picking: Picking) {
  root.innerHTML = `<section class="page"><p class="muted loading">Loading…</p></section>`;

  const notReady = NOT_READY_STATES.includes(picking.state);
  let lines: PickingLine[] = [];
  let loadFailed = false;
  try {
    lines = await apiGet<PickingLine[]>(`/pickings/${picking.id}/${notReady ? "demand" : "lines"}`);
  } catch {
    loadFailed = true;
  }

  root.innerHTML = `
    <section class="page">
      <button id="back-to-list" type="button" class="link-btn">← Back to list</button>
      <h2>${escapeHtml(picking.name)}</h2>
      ${renderPickingHeaderMeta(picking)}

      ${renderStatusBanner(picking)}
      <div id="return-action"></div>

      ${loadFailed ? `<p class="error">Failed to load this transfer's items.</p>` : ""}
      ${!loadFailed && lines.length === 0 ? `<p class="muted">No items on this transfer.</p>` : ""}
      <div class="order-lines">
        ${lines
          .map(
            (line) => `
              <div class="order-line-card picking-line-card ${notReady ? "" : "picked"}">
                <div class="picking-line-row">
                  <div>
                    <span class="line-name" data-info-line-id="${line.id}">${escapeHtml(splitProductDisplayName(line.productName).name)}</span>
                    ${lineCodeHtml(line.productName)}
                    ${
                      line.productDescription && line.productDescription !== line.productName
                        ? `<div class="line-description">${escapeHtml(line.productDescription)}</div>`
                        : ""
                    }
                    ${renderPickingDescription(picking, line)}
                    <div class="muted line-sl">SL ${escapeHtml(line.productSl ?? "—")}</div>
                    <div class="muted line-locations">${escapeHtml(line.locationName)} → ${escapeHtml(
          line.locationDestName
        )}</div>
                  </div>
                  <span class="stamp">${notReady ? line.requestedQty : line.quantity}</span>
                </div>
              </div>`
          )
          .join("")}
      </div>
    </section>
  `;

  root.querySelector<HTMLButtonElement>("#back-to-list")!.addEventListener("click", () => history.back());

  root.querySelectorAll<HTMLElement>("[data-info-line-id]").forEach((el) => {
    el.addEventListener("click", () => {
      const lineId = Number(el.dataset.infoLineId);
      const line = lines.find((l) => l.id === lineId)!;
      openProductInfoModal(line.productId, line.productName);
    });
  });

  void showRelatedReturns(root, picking);
  if (picking.state === "done") void offerReturn(root, picking);
}

/** Done deliveries: a "Return products" button for users the server lets create returns. */
async function offerReturn(root: HTMLElement, picking: Picking) {
  let lines: ReturnableLine[];
  try {
    lines = await apiGet<ReturnableLine[]>(`/pickings/${picking.id}/return`);
  } catch {
    return; // not a delivery, or this user can't create returns
  }
  const slot = root.querySelector<HTMLElement>("#return-action");
  if (!slot || !lines.some((l) => l.returnableQty > 0)) return;
  slot.innerHTML = `<button type="button" class="btn-secondary">Return products</button>`;
  slot.querySelector("button")!.addEventListener("click", () => mountReturnForm(root, picking, lines));
}

function mountReturnForm(root: HTMLElement, picking: Picking, lines: ReturnableLine[]) {
  const returnable = lines.filter((l) => l.returnableQty > 0);
  root.innerHTML = `
    <section class="page">
      <button id="back-to-transfer" type="button" class="link-btn">← Back to ${escapeHtml(picking.name)}</button>
      <h2>Return ${escapeHtml(picking.name)}</h2>
      ${renderPickingHeaderMeta(picking)}
      <p class="muted">Enter how many of each product come back. Leave 0 for products that aren't returned.</p>
      <div class="order-lines">
        ${returnable
          .map(
            (l) => `
              <div class="order-line-card picking-line-card">
                <div class="picking-line-row">
                  <div>
                    <span class="line-name">${escapeHtml(splitProductDisplayName(l.productName).name)}</span>
                    ${lineCodeHtml(l.productName)}
                    <div class="muted">Returnable: ${l.returnableQty} ${escapeHtml(l.uomName)}</div>
                  </div>
                  <input type="number" class="qty-input" data-return-move-id="${l.moveId}" value="0" min="0"
                    max="${l.returnableQty}" step="any" aria-label="Quantity to return" />
                </div>
              </div>`
          )
          .join("")}
      </div>
      <label for="return-reason">Return reason</label>
      <textarea id="return-reason" rows="3" placeholder="Why is this coming back?"></textarea>
      <p id="return-error" class="error hidden" role="alert"></p>
      <button id="create-return-btn" type="button" class="btn-primary">Create return</button>
    </section>
  `;

  root.querySelector<HTMLButtonElement>("#back-to-transfer")!.addEventListener("click", () => {
    void mountReadOnlyPickingDetail(root, picking);
  });

  const errorEl = root.querySelector<HTMLElement>("#return-error")!;
  const submitBtn = root.querySelector<HTMLButtonElement>("#create-return-btn")!;
  submitBtn.addEventListener("click", async () => {
    const body: CreateReturnRequest = {
      reason: root.querySelector<HTMLTextAreaElement>("#return-reason")!.value.trim(),
      lines: Array.from(root.querySelectorAll<HTMLInputElement>("[data-return-move-id]")).map((input) => ({
        moveId: Number(input.dataset.returnMoveId),
        quantity: Number(input.value) || 0,
      })),
    };
    const problem = !body.lines.some((l) => l.quantity > 0)
      ? "Enter a quantity to return for at least one product."
      : !body.reason
        ? "Enter a reason for this return."
        : "";
    errorEl.textContent = problem;
    errorEl.classList.toggle("hidden", !problem);
    if (problem) return;

    submitBtn.disabled = true;
    submitBtn.textContent = "Creating return…";
    try {
      const created = await apiPost<CreateReturnResult>(`/pickings/${picking.id}/return`, body);
      navigateTo(`/picking/${created.pickingTypeId}/${created.pickingId}`);
    } catch (err) {
      errorEl.textContent = apiErrorMessage(err, "Couldn't create the return. Try again.");
      errorEl.classList.remove("hidden");
      submitBtn.disabled = false;
      submitBtn.textContent = "Create return";
    }
  });
}

async function mountPickingDetail(root: HTMLElement, picking: Picking) {
  // "confirmed" (nothing reserved) still opens for picking: its lines get "Select location" for stock outside Main
  if (picking.state === "done" || picking.state === "cancel" || (picking.state !== "confirmed" && NOT_READY_STATES.includes(picking.state))) {
    await mountReadOnlyPickingDetail(root, picking);
    return;
  }

  root.innerHTML = `
    <section class="page">
      <button id="back-to-list" type="button" class="link-btn">← Back to list</button>
      <h2>${escapeHtml(picking.name)}</h2>
      ${renderPickingHeaderMeta(picking)}

      <div class="search-row">
        <input
          id="scan-input"
          type="search"
          placeholder="Scan or type barcode"
          autocomplete="off"
          data-scan-target="true"
        />
        <button id="camera-scan-toggle" type="button" aria-label="Scan with camera">${icon("camera")}</button>
      </div>
      <div id="camera-panel" class="camera-panel hidden">
        <video id="camera-video" playsinline muted></video>
        <button id="camera-scan-close" type="button">Close</button>
      </div>

      <div id="bin-chip"></div>
      <div id="scan-status"></div>
      <div id="picking-lines" class="order-lines"></div>

      <button id="validate-picking" type="button">Validate Picking</button>
      <div id="validate-status"></div>
    </section>
  `;
  void showRelatedReturns(root, picking);

  const backBtn =root.querySelector<HTMLButtonElement>("#back-to-list")!;
  const scanInput = root.querySelector<HTMLInputElement>("#scan-input")!;
  const scanStatus = root.querySelector<HTMLDivElement>("#scan-status")!;
  const linesEl = root.querySelector<HTMLDivElement>("#picking-lines")!;
  const validateBtn = root.querySelector<HTMLButtonElement>("#validate-picking")!;
  const validateStatus = root.querySelector<HTMLDivElement>("#validate-status")!;
  const cameraPanel = root.querySelector<HTMLDivElement>("#camera-panel")!;
  const video = root.querySelector<HTMLVideoElement>("#camera-video")!;
  const cameraToggle = root.querySelector<HTMLButtonElement>("#camera-scan-toggle")!;
  const cameraClose = root.querySelector<HTMLButtonElement>("#camera-scan-close")!;
  const binChip = root.querySelector<HTMLDivElement>("#bin-chip")!;

  backBtn.addEventListener("click", () => {
    hidScanner.detach();
    binPicker?.close();
    history.back();
  });

  let currentLines: PickingLine[] = [];
  /** Products Odoo reserved nothing for (no stock): shown so nobody misses them, but not pickable. Keyed by move id. */
  let unreservedLines: PickingLine[] = [];
  const invalidLineIds = new Set<number>();
  const pendingQtyByLineId = new Map<number, number>();
  /** The shelf last scanned: products scanned next are picked from it. */
  let currentBin: LocationOption | null = null;
  let binPicker: BinPicker | null = null;
  /** Set while a Select location panel is open, so a scanned shelf barcode picks its row. */
  let locationScanHandler: ((barcode: string) => void) | null = null;
  let scanRules: ScanRules = { sourceScanRequired: false };

  function renderBinChip() {
    binChip.innerHTML = currentBin
      ? `<div class="bin-chip">
          <span>Picking from <strong>${escapeHtml(currentBin.name)}</strong></span>
          <button type="button" id="clear-bin" aria-label="Stop picking from this bin">${icon("x")}</button>
        </div>`
      : scanRules.sourceScanRequired
        ? `<div class="bin-chip bin-chip-required">Scan the shelf, then the product, for every item — or tap an item's tick and choose its shelf.</div>`
        : "";
    binChip.querySelector<HTMLButtonElement>("#clear-bin")?.addEventListener("click", () => {
      currentBin = null;
      renderBinChip();
    });
  }

  async function refreshLines() {
    [currentLines, unreservedLines] = await Promise.all([
      apiGet<PickingLine[]>(`/pickings/${picking.id}/lines`),
      apiGet<PickingLine[]>(`/pickings/${picking.id}/unreserved`),
    ]);
    invalidLineIds.clear();
    pendingQtyByLineId.clear();
    renderLines();
  }

  function updateValidateEnabled() {
    validateBtn.disabled = invalidLineIds.size > 0;
  }

  function renderLines() {
    locationScanHandler = null; // re-rendering removes any open location panel
    linesEl.innerHTML = renderPickMainFirstBanner(currentLines) + currentLines
      .map((line) => {
        const isInvalid = invalidLineIds.has(line.id);
        const displayQty = pendingQtyByLineId.get(line.id) ?? line.quantity;
        return `
          <div class="order-line-card picking-line-card ${line.picked ? "picked" : ""} ${
          isInvalid ? "qty-error" : ""
        }" data-line-id="${line.id}">
            <div class="picking-line-row">
              <div>
                <span class="line-name" data-info-line-id="${line.id}">${escapeHtml(splitProductDisplayName(line.productName).name)}</span>
                    ${lineCodeHtml(line.productName)}
                ${
                  line.productDescription && line.productDescription !== line.productName
                    ? `<div class="line-description">${escapeHtml(line.productDescription)}</div>`
                    : ""
                }
                ${renderPickingDescription(picking, line)}
                <div class="muted line-sl">SL ${escapeHtml(line.productSl ?? "—")}</div>
                <button type="button" class="line-locations line-bin-btn" data-bin-line-id="${line.id}">
                  From <strong>${escapeHtml(line.locationName)}</strong> → ${escapeHtml(line.locationDestName)}
                  <span class="line-bin-change">Change</span>
                </button>
                ${
                  line.pickStatus
                    ? `<span class="pick-status ${line.needsLocation ? "needs-location" : ""}">${escapeHtml(line.pickStatus)}</span>`
                    : ""
                }
                ${
                  line.needsLocation
                    ? `<button type="button" class="btn-secondary pick-select-location" data-select-location="lines/${line.id}">
                        Select location
                      </button>
                      <div class="pick-location-panel" data-location-panel="lines/${line.id}" hidden></div>`
                    : ""
                }
              </div>
              <button
                type="button"
                class="pick-check"
                data-toggle-picked-id="${line.id}"
                aria-label="${line.picked ? "Mark not picked" : "Mark picked"}"
              >${line.picked ? icon("check") : ""}</button>
            </div>
            <div class="picking-qty-row">
              <input
                type="number"
                class="qty-input"
                data-qty-line-id="${line.id}"
                data-requested-qty="${line.requestedQty}"
                value="${displayQty}"
                min="0"
                step="any"
              />
              <span class="requested-qty ${line.quantity < line.requestedQty ? "shortfall" : ""}">
                Requested: ${line.requestedQty}
              </span>
              ${
                line.picked
                  ? ""
                  : `<button type="button" class="link-btn cant-find-btn" data-cant-find-id="${line.id}">Can't find it</button>`
              }
            </div>
            ${
              isInvalid
                ? `<div class="qty-error-message">Quantity cannot exceed the requested amount (${line.requestedQty}). Correct it to continue.</div>`
                : ""
            }
          </div>`;
      })
      .join("") + unreservedLines
      .map(
        (line) => `
          <div class="order-line-card picking-line-card unreserved-line">
            <div class="picking-line-row">
              <div>
                <span class="line-name" data-info-move-id="${line.id}">${escapeHtml(splitProductDisplayName(line.productName).name)}</span>
                ${lineCodeHtml(line.productName)}
                ${
                  line.productDescription && line.productDescription !== line.productName
                    ? `<div class="line-description">${escapeHtml(line.productDescription)}</div>`
                    : ""
                }
                ${renderPickingDescription(picking, line)}
                <div class="muted line-sl">SL ${escapeHtml(line.productSl ?? "—")}</div>
                <div class="muted line-locations">${escapeHtml(line.locationName)} → ${escapeHtml(line.locationDestName)}</div>
                <button type="button" class="btn-secondary pick-select-location" data-select-location="moves/${line.id}">
                  Select location
                </button>
                <div class="pick-location-panel" data-location-panel="moves/${line.id}" hidden></div>
              </div>
              <span class="state-pill state-cancel">Not reserved</span>
            </div>
            <div class="picking-qty-row">
              <span class="requested-qty shortfall">Requested: ${line.requestedQty} · none reserved</span>
            </div>
          </div>`
      )
      .join("");

    linesEl.querySelectorAll<HTMLElement>("[data-info-line-id]").forEach((el) => {
      el.addEventListener("click", () => {
        const lineId = Number(el.dataset.infoLineId);
        const line = currentLines.find((l) => l.id === lineId)!;
        openProductInfoModal(line.productId, line.productName);
      });
    });

    linesEl.querySelectorAll<HTMLElement>("[data-info-move-id]").forEach((el) => {
      el.addEventListener("click", () => {
        const line = unreservedLines.find((l) => l.id === Number(el.dataset.infoMoveId))!;
        openProductInfoModal(line.productId, line.productName);
      });
    });

    linesEl.querySelectorAll<HTMLButtonElement>("[data-cant-find-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        openCantFind(currentLines.find((l) => l.id === Number(btn.dataset.cantFindId))!);
      });
    });

    linesEl.querySelectorAll<HTMLButtonElement>("[data-bin-line-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        openLineBinPicker(currentLines.find((l) => l.id === Number(btn.dataset.binLineId))!, "move");
      });
    });

    linesEl.querySelectorAll<HTMLInputElement>("[data-qty-line-id]").forEach((input) => {
      input.addEventListener("change", async () => {
        const lineId = Number(input.dataset.qtyLineId);
        const newQty = Number(input.value);
        const requestedQty = Number(input.dataset.requestedQty);
        if (!Number.isFinite(newQty) || newQty < 0) return;
        if (newQty > requestedQty) {
          invalidLineIds.add(lineId);
          pendingQtyByLineId.set(lineId, newQty);
          updateValidateEnabled();
          renderLines();
          return;
        }
        try {
          await apiPost(`/pickings/${picking.id}/lines/${lineId}/quantity`, { quantity: newQty });
          const line = currentLines.find((l) => l.id === lineId);
          if (line) line.quantity = newQty;
          invalidLineIds.delete(lineId);
          pendingQtyByLineId.delete(lineId);
          updateValidateEnabled();
          renderLines();
        } catch (err) {
          scanStatus.innerHTML = `<span class="error">${escapeHtml(
            apiErrorMessage(err, "Failed to update quantity.")
          )}</span>`;
          await refreshLines();
        }
      });
    });

    linesEl.querySelectorAll<HTMLButtonElement>("[data-select-location]").forEach((btn) => {
      btn.addEventListener("click", () => openLocationPanel(btn.dataset.selectLocation!, btn));
    });

    linesEl.querySelectorAll<HTMLButtonElement>("[data-toggle-picked-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const lineId = Number(btn.dataset.togglePickedId);
        const line = currentLines.find((l) => l.id === lineId);
        if (!line) return;
        // A shelf is required for every product: picking by hand means saying which shelf it came from.
        if (scanRules.sourceScanRequired && !line.picked) {
          openLineBinPicker(line, "pick");
          return;
        }
        const nextPicked = !line.picked;
        try {
          await apiPost(`/pickings/${picking.id}/lines/${lineId}/picked`, { picked: nextPicked });
          line.picked = nextPicked;
          renderLines();
        } catch (err) {
          scanStatus.innerHTML = `<span class="error">${escapeHtml(
            apiErrorMessage(err, "Failed to update pick status.")
          )}</span>`;
        }
      });
    });
  }

  /** Pick Main First: choose where a line short in Main takes the rest from. */
  /** `target` is "lines/<move line id>", or "moves/<move id>" for a product nothing was reserved for. */
  async function openLocationPanel(target: string, openBtn: HTMLButtonElement) {
    const panel = linesEl.querySelector<HTMLDivElement>(`[data-location-panel="${target}"]`)!;
    openBtn.hidden = true;
    panel.hidden = false;
    panel.textContent = "Loading locations…";
    let options: PickLocationOptions;
    try {
      options = await apiGet<PickLocationOptions>(`/pickings/${picking.id}/${target}/location-options`);
    } catch (err) {
      panel.innerHTML = `<span class="error">${escapeHtml(apiErrorMessage(err, "Failed to load locations."))}</span>`;
      openBtn.hidden = false;
      return;
    }
    if (options.locations.length === 0) {
      panel.innerHTML = `<span class="error">No other location has this product available.</span>`;
      openBtn.hidden = false;
      return;
    }
    const uom = escapeHtml(options.uom);
    let locationId = options.locations[0].id;
    panel.innerHTML = `
      <div class="muted">Take the remaining ${options.shortfall} ${uom} from (tap or scan the shelf)</div>
      <div class="modal-locations" role="radiogroup">
        ${options.locations
          .map(
            (loc) => `
              <div class="location-row bin-row" role="radio" tabindex="0" data-location-id="${loc.id}">
                <span>${escapeHtml(loc.name)}</span>
                <span class="muted">${loc.quantity} free</span>
              </div>`
          )
          .join("")}
      </div>
      <label class="muted">Quantity
        <input type="number" class="qty-input" data-location-qty min="0" step="any" value="${options.shortfall}" />
      </label>
      <div class="backorder-actions">
        <button type="button" class="btn-primary" data-location-take>Take from this location</button>
        <button type="button" class="btn-secondary" data-location-cancel>Cancel</button>
      </div>
      <div data-location-error></div>
    `;
    const rows = panel.querySelectorAll<HTMLElement>("[data-location-id]");
    const select = (row: HTMLElement) => {
      locationId = Number(row.dataset.locationId);
      rows.forEach((r) => {
        r.classList.toggle("selected", r === row);
        r.setAttribute("aria-checked", String(r === row));
      });
    };
    rows.forEach((row) => {
      row.addEventListener("click", () => select(row));
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          select(row);
        }
      });
    });
    select(rows[0]);
    const errorEl = panel.querySelector<HTMLDivElement>("[data-location-error]")!;
    locationScanHandler = (barcode) => {
      const match = options.locations.find((loc) => loc.barcode?.toLowerCase() === barcode.trim().toLowerCase());
      const row = match && panel.querySelector<HTMLElement>(`[data-location-id="${match.id}"]`);
      if (row) {
        select(row);
        errorEl.innerHTML = "";
      } else {
        errorEl.innerHTML = `<span class="error">${escapeHtml(barcode)} isn't one of these shelves.</span>`;
      }
    };
    panel.querySelector("[data-location-cancel]")!.addEventListener("click", () => {
      locationScanHandler = null;
      panel.hidden = true;
      openBtn.hidden = false;
    });
    const takeBtn = panel.querySelector<HTMLButtonElement>("[data-location-take]")!;
    takeBtn.addEventListener("click", async () => {
      const quantity = Number(panel.querySelector<HTMLInputElement>("[data-location-qty]")!.value);
      if (!(quantity > 0)) {
        errorEl.innerHTML = `<span class="error">Enter a quantity to take.</span>`;
        return;
      }
      takeBtn.disabled = true;
      try {
        await apiPost(`/pickings/${picking.id}/${target}/select-location`, { locationId, quantity });
        await refreshLines();
      } catch (err) {
        errorEl.innerHTML = `<span class="error">${escapeHtml(apiErrorMessage(err, "Failed to reserve."))}</span>`;
        takeBtn.disabled = false;
      }
    });
  }

  function openLineBinPicker(line: PickingLine, mode: "move" | "pick") {
    binPicker = openBinPicker(
      picking.id,
      line,
      mode,
      async (message) => {
        scanStatus.innerHTML = `<span class="success">${escapeHtml(message)}</span>`;
        await refreshLines();
      },
      () => {
        binPicker = null;
      }
    );
  }

  /** "Can't find it": say what's wrong, flag the bin for a recount, then take it from another bin or skip. */
  function openCantFind(line: PickingLine) {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal-panel" role="dialog" aria-labelledby="cant-find-title">
        <button type="button" class="modal-close" aria-label="Close">${icon("x")}</button>
        <h3 id="cant-find-title">Can't find ${escapeHtml(splitProductDisplayName(line.productName).name)}</h3>
        <p class="muted">At ${escapeHtml(line.locationName)}. What did you see?</p>
        <div class="cant-find-options">
          <label class="cant-find-option"><input type="radio" name="cant-find-reason" value="empty" checked /> Bin is empty</label>
          <label class="cant-find-option"><input type="radio" name="cant-find-reason" value="fewer" /> Found fewer than ${line.quantity}</label>
          <label class="cant-find-option"><input type="radio" name="cant-find-reason" value="wrong_product" /> Wrong product in bin</label>
        </div>
        <label id="cant-find-qty-row" class="cant-find-qty" hidden>How many did you find?
          <input id="cant-find-qty" type="number" class="qty-input" min="0" max="${line.quantity}" step="any" />
        </label>
        <p class="muted">Either way, the bin goes on Inventory's recount list.</p>
        <p id="cant-find-error" class="error" role="alert" hidden></p>
        <div class="cant-find-actions">
          <button type="button" class="btn-secondary" data-cant-find-action="other-bin">Take from another bin</button>
          <button type="button" class="btn-primary" data-cant-find-action="skip">Flag and skip</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const close = () => overlay.remove();
    overlay.querySelector(".modal-close")!.addEventListener("click", close);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    const qtyRow = overlay.querySelector<HTMLElement>("#cant-find-qty-row")!;
    const qtyInput = overlay.querySelector<HTMLInputElement>("#cant-find-qty")!;
    const errorEl = overlay.querySelector<HTMLElement>("#cant-find-error")!;
    const reason = () => overlay.querySelector<HTMLInputElement>("[name=cant-find-reason]:checked")!.value as CantFindReason;
    overlay.querySelectorAll<HTMLInputElement>("[name=cant-find-reason]").forEach((radio) =>
      radio.addEventListener("change", () => {
        qtyRow.hidden = reason() !== "fewer";
        errorEl.hidden = true;
      })
    );

    overlay.querySelectorAll<HTMLButtonElement>("[data-cant-find-action]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const otherBin = btn.dataset.cantFindAction === "other-bin";
        const body: CantFindRequest = { reason: reason(), keepLine: otherBin };
        if (body.reason === "fewer") {
          body.foundQty = Number(qtyInput.value);
          if (!(body.foundQty > 0 && body.foundQty < line.quantity)) {
            errorEl.textContent = `Enter how many you found: more than 0 and less than ${line.quantity}.`;
            errorEl.hidden = false;
            return;
          }
        }
        btn.disabled = true;
        try {
          await apiPost(`/pickings/${picking.id}/lines/${line.id}/cant-find`, body);
        } catch (err) {
          errorEl.textContent = apiErrorMessage(err, "Couldn't flag it. Try again.");
          errorEl.hidden = false;
          btn.disabled = false;
          return;
        }
        close();
        scanStatus.innerHTML = `<span class="success">${escapeHtml(line.locationName)} flagged for a recount.${
          otherBin ? "" : " The rest goes to a backorder when you validate."
        }</span>`;
        if (otherBin) openLineBinPicker(line, "move");
        else await refreshLines();
      })
    );
  }

  async function scanBarcode(barcode: string) {
    if (binPicker) {
      binPicker.handleScan(barcode);
      return;
    }
    if (locationScanHandler) {
      locationScanHandler(barcode);
      return;
    }
    scanStatus.textContent = "Scanning…";
    try {
      const result = await apiPost<ScanResult>(`/pickings/${picking.id}/scan`, {
        barcode,
        locationId: currentBin?.id,
      });
      scanInput.value = "";
      if (result.kind === "location") {
        currentBin = result.location;
        renderBinChip();
        scanStatus.innerHTML = `<span class="success">Bin ${escapeHtml(result.location.name)}. Now scan products.</span>`;
        return;
      }
      scanStatus.innerHTML = `<span class="success">${escapeHtml(result.message ?? `Confirmed ${barcode}`)}</span>`;
      if (scanRules.sourceScanRequired) {
        currentBin = null;
        renderBinChip();
      }
      await refreshLines();
    } catch (err) {
      scanStatus.innerHTML = `<span class="error">${escapeHtml(
        apiErrorMessage(err, `No match for ${barcode}`)
      )}</span>`;
    }
  }

  scanInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && scanInput.value.trim()) {
      scanBarcode(scanInput.value.trim());
    }
  });

  let scanner: CameraScanner | null = null;

  async function openCamera() {
    cameraPanel.classList.remove("hidden");
    scanner = createCameraScanner(video, (code) => {
      scanInput.value = code;
      closeCamera();
      scanBarcode(code);
    });
    try {
      await scanner.start();
    } catch (err) {
      scanStatus.innerHTML = `<span class="error">Camera unavailable</span>`;
      closeCamera();
    }
  }

  function closeCamera() {
    scanner?.stop();
    scanner = null;
    cameraPanel.classList.add("hidden");
  }

  cameraToggle.addEventListener("click", () => {
    if (cameraPanel.classList.contains("hidden")) openCamera();
    else closeCamera();
  });
  cameraClose.addEventListener("click", closeCamera);

  const hidScanner = new HidScanner({ onScan: scanBarcode });
  hidScanner.attach();

  validateBtn.addEventListener("click", () => validate(false));

  async function validate(locationsConfirmed: boolean) {
    if (invalidLineIds.size > 0) return;
    validateBtn.disabled = true;
    validateStatus.textContent = "Validating…";
    try {
      const result = await apiPost<ValidatePickingResult>(`/pickings/${picking.id}/validate`, { locationsConfirmed });
      if (result.validated) {
        showCompleted(null);
      } else if (result.locationCheck) {
        updateValidateEnabled();
        renderLocationCheckPrompt(result.locationCheck.products);
      } else if (result.backorder) {
        updateValidateEnabled();
        renderBackorderPrompt(result.backorder.wizardId);
      } else {
        validateStatus.innerHTML = `<span class="error">Validation failed.</span>`;
        updateValidateEnabled();
      }
    } catch (err) {
      validateStatus.innerHTML = `<span class="error">${escapeHtml(
        apiErrorMessage(err, "Validation failed.")
      )}</span>`;
      updateValidateEnabled();
    }
  }

  function renderLocationCheckPrompt(products: string) {
    validateStatus.innerHTML = `
      <div class="backorder-prompt">
        <p>
          Check the locations below (or use "Select location"); anything not picked can go on a backorder.
          A location short of stock will go negative if you validate anyway.
        </p>
        <p><strong style="white-space: pre-line">${escapeHtml(products)}</strong></p>
        <div class="backorder-actions">
          <button type="button" id="locations-checked-btn" class="btn-primary">Locations checked, validate</button>
          <button type="button" id="locations-back-btn" class="btn-secondary">Go back</button>
        </div>
      </div>
    `;
    validateStatus.querySelector<HTMLButtonElement>("#locations-checked-btn")!.addEventListener("click", () =>
      validate(true)
    );
    validateStatus.querySelector<HTMLButtonElement>("#locations-back-btn")!.addEventListener("click", () => {
      validateStatus.innerHTML = "";
    });
  }

  function showCompleted(backorderName: string | null) {
    hidScanner.detach();
    binPicker?.close();
    closeCamera();

    scanInput.disabled = true;
    cameraToggle.disabled = true;
    validateBtn.remove();

    validateStatus.innerHTML = `
      <div class="completed-banner">
        <div class="completed-icon">${icon("check")}</div>
        <div>
          <div class="completed-title">Transfer completed</div>
          ${
            backorderName
              ? `<div class="completed-detail">Backorder ${escapeHtml(backorderName)} created for the remaining items.</div>`
              : ""
          }
        </div>
      </div>
    `;

    setTimeout(() => history.back(), 1600);
  }

  function renderBackorderPrompt(wizardId: number) {
    const outstanding = currentLines.filter((l) => !l.picked || l.quantity < l.requestedQty);
    const summary =
      outstanding.length > 0
        ? `<strong>${outstanding.length}</strong> item${outstanding.length === 1 ? "" : "s"} on this transfer
           ${outstanding.length === 1 ? "is" : "are"} short of what was requested.`
        : `This transfer isn't fully fulfilled as planned.`;

    validateStatus.innerHTML = `
      <div class="backorder-prompt">
        <p>
          ${summary}
          Create a backorder for what's outstanding, or complete this transfer as-is?
        </p>
        <div class="backorder-actions">
          <button type="button" id="create-backorder-btn" class="btn-primary">Create backorder</button>
          <button type="button" id="skip-backorder-btn" class="btn-secondary">Complete without backorder</button>
        </div>
      </div>
    `;

    validateStatus.querySelector<HTMLButtonElement>("#create-backorder-btn")!.addEventListener("click", () =>
      resolveBackorder(wizardId, true)
    );
    validateStatus.querySelector<HTMLButtonElement>("#skip-backorder-btn")!.addEventListener("click", () =>
      resolveBackorder(wizardId, false)
    );
  }

  async function resolveBackorder(wizardId: number, createBackorder: boolean) {
    validateStatus.textContent = "Processing…";
    try {
      const result = await apiPost<BackorderDecisionResult>(
        `/pickings/${picking.id}/backorder/${wizardId}`,
        { createBackorder }
      );
      showCompleted(result.backorderName);
    } catch (err) {
      validateStatus.innerHTML = `<span class="error">${escapeHtml(
        apiErrorMessage(err, "Failed to resolve backorder.")
      )}</span>`;
    }
  }

  scanRules = await apiGet<ScanRules>(`/pickings/${picking.id}/scan-rules`).catch(() => scanRules);
  renderBinChip();
  await refreshLines();
  scanInput.focus();
}
