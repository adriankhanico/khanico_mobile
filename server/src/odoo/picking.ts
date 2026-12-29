import type {
  BackorderDecisionResult,
  BinOption,
  CantFindReason,
  CantFindRequest,
  LocationOption,
  Picking,
  PickingLine,
  PickLocationOptions,
  PickingStatusFilter,
  PickingTypeGroup,
  PickingTypeSettings,
  ScanResult,
  ScanRules,
  ValidatePickingResult,
} from "@khanico/shared";
import { hasField, type OdooClient } from "./client.js";
import { config } from "../config.js";
import { getSettings } from "../settings-store.js";

const STATUS_FILTER_STATES: Record<Exclude<PickingStatusFilter, "all">, string[]> = {
  pending: ["assigned", "confirmed", "waiting"],
  ready: ["assigned"],
  waiting: ["confirmed", "waiting"],
  done: ["done"],
};

/**
 * stock.picking.type's display name is Odoo's default "{company}: {type name}"
 * many2one label (e.g. "Khanico Limited: Delivery Orders"). The company prefix
 * isn't useful here, so only the part after the last ": " is shown.
 */
export function stripCompanyPrefix(displayName: string): string {
  const separatorIndex = displayName.lastIndexOf(": ");
  return separatorIndex === -1 ? displayName : displayName.slice(separatorIndex + 2);
}

export const PICKING_FIELDS = [
  "id",
  "name",
  "picking_type_id",
  "state",
  "origin",
  "partner_id",
  "scheduled_date",
  "date_done",
  "location_id",
  "location_dest_id",
];

export function toPicking(row: any): Picking {
  return {
    id: row.id,
    name: row.name,
    pickingTypeId: row.picking_type_id[0],
    pickingTypeName: stripCompanyPrefix(row.picking_type_id[1]),
    state: row.state,
    origin: row.origin || null,
    partnerName: row.partner_id ? row.partner_id[1] : null,
    scheduledDate: row.scheduled_date || null,
    dateDone: row.date_done || null,
    locationName: row.location_id ? row.location_id[1] : null,
    locationDestName: row.location_dest_id ? row.location_dest_id[1] : null,
  };
}

interface AllowedScope {
  pickingTypeIds: number[] | null;
  warehouseIds: number[] | null;
}

/**
 * res.users.allowed_picking_type_ids/allowed_warehouse_ids restrict which
 * operation types and warehouses a user should see, but Odoo's own record rules only
 * enforce this on stock.picking.type itself, not on stock.picking — so it must be
 * applied explicitly here on every picking query.
 */
export async function getAllowedScope(client: OdooClient): Promise<AllowedScope> {
  // Ventor 19 renamed allowed_picking_type_ids to allowed_operation_type_ids
  const typesField = (await hasField(client, "res.users", "allowed_operation_type_ids"))
    ? "allowed_operation_type_ids"
    : "allowed_picking_type_ids";
  const rows = await client.searchRead(
    "res.users",
    [["id", "=", client.uid]],
    [typesField, "allowed_warehouse_ids"]
  );
  const user = rows[0];
  return {
    pickingTypeIds: user?.[typesField]?.length ? user[typesField] : null,
    warehouseIds: user?.allowed_warehouse_ids?.length ? user.allowed_warehouse_ids : null,
  };
}

export function applyScopeToDomain(domain: unknown[], scope: AllowedScope): unknown[] {
  const scoped = [...domain];
  if (scope.pickingTypeIds) {
    scoped.push(["picking_type_id", "in", scope.pickingTypeIds]);
  }
  if (scope.warehouseIds) {
    scoped.push(["picking_type_id.warehouse_id", "in", scope.warehouseIds]);
  }
  return scoped;
}

/**
 * The "Pick" step of a Pick/Pack/Ship warehouse flow (Odoo sequence_code "PICK") should
 * only ever show transfers that are actually Ready (stock reserved) — Confirmed/Waiting
 * pickings in that step aren't actionable yet, unlike other operation types where staff
 * may want to see upcoming work ahead of reservation.
 */
async function isPickOperationType(client: OdooClient, pickingTypeId: number): Promise<boolean> {
  const rows = await client.searchRead(
    "stock.picking.type",
    [["id", "=", pickingTypeId]],
    ["sequence_code"]
  );
  return rows[0]?.sequence_code === "PICK";
}

