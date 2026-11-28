import { unlinkSync } from "node:fs";
import path from "node:path";

import pg from "pg";

const root = process.env.MAISTER_E2E_PRODUCT_BOARD_FAULT_ROOT;
if (!root)
  throw new Error("Product board fault fixture requires an invocation root");

const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (statement, values) {
  const sql = typeof statement === "string" ? statement : statement?.text;
  const project = (Array.isArray(values) ? values : statement?.values)?.[0];
  // The board's first read selects launch triage and the enabled Flow revision.
  // This match keeps the overview, shared chrome and other projects live.
  if (
    typeof project === "string" &&
    /^[a-f0-9-]{36}$/i.test(project) &&
    sql?.includes('"tasks"."triage_flag_origin"') &&
    sql.includes('"flows"."enabled_revision_id"')
  ) {
    try {
      unlinkSync(path.join(root, `product-board-fail-${project}`));
      return Reflect.apply(query, this, ["SELECT 1 / 0", [], arguments[2]]);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return Reflect.apply(query, this, arguments);
};
