import path from "node:path";

/**
 * The underleaf checkout (templates/, node_modules/ live here). Keep this file at src/'s top level.
 * In the compiled app there is no checkout (this resolves inside the executable's virtual filesystem):
 * what the app ships with comes from RESOURCES instead.
 */
export const REPO = path.resolve(import.meta.dir, "..");

/**
 * Where underleaf's shipped files are (templates/, and in the app the bundled LaTeX engine): the app's
 * Resources folder, which the desktop app passes in as UNDERLEAF_RESOURCES; from a checkout, the checkout.
 */
export const RESOURCES = process.env.UNDERLEAF_RESOURCES ?? REPO;