export async function listOpenPickings(
  client: OdooClient,
  pickingTypeId?: number,
  query?: string,
  status: PickingStatusFilter = "pending"
): Promise<Picking[]> {
  const domain: unknown[] = [];
  if (status !== "all") {
    const states =
      status === "pending" && pickingTypeId && (await isPickOperationType(client, pickingTypeId))
        ? ["assigned"]
        : STATUS_FILTER_STATES[status];
    domain.push(["state", "in", states]);
  }
  if (pickingTypeId) {
    domain.push(["picking_type_id", "=", pickingTypeId]);
  }

  const trimmed = query?.trim();
  if (trimmed) {
    domain.push(
      "|",
      "|",
      ["name", "ilike", trimmed],
      ["origin", "ilike", trimmed],
      ["partner_id.name", "ilike", trimmed]
    );
  }

  const scope = await getAllowedScope(client);
  const rows = await client.searchRead(
    "stock.picking",
    applyScopeToDomain(domain, scope),
    PICKING_FIELDS,
    { limit: 200, order: "id desc" }
  );

  return rows.map(toPicking);
}

export async function listOpenPickingsGrouped(
  client: OdooClient,
  query?: string
): Promise<PickingTypeGroup[]> {
  const pickings = await listOpenPickings(client, undefined, query);
  const groups = new Map<number, PickingTypeGroup>();

  for (const picking of pickings) {
    let group = groups.get(picking.pickingTypeId);
    if (!group) {
      group = {
        pickingTypeId: picking.pickingTypeId,
        pickingTypeName: picking.pickingTypeName,
        pickings: [],
        readyCount: 0,
        waitingCount: 0,
        lateCount: 0,
      };
      groups.set(picking.pickingTypeId, group);
    }
    group.pickings.push(picking);
  }

  // Counted like Odoo's Inventory Overview cards: "To Process" (ready), Waiting, and Late.
  // Groups keep their waiting transfers (even for the Pick step), so the list's Waiting tab can show them.
  const now = Date.now();
  for (const group of groups.values()) {
    for (const picking of group.pickings) {
      if (picking.state === "assigned") group.readyCount++;
      else group.waitingCount++;
      if (picking.scheduledDate && new Date(`${picking.scheduledDate.replace(" ", "T")}Z`).getTime() < now) {
        group.lateCount++;
      }
    }
  }

  return Array.from(groups.values()).sort((a, b) => a.pickingTypeName.localeCompare(b.pickingTypeName));
}

export async function getPicking(client: OdooClient, pickingId: number): Promise<Picking | null> {
  const scope = await getAllowedScope(client);
  const rows = await client.searchRead(
    "stock.picking",
    applyScopeToDomain([["id", "=", pickingId]], scope),
    PICKING_FIELDS
  );
  if (rows.length === 0) return null;
  return toPicking(rows[0]);
}

export async function getPickingTypeSettings(
  client: OdooClient,
  pickingTypeId: number
): Promise<PickingTypeSettings> {
  const result = await client.executeKw<any>("stock.picking.type", "get_warehouse_operation_settings", [
    [pickingTypeId],
  ]);
  return {
    id: result.id,
    name: result.name,
    whCode: result.wh_code,
    whName: result.wh_name,
    settings: result.settings,
  };
}

const CHAIN_MOVE_FIELDS = ["id", "product_id", "description_picking", "purchase_line_id", "move_orig_ids"];
/** How many steps back (e.g. Putaway ← Quarantine ← Receipt) to look for the purchase order line. */
const MAX_CHAIN_DEPTH = 4;

/**
 * Drops the product's own name from a description: Odoo often starts description_picking and
 * PO line names with "[CODE] Name", which the line already shows. Null if nothing else is left.
 */
function stripProductName(description: string | false | null, productDisplayName: string): string | null {
  if (!description) return null;
  const plainName = productDisplayName.replace(/^\[[^\]]*\]\s*/, "");
  const lines = description.split("\n");
  while (lines.length > 0 && [productDisplayName, plainName, ""].includes(lines[0].trim())) lines.shift();
  const rest = lines.join("\n").trim();
  return rest || null;
}

/**
 * For each move whose goods came from a purchase order — directly (a receipt) or further back in
 * its chain of origin moves (e.g. a Quarantine → Stock transfer after the receipt) — finds the most
 * useful description: the first one along the chain that says more than the product name, falling
 * back to the PO line's own description. Moves with no purchase order behind them are left out.
 */
