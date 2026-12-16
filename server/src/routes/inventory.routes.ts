import { Router } from "express";
import type { MoveStockRequest } from "@khanico/shared";
import { listProductsMissingBarcode } from "../odoo/barcodes.js";
import { createOdooClientForUser } from "../odoo/client.js";
import {
  addAdditionalBarcode,
  InvalidBarcodeError,
  makeBarcodeMain,
  removeAdditionalBarcode,
} from "../odoo/multi-barcode.js";
import {
  DuplicateBarcodeError,
  getProductDetail,
  getProductLocations,
  getProductMoveHistory,
  InvalidMoveError,
  moveStock,
  searchLocations,
  searchProducts,
  updateProductBarcode,
} from "../odoo/inventory.js";
import { redactProductPrices } from "../lib/redact-prices.js";

export const inventoryRouter = Router();

inventoryRouter.get("/locations/search", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const query = String(req.query.q ?? "");
    const locations = await searchLocations(client, query);
    res.json(locations);
  } catch (err) {
    next(err);
  }
});

inventoryRouter.get("/missing-barcodes", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    res.json(await listProductsMissingBarcode(client));
  } catch (err) {
    next(err);
  }
});

inventoryRouter.get("/search", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const query = String(req.query.q ?? "");
    const products = await searchProducts(client, query);
    res.json(req.odooCanSeePrices ? products : products.map(redactProductPrices));
  } catch (err) {
    next(err);
  }
});

inventoryRouter.get("/:productId/detail", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const productId = Number(req.params.productId);
    if (!Number.isInteger(productId)) {
      return res.status(400).json({ error: "bad_request", message: "productId must be an integer" });
    }
    const detail = await getProductDetail(client, productId);
    if (!detail) {
      return res.status(404).json({ error: "not_found", message: "Product not found" });
    }
    res.json(req.odooCanSeePrices ? detail : redactProductPrices(detail));
  } catch (err) {
    next(err);
  }
});

inventoryRouter.get("/:productId/history", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const productId = Number(req.params.productId);
    if (!Number.isInteger(productId)) {
      return res.status(400).json({ error: "bad_request", message: "productId must be an integer" });
    }
    const dateFrom = typeof req.query.from === "string" ? req.query.from : undefined;
    const dateTo = typeof req.query.to === "string" ? req.query.to : undefined;
    const history = await getProductMoveHistory(client, productId, dateFrom, dateTo);
    res.json(history);
  } catch (err) {
    next(err);
  }
});

inventoryRouter.get("/:productId/locations", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const productId = Number(req.params.productId);
    if (!Number.isInteger(productId)) {
      return res.status(400).json({ error: "bad_request", message: "productId must be an integer" });
    }
    const locations = await getProductLocations(client, productId);
    res.json(locations);
  } catch (err) {
    next(err);
  }
});

inventoryRouter.put("/:productId/barcode", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const productId = Number(req.params.productId);
    const { barcode } = req.body as { barcode?: string };
    if (!Number.isInteger(productId) || typeof barcode !== "string") {
      return res.status(400).json({
        error: "bad_request",
        message: "productId must be an integer and barcode must be a string",
      });
    }
    try {
      await updateProductBarcode(client, productId, barcode);
    } catch (err) {
      if (err instanceof DuplicateBarcodeError) {
        return res.status(409).json({ error: "duplicate_barcode", message: err.message });
      }
      if (err instanceof InvalidMoveError) {
        return res.status(400).json({ error: "invalid_barcode", message: err.message });
      }
      throw err;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** Runs an additional-barcode action, turning the app's own validation errors into a 400. */
function additionalBarcodeRoute(action: (client: ReturnType<typeof createOdooClientForUser>, productId: number, barcodeId: number, body: any) => Promise<void>) {
  return async (req: any, res: any, next: any) => {
    try {
      const client = createOdooClientForUser(req.odoo!);
      const productId = Number(req.params.productId);
      const barcodeId = req.params.barcodeId === undefined ? 0 : Number(req.params.barcodeId);
      if (!Number.isInteger(productId) || !Number.isInteger(barcodeId)) {
        return res.status(400).json({ error: "bad_request", message: "productId and barcodeId must be integers" });
      }
      try {
        await action(client, productId, barcodeId, req.body ?? {});
      } catch (err) {
        if (err instanceof InvalidBarcodeError) {
          return res.status(400).json({ error: "invalid_barcode", message: err.message });
        }
        throw err;
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  };
}

inventoryRouter.post(
  "/:productId/barcodes",
  additionalBarcodeRoute((client, productId, _barcodeId, body: { barcode?: unknown; note?: unknown }) => {
    if (typeof body.barcode !== "string") throw new InvalidBarcodeError("barcode must be a string");
    return addAdditionalBarcode(client, productId, body.barcode, typeof body.note === "string" ? body.note : null);
  })
);

inventoryRouter.delete(
  "/:productId/barcodes/:barcodeId",
  additionalBarcodeRoute((client, productId, barcodeId) => removeAdditionalBarcode(client, productId, barcodeId))
);

inventoryRouter.post(
  "/:productId/barcodes/:barcodeId/make-main",
  additionalBarcodeRoute((client, productId, barcodeId) => makeBarcodeMain(client, productId, barcodeId))
);

inventoryRouter.post("/:productId/move", async (req, res, next) => {
  try {
    const client = createOdooClientForUser(req.odoo!);
    const productId = Number(req.params.productId);
    const { sourceLocationId, destLocationId, quantity } = req.body as MoveStockRequest;
    if (
      !Number.isInteger(productId) ||
      !Number.isInteger(sourceLocationId) ||
      !Number.isInteger(destLocationId) ||
      typeof quantity !== "number" ||
      quantity <= 0
    ) {
      return res.status(400).json({
        error: "bad_request",
        message: "productId, sourceLocationId, destLocationId must be integers and quantity must be a positive number",
      });
    }
    try {
      await moveStock(client, productId, { sourceLocationId, destLocationId, quantity });
    } catch (err) {
      if (err instanceof InvalidMoveError) {
        return res.status(400).json({ error: "invalid_move", message: err.message });
      }
      throw err;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
