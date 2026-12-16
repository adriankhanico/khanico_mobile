import type { CountLine, CountLocation, CountProduct, LocationOption, Product } from "@khanico/shared";
import { apiErrorMessage, apiGet, apiPost, isCountsOnly } from "../lib/api-client";
import { createCameraScanner, type CameraScanner } from "../lib/scanner/camera-scanner";
import { HidScanner } from "../lib/scanner/hid-scanner";
import { icon } from "../lib/icons";
import { partNumberHtml } from "../lib/part-number";
import { readSetting, writeSetting } from "../lib/settings";

/** Same gap HidScanner uses to tell a hardware scan burst from human typing. */
const SCAN_BURST_GAP_MS = 80;

/** "list": Odoo's order (location, due date). "todo": what's still to count first, same order within. */
type CountSort = "list" | "todo";
const SORT_STORAGE_KEY = "khanico-counts-sort";

function readCountSort(): CountSort {
  return readSetting(SORT_STORAGE_KEY) === "todo" ? "todo" : "list";
}

/** listLabel names the page's default order, which differs between the location list and a location's lines. */
function sortControlHtml(sort: CountSort, listLabel: string): string {
  return `
    <div class="barcode-controls">
      <label>
        <span>Sort by</span>
        <select id="count-sort">
          <option value="list"${sort === "list" ? " selected" : ""}>${listLabel}</option>
          <option value="todo"${sort === "todo" ? " selected" : ""}>To count first</option>
        </select>
      </label>
    </div>`;
}

/** Calls onChange with the new sort after remembering it on this device. */
function bindSortControl(root: HTMLElement, onChange: (sort: CountSort) => void) {
  root.querySelector<HTMLSelectElement>("#count-sort")!.addEventListener("change", (e) => {
    const sort: CountSort = (e.target as HTMLSelectElement).value === "todo" ? "todo" : "list";
    writeSetting(SORT_STORAGE_KEY, sort);
    onChange(sort);
  });
}

/** Stable: items left to count move to the top, otherwise the order is kept. */
function toCountFirst<T>(items: T[], isDone: (item: T) => boolean): T[] {
  return [...items].sort((a, b) => Number(isDone(a)) - Number(isDone(b)));
}

function escapeHtml(value: string): string {
  const div = document.createElement("div");
  div.textContent = value;
  return div.innerHTML;
}