async function getPurchaseDescriptions(client: OdooClient, startMoves: any[]): Promise<Map<number, string | null>> {
  interface Trace {
    productName: string;
    description: string | null;
    purchaseLineId: number | null;
    frontier: number[];
  }
  const traces = new Map<number, Trace>();
  for (const move of startMoves) {
    traces.set(move.id, {
      productName: move.product_id[1],
      description: stripProductName(move.description_picking, move.product_id[1]),
      purchaseLineId: move.purchase_line_id ? move.purchase_line_id[0] : null,
      frontier: move.move_orig_ids,
    });
  }

  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
    const open = [...traces.values()].filter((t) => t.purchaseLineId === null && t.frontier.length > 0);
    if (open.length === 0) break;
    const originIds = [...new Set(open.flatMap((t) => t.frontier))];
    const origins = new Map<number, any>();
    for (const row of await client.searchRead("stock.move", [["id", "in", originIds]], CHAIN_MOVE_FIELDS)) {
      origins.set(row.id, row);
    }
    for (const trace of open) {
      const moves = trace.frontier.map((id) => origins.get(id)).filter(Boolean);
      for (const move of moves) {
        trace.description ??= stripProductName(move.description_picking, trace.productName);
        if (move.purchase_line_id && trace.purchaseLineId === null) trace.purchaseLineId = move.purchase_line_id[0];
      }
      trace.frontier = [...new Set(moves.flatMap((move) => move.move_orig_ids as number[]))];
    }
  }

  const missing = [...traces.values()].filter((t) => t.purchaseLineId !== null && t.description === null);
  const lineNames = new Map<number, string>();
  if (missing.length > 0) {
    const lineIds = [...new Set(missing.map((t) => t.purchaseLineId!))];
    for (const row of await client.searchRead("purchase.order.line", [["id", "in", lineIds]], ["id", "name"])) {
      lineNames.set(row.id, row.name);
    }
  }

  const result = new Map<number, string | null>();
  for (const [moveId, trace] of traces) {
    if (trace.purchaseLineId === null) continue;
    result.set(
      moveId,
      trace.description ?? stripProductName(lineNames.get(trace.purchaseLineId) ?? null, trace.productName)
    );
  }
  return result;
}

export async function getPickingLines(client: OdooClient, pickingId: number): Promise<PickingLine[]> {
  const rows = await client.executeKw<any[]>(
    "stock.move.line",
    "search_read",
    [[["picking_id", "=", pickingId]]],
    {
      fields: [
        "id",
        "product_id",
        "quantity",
        "picked",
        "lot_id",
        "location_id",
        "location_dest_id",
        "x_studio_desc_on_order",
        "move_id",
      ],
    }
  );

  const moveIds = [...new Set(rows.map((row) => row.move_id[0]))];
  const demandByMoveId = new Map<number, number>();
  const pickingDescriptionByMoveId = new Map<number, string | null>();
  const pickStatusByMoveId = new Map<number, { pickStatus: string | null; needsLocation: boolean }>();
  let purchaseDescriptionByMoveId = new Map<number, string | null>();
  if (moveIds.length > 0) {
    const pickMainFirst = await hasField(client, "stock.move", "khanico_pick_from");
    const moveRows = await client.searchRead("stock.move", [["id", "in", moveIds]], [
      "id",
      "product_uom_qty",
      ...CHAIN_MOVE_FIELDS,
      ...(pickMainFirst ? ["khanico_pick_from", "khanico_needs_location"] : []),
    ]);
    for (const row of moveRows) {
      demandByMoveId.set(row.id, row.product_uom_qty);
      pickingDescriptionByMoveId.set(row.id, row.description_picking || null);
      if (pickMainFirst) {
        pickStatusByMoveId.set(row.id, {
          pickStatus: row.khanico_pick_from || null,
          needsLocation: Boolean(row.khanico_needs_location),
        });
      }
    }
    purchaseDescriptionByMoveId = await getPurchaseDescriptions(client, moveRows);
  }

  const productIds = [...new Set(rows.map((row) => row.product_id[0]))];
  const slByProductId = new Map<number, string | null>();
  if (productIds.length > 0) {
    const productRows = await client.searchRead(
      "product.product",
      [["id", "in", productIds]],
      ["id", "x_studio_sl"]
    );
    for (const row of productRows) {
      slByProductId.set(row.id, row.x_studio_sl || null);
    }
  }

  return rows.map((row) => ({
    id: row.id,
    productId: row.product_id[0],
    productName: row.product_id[1],
    productDescription: row.x_studio_desc_on_order || null,
    productBarcode: null,
    productSl: slByProductId.get(row.product_id[0]) ?? null,
    pickingDescription: pickingDescriptionByMoveId.get(row.move_id[0]) ?? null,
    purchaseDescription: purchaseDescriptionByMoveId.get(row.move_id[0]) ?? null,
    requestedQty: demandByMoveId.get(row.move_id[0]) ?? row.quantity,
    quantity: row.quantity,
    picked: row.picked,
    lotId: row.lot_id ? row.lot_id[0] : null,
    locationId: row.location_id[0],
    locationName: row.location_id[1],
    locationDestId: row.location_dest_id[0],
    locationDestName: row.location_dest_id[1],
    ...pickStatusByMoveId.get(row.move_id[0]),
  }));
}

