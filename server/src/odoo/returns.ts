import type { CreateReturnLine, CreateReturnResult, RelatedReturns, ReturnableLine } from "@khanico/shared";
import { hasField, userHasGroup, type OdooClient } from "./client.js";
import { applyScopeToDomain, getAllowedScope } from "./picking.js";

/** The transfer this one returns, and the returns made from it (only those the user may see). */
export async function getRelatedReturns(client: OdooClient, pickingId: number): Promise<RelatedReturns> {
  if (!(await hasField(client, "stock.picking", "return_id"))) return { returnOf: null, returns: [] };
  const [picking] = await client.searchRead("stock.picking", [["id", "=", pickingId]], ["return_id"]);
  const domain = picking?.return_id
    ? ["|", ["return_id", "=", pickingId], ["id", "=", picking.return_id[0]]]
    : [["return_id", "=", pickingId]];
  const rows = await client.searchRead(
    "stock.picking",
    applyScopeToDomain(domain, await getAllowedScope(client)),
    ["name", "picking_type_id", "state"],
    { order: "id" }
  );
  const links = rows.map((r) => ({ id: r.id, pickingTypeId: r.picking_type_id[0], name: r.name, state: r.state }));
  return {
    returnOf: links.find((l) => l.id === picking?.return_id?.[0]) ?? null,
    returns: links.filter((l) => l.id !== picking?.return_id?.[0]),
  };
}

/** Why a return can't be started; the route answers these with 403 (forbidden) or 400. */
export class ReturnNotAllowedError extends Error {
  constructor(message: string, readonly forbidden = false) {
    super(message);
  }
}

/** Same people Odoo lets validate a "Customer Returns" transfer (khanico_security_groups). */
async function canCreateReturns(client: OdooClient): Promise<boolean> {
  const [validator, manager] = await Promise.all([
    userHasGroup(client, "khanico_security_groups", "khanico_group_customer_returns_validator"),
    userHasGroup(client, "stock", "group_stock_manager"),
  ]);
  return validator || manager;
}

/**
 * Done moves of a done delivery, with how much is still returnable: what was delivered less what
 * earlier (not cancelled) returns already asked for. Throws when the user or the transfer can't.
 */
export async function getReturnableLines(client: OdooClient, pickingId: number): Promise<ReturnableLine[]> {
  if (!(await canCreateReturns(client))) {
    throw new ReturnNotAllowedError("Only Customer Returns Validators and inventory managers can create returns.", true);
  }
  const [picking] = await client.searchRead("stock.picking", [["id", "=", pickingId]], ["state", "picking_type_code"]);
  if (picking?.state !== "done" || picking.picking_type_code !== "outgoing") {
    throw new ReturnNotAllowedError("Only a done delivery can be returned.");
  }
  const moves = await client.searchRead(
    "stock.move",
    [["picking_id", "=", pickingId], ["state", "=", "done"]],
    ["product_id", "quantity", "product_uom", "returned_move_ids"]
  );
  const returnedIds = moves.flatMap((m) => m.returned_move_ids as number[]);
  const returned = returnedIds.length
    ? await client.searchRead("stock.move", [["id", "in", returnedIds], ["state", "!=", "cancel"]], ["product_uom_qty"])
    : [];
  const returnedQty = new Map(returned.map((r) => [r.id as number, r.product_uom_qty as number]));
  return moves.map((m) => ({
    moveId: m.id,
    productId: m.product_id[0],
    productName: m.product_id[1],
    uomName: m.product_uom ? m.product_uom[1] : "",
    deliveredQty: m.quantity,
    returnableQty: Math.max(
      0,
      m.quantity - (m.returned_move_ids as number[]).reduce((sum, id) => sum + (returnedQty.get(id) ?? 0), 0)
    ),
  }));
}

/**
 * Creates the return through Odoo's own Return wizard (stock.return.picking), so its rules, the
 * return operation type and khanico_return_reason's reason all apply as they do in Odoo.
 */
export async function createReturn(
  client: OdooClient,
  pickingId: number,
  lines: CreateReturnLine[],
  reason: string
): Promise<CreateReturnResult> {
  const returnable = new Map((await getReturnableLines(client, pickingId)).map((l) => [l.moveId, l]));
  const wanted = lines.filter((l) => l.quantity > 0);
  if (wanted.length === 0) throw new ReturnNotAllowedError("Enter a quantity to return for at least one product.");
  for (const line of wanted) {
    const move = returnable.get(line.moveId);
    if (!move) throw new ReturnNotAllowedError("A product isn't on this delivery.");
    if (line.quantity > move.returnableQty + 1e-6) {
      throw new ReturnNotAllowedError(`Only ${move.returnableQty} of ${move.productName} can still be returned.`);
    }
  }

  const context = { active_id: pickingId, active_ids: [pickingId], active_model: "stock.picking" };
  const vals: Record<string, unknown> = { picking_id: pickingId };
  if (await hasField(client, "stock.return.picking", "return_reason")) vals.return_reason = reason;
  const wizardId = await client.executeKw<number>("stock.return.picking", "create", [vals], { context });
  const [wizard] = await client.executeKw<any[]>("stock.return.picking", "read", [[wizardId]], {
    fields: ["product_return_moves"],
    context,
  });
  const wizardLines = await client.executeKw<any[]>(
    "stock.return.picking.line",
    "read",
    [wizard.product_return_moves],
    { fields: ["move_id"] }
  );
  const qtyByMove = new Map(wanted.map((l) => [l.moveId, l.quantity]));
  // Odoo 17 fills every line with the full quantity, Odoo 19 with 0: set every line explicitly
  await client.executeKw("stock.return.picking", "write", [
    [wizardId],
    {
      product_return_moves: wizardLines.map((l) => [1, l.id, { quantity: qtyByMove.get(l.move_id?.[0]) ?? 0 }]),
    },
  ]);

  let action: { res_id?: number };
  try {
    action = await client.executeKw("stock.return.picking", "action_create_returns", [[wizardId]], { context });
  } catch (err) {
    // Odoo 17 names the button create_returns (renamed in 18)
    if (!(err instanceof Error && /action_create_returns/.test(err.message) && /exist|attribute/i.test(err.message))) throw err;
    action = await client.executeKw("stock.return.picking", "create_returns", [[wizardId]], { context });
  }
  if (!action?.res_id) throw new Error("Odoo didn't return the new return transfer");
  const [created] = await client.searchRead("stock.picking", [["id", "=", action.res_id]], ["name", "picking_type_id"]);
  return { pickingId: action.res_id, pickingTypeId: created.picking_type_id[0], name: created.name };
}
