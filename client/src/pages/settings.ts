import type { OperationTypeSetting } from "@khanico/shared";
import { apiErrorMessage, apiGet, apiPut, isAdmin } from "../lib/api-client";

function escapeHtml(value: string): string {
  const div = document.createElement("div");
  div.textContent = value;
  return div.innerHTML;
}

/** Admin-only app settings: which operation types need a confirmed shelf for every product. */
export async function mountSettings(root: HTMLElement) {
  if (!isAdmin()) {
    root.innerHTML = `<section class="page"><h2>Settings</h2><p class="error">Only administrators can change settings.</p></section>`;
    return;
  }
  root.innerHTML = `<section class="page"><h2>Settings</h2><p class="muted loading">Loading…</p></section>`;

  let types: OperationTypeSetting[];
  try {
    types = await apiGet<OperationTypeSetting[]>("/settings/operation-types");
  } catch (err) {
    root.innerHTML = `<section class="page"><h2>Settings</h2><p class="error">${escapeHtml(
      apiErrorMessage(err, "Failed to load settings.")
    )}</p></section>`;
    return;
  }

  root.innerHTML = `
    <section class="page">
      <h2>Settings</h2>
      <h3 class="settings-heading">Require shelf for every product</h3>
      <p class="muted settings-help">
        On these operation types, staff must confirm the shelf for every product they pick — by scanning
        the shelf then the product, or by tapping the item's tick and choosing its shelf.
      </p>
      <div id="settings-status"></div>
      <div class="settings-list">
        ${types
          .map(
            (t) => `
              <label class="settings-row">
                <span>
                  <span class="settings-row-name">${escapeHtml(t.name)}</span>
                  ${t.warehouseName ? `<span class="muted settings-row-meta">${escapeHtml(t.warehouseName)}</span>` : ""}
                </span>
                <input type="checkbox" class="switch" data-type-id="${t.id}" ${t.sourceScanRequired ? "checked" : ""} />
              </label>`
          )
          .join("")}
      </div>
    </section>
  `;

  const status = root.querySelector<HTMLDivElement>("#settings-status")!;
  root.querySelectorAll<HTMLInputElement>("[data-type-id]").forEach((input) => {
    input.addEventListener("change", async () => {
      const type = types.find((t) => t.id === Number(input.dataset.typeId))!;
      input.disabled = true;
      try {
        await apiPut(`/settings/operation-types/${type.id}`, { sourceScanRequired: input.checked });
        status.innerHTML = `<span class="success">${escapeHtml(type.name)}: shelf ${
          input.checked ? "required" : "no longer required"
        } for every product.</span>`;
      } catch (err) {
        input.checked = !input.checked;
        status.innerHTML = `<span class="error">${escapeHtml(apiErrorMessage(err, "Failed to save the setting."))}</span>`;
      } finally {
        input.disabled = false;
      }
    });
  });
}
