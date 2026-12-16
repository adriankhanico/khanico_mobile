import type { NextFunction, Request, Response } from "express";
import type { OdooIdentity } from "../odoo/client.js";

declare global {
  namespace Express {
    interface Request {
      odoo?: OdooIdentity;
      odooIsAdmin?: boolean;
      /** Admin or Sales user: gets real product sale prices. */
      odooCanSeePrices?: boolean;
      /** Stock Counter without Inventory rights: only their assigned counts. */
      odooCountsOnly?: boolean;
    }
  }
}

/** What a counts-only user may call: their counts, and finding a location by scan or name. */
const COUNTS_ONLY_PATHS = [/^\/api\/counts(\/|$)/, /^\/api\/inventory\/locations\/search$/, /^\/api\/health$/];

export function requireOdooAuth(req: Request, res: Response, next: NextFunction) {
  const session = req.session.odoo;
  if (!session) {
    return res.status(401).json({ error: "unauthenticated", message: "Login required" });
  }
  if (session.countsOnly && !COUNTS_ONLY_PATHS.some((path) => path.test(req.path))) {
    return res.status(403).json({ error: "access_denied", message: "Your account can only do stock counts." });
  }
  session.lastUsedAt = new Date().toISOString();
  req.odoo = { uid: session.uid, password: session.password, db: session.db };
  req.odooIsAdmin = session.isAdmin;
  req.odooCanSeePrices = session.canSeePrices ?? session.isAdmin;
  req.odooCountsOnly = session.countsOnly ?? false;
  next();
}
