/**
 * Test-only loader registration.
 * Usage: node --experimental-strip-types --import ./scripts/register-test-loader.mjs --test "..."
 *
 * This is never imported by application code or the Next.js build.
 */
import { register } from "node:module";

register("./test-resolve-loader.mjs", import.meta.url);
