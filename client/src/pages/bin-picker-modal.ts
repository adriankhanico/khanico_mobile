import type { BinOption, PickingLine } from "@khanico/shared";
import { apiErrorMessage, apiGet, apiPost } from "../lib/api-client";
import { icon } from "../lib/icons";
import { splitProductDisplayName } from "../lib/part-number";

function escapeHtml(value: string): string {
  const div = document.createElement("div");
  div.textContent = value;
  return div.innerHTML;
}

export interface BinPicker {
  /** Selects the bin with this barcode; false if it isn't one of the bins listed. */
  handleScan(code: string): boolean;
  close(): void;
}

/**
 * "move": lets staff pick a transfer line from a different bin than the one Odoo reserved — tap a bin
 * (or scan its shelf barcode), then take the whole line from it, or part of it to split the line.
 * "pick": picks the line by hand, asking which bin it was taken from (the current one included).
 */
export function openBinPicker(
  pickingId: number,
  line: PickingLine,
  mode: "move" | "pick",
  onTaken: (message: string) => void,
  onClose: () => void
): BinPicker {
  const picking = mode === "pick";
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-panel">
      <button type="button" class="modal-close" aria-label="Close">${icon("x")}</button>
      <h3>${escapeHtml(splitProductDisplayName(line.productName).name)}</h3>
      <p class="muted">${
        picking
          ? `Which shelf did you take it from? ${line.quantity} expected from ${escapeHtml(line.locationName)}.`
          : `${line.quantity} to pick, now from ${escapeHtml(line.locationName)}.`
      } Tap a bin or scan its shelf barcode.</p>
      <div id="bin-status"></div>
      <div class="modal-locations" id="bin-list"><p class="muted loading">Loading bins…</p></div>
    </div>
  `;
  document.body.appendChild(overlay);

  const statusEl = overlay.querySelector<HTMLDivElement>("#bin-status")!;
  const listEl = overlay.querySelector<HTMLDivElement>("#bin-list")!;
  let bins: BinOption[] = [];
  let selectedId: number | null = null;

  function close() {
    overlay.remove();
    onClose();
  }

  overlay.querySelector<HTMLButtonElement>(".modal-close")!.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });

  function render() {
    listEl.innerHTML =
      bins
        .map((bin) => {
          const selected = bin.locationId === selectedId;
          const defaultQty = Math.min(bin.availableQty, line.quantity);
          return `
            <div class="location-row bin-row ${bin.isCurrent && !picking ? "current" : ""} ${selected ? "selected" : ""}" data-bin-id="${bin.locationId}">
              <span>${escapeHtml(bin.locationName)}</span>
              <span class="muted">${bin.isCurrent ? "Current · " : ""}${bin.availableQty} free</span>
            </div>
            ${
              selected
                ? `<div class="move-form bin-take-form">
                    <label class="muted" for="bin-take-qty">${picking ? "Quantity picked from this bin" : "Quantity to take from this bin"}</label>
                    <input id="bin-take-qty" type="number" class="qty-input" value="${defaultQty}" min="0" max="${defaultQty}" step="any" />
                    <button type="button" id="bin-take-btn" class="btn-primary">${picking ? "Picked from here" : "Take from here"}</button>
                  </div>`
                : ""
            }`;
        })
        .join("") || `<p class="muted">No bin has this product free to take.</p>`;

    listEl.querySelectorAll<HTMLElement>("[data-bin-id]").forEach((row) => {
      row.addEventListener("click", () => select(Number(row.dataset.binId)));
    });
    listEl.querySelector<HTMLButtonElement>("#bin-take-btn")?.addEventListener("click", take);
  }

  function select(locationId: number) {
    const bin = bins.find((b) => b.locationId === locationId);
    if (!bin) return;
    if (bin.isCurrent && !picking) {
      statusEl.innerHTML = `<span class="muted">This line is already picked from ${escapeHtml(bin.locationName)}.</span>`;
      return;
    }
    statusEl.innerHTML = "";
    selectedId = locationId;
    render();
  }

  async function take() {
    const bin = bins.find((b) => b.locationId === selectedId)!;
    const quantity = Number(listEl.querySelector<HTMLInputElement>("#bin-take-qty")!.value);
    if (!(quantity > 0)) {
      statusEl.innerHTML = `<span class="error">Enter a quantity above 0.</span>`;
      return;
    }
    statusEl.textContent = "Saving…";
    try {
      await apiPost(`/pickings/${pickingId}/lines/${line.id}/${picking ? "pick-from" : "take"}`, {
        locationId: bin.locationId,
        quantity,
      });
      const rest = line.quantity - quantity;
      close();
      if (picking) {
        onTaken(`Picked ${quantity} from ${bin.locationName}.`);
      } else {
        onTaken(
          rest > 0
            ? `Taking ${quantity} from ${bin.locationName}; ${rest} still from ${line.locationName}.`
            : `Now picking from ${bin.locationName}.`
        );
      }
    } catch (err) {
      statusEl.innerHTML = `<span class="error">${escapeHtml(apiErrorMessage(err, "Failed to change the bin."))}</span>`;
    }
  }

  apiGet<BinOption[]>(`/pickings/${pickingId}/lines/${line.id}/bins`)
    .then((result) => {
      bins = result;
      render();
    })
    .catch((err) => {
      listEl.innerHTML = `<p class="error">${escapeHtml(apiErrorMessage(err, "Failed to load bins."))}</p>`;
    });

  return {
    handleScan(code) {
      const bin = bins.find((b) => b.barcode === code);
      if (!bin) {
        statusEl.innerHTML = `<span class="error">${escapeHtml(code)} isn't a bin with this product free to take.</span>`;
        return false;
      }
      select(bin.locationId);
      return true;
    },
    close,
  };
}
