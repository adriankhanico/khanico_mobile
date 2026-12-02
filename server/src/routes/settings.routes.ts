import { Router, type NextFunction, type Request, type Response } from "express";
import type { OperationTypeSetting } from "@khanico/shared";
import { createOdooClientForUser } from "../odoo/client.js";
import { isSourceScanRequired } from "../odoo/picking.js";
import { getSettings, saveSettings } from "../settings-store.js";

export const settingsRouter = Router();

// Only Odoo administrators can see or change app settings.
settingsRouter.use((req: Request, res: Response, next: NextFunction) => {
  if (!req.odooIsAdmin) {
    return res.status(403).json({ error: "forbidden", message: "Only administrators can change settings." });
  }
  next();
});

async function listOperationTypes(req: Request): Promise<OperationTypeSetting[]> {
  const client = createOdooClientForUser(req.odoo!);
  const rows = await client.searchRead("stock.picking.type", [], ["id", "name", "warehouse_id"], {
    order: "warehouse_id, sequence, id",
  });
  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      name: row.name,
      warehouseName: row.warehouse_id ? row.warehouse_id[1] : null,
      sourceScanRequired: await isSourceScanRequired(row.id, row.name),
    }))
  );
}

settingsRouter.get("/operation-types", async (req, res, next) => {
  try {
    res.json(await listOperationTypes(req));
  } catch (err) {
    next(err);
  }
});

settingsRouter.put("/operation-types/:id", async (req, res, next) => {
  try {
    const pickingTypeId = Number(req.params.id);
    const { sourceScanRequired } = req.body as { sourceScanRequired: boolean };
    if (!Number.isInteger(pickingTypeId) || typeof sourceScanRequired !== "boolean") {
      return res
        .status(400)
        .json({ error: "bad_request", message: "id must be an integer and sourceScanRequired must be a boolean" });
    }

    // The first save starts from what's currently in effect (SOURCE_SCAN_OPERATION_TYPES included).
    const types = await listOperationTypes(req);
    if (!types.some((t) => t.id === pickingTypeId)) {
      return res.status(404).json({ error: "not_found", message: "Operation type not found" });
    }
    const current = (await getSettings())?.sourceScanPickingTypeIds ?? types.filter((t) => t.sourceScanRequired).map((t) => t.id);
    const ids = new Set(current);
    if (sourceScanRequired) ids.add(pickingTypeId);
    else ids.delete(pickingTypeId);
    await saveSettings({ sourceScanPickingTypeIds: [...ids].sort((a, b) => a - b) });

    res.json({ id: pickingTypeId, sourceScanRequired });
  } catch (err) {
    next(err);
  }
});
