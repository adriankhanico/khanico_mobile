export interface Product {
  id: number;
  name: string;
  defaultCode: string | null;
  barcode: string | null;
  /** Every barcode that identifies this product: the main one first, then any additional ones. */
  barcodes: string[];
  sl: string | null;
  listPrice: number;
  priceWithVat: number;
  qtyAvailable: number;
}

export interface StockLocationQty {
  locationId: number;
  locationName: string;
  quantity: number;
}

export interface Partner {
  id: number;
  name: string;
  email: string | null;
}

export interface PickingLine {
  id: number;
  productId: number;
  productName: string;
  productDescription: string | null;
  productBarcode: string | null;
  productSl: string | null;
  /** stock.move.description_picking — the free-text "Description of Picking" on the move. */
  pickingDescription: string | null;
  /**
   * For goods that came in on a purchase order — the receipt itself or a later step such as
   * Quarantine → Stock — the PO line's description, from the move chain. Null otherwise, or
   * when it only repeats the product name.
   */
  purchaseDescription: string | null;
  requestedQty: number;
  quantity: number;
  picked: boolean;
  lotId: number | null;
  locationId: number;
  locationName: string;
  locationDestId: number;
  locationDestName: string;
  /** khanico_pick_main_first status, e.g. "Select a location" / "Partly in Main"; null when fully from Main or not installed. */
  pickStatus?: string | null;
  /** Short in Main with stock elsewhere: Odoo blocks validation until a location is selected. */
  needsLocation?: boolean;
}

/** Where a line short in Main can take the rest from (khanico_pick_main_first), in the move's unit. */
export interface PickLocationOptions {
  shortfall: number;
  uom: string;
  locations: { id: number; name: string; quantity: number; barcode: string | null }[];
}

export interface Picking {
  id: number;
  name: string;
  pickingTypeId: number;
  pickingTypeName: string;
  state: string;
  origin: string | null;
  partnerName: string | null;
  scheduledDate: string | null;
  dateDone: string | null;
  locationName: string | null;
  locationDestName: string | null;
}

export type PickingStatusFilter = "pending" | "ready" | "waiting" | "done" | "all";

export interface PickingTypeSettings {
  id: number;
  name: string;
  whCode: string;
  whName: string;
  settings: Record<string, unknown>;
}

export interface PickingTypeGroup {
  pickingTypeId: number;
  pickingTypeName: string;
  /** Every open transfer of this type (ready and waiting). */
  pickings: Picking[];
  /** Ready to process (Odoo state "assigned") — what Odoo's overview calls "To Process". */
  readyCount: number;
  /** Not ready yet: waiting for stock or for another operation. */
  waitingCount: number;
  /** Open transfers whose scheduled date has passed. */
  lateCount: number;
}

export interface DashboardCategoryCount {
  pickingTypeId: number;
  pickingTypeName: string;
  /** Ready to process (Odoo state "assigned") — what Odoo's overview calls "To Process". */
  readyCount: number;
  /** Not ready yet: waiting for stock or for another operation. */
  waitingCount: number;
  /** Open transfers whose scheduled date has passed. */
  lateCount: number;
}

export interface DashboardSummary {
  pendingByCategory: DashboardCategoryCount[];
  /** Stock count lines assigned to the current user that haven't been counted yet. */
  myCountsToDo: number;
  /** In-stock products with no barcode in Odoo. */
  missingBarcodeCount: number;
  draftOrderCount: number;
  recentOrders: SaleOrderSummary[];
}

export interface SaleOrderSummary {
  id: number;
  name: string;
  partnerName: string;
  state: string;
  amountTotal: number;
  dateOrder: string | null;
  salespersonName: string | null;
}

export interface SaleOrderLineInput {
  productId: number;
  quantity: number;
  priceUnit?: number;
}

export interface SaleOrderLine extends SaleOrderLineInput {
  lineId: number;
  productName: string;
  sl: string | null;
  description: string | null;
  priceUnit: number;
  costPrice: number;
}

export type HoseIntegrityStatus = "no_snapshot" | "ok" | "mismatch";

export interface SaleOrderDetail {
  id: number;
  name: string;
  partnerId: number;
  partnerName: string;
  dateOrder: string | null;
  salespersonName: string | null;
  state: string;
  amountUntaxed: number;
  amountTax: number;
  amountTotal: number;
  editable: boolean;
  poNumber: string | null;
  isHoseOrder: boolean;
  hoseCanToggle: boolean;
  hoseIntegrityStatus: HoseIntegrityStatus | null;
  lines: SaleOrderLine[];
  pickings: Picking[];
}

export interface SaleOrderCreateInput {
  partnerId: number;
  lines: SaleOrderLineInput[];
  poNumber?: string;
  isHoseOrder?: boolean;
}

export interface ProductDetail extends Product {
  brandName: string | null;
  description: string | null;
  locations: StockLocationQty[];
  /** Additional barcodes (khanico_multi_barcode module); null when the module isn't installed. */
  multiBarcode: MultiBarcodeInfo | null;
}

/** One additional barcode of a product (product.barcode). */
export interface ProductBarcode {
  id: number;
  barcode: string;
  /** Where it comes from, e.g. "Supplier: Parker". */
  note: string | null;
}