function todayIsoDate(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatDate(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatQty(qty: number): string {
  return String(Math.round(qty * 1000) / 1000);
}

/** Parses a typed quantity (accepting a decimal comma); null when it isn't a count of zero or more. */
function parseQty(value: string): number | null {
  const trimmed = value.trim().replace(",", ".");
  if (!trimmed) return null;
  const qty = Number(trimmed);
  return Number.isFinite(qty) && qty >= 0 ? qty : null;
}

function matchesCode(code: string, ...values: (string | null)[]): boolean {
  return values.some((value) => value !== null && value === code);
}

/** The router only swaps #app's contents, so page-level scanners must be detached on the way out. */
function onLeavePage(cleanup: () => void) {
  window.addEventListener("hashchange", cleanup, { once: true });
}

export function mountCountsRoute(root: HTMLElement, segments: string[]) {
  const locationId = Number(segments[0]);
  if (segments[0] && Number.isInteger(locationId)) {
    mountCountPage(root, "location", locationId);
  } else {
    mountCountList(root);
  }
}

async function mountCountList(root: HTMLElement) {
  root.innerHTML = `
    <section class="page">
      <h2>Stock Counts</h2>
      <p class="muted">Counts assigned to you in Odoo. Scan a location to start counting${
        isCountsOnly() ? "" : ", or find any product to count it"
      }.</p>
      <div class="search-row">
        <input
          id="count-location-search"
          type="search"
          placeholder="${isCountsOnly() ? "Scan or search location" : "Scan or search location or product"}"
          autocomplete="off"
          data-scan-target="true"
        />
      </div>
      <div id="count-location-status"></div>
      <div id="count-location-results" class="results"></div>
      <div id="count-inline"></div>
      <h4>Assigned to you</h4>
      ${sortControlHtml(readCountSort(), "Location")}
      <div id="count-assigned" class="results"><p class="muted loading">Loading…</p></div>
    </section>
  `;

  const searchInput = root.querySelector<HTMLInputElement>("#count-location-search")!;
  const statusEl = root.querySelector<HTMLDivElement>("#count-location-status")!;
  const resultsEl = root.querySelector<HTMLDivElement>("#count-location-results")!;
  const assignedEl = root.querySelector<HTMLDivElement>("#count-assigned")!;
  const inlineEl = root.querySelector<HTMLDivElement>("#count-inline")!;
  let searchProducts: Product[] = [];
  /** Takes scans while a product is open for counting below the search box. */
  let inlineScan: ((code: string) => void) | null = null;

  function closeInline(message = "") {
    inlineScan = null;
    inlineEl.replaceChildren();
    statusEl.innerHTML = message;
    searchInput.focus();
  }

  /** Counts a product right here, without leaving the list. */
  async function openInline(productId: number, fromScan: boolean) {
    searchInput.value = "";
    resultsEl.innerHTML = "";
    statusEl.innerHTML = "";
    const box = document.createElement("div");
    inlineEl.replaceChildren(box);
    inlineScan = null;
    const scan = await mountCountPage(box, "product", productId, {
      fromScan,
      onDone: closeInline,
      onOtherProduct: (id) => openInline(id, true),
    });
    if (box.isConnected) inlineScan = scan;
  }

  /** Locations, and for inventory users products too (a Stock Counter only counts what's assigned). */
  function searchBoth(query: string) {
    const q = encodeURIComponent(query);
    return Promise.all([
      apiGet<LocationOption[]>(`/inventory/locations/search?q=${q}`),
      isCountsOnly() ? Promise.resolve([] as Product[]) : apiGet<Product[]>(`/inventory/search?q=${q}`),
    ]);
  }

  async function openByCode(code: string, fromScan: boolean) {
    statusEl.innerHTML = "";
    try {
      const [locations, products] = await searchBoth(code);
      const location = locations.find((loc) => loc.barcode === code);
      const product = products.find((p) => matchesCode(code, ...p.barcodes, p.defaultCode, p.sl));
      if (location) {
        window.location.hash = `/counts/${location.id}`;
      } else if (product) {
        openInline(product.id, fromScan);
      } else if (locations.length + products.length === 1) {
        if (locations.length) window.location.hash = `/counts/${locations[0].id}`;
        else openInline(products[0].id, false);
      } else {
        statusEl.innerHTML = `<p class="error">Nothing found for ${escapeHtml(code)}.</p>`;
      }
    } catch (err) {
      statusEl.innerHTML = `<p class="error">${escapeHtml(apiErrorMessage(err, "Lookup failed."))}</p>`;
    }
  }

  let debounce: ReturnType<typeof setTimeout> | undefined;
  searchInput.addEventListener("input", () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(async () => {
      const query = searchInput.value.trim();
      if (!query) {
        resultsEl.innerHTML = "";
        return;
      }
      try {
        const [locations, products] = await searchBoth(query);
        searchProducts = products;
        resultsEl.innerHTML =
          locations.length + products.length > 0
            ? locations
                .map((loc) => `<a href="#/counts/${loc.id}" class="result-row">${escapeHtml(loc.name)}</a>`)
                .join("") +
              products
                .map(
                  (p) => `
                    <div class="result-row" data-count-product-id="${p.id}">
                      <strong>${escapeHtml(p.name)}</strong>
                      ${productMetaHtml({ productCode: p.defaultCode, productSl: p.sl })}
                    </div>`
                )
                .join("")
            : `<p class="muted">No matches.</p>`;
      } catch {
        resultsEl.innerHTML = `<p class="error">Search failed.</p>`;
      }
    }, 250);
  });

  resultsEl.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-count-product-id]");
    const product = row && searchProducts.find((p) => p.id === Number(row.dataset.countProductId));
    if (product) openInline(product.id, false);
  });

  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.defaultPrevented && searchInput.value.trim()) {
      openByCode(searchInput.value.trim(), false);
    }
  });

  const hidScanner = new HidScanner({
    onScan: (code) => {
      if (inlineScan) {
        // the open product takes the scan: another unit of it, a location to count it in, or the next product
        searchInput.value = "";
        inlineScan(code);
        return;
      }
      searchInput.value = "";
      resultsEl.innerHTML = "";
      openByCode(code, true);
    },
  });
  hidScanner.attach();
  onLeavePage(() => hidScanner.detach());

  let lines: CountLine[];
  try {
    lines = await apiGet<CountLine[]>("/counts");
  } catch (err) {
    assignedEl.innerHTML = `<p class="error">${escapeHtml(apiErrorMessage(err, "Failed to load your counts."))}</p>`;
    return;
  }

  if (lines.length === 0) {
    assignedEl.innerHTML = `<p class="muted">Nothing assigned to you. A manager can assign counts in Odoo with <strong>Request a Count</strong>${isCountsOnly() ? "" : ", or you can scan any location to count it"}.</p>`;
    return;
  }

  const byLocation = new Map<number, CountLine[]>();
  for (const line of lines) {
    const group = byLocation.get(line.locationId) ?? [];
    group.push(line);
    byLocation.set(line.locationId, group);
  }

  const today = todayIsoDate();
  const groups = [...byLocation.values()];
  const renderAssigned = (sort: CountSort) => {
    const ordered = sort === "todo" ? toCountFirst(groups, (g) => g.every((line) => line.countedQty !== null)) : groups;
    assignedEl.innerHTML = ordered
      .map((group) => {
        const remaining = group.filter((line) => line.countedQty === null);
        const dueDates = remaining.map((line) => line.scheduledDate).filter((d): d is string => d !== null).sort();
        const due = dueDates[0];
        const dueLabel = !due
          ? ""
          : due < today
            ? `<span class="error">Overdue · ${escapeHtml(formatDate(due))}</span>`
            : `<span>Due ${due === today ? "today" : escapeHtml(formatDate(due))}</span>`;
        return `
          <a href="#/counts/${group[0].locationId}" class="result-row">
            <div class="product-card-top">
              <strong>${escapeHtml(group[0].locationName)}</strong>
              <span class="badge ${remaining.length === 0 ? "badge-zero" : ""}">${group.length - remaining.length}/${group.length}</span>
            </div>
            <div class="product-meta">
              <span>${remaining.length === 0 ? "All counted" : `${remaining.length} to count`}</span>
              ${dueLabel}
            </div>
          </a>`;
      })
      .join("");
  };
  renderAssigned(readCountSort());
  bindSortControl(root, renderAssigned);
}

