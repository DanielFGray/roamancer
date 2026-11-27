/**
 * For a test that reads platform cartridges: OPS_SITE names an empty folder, so the site adds no
 * cartridge and the operator's real site folder, which OPS_SITE may name in the shell that runs
 * the tests, is never read. It takes precedence over the environment.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ConfigProvider from "effect/ConfigProvider";

export const emptySite = ConfigProvider.layerAdd(
  ConfigProvider.fromEnvRecord({ OPS_SITE: mkdtempSync(join(tmpdir(), "empty-site-")) }),
  { asPrimary: true },
);