export interface MultiBarcodeInfo {
  barcodes: ProductBarcode[];
  /** Only Odoo's "Barcode Remover" group may remove additional barcodes. */
  canRemove: boolean;
  /** Barcode Removers and Inventory users may swap an additional barcode with the main one. */
  canMakeMain: boolean;
}

export interface LocationOption {
  id: number;
  name: string;
  barcode: string | null;
}

export type StockMoveDirection = "incoming" | "outgoing" | "internal";

export interface StockMoveHistoryEntry {
  id: number;
  date: string | null;
  quantity: number;
  sourceLocationName: string;
  destLocationName: string;
  direction: StockMoveDirection;
  pickingId: number | null;
  pickingTypeId: number | null;
  pickingName: string | null;
}

export interface MoveStockRequest {
  sourceLocationId: number;
  destLocationId: number;
  quantity: number;
}

/**
 * One line of an Odoo Physical Inventory count (a stock.quant) assigned to the current user.
 * The system's expected quantity is deliberately left out: counts are blind.
 */
export interface CountLine {
  quantId: number;
  locationId: number;
  locationName: string;
  productId: number;
  productName: string;
  productCode: string | null;
  productBarcode: string | null;
  /** Main and additional barcodes, for matching scans. */
  productBarcodes: string[];
  productSl: string | null;
  lotName: string | null;
  /** Odoo's scheduled count date (YYYY-MM-DD). */
  scheduledDate: string | null;
  /** The quantity entered so far, or null if this line hasn't been counted yet. */
  countedQty: number | null;
}

export interface CountLocation {
  location: LocationOption;
  lines: CountLine[];
}

/** A product counted on its own, across the internal locations it has stock lines in. */
export interface CountProduct {
  product: { id: number; name: string; defaultCode: string | null; barcodes: string[]; sl: string | null };
  lines: CountLine[];
}

export interface SetCountRequest {
  locationId: number;
  productId: number;
  /** The existing count line being counted; omit to count a product that isn't on the list. */
  quantId?: number;
  countedQty: number;
}

/** An in-stock product with no barcode, as listed in the Missing Barcodes queue. */
export interface MissingBarcodeProduct {
  id: number;
  name: string;
  defaultCode: string | null;
  sl: string | null;
  brandId: number | null;
  brandName: string | null;
  locations: StockLocationQty[];
}

export interface ScanRequest {
  barcode: string;
  qty?: number;
  /** The bin last scanned: a product scanned after it is picked from this bin. */
  locationId?: number;
}

/** What a scan on a transfer matched: a bin under the transfer's source location, or a line it confirmed. */
export type ScanResult =
  | { kind: "location"; location: LocationOption }
  | { kind: "product"; lineId: number; message: string | null };

/** How picking works on a transfer's operation type. */
export interface ScanRules {
  /** The shelf must be confirmed for every product (switched on per operation type on the Settings page). */
  sourceScanRequired: boolean;
}

/** An operation type as listed on the Settings page. */
export interface OperationTypeSetting {
  id: number;
  name: string;
  warehouseName: string | null;
  sourceScanRequired: boolean;
}

/** A bin a transfer line can be picked from, with how much of the product is free to take there. */
export interface BinOption {
  locationId: number;
  locationName: string;
  barcode: string | null;
  availableQty: number;
  /** The bin the line is picked from now. */
  isCurrent: boolean;
}

/** Pick some or all of a line's quantity from another bin. */
export interface TakeFromBinRequest {
  locationId: number;
  quantity: number;
}

export interface ValidatePickingResult {
  validated: boolean;
  /** Present when Odoo needs a backorder decision before the picking can complete. */
  backorder: {
    wizardId: number;
  } | null;
  /**
   * Present when Odoo (khanico_pick_main_first) wants the picker to double-check locations
   * because stock is split or not (fully) from Main. Validate again with locationsConfirmed.
   */
  locationCheck?: {
    products: string;
  } | null;
}

export interface BackorderDecisionResult {
  validated: boolean;
  backorderName: string | null;
}

export interface ApiError {
  error: string;
  message: string;
}

/** A done delivery's move that can be (partly) returned. Quantities are in the move's unit. */
export interface ReturnableLine {
  moveId: number;
  productId: number;
  productName: string;
  uomName: string;
  deliveredQty: number;
  /** Delivered less what earlier returns already took back. */
  returnableQty: number;
}

export interface CreateReturnLine {
  moveId: number;
  quantity: number;
}

export interface CreateReturnRequest {
  lines: CreateReturnLine[];
  reason: string;
}

export interface CreateReturnResult {
  pickingId: number;
  pickingTypeId: number;
  name: string;
}

/** A transfer linked to another by a return. */
export interface ReturnLink {
  id: number;
  pickingTypeId: number;
  name: string;
  state: string;
}

export interface RelatedReturns {
  /** The transfer this one returns, when it is a return. */
  returnOf: ReturnLink | null;
  /** Returns made from this transfer. */
  returns: ReturnLink[];
}

export type CantFindReason = "empty" | "fewer" | "wrong_product";

export interface CantFindRequest {
  reason: CantFindReason;
  /** With "fewer": how many were found, kept on the line. */
  foundQty?: number;
  /** True when the picker takes it from another bin next: the line stays as it is for the bin picker. */
  keepLine?: boolean;
}