/**
 * A transfer's demand (stock.move), for transfers that aren't Ready yet. Odoo only creates the
 * stock.move.line rows getPickingLines reads once stock is reserved, so Waiting transfers have
 * none — but their moves already say what's coming. Lines here are keyed by move id and are for
 * display only: nothing can be scanned or picked against them.
 */
export async function getPickingDemandLines(client: OdooClient, pickingId: number): Promise<PickingLine[]> {
  // The Studio description lives on stock.move.line; only read it from stock.move if it exists there too.
  const descFields = await client.executeKw<Record<string, unknown>>(
    "stock.move",
    "fields_get",
    [["x_studio_desc_on_order"]],
    { attributes: ["type"] }
  );
  const hasDescOnOrder = "x_studio_desc_on_order" in descFields;

  const moves = await client.searchRead(
    "stock.move",
    [
      ["picking_id", "=", pickingId],
      ["state", "!=", "cancel"],
    ],
    [
      "product_uom_qty",
      "quantity",
      "location_id",
      "location_dest_id",
      ...CHAIN_MOVE_FIELDS,
      ...(hasDescOnOrder ? ["x_studio_desc_on_order"] : []),
    ],
    { order: "sequence, id" }
  );
  if (moves.length === 0) return [];

  const purchaseDescriptionByMoveId = await getPurchaseDescriptions(client, moves);

  const productIds = [...new Set(moves.map((move) => move.product_id[0]))];
  const slByProductId = new Map<number, string | null>();
  const productRows = await client.searchRead("product.product", [["id", "in", productIds]], ["id", "x_studio_sl"]);
  for (const row of productRows) {
    slByProductId.set(row.id, row.x_studio_sl || null);
  }

  return moves.map((move) => ({
    id: move.id,
    productId: move.product_id[0],
    productName: move.product_id[1],
    productDescription: (hasDescOnOrder && move.x_studio_desc_on_order) || null,
    productBarcode: null,
    productSl: slByProductId.get(move.product_id[0]) ?? null,
    pickingDescription: move.description_picking || null,
    purchaseDescription: purchaseDescriptionByMoveId.get(move.id) ?? null,
    requestedQty: move.product_uom_qty,
    quantity: move.quantity,
    picked: false,
    lotId: null,
    locationId: move.location_id[0],
    locationName: move.location_id[1],
    locationDestId: move.location_dest_id[0],
    locationDestName: move.location_dest_id[1],
  }));
}

/**
 * On a Ready transfer, the demand lines Odoo reserved nothing for (no stock), which
 * getPickingLines can't show since they have no stock.move.line. Display-only, keyed by move id.
 */
export async function getUnreservedDemandLines(client: OdooClient, pickingId: number): Promise<PickingLine[]> {
  const [moveLines, demand] = await Promise.all([
    client.searchRead("stock.move.line", [["picking_id", "=", pickingId]], ["move_id"]),
    getPickingDemandLines(client, pickingId),
  ]);
  const reservedMoveIds = new Set(moveLines.map((row: any) => row.move_id[0]));
  return demand.filter((line) => !reservedMoveIds.has(line.id));
}

async function findProductIdByBarcode(client: OdooClient, barcode: string): Promise<number | null> {
  const products = await client.searchRead("product.product", [["barcode", "=", barcode]], ["id"], {
    limit: 1,
  });
  return products[0]?.id ?? null;
}

export class InvalidBinError extends Error {}
export class SourceScanRequiredError extends Error {}

/**
 * Whether an operation type requires a confirmed shelf for every product: as set on the Settings page,
 * or, until that's first saved, if its name is listed in SOURCE_SCAN_OPERATION_TYPES.
 */
export async function isSourceScanRequired(pickingTypeId: number, pickingTypeName: string): Promise<boolean> {
  const settings = await getSettings();
  if (settings) return settings.sourceScanPickingTypeIds.includes(pickingTypeId);
  return config.sourceScanOperationTypes.includes(pickingTypeName.trim().toLowerCase());
}

export async function getScanRules(client: OdooClient, pickingId: number): Promise<ScanRules> {
  const pickings = await client.searchRead("stock.picking", [["id", "=", pickingId]], ["picking_type_id"]);
  const types = await client.searchRead("stock.picking.type", [["id", "=", pickings[0].picking_type_id[0]]], ["name"]);
  return { sourceScanRequired: await isSourceScanRequired(types[0].id, types[0].name) };
}

/** The transfer's source location: lines can only be picked from bins inside it. */
async function getPickingSourceLocationId(client: OdooClient, pickingId: number): Promise<number> {
  const rows = await client.searchRead("stock.picking", [["id", "=", pickingId]], ["location_id"]);
  return rows[0].location_id[0];
}

