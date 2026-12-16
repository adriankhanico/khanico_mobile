import { Router } from "express";
import rateLimit from "express-rate-limit";
import { authenticateOdoo, createOdooClientForUser, isOdooAdmin, userHasGroup } from "../odoo/client.js";
import { config } from "../config.js";

export const authRouter = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}:${String((req.body as { login?: string })?.login ?? "")}`,
  message: { error: "rate_limited", message: "Too many login attempts, try again later" },
});

authRouter.post("/login", loginLimiter, async (req, res) => {
  const { login, password } = req.body as { login?: string; password?: string };
  if (!login || !password) {
    return res.status(400).json({ error: "bad_request", message: "login and password are required" });
  }

  try {
    const uid = await authenticateOdoo(config.odoo.db, login, password);
    const client = createOdooClientForUser({ uid, password, db: config.odoo.db });
    const [isAdmin, userRows, isCounter, isStockUser, isSalesUser] = await Promise.all([
      isOdooAdmin(client),
      client.searchRead("res.users", [["id", "=", uid]], ["name"]),
      userHasGroup(client, "khanico_stock_counter", "group_stock_counter"),
      userHasGroup(client, "stock", "group_stock_user"),
      userHasGroup(client, "sales_team", "group_sale_salesman"),
    ]);
    const name = userRows[0]?.name ?? login;
    const countsOnly = isCounter && !isStockUser;
    const canSeePrices = isAdmin || isSalesUser;
    req.session.odoo = {
      uid,
      login,
      name,
      password,
      db: config.odoo.db,
      lastUsedAt: new Date().toISOString(),
      isAdmin,
      countsOnly,
      canSeePrices,
    };
    res.json({ uid, login, name, isAdmin, countsOnly, canSeePrices });
  } catch (err) {
    console.error(`Login failed for ${login}:`, (err as Error).message);
    res.status(401).json({ error: "invalid_credentials", message: "Invalid Odoo username or password" });
  }
});

authRouter.post("/logout", (req, res, next) => {
  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie("khanico.sid");
    res.json({ ok: true });
  });
});

authRouter.get("/me", (req, res) => {
  if (!req.session.odoo) {
    return res.status(401).json({ error: "unauthenticated", message: "Login required" });
  }
  const { uid, login, name, isAdmin, countsOnly = false, canSeePrices = isAdmin } = req.session.odoo;
  res.json({ uid, login, name, isAdmin, countsOnly, canSeePrices });
});
