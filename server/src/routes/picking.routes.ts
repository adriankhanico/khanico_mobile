import { Router, type Response } from "express";
import type {
  CantFindRequest,
  CreateReturnRequest,
  PickingStatusFilter,
  ScanRequest,
  TakeFromBinRequest,
} from "@khanico/shared";
import { createOdooClientForUser } from "../odoo/client.js";
import { createReturn, getRelatedReturns, getReturnableLines, ReturnNotAllowedError } from "../odoo/returns.js";
import {
  flagCantFind,
  getPicking,
  getPickLocationOptions,
  selectPickLocation,
  type PickTarget,
  getPickingDemandLines,
  getPickingLines,
  getPickingTypeSettings,
  getScanRules,
  getUnreservedDemandLines,
  InvalidBinError,
  listBinsForLine,
  listOpenPickings,
  listOpenPickingsGrouped,
  OverRequestedQtyError,
  pickLineFromBin,
  resolveBackorder,
  scanOnPicking,
  setMoveLinePicked,
  SourceScanRequiredError,
  takeLineFromBin,
  updateMoveLineQuantity,
  validatePicking,
} from "../odoo/picking.js";

export const pickingRouter = Router();

// Blocks access to a picking whose type/warehouse falls outside the logged-in user's
// allowed_picking_type_ids/allowed_warehouse_ids, closing a gap where Odoo's own
// record rules restrict stock.picking.type reads but not stock.picking itself.
pickingRouter.param("id", async (req, res, next, idParam) => {
  const pickingId = Number(idParam);
  if (!Number.isInteger(pickingId)) {
    return res.status(400).json({ error: "bad_request", message: "id must be an integer" });
  }
  try {
    const client = createOdooClientForUser(req.odoo!);
    const picking = await getPicking(client, pickingId);
    if (!picking) {
      return res.status(404).json({ error: "not_found", message: "Picking not found" });
    }
    next();
  } catch (err) {
    next(err);
  }
});

pickingRouter.get("/", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const pickingTypeId = req.query.picking_type_id ? Number(req.query.picking_type_id) : undefined;
    const query = req.query.q ? String(req.query.q) : undefined;
    const status = (req.query.status as PickingStatusFilter | undefined) ?? "pending";
    const pickings = await listOpenPickings(client, pickingTypeId, query, status);
    res.json(pickings);
  } catch (err) {
    next(err);
  }
});

pickingRouter.get("/grouped", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const query = req.query.q ? String(req.query.q) : undefined;
    const groups = await listOpenPickingsGrouped(client, query);
    res.json(groups);
  } catch (err) {
    next(err);
  }
});

pickingRouter.get("/:id/lines", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const pickingId = Number(req.params.id);
    if (!Number.isInteger(pickingId)) {
      return res.status(400).json({ error: "bad_request", message: "id must be an integer" });
    }
    const lines = await getPickingLines(client, pickingId);
    res.json(lines);
  } catch (err) {
    next(err);
  }
});

pickingRouter.get("/:id/demand", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const pickingId = Number(req.params.id);
    if (!Number.isInteger(pickingId)) {
      return res.status(400).json({ error: "bad_request", message: "id must be an integer" });
    }
    res.json(await getPickingDemandLines(client, pickingId));
  } catch (err) {
    next(err);
  }
});

pickingRouter.get("/:id/unreserved", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const pickingId = Number(req.params.id);
    if (!Number.isInteger(pickingId)) {
      return res.status(400).json({ error: "bad_request", message: "id must be an integer" });
    }
    res.json(await getUnreservedDemandLines(client, pickingId));
  } catch (err) {
    next(err);
  }
});

pickingRouter.get("/:id/settings", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const pickingId = Number(req.params.id);
    const picking = await getPicking(client, pickingId);
    if (!picking) {
      return res.status(404).json({ error: "not_found", message: "Picking not found" });
    }
    const settings = await getPickingTypeSettings(client, picking.pickingTypeId);
    res.json(settings);
  } catch (err) {
    next(err);
  }
});

