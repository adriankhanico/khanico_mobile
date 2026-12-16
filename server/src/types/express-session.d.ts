import "express-session";

declare module "express-session" {
  interface SessionData {
    odoo?: {
      uid: number;
      login: string;
      name: string;
      password: string;
      db: string;
      lastUsedAt: string;
      isAdmin: boolean;
      /** Stock Counter without Inventory rights: the app only offers their assigned counts. */
      countsOnly?: boolean;
      /** Admin or Sales user: sees product sale prices (scan, search, product info). */
      canSeePrices?: boolean;
    };
  }
}