/** A bin under the transfer's source location with this barcode, if there is one. */
async function findBinByBarcode(client: OdooClient, pickingId: number, barcode: string): Promise<LocationOption | null> {
  const sourceLocationId = await getPickingSourceLocationId(client, pickingId);
  const rows = await client.searchRead(
    "stock.location",
    [
      ["barcode", "=", barcode],
      ["usage", "=", "internal"],
      ["id", "child_of", sourceLocationId],
    ],
    ["id", "complete_name", "barcode"],
    { limit: 1 }
  );
  return rows[0] ? { id: rows[0].id, name: rows[0].complete_name, barcode: rows[0].barcode || null } : null;
}

const BIN_LINE_FIELDS = ["picking_id", "move_id", "product_id", "product_uom_id", "location_id", "location_dest_id", "quantity", "lot_id", "picked"];

async function getLineOnPicking(client: OdooClient, pickingId: number, lineId: number): Promise<any> {
  const rows = await client.searchRead("stock.move.line", [["id", "=", lineId]], BIN_LINE_FIELDS);
  if (rows.length === 0 || rows[0].picking_id?.[0] !== pickingId) {
    throw new InvalidBinError("This line isn't on this transfer.");
  }
  return rows[0];
}

/**
 * Bins under the transfer's source location holding the line's product, with the quantity free to
 * take in each: on hand minus what's already reserved, plus this line's own reservation in its
 * current bin (moving it frees that up).
 */
async function getBinsForLine(client: OdooClient, pickingId: number, line: any): Promise<BinOption[]> {
  const sourceLocationId = await getPickingSourceLocationId(client, pickingId);
  const quants = await client.searchRead(
    "stock.quant",
    [
      ["product_id", "=", line.product_id[0]],
      ["location_id", "child_of", sourceLocationId],
      ["location_id.usage", "=", "internal"],
      ["quantity", ">", 0],
    ],
    ["location_id", "quantity", "reserved_quantity"],
    { order: "location_id" }
  );

  const binsById = new Map<number, BinOption>();
  for (const quant of quants) {
    const locationId = quant.location_id[0];
    const bin = binsById.get(locationId) ?? {
      locationId,
      locationName: quant.location_id[1],
      barcode: null,
      availableQty: 0,
      isCurrent: locationId === line.location_id[0],
    };
    // Separate lots/packages in the same bin come back as separate quants.
    bin.availableQty += quant.quantity - quant.reserved_quantity;
    binsById.set(locationId, bin);
  }
  const current = binsById.get(line.location_id[0]);
  if (current) current.availableQty += line.quantity;

  const bins = [...binsById.values()].filter((bin) => bin.isCurrent || bin.availableQty > 0);
  if (bins.length > 0) {
    const locations = await client.searchRead("stock.location", [["id", "in", bins.map((b) => b.locationId)]], ["id", "barcode"]);
    for (const location of locations) {
      binsById.get(location.id)!.barcode = location.barcode || null;
    }
  }
  return bins;
}

export async function listBinsForLine(client: OdooClient, pickingId: number, lineId: number): Promise<BinOption[]> {
  return getBinsForLine(client, pickingId, await getLineOnPicking(client, pickingId, lineId));
}

/**
 * Picks `quantity` of a line from another bin instead of the one Odoo reserved. The whole line
 * moves when it's the full quantity; otherwise it's split, leaving the rest in the original bin.
 * Odoo moves the reservation itself when a move line's location or quantity is written.
 * Returns the id of the line now in the new bin.
 */
export async function takeLineFromBin(
  client: OdooClient,
  pickingId: number,
  lineId: number,
  locationId: number,
  quantity: number
): Promise<number> {
  const line = await getLineOnPicking(client, pickingId, lineId);
  if (line.lot_id) {
    throw new InvalidBinError(`"${line.product_id[1]}" is tracked by lot/serial number — change its bin in Odoo.`);
  }
  if (line.location_id[0] === locationId) {
    throw new InvalidBinError("The line is already picked from this bin.");
  }
  if (!(quantity > 0) || quantity > line.quantity) {
    throw new InvalidBinError(`Quantity must be between 0 and ${line.quantity}.`);
  }
  const bin = (await getBinsForLine(client, pickingId, line)).find((b) => b.locationId === locationId);
  if (!bin || bin.availableQty <= 0) {
    throw new InvalidBinError("None of this product is free to take in that bin.");
  }
  if (quantity > bin.availableQty) {
    throw new InvalidBinError(`Only ${bin.availableQty} free to take in ${bin.locationName}.`);
  }

  if (quantity === line.quantity) {
    await client.executeKw("stock.move.line", "write", [[lineId], { location_id: locationId }]);
    return lineId;
  }
  await client.executeKw("stock.move.line", "write", [[lineId], { quantity: line.quantity - quantity }]);
  return client.executeKw<number>("stock.move.line", "create", [
    {
      move_id: line.move_id[0],
      picking_id: pickingId,
      product_id: line.product_id[0],
      product_uom_id: line.product_uom_id[0],
      location_id: locationId,
      location_dest_id: line.location_dest_id[0],
      quantity,
      picked: line.picked,
    },
  ]);
}

