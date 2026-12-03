import { config } from "../config.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  method: "call";
  params: Record<string, unknown>;
  id: number;
}

let requestCounter = 0;

async function callJsonRpc(service: string, method: string, args: unknown[]): Promise<any> {
  const body: JsonRpcRequest = {
    jsonrpc: "2.0",
    method: "call",
    params: { service, method, args },
    id: ++requestCounter,
  };

  const response = await fetch(`${config.odoo.baseUrl}/jsonrpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`Odoo JSON-RPC HTTP error: ${response.status}`);
  }

  const json = await response.json();
  if (json.error) {
    const message = json.error.data?.message ?? json.error.message ?? "Unknown Odoo error";
    const err = new Error(`Odoo JSON-RPC error: ${message}`) as Error & { odooErrorName?: string };
    err.odooErrorName = json.error.data?.name;
    throw err;
  }
  return json.result;
}

export async function authenticateOdoo(db: string, login: string, password: string): Promise<number> {
  const uid = await callJsonRpc("common", "authenticate", [db, login, password, {}]);
  if (!uid) {
    throw new Error("Invalid Odoo username or password");
  }
  return uid;
}

export interface OdooIdentity {
  uid: number;
  password: string;
  db: string;
}

export interface OdooClient {
  uid: number;
  executeKw<T = any>(
    model: string,
    method: string,
    args?: unknown[],
    kwargs?: Record<string, unknown>
  ): Promise<T>;
  searchRead<T = any>(
    model: string,
    domain?: unknown[],
    fields?: string[],
    opts?: Record<string, unknown>
  ): Promise<T[]>;
  searchCount(model: string, domain?: unknown[]): Promise<number>;
}

export function createOdooClientForUser(identity: OdooIdentity): OdooClient {
  async function executeKw<T = any>(
    model: string,
    method: string,
    args: unknown[] = [],
    kwargs: Record<string, unknown> = {}
  ): Promise<T> {
    return callJsonRpc("object", "execute_kw", [
      identity.db,
      identity.uid,
      identity.password,
      model,
      method,
      args,
      kwargs,
    ]);
  }

  async function searchRead<T = any>(
    model: string,
    domain: unknown[] = [],
    fields: string[] = [],
    opts: Record<string, unknown> = {}
  ): Promise<T[]> {
    return executeKw<T[]>(model, "search_read", [domain], { fields, ...opts });
  }

  async function searchCount(model: string, domain: unknown[] = []): Promise<number> {
    return executeKw<number>(model, "search_count", [domain]);
  }

  return { uid: identity.uid, executeKw, searchRead, searchCount };
}

/** Odoo's built-in "Settings / Administrator" group (base.group_system). */
export async function isOdooAdmin(client: OdooClient): Promise<boolean> {
  return userHasGroup(client, "base", "group_system");
}

/** Whether the logged-in user is in the group with this XML id (module.name); false if the group doesn't exist. */
export async function userHasGroup(client: OdooClient, module: string, name: string): Promise<boolean> {
  // Odoo's own check: ordinary users can't read ir.model.data on Odoo 19, so don't look the group up ourselves
  const group = `${module}.${name}`;
  try {
    try {
      return Boolean(await client.executeKw<boolean>("res.users", "has_group", [[client.uid], group]));
    } catch (err) {
      // Odoo 17's has_group is a model method (checks the calling user), so it takes no record ids
      if (err instanceof Error && /positional argument/i.test(err.message)) {
        return Boolean(await client.executeKw<boolean>("res.users", "has_group", [group]));
      }
      throw err;
    }
  } catch (err) {
    if (err instanceof Error && /not found|External ID/i.test(err.message)) return false; // that module isn't installed
    throw err;
  }
}

/** Re-check now and then, so installing or upgrading a module on Odoo doesn't need an app restart. */
const FIELD_CHECK_TTL_MS = 5 * 60 * 1000;
const fieldChecks = new Map<string, { at: number; check: Promise<boolean> }>();

/** Whether `model` has `field` on this Odoo (fields differ between Odoo versions and installed modules). */
export function hasField(client: OdooClient, model: string, field: string): Promise<boolean> {
  const key = `${model}.${field}`;
  const cached = fieldChecks.get(key);
  if (cached && Date.now() - cached.at < FIELD_CHECK_TTL_MS) return cached.check;
  const check = client
    .executeKw<Record<string, unknown>>(model, "fields_get", [[field]], { attributes: ["type"] })
    .then((fields) => field in fields);
  check.catch(() => fieldChecks.delete(key)); // don't remember a failed check
  fieldChecks.set(key, { at: Date.now(), check });
  return check;
}