pickingRouter.post("/:id/scan", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const pickingId = Number(req.params.id);
    const { barcode, qty, locationId } = req.body as ScanRequest;
    if (!barcode) {
      return res.status(400).json({ error: "bad_request", message: "barcode is required" });
    }

    try {
      const result = await scanOnPicking(client, pickingId, barcode, qty, locationId);
      if (!result) {
        return res.status(404).json({ error: "not_found", message: "No matching unpicked line or bin for this barcode" });
      }
      res.json(result);
    } catch (err) {
      if (err instanceof OverRequestedQtyError) {
        return res.status(400).json({ error: "over_requested_qty", message: err.message });
      }
      if (err instanceof InvalidBinError) {
        return res.status(400).json({ error: "invalid_bin", message: err.message });
      }
      if (err instanceof SourceScanRequiredError) {
        return res.status(400).json({ error: "source_scan_required", message: err.message });
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

pickingRouter.get("/:id/scan-rules", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    res.json(await getScanRules(client, Number(req.params.id)));
  } catch (err) {
    next(err);
  }
});

pickingRouter.get("/:id/lines/:lineId/bins", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const lineId = Number(req.params.lineId);
    if (!Number.isInteger(lineId)) {
      return res.status(400).json({ error: "bad_request", message: "lineId must be an integer" });
    }
    try {
      res.json(await listBinsForLine(client, Number(req.params.id), lineId));
    } catch (err) {
      if (err instanceof InvalidBinError) {
        return res.status(400).json({ error: "invalid_bin", message: err.message });
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

pickingRouter.post("/:id/lines/:lineId/take", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const lineId = Number(req.params.lineId);
    const { locationId, quantity } = req.body as TakeFromBinRequest;
    if (!Number.isInteger(lineId) || !Number.isInteger(locationId) || typeof quantity !== "number") {
      return res.status(400).json({
        error: "bad_request",
        message: "lineId and locationId must be integers and quantity must be a number",
      });
    }
    try {
      const newLineId = await takeLineFromBin(client, Number(req.params.id), lineId, locationId, quantity);
      res.json({ lineId: newLineId });
    } catch (err) {
      if (err instanceof InvalidBinError) {
        return res.status(400).json({ error: "invalid_bin", message: err.message });
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

pickingRouter.post("/:id/lines/:lineId/pick-from", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const lineId = Number(req.params.lineId);
    const { locationId, quantity } = req.body as TakeFromBinRequest;
    if (!Number.isInteger(lineId) || !Number.isInteger(locationId) || typeof quantity !== "number") {
      return res.status(400).json({
        error: "bad_request",
        message: "lineId and locationId must be integers and quantity must be a number",
      });
    }
    try {
      const pickedLineId = await pickLineFromBin(client, Number(req.params.id), lineId, locationId, quantity);
      res.json({ lineId: pickedLineId });
    } catch (err) {
      if (err instanceof InvalidBinError) {
        return res.status(400).json({ error: "invalid_bin", message: err.message });
      }
      if (err instanceof OverRequestedQtyError) {
        return res.status(400).json({ error: "over_requested_qty", message: err.message });
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

pickingRouter.post("/:id/lines/:lineId/quantity", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const lineId = Number(req.params.lineId);
    const { quantity } = req.body as { quantity: number };
    if (!Number.isInteger(lineId) || typeof quantity !== "number" || quantity < 0) {
      return res
        .status(400)
        .json({ error: "bad_request", message: "lineId must be an integer and quantity must be a non-negative number" });
    }
    try {
      await updateMoveLineQuantity(client, lineId, quantity);
    } catch (err) {
      if (err instanceof OverRequestedQtyError) {
        return res.status(400).json({ error: "over_requested_qty", message: err.message });
      }
      throw err;
    }
    res.json({ lineId, quantity });
  } catch (err) {
    next(err);
  }
});

// "lines/:lineId" for a reserved line, "moves/:lineId" (a move id) for a product nothing was reserved for
const pickTarget = (kind: string): PickTarget | null => (kind === "lines" || kind === "moves" ? kind : null);

pickingRouter.get("/:id/:kind/:lineId/location-options", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const lineId = Number(req.params.lineId);
    const kind = pickTarget(req.params.kind);
    if (!Number.isInteger(lineId) || !kind) {
      return res.status(400).json({ error: "bad_request", message: "lineId must be an integer" });
    }
    const options = await getPickLocationOptions(client, Number(req.params.id), lineId, kind);
    if (!options) return res.status(404).json({ error: "not_found", message: "Line not found on this transfer" });
    res.json(options);
  } catch (err) {
    next(err);
  }
});

pickingRouter.post("/:id/:kind/:lineId/select-location", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const lineId = Number(req.params.lineId);
    const kind = pickTarget(req.params.kind);
    const { locationId, quantity } = req.body as { locationId: number; quantity: number };
    if (!kind || !Number.isInteger(lineId) || !Number.isInteger(locationId) || typeof quantity !== "number" || !(quantity > 0)) {
      return res.status(400).json({
        error: "bad_request",
        message: "lineId and locationId must be integers and quantity must be a positive number",
      });
    }
    const done = await selectPickLocation(client, Number(req.params.id), lineId, locationId, quantity, kind);
    if (!done) return res.status(404).json({ error: "not_found", message: "Line not found on this transfer" });
    res.json({ lineId, locationId, quantity });
  } catch (err) {
    next(err);
  }
});

pickingRouter.post("/:id/lines/:lineId/picked", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const lineId = Number(req.params.lineId);
    const { picked } = req.body as { picked: boolean };
    if (!Number.isInteger(lineId) || typeof picked !== "boolean") {
      return res
        .status(400)
        .json({ error: "bad_request", message: "lineId must be an integer and picked must be a boolean" });
    }
    try {
      await setMoveLinePicked(client, Number(req.params.id), lineId, picked);
    } catch (err) {
      if (err instanceof SourceScanRequiredError) {
        return res.status(400).json({ error: "source_scan_required", message: err.message });
      }
      throw err;
    }
    res.json({ lineId, picked });
  } catch (err) {
    next(err);
  }
});

pickingRouter.post("/:id/validate", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const pickingId = Number(req.params.id);
    try {
      res.json(await validatePicking(client, pickingId, req.body?.locationsConfirmed === true));
    } catch (err) {
      if (err instanceof SourceScanRequiredError) {
        return res.status(400).json({ error: "source_scan_required", message: err.message });
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

pickingRouter.post("/:id/backorder/:wizardId", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const pickingId = Number(req.params.id);
    const wizardId = Number(req.params.wizardId);
    const { createBackorder } = req.body as { createBackorder: boolean };
    if (!Number.isInteger(pickingId) || !Number.isInteger(wizardId) || typeof createBackorder !== "boolean") {
      return res.status(400).json({
        error: "bad_request",
        message: "picking id and wizardId must be integers and createBackorder must be a boolean",
      });
    }
    const result = await resolveBackorder(client, pickingId, wizardId, createBackorder);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

function sendReturnNotAllowed(res: Response, err: ReturnNotAllowedError) {
  return res
    .status(err.forbidden ? 403 : 400)
    .json({ error: err.forbidden ? "forbidden" : "not_returnable", message: err.message });
}

pickingRouter.get("/:id/return", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    res.json(await getReturnableLines(client, Number(req.params.id)));
  } catch (err) {
    if (err instanceof ReturnNotAllowedError) return sendReturnNotAllowed(res, err);
    next(err);
  }
});

pickingRouter.post("/:id/return", async (req, res, next) => {
  try {
    const { lines, reason } = (req.body ?? {}) as CreateReturnRequest;
    const validLines =
      Array.isArray(lines) &&
      lines.every((l) => Number.isInteger(l?.moveId) && typeof l.quantity === "number" && l.quantity >= 0);
    if (!validLines || typeof reason !== "string" || !reason.trim()) {
      return res.status(400).json({
        error: "bad_request",
        message: "lines must be [{ moveId, quantity }] and a reason is required",
      });
    }
    const client = createOdooClientForUser(req.odoo!);
    res.json(await createReturn(client, Number(req.params.id), lines, reason.trim()));
  } catch (err) {
    if (err instanceof ReturnNotAllowedError) return sendReturnNotAllowed(res, err);
    next(err);
  }
});

pickingRouter.get("/:id/related-returns", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    res.json(await getRelatedReturns(client, Number(req.params.id)));
  } catch (err) {
    next(err);
  }
});

pickingRouter.post("/:id/lines/:lineId/cant-find", async (req, res, next) => {
  try {
    const lineId = Number(req.params.lineId);
    const body = (req.body ?? {}) as CantFindRequest;
    if (
      !Number.isInteger(lineId) ||
      !["empty", "fewer", "wrong_product"].includes(body.reason) ||
      (body.foundQty !== undefined && typeof body.foundQty !== "number") ||
      (body.keepLine !== undefined && typeof body.keepLine !== "boolean")
    ) {
      return res.status(400).json({
        error: "bad_request",
        message: "reason must be empty, fewer or wrong_product; foundQty a number; keepLine a boolean",
      });
    }
    const client = createOdooClientForUser(req.odoo!);
    try {
      const done = await flagCantFind(client, Number(req.params.id), lineId, body);
      if (!done) return res.status(404).json({ error: "not_found", message: "Line not found on this transfer" });
      res.json({ lineId, flagged: true });
    } catch (err) {
      if (err instanceof InvalidBinError) return res.status(400).json({ error: "invalid_qty", message: err.message });
      throw err;
    }
  } catch (err) {
    next(err);
  }
});