/** The line whose count form is open: a listed line, or (quantId null) a product/location pair that isn't listed. */
interface OpenCount {
  quantId: number | null;
  locationId: number;
  locationName: string;
  productId: number;
  productName: string;
  productCode: string | null;
  productBarcodes: string[];
  productSl: string | null;
  initialQty: string;
  /** The saved count when the line was opened; the box then holds what was found here, added on top. */
  countedSoFar: number | null;
}

function productMetaHtml(item: { productCode: string | null; productSl: string | null }): string {
  return `
    <div class="product-meta">
      ${partNumberHtml(item.productCode)}
      <span>SL ${escapeHtml(item.productSl ?? "—")}</span>
    </div>`;
}

/** A product counted in a card on the Stock Counts list; the list's scanner hands it its scans. */
interface InlineCount {
  /** The product was opened by scanning it, so one is already counted. */
  fromScan: boolean;
  /** Close the card, with a status message for the list. */
  onDone: (message?: string) => void;
  /** Another product was scanned with no count open: count that one instead. */
  onOtherProduct: (productId: number) => void;
}

/**
 * "location": the page of lines assigned to you in one location; scan or search products to count them.
 * "product": a card on the list with every stock line of one product (inventory users only); scan or
 * search the location you're counting it in.
 * Returns the scan handler of an inline card once it's loaded (null on failure); a page scans itself.
 */
