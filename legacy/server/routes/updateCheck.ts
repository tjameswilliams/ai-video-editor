/**
 * GET /api/update-check - is a newer app version published?
 *
 * Thin wrapper over lib/updateCheck: fetches the website's latest.json feed
 * (cached per process), compares against the running version, and always
 * answers 200 - a failed feed fetch just reports no update.
 */

import { Hono } from "hono";
import { checkForUpdate } from "../lib/updateCheck";

const app = new Hono();

app.get("/update-check", async (c) => {
  return c.json(await checkForUpdate());
});

export default app;