/**
 * Picks a line by hand, saying which bin `quantity` was taken from — the manual alternative to scanning
 * the shelf then the product. The line moves (or splits) to that bin if Odoo reserved it elsewhere.
 */
export async function pickLineFromBin(
  client: OdooClient,
  pickingId: number,
  lineId: number,
  locationId: number,
  quantity: number
): Promise<number> {
  const line = await getLineOnPicking(client, pickingId, lineId);
  if (!(quantity > 0)) {
    throw new InvalidBinError("Quantity must be above 0.");
  }
  const pickedLineId =
    line.location_id[0] === locationId ? lineId : await takeLineFromBin(client, pickingId, lineId, locationId, quantity);
  await confirmMoveLine(client, pickedLineId, quantity);
  return pickedLineId;
}

/**
 * A scan on a transfer: a bin barcode selects that bin; a product barcode confirms the product's next
 * unpicked line. With a bin selected, the product is picked from that bin — the line moves (or splits,
 * if the bin has less than the line needs) when Odoo reserved it somewhere else.
 */
export async function scanOnPicking(
  client: OdooClient,
  pickingId: number,
  barcode: string,
  qty?: number,
  locationId?: number
): Promise<ScanResult | null> {
  const productId = await findProductIdByBarcode(client, barcode);
  if (productId === null) {
    const location = await findBinByBarcode(client, pickingId, barcode);
    return location ? { kind: "location", location } : null;
  }

  const unpicked = (await getPickingLines(client, pickingId)).filter((l) => l.productId === productId && !l.picked);
  if (unpicked.length === 0) return null;
  if (!locationId && (await getScanRules(client, pickingId)).sourceScanRequired) {
    throw new SourceScanRequiredError("Scan the shelf you're picking this product from first.");
  }

  const line = (locationId && unpicked.find((l) => l.locationId === locationId)) || unpicked[0];
  if (!locationId || line.locationId === locationId) {
    await confirmMoveLine(client, line.id, qty ?? line.quantity);
    return { kind: "product", lineId: line.id, message: null };
  }

  const bin = (await listBinsForLine(client, pickingId, line.id)).find((b) => b.locationId === locationId);
  if (!bin || bin.availableQty <= 0) {
    throw new InvalidBinError(`No ${line.productName} free to take in this bin.`);
  }
  const takeQty = Math.min(qty ?? line.quantity, line.quantity, bin.availableQty);
  const newLineId = await takeLineFromBin(client, pickingId, line.id, locationId, takeQty);
  await confirmMoveLine(client, newLineId, takeQty);
  const remaining = line.quantity - takeQty;
  return {
    kind: "product",
    lineId: newLineId,
    message:
      remaining > 0
        ? `Took ${takeQty} from ${bin.locationName}. ${remaining} still to pick from ${line.locationName}.`
        : `Picked from ${bin.locationName} instead of ${line.locationName}.`,
  };
}

export class OverRequestedQtyError extends Error {
  constructor(public requestedQty: number) {
    super(`Quantity cannot exceed the requested amount (${requestedQty}).`);
  }
}

/** Looks up the "Demand" (stock.move.product_uom_qty) for a single move line, the same value getPickingLines() exposes as requestedQty. */
async function getRequestedQtyForLine(client: OdooClient, lineId: number): Promise<number> {
  const lineRows = await client.searchRead("stock.move.line", [["id", "=", lineId]], ["move_id", "quantity"]);
  if (lineRows.length === 0) {
    throw new Error("Move line not found");
  }
  const moveId = lineRows[0].move_id[0];
  const moveRows = await client.searchRead("stock.move", [["id", "=", moveId]], ["product_uom_qty"]);
  return moveRows[0]?.product_uom_qty ?? lineRows[0].quantity;
}

async function assertWithinRequestedQty(client: OdooClient, lineId: number, quantity: number): Promise<void> {
  const requestedQty = await getRequestedQtyForLine(client, lineId);
  if (quantity > requestedQty) {
    throw new OverRequestedQtyError(requestedQty);
  }
}

export async function updateMoveLineQuantity(
  client: OdooClient,
  lineId: number,
  quantity: number
): Promise<void> {
  await assertWithinRequestedQty(client, lineId, quantity);
  await client.executeKw("stock.move.line", "write", [[lineId], { quantity }]);
}