async function mountCountPage(
  root: HTMLElement,
  kind: "location" | "product",
  id: number,
  inline?: InlineCount
): Promise<((code: string) => void) | null> {
  const backHtml = inline
    ? `<button type="button" class="link-btn" id="count-inline-close">✕ Close</button>`
    : `<a href="#/counts" class="link-btn">← All counts</a>`;
  const shell = (html: string) =>
    inline ? `<div class="count-inline">${html}</div>` : `<section class="page">${html}</section>`;
  const bindClose = () => root.querySelector("#count-inline-close")?.addEventListener("click", () => inline!.onDone());

  root.innerHTML = shell(`<p class="muted loading">Loading…</p>`);

  let data: CountLocation | CountProduct;
  try {
    data = await apiGet<CountLocation | CountProduct>(`/counts/${kind}/${id}`);
  } catch (err) {
    root.innerHTML = shell(`
      ${backHtml}
      <p class="error">${escapeHtml(apiErrorMessage(err, `Failed to load this ${kind}.`))}</p>`);
    bindClose();
    return null;
  }
  if (!root.isConnected) return null; // left the page, or picked another product, while loading
  const pageLocation = "location" in data ? data.location : null;
  const pageProduct = "product" in data ? data.product : null;

  root.innerHTML = shell(`
      ${backHtml}
      ${inline ? `<h3>${escapeHtml(pageProduct!.name)}</h3>` : `<h2>${escapeHtml(pageLocation ? pageLocation.name : pageProduct!.name)}</h2>`}
      ${pageProduct ? productMetaHtml({ productCode: pageProduct.defaultCode, productSl: pageProduct.sl }) : ""}
      <p class="muted" id="count-progress"></p>
      <div class="search-row">
        <input
          id="count-scan-input"
          type="search"
          placeholder="${
            pageProduct
              ? "Add a location: scan or search"
              : isCountsOnly()
                ? "Scan a product on your list"
                : "Scan or search product"
          }"
          autocomplete="off"
          data-scan-target="true"
        />
        <button id="camera-scan-toggle" type="button" aria-label="Scan with camera">${icon("camera")}</button>
      </div>
      <div id="camera-panel" class="camera-panel hidden">
        <video id="camera-video" playsinline muted></video>
        <button id="camera-scan-close" type="button">Close</button>
      </div>
      <div id="count-scan-status"></div>
      <div id="count-search-results" class="results"></div>
      ${inline ? "" : sortControlHtml(readCountSort(), "Due date")}
      <div id="count-lines" class="results"></div>`);
  bindClose();

  const progressEl = root.querySelector<HTMLParagraphElement>("#count-progress")!;
  const scanInput = root.querySelector<HTMLInputElement>("#count-scan-input")!;
  const scanStatusEl = root.querySelector<HTMLDivElement>("#count-scan-status")!;
  const searchResultsEl = root.querySelector<HTMLDivElement>("#count-search-results")!;
  const linesEl = root.querySelector<HTMLDivElement>("#count-lines")!;
  const cameraPanel = root.querySelector<HTMLDivElement>("#camera-panel")!;
  const video = root.querySelector<HTMLVideoElement>("#camera-video")!;
  const cameraToggle = root.querySelector<HTMLButtonElement>("#camera-scan-toggle")!;
  const cameraClose = root.querySelector<HTMLButtonElement>("#camera-scan-close")!;

  const lines = data.lines;
  let sort = readCountSort();
  let open: OpenCount | null = null;
  /** Quantity field value from before the current keystroke burst, to undo a scan typed into it. */
  let qtyBeforeBurst = "";
  let searchResults: Product[] = [];
  let locationResults: LocationOption[] = [];

  function setStatus(html: string) {
    const formStatus = linesEl.querySelector<HTMLDivElement>("#count-form-status");
    (formStatus ?? scanStatusEl).innerHTML = html;
  }

  function renderForm(): string {
    const adding = open!.countedSoFar !== null;
    return `
      <div class="move-form count-form">
        ${adding ? `<p class="count-so-far">Counted so far: <strong>${formatQty(open!.countedSoFar!)}</strong></p>` : ""}
        <label for="count-qty-input">${adding ? "Found here" : "Counted quantity"}</label>
        <input id="count-qty-input" type="text" inputmode="decimal" class="qty-input" autocomplete="off" value="${escapeHtml(
          open!.initialQty
        )}" data-scan-target="true" />
        <p class="muted count-form-hint">Scan the product again to add one.</p>
        <div id="count-form-status"></div>
        <div class="backorder-actions">
          <button type="button" class="btn-primary" id="count-save-btn">Save count</button>
          ${adding ? `<button type="button" class="btn-secondary" id="count-replace-btn">Replace</button>` : ""}
          <button type="button" class="btn-secondary" id="count-cancel-btn">Cancel</button>
        </div>
      </div>`;
  }

  /** What saving the box would store: added to the saved count, or replacing it. */
  function newTotal(typed: number | null, replace: boolean): number | null {
    if (typed === null || replace || open?.countedSoFar == null) return typed;
    return open.countedSoFar + typed;
  }

  function updateButtonLabels() {
    const qtyInput = linesEl.querySelector<HTMLInputElement>("#count-qty-input");
    const replaceBtn = linesEl.querySelector<HTMLButtonElement>("#count-replace-btn");
    if (!qtyInput || !replaceBtn) return; // a first count has just Save
    const typed = parseQty(qtyInput.value);
    const total = newTotal(typed, false);
    linesEl.querySelector<HTMLButtonElement>("#count-save-btn")!.textContent =
      total === null ? "Add to count" : `Add → ${formatQty(total)}`;
    replaceBtn.textContent = typed === null ? "Replace" : `Replace with ${formatQty(typed)}`;
  }

  function renderCard(
    key: string,
    item: { productName: string; productCode: string | null; productSl: string | null; locationName: string },
    stateHtml: string,
    extraHtml: string,
    isOpen: boolean,
    done: boolean
  ): string {
    // a product page's cards are its locations; a location page's cards are products
    return `
      <div class="count-line ${done ? "count-line-done" : ""} ${isOpen ? "count-line-open" : ""}" data-count-key="${key}">
        <div class="product-card-top">
          <div class="product-name">${escapeHtml(pageProduct ? item.locationName : item.productName)}</div>
          ${stateHtml}
        </div>
        ${pageProduct ? "" : productMetaHtml(item)}
        ${extraHtml}
        ${isOpen ? renderForm() : ""}
      </div>`;
  }

  function render() {
    const counted = lines.filter((line) => line.countedQty !== null).length;
    progressEl.textContent =
      lines.length > 0
        ? `${counted} of ${lines.length} counted by you`
        : pageProduct
          ? "No stock lines for this product — scan the location you're counting it in."
          : isCountsOnly()
            ? "Nothing assigned to you here."
            : "Nothing assigned to you here — scan a product to count it.";

    const newCard =
      open && open.quantId === null
        ? renderCard("new", open, `<span class="state-pill">${pageProduct ? "New location" : "Not on list"}</span>`, "", true, false)
        : "";

    const ordered = sort === "todo" ? toCountFirst(lines, (line) => line.countedQty !== null) : lines;
    linesEl.innerHTML =
      newCard +
      ordered
        .map((line) =>
          renderCard(
            String(line.quantId),
            line,
            line.countedQty !== null
              ? `<span class="stamp">${icon("check")} ${formatQty(line.countedQty)}</span>`
              : `<span class="state-pill">To count</span>`,
            line.lotName ? `<div class="muted">Lot ${escapeHtml(line.lotName)}</div>` : "",
            open?.quantId === line.quantId,
            line.countedQty !== null
          )
        )
        .join("");

    if (open) bindForm();
  }

  function bindForm() {
    const qtyInput = linesEl.querySelector<HTMLInputElement>("#count-qty-input")!;
    const saveBtn = linesEl.querySelector<HTMLButtonElement>("#count-save-btn")!;
    const cancelBtn = linesEl.querySelector<HTMLButtonElement>("#count-cancel-btn")!;
    const replaceBtn = linesEl.querySelector<HTMLButtonElement>("#count-replace-btn");

    qtyInput.addEventListener("input", updateButtonLabels);
    updateButtonLabels();
    qtyBeforeBurst = qtyInput.value;
    let lastKeyAt = 0;
    qtyInput.addEventListener("keydown", (e) => {
      const now = performance.now();
      if (now - lastKeyAt > SCAN_BURST_GAP_MS) qtyBeforeBurst = qtyInput.value;
      lastKeyAt = now;
      // A scanner's Enter is consumed (defaultPrevented) by HidScanner; only a typed Enter saves.
      if (e.key === "Enter" && !e.defaultPrevented) save(qtyInput, saveBtn, false);
    });
    saveBtn.addEventListener("click", () => save(qtyInput, saveBtn, false));
    replaceBtn?.addEventListener("click", () => save(qtyInput, replaceBtn, true));
    cancelBtn.addEventListener("click", () => {
      open = null;
      scanStatusEl.innerHTML = "";
      render();
    });

    qtyInput.closest(".count-line")?.scrollIntoView({ block: "nearest" });
    qtyInput.focus();
    qtyInput.select();
  }

  async function save(qtyInput: HTMLInputElement, saveBtn: HTMLButtonElement, replace: boolean) {
    if (!open) return;
    const qty = newTotal(parseQty(qtyInput.value), replace);
    if (qty === null) {
      setStatus(`<span class="error">${open.countedSoFar !== null && !replace ? "Enter the quantity found here." : "Enter the quantity you counted."}</span>`);
      return;
    }
    saveBtn.disabled = true;
    setStatus("Saving…");
    try {
      const saved = await apiPost<CountLine>("/counts", {
        locationId: open.locationId,
        productId: open.productId,
        quantId: open.quantId ?? undefined,
        countedQty: qty,
      });
      const index = lines.findIndex((line) => line.quantId === saved.quantId);
      if (index >= 0) lines[index] = saved;
      else lines.unshift(saved);
      open = null;
      if (inline) {
        closeCamera();
        inline.onDone(
          `<p class="success">Saved ${escapeHtml(saved.productName)} in ${escapeHtml(saved.locationName)}: ${formatQty(qty)}</p>`
        );
        return;
      }
      render();
      scanStatusEl.innerHTML = `<p class="success">Saved ${escapeHtml(saved.productName)}: ${formatQty(qty)}</p>`;
      (document.activeElement as HTMLElement | null)?.blur();
    } catch (err) {
      setStatus(`<span class="error">${escapeHtml(apiErrorMessage(err, "Failed to save count."))}</span>`);
      saveBtn.disabled = false;
    }
  }

  function openLine(line: CountLine, fromScan: boolean) {
    open = {
      quantId: line.quantId,
      locationId: line.locationId,
      locationName: line.locationName,
      productId: line.productId,
      productName: line.productName,
      productCode: line.productCode,
      productBarcodes: line.productBarcodes,
      productSl: line.productSl,
      initialQty: fromScan ? "1" : "",
      countedSoFar: line.countedQty,
    };
    render();
  }

  function openProduct(product: Product, fromScan: boolean) {
    const onList = lines.filter((line) => line.productId === product.id);
    if (onList.length === 1) {
      openLine(onList[0], fromScan);
      return;
    }
    if (onList.length > 1) {
      scanStatusEl.innerHTML = `<p class="muted">This product has ${onList.length} lines here (different lots) — tap the one you're counting.</p>`;
      return;
    }
    open = {
      quantId: null,
      locationId: pageLocation!.id,
      locationName: pageLocation!.name,
      productId: product.id,
      productName: product.name,
      productCode: product.defaultCode,
      productBarcodes: product.barcodes,
      productSl: product.sl,
      initialQty: fromScan ? "1" : "",
      countedSoFar: null,
    };
    scanStatusEl.innerHTML = "";
    render();
  }

  /** Product page: count it in this location, on its line there or a new one. */
  function openLocation(location: LocationOption) {
    const here = lines.filter((line) => line.locationId === location.id);
    if (here.length === 1) {
      scanStatusEl.innerHTML = "";
      openLine(here[0], false);
      return;
    }
    if (here.length > 1) {
      scanStatusEl.innerHTML = `<p class="muted">This location has ${here.length} lines (different lots) — tap the one you're counting.</p>`;
      return;
    }
    const product = pageProduct!;
    open = {
      quantId: null,
      locationId: location.id,
      locationName: location.name,
      productId: product.id,
      productName: product.name,
      productCode: product.defaultCode,
      productBarcodes: product.barcodes,
      productSl: product.sl,
      initialQty: "",
      countedSoFar: null,
    };
    scanStatusEl.innerHTML = "";
    render();
  }

  async function resolveCode(code: string) {
    if (pageProduct) {
      if (matchesCode(code, ...pageProduct.barcodes, pageProduct.defaultCode, pageProduct.sl)) {
        if (lines.length === 1) {
          scanStatusEl.innerHTML = "";
          openLine(lines[0], true);
        } else {
          scanStatusEl.innerHTML = `<p class="muted">Scan or pick the location you're counting it in first.</p>`;
        }
        return;
      }
    } else {
      const matches = lines.filter((line) => matchesCode(code, ...line.productBarcodes, line.productCode, line.productSl));
      if (matches.length === 1) {
        scanStatusEl.innerHTML = "";
        openLine(matches[0], true);
        return;
      }
      if (matches.length > 1) {
        scanStatusEl.innerHTML = `<p class="muted">This product has ${matches.length} lines here (different lots) — tap the one you're counting.</p>`;
        return;
      }
    }

    scanStatusEl.innerHTML = `<p class="muted">Looking up ${escapeHtml(code)}…</p>`;
    try {
      const [locations, products] = await Promise.all([
        apiGet<LocationOption[]>(`/inventory/locations/search?q=${encodeURIComponent(code)}`),
        // a Stock Counter can only count what's on their list, so there's no product to look up
        isCountsOnly() ? Promise.resolve([] as Product[]) : apiGet<Product[]>(`/inventory/search?q=${encodeURIComponent(code)}`),
      ]);
      const location = locations.find((loc) => loc.barcode === code);
      if (location) {
        scanStatusEl.innerHTML = "";
        if (pageProduct) openLocation(location);
        else if (location.id !== pageLocation!.id) window.location.hash = `/counts/${location.id}`;
        return;
      }
      const product = products.find((p) => matchesCode(code, ...p.barcodes, p.defaultCode, p.sl));
      if (product) {
        if (inline) {
          closeCamera();
          inline.onOtherProduct(product.id);
        }
        else openProduct(product, true);
        return;
      }
      scanStatusEl.innerHTML = isCountsOnly()
        ? `<p class="error">${escapeHtml(code)} isn't on your count list here.</p>`
        : `<p class="error">Nothing found for ${escapeHtml(code)}.</p>`;
    } catch (err) {
      scanStatusEl.innerHTML = `<p class="error">${escapeHtml(apiErrorMessage(err, "Lookup failed."))}</p>`;
    }
  }

  function handleScan(code: string) {
    const qtyInput = linesEl.querySelector<HTMLInputElement>("#count-qty-input");
    if (open && qtyInput) {
      scanInput.value = "";
      // The scanner typed the barcode into the quantity field before its Enter arrived; undo that.
      if (document.activeElement === qtyInput) qtyInput.value = qtyBeforeBurst;
      if (matchesCode(code, ...open.productBarcodes, open.productCode, open.productSl)) {
        qtyInput.value = formatQty((parseQty(qtyInput.value) ?? 0) + 1);
        qtyBeforeBurst = qtyInput.value;
        updateButtonLabels();
        setStatus("");
      } else {
        setStatus(`<span class="error">Save or cancel this count before scanning another item.</span>`);
      }
      return;
    }
    scanInput.value = "";
    searchResultsEl.innerHTML = "";
    resolveCode(code);
  }

  linesEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest(".count-form")) return;
    const card = target.closest<HTMLElement>("[data-count-key]");
    if (!card || card.dataset.countKey === "new") return;
    const line = lines.find((l) => String(l.quantId) === card.dataset.countKey);
    if (!line || open?.quantId === line.quantId) return;
    scanStatusEl.innerHTML = "";
    openLine(line, false);
  });

  let debounce: ReturnType<typeof setTimeout> | undefined;
  scanInput.addEventListener("input", () => {
    if (isCountsOnly()) return; // no product search for them; Enter still finds the line on their list
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(async () => {
      const query = scanInput.value.trim();
      if (!query) {
        searchResultsEl.innerHTML = "";
        return;
      }
      try {
        if (pageProduct) {
          locationResults = await apiGet<LocationOption[]>(`/inventory/locations/search?q=${encodeURIComponent(query)}`);
          searchResultsEl.innerHTML =
            locationResults.length > 0
              ? locationResults
                  .map((loc) => `<div class="result-row" data-search-location-id="${loc.id}">${escapeHtml(loc.name)}</div>`)
                  .join("")
              : `<p class="muted">No matching locations.</p>`;
          return;
        }
        searchResults = await apiGet<Product[]>(`/inventory/search?q=${encodeURIComponent(query)}`);
        searchResultsEl.innerHTML =
          searchResults.length > 0
            ? searchResults
                .map(
                  (p) => `
                    <div class="result-row" data-search-product-id="${p.id}">
                      <strong>${escapeHtml(p.name)}</strong>
                      <div class="product-meta">
                        ${partNumberHtml(p.defaultCode)}
                        <span>SL ${escapeHtml(p.sl ?? "—")}</span>
                      </div>
                    </div>`
                )
                .join("")
            : `<p class="muted">No matching products.</p>`;
      } catch {
        searchResultsEl.innerHTML = `<p class="error">Search failed.</p>`;
      }
    }, 250);
  });

  scanInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.defaultPrevented && scanInput.value.trim()) {
      const code = scanInput.value.trim();
      scanInput.value = "";
      searchResultsEl.innerHTML = "";
      resolveCode(code);
    }
  });

  searchResultsEl.addEventListener("click", (e) => {
    const locationRow = (e.target as HTMLElement).closest<HTMLElement>("[data-search-location-id]");
    const location = locationRow && locationResults.find((loc) => loc.id === Number(locationRow.dataset.searchLocationId));
    if (location) {
      scanInput.value = "";
      searchResultsEl.innerHTML = "";
      openLocation(location);
      return;
    }
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-search-product-id]");
    if (!row) return;
    const product = searchResults.find((p) => p.id === Number(row.dataset.searchProductId));
    if (!product) return;
    scanInput.value = "";
    searchResultsEl.innerHTML = "";
    openProduct(product, false);
  });

  let cameraScanner: CameraScanner | null = null;

  async function openCamera() {
    cameraPanel.classList.remove("hidden");
    cameraScanner = createCameraScanner(video, (code) => {
      closeCamera();
      handleScan(code);
    });
    try {
      await cameraScanner.start();
    } catch (err) {
      scanStatusEl.innerHTML = `<p class="error">Camera unavailable: ${escapeHtml(
        err instanceof Error ? err.message : String(err)
      )}</p>`;
      closeCamera();
    }
  }

  function closeCamera() {
    cameraScanner?.stop();
    cameraScanner = null;
    cameraPanel.classList.add("hidden");
  }

  cameraToggle.addEventListener("click", () => {
    if (cameraPanel.classList.contains("hidden")) openCamera();
    else closeCamera();
  });
  cameraClose.addEventListener("click", closeCamera);

  if (inline) {
    root.querySelector("#count-inline-close")?.addEventListener("click", closeCamera);
    onLeavePage(closeCamera);
    if (lines.length === 1) {
      openLine(lines[0], inline.fromScan); // the usual case: straight to the quantity
    } else {
      render();
      if (lines.length === 0) scanInput.focus();
    }
    return handleScan;
  }

  bindSortControl(root, (next) => {
    sort = next;
    const qtyInput = linesEl.querySelector<HTMLInputElement>("#count-qty-input");
    if (open && qtyInput) open.initialQty = qtyInput.value; // the open form survives the re-render
    render();
  });

  const hidScanner = new HidScanner({ onScan: handleScan });
  hidScanner.attach();
  onLeavePage(() => {
    hidScanner.detach();
    closeCamera();
  });

  render();
  return null;
}
