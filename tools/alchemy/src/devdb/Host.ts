/**
 * The control-host half of `ops dev db --remote`: a queued job that lists or drops the dev
 * databases the platform's dev Postgres server (DevServer.ts) still holds from before dev
 * databases moved to the workstation, through the admin connection the PostgresDatabase
 * provider uses. The actions themselves are in Actions.ts.
 */
import * as Effect from "effect/Effect";
import { postgresAdmin } from "../Cartridge.ts";
import { Nomad } from "../Nomad.ts";
import { OpenBao } from "../OpenBao.ts";
import { adminConnection } from "../PostgresDatabase.ts";
import { runDevDbClusterAction } from "./Actions.ts";
import type { DevDbClusterSubmit } from "./Declaration.ts";
import { devServer } from "./DevServer.ts";

/** The job body of an action on every app's dev databases on the dev server. */
export const devDbClusterJob = Effect.fn("devdb.clusterJob")(function* (
  submit: DevDbClusterSubmit,
) {
  const openBao = yield* OpenBao;
  const nomad = yield* Nomad;
  const server = (yield* devServer()).name;
  const { adminLayer } = yield* adminConnection({
    props: postgresAdmin({ server }),
    openBao,
    nomad,
  });
  yield* runDevDbClusterAction(submit.action, adminLayer);
});