export async function confirmMoveLine(
  client: OdooClient,
  lineId: number,
  quantity: number,
  lotId?: number
): Promise<void> {
  await assertWithinRequestedQty(client, lineId, quantity);
  const values: Record<string, unknown> = { quantity, picked: true };
  if (lotId) {
    values.lot_id = lotId;
  }
  await client.executeKw("stock.move.line", "write", [[lineId], values]);
}

export async function setMoveLinePicked(
  client: OdooClient,
  pickingId: number,
  lineId: number,
  picked: boolean
): Promise<void> {
  if (picked && (await getScanRules(client, pickingId)).sourceScanRequired) {
    throw new SourceScanRequiredError("Scan the shelf, then the product, to pick it.");
  }
  await client.executeKw("stock.move.line", "write", [[lineId], { picked }]);
}

interface BackorderWizardAction {
  res_model: string;
  context?: { default_pick_ids?: unknown; default_show_transfers?: boolean };
}

function isBackorderWizardAction(value: unknown): value is BackorderWizardAction {
  return (
    typeof value === "object" &&
    value !== null &&
    "res_model" in value &&
    (value as any).res_model === "stock.backorder.confirmation"
  );
}

/** "lines" = a move line id, "moves" = a move id (a product nothing was reserved for). */
export type PickTarget = "lines" | "moves";

async function moveIdForLine(client: OdooClient, pickingId: number, lineId: number, kind: PickTarget = "lines"): Promise<number | null> {
  if (kind === "moves") {
    const moves = await client.searchRead("stock.move", [["id", "=", lineId], ["picking_id", "=", pickingId]], ["id"]);
    return moves[0]?.id ?? null;
  }
  const rows = await client.searchRead(
    "stock.move.line",
    [
      ["id", "=", lineId],
      ["picking_id", "=", pickingId],
    ],
    ["move_id"]
  );
  return rows[0]?.move_id ? rows[0].move_id[0] : null;
}

/** khanico_pick_main_first: the shortfall and other locations with stock. Null if the line isn't on this picking. */
export async function getPickLocationOptions(
  client: OdooClient,
  pickingId: number,
  lineId: number,
  kind: PickTarget = "lines"
): Promise<PickLocationOptions | null> {
  const moveId = await moveIdForLine(client, pickingId, lineId, kind);
  if (moveId === null) return null;
  const options = await client.executeKw<PickLocationOptions>("stock.move", "khanico_location_options", [[moveId]]);
  // Barcodes let the picker scan the shelf instead of tapping it
  const ids = options.locations.map((loc) => loc.id);
  const rows = ids.length ? await client.searchRead("stock.location", [["id", "in", ids]], ["barcode"]) : [];
  const barcodes = new Map<number, string | null>(rows.map((row: any) => [row.id, row.barcode || null]));
  return { ...options, locations: options.locations.map((loc) => ({ ...loc, barcode: barcodes.get(loc.id) ?? null })) };
}

/** Reserves `quantity` (move's unit) from `locationId` through the module's wizard, which checks the location. */
export async function selectPickLocation(
  client: OdooClient,
  pickingId: number,
  lineId: number,
  locationId: number,
  quantity: number,
  kind: PickTarget = "lines"
): Promise<boolean> {
  const moveId = await moveIdForLine(client, pickingId, lineId, kind);
  if (moveId === null) return false;
  const wizardId = await client.executeKw<number>("khanico.pick.location.select", "create", [
    { move_id: moveId, location_id: locationId, quantity },
  ]);
  await client.executeKw("khanico.pick.location.select", "action_reserve", [[wizardId]]);
  return true;
}

function isLocationCheckAction(value: unknown): value is { context?: { default_product_names?: string } } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as any).res_model === "khanico.pick.location.confirm"
  );
}

export async function validatePicking(
  client: OdooClient,
  pickingId: number,
  locationsConfirmed = false
): Promise<ValidatePickingResult> {
  // With nothing picked, Odoo's button_validate picks every line itself, which would skip the shelf scans.
  if ((await getScanRules(client, pickingId)).sourceScanRequired) {
    const pickedCount = await client.searchCount("stock.move.line", [
      ["picking_id", "=", pickingId],
      ["picked", "=", true],
    ]);
    if (pickedCount === 0) {
      throw new SourceScanRequiredError("Scan each product's shelf and the product before validating.");
    }
  }
  const result = await client.executeKw<unknown>(
    "stock.picking",
    "button_validate",
    [[pickingId]],
    locationsConfirmed ? { context: { khanico_locations_confirmed: true } } : {}
  );
  if (result === true) {
    return { validated: true, backorder: null };
  }

  if (isLocationCheckAction(result)) {
    return { validated: false, backorder: null, locationCheck: { products: result.context?.default_product_names ?? "" } };
  }

  if (isBackorderWizardAction(result)) {
    const wizardId = await client.executeKw<number>("stock.backorder.confirmation", "create", [
      {
        pick_ids: [[4, pickingId]],
        show_transfers: result.context?.default_show_transfers ?? false,
      },
    ]);
    return { validated: false, backorder: { wizardId } };
  }

  throw new Error("Unexpected response from button_validate");
}

export async function resolveBackorder(
  client: OdooClient,
  pickingId: number,
  wizardId: number,
  createBackorder: boolean
): Promise<BackorderDecisionResult> {
  const method = createBackorder ? "process" : "process_cancel_backorder";
  await client.executeKw("stock.backorder.confirmation", method, [[wizardId]], {
    context: {
      button_validate_picking_ids: [pickingId],
      default_show_transfers: false,
      default_pick_ids: [[4, pickingId]],
      // The backorder wizard re-runs button_validate; the location check was already passed to get here.
      khanico_locations_confirmed: true,
    },
  });

  const wizardRows = await client
    .executeKw<any[]>("stock.backorder.confirmation", "read", [[wizardId]], { fields: ["pick_ids"] })
    .catch(() => []);

  const pickIds: number[] = wizardRows[0]?.pick_ids ?? [];
  let backorderName: string | null = null;
  if (createBackorder && pickIds.length > 0) {
    const backorders = await client.searchRead(
      "stock.picking",
      [["backorder_id", "in", pickIds]],
      ["id", "name"]
    );
    backorderName = backorders[0]?.name ?? null;
  }

  return { validated: true, backorderName };
}

const CANT_FIND_LABELS: Record<CantFindReason, string> = {
  empty: "Bin is empty",
  fewer: "Found fewer",
  wrong_product: "Wrong product in bin",
};

/** The Odoo user "Inventory" (by name or login), who does the recounts; null unless exactly one matches. */
async function findRecountUserId(client: OdooClient): Promise<number | null> {
  const users = await client.searchRead(
    "res.users",
    ["|", ["name", "=ilike", "inventory"], ["login", "=ilike", "inventory"]],
    ["id"],
    { limit: 2 }
  );
  return users.length === 1 ? users[0].id : null;
}

/**
 * "Can't find it" on a pick line: flags the bin for a recount the way Odoo's "Request a Count" does
 * (count date today, assigned to the "Inventory" user; if there's no such user, to whoever already
 * has it, else this user), notes it on the transfer,
 * and unless the picker takes it from another bin, keeps only what was found reserved. The rest
 * goes to a backorder on validation as usual. Returns false if the line isn't on this picking.
 */
export async function flagCantFind(
  client: OdooClient,
  pickingId: number,
  lineId: number,
  { reason, foundQty = 0, keepLine = false }: CantFindRequest
): Promise<boolean> {
  const [line] = await client.searchRead(
    "stock.move.line",
    [["id", "=", lineId], ["picking_id", "=", pickingId]],
    ["product_id", "location_id", "lot_id", "package_id", "quantity"]
  );
  if (!line) return false;
  if (reason === "fewer" && !(foundQty > 0 && foundQty < line.quantity)) {
    throw new InvalidBinError(`Enter how many you found: more than 0 and less than ${line.quantity}.`);
  }

  const quants = await client.searchRead(
    "stock.quant",
    [
      ["product_id", "=", line.product_id[0]],
      ["location_id", "=", line.location_id[0]],
      ["lot_id", "=", line.lot_id ? line.lot_id[0] : false],
      ["package_id", "=", line.package_id ? line.package_id[0] : false],
    ],
    ["user_id"]
  );
  const today = new Date().toISOString().slice(0, 10);
  const recountUserId = await findRecountUserId(client);
  for (const quant of quants) {
    await client.executeKw(
      "stock.quant",
      "write",
      [[quant.id], { inventory_date: today, user_id: recountUserId ?? (quant.user_id ? quant.user_id[0] : client.uid) }],
      { context: { inventory_mode: true } }
    );
  }

  const found = reason === "fewer" ? ` (found ${foundQty} of ${line.quantity})` : "";
  await client.executeKw("stock.picking", "message_post", [[pickingId]], {
    body: `Can't find ${line.product_id[1]} at ${line.location_id[1]}: ${CANT_FIND_LABELS[reason]}${found}. Flagged for a recount.`,
  });

  if (keepLine) return true;
  if (reason === "fewer") {
    await client.executeKw("stock.move.line", "write", [[lineId], { quantity: foundQty }]);
  } else {
    await client.executeKw("stock.move.line", "unlink", [[lineId]]);
  }
  return true;
}
