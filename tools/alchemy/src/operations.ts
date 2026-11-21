/**
 * The registry: every operation this runner has. The Store, the rpc server and the job dispatch
 * read this list through `Operations` (queue/Operations.ts), which cli.ts provides. A new
 * operation is its own module and one line here.
 */
import type { Operation } from "./Operation.ts";
import { PostgresForget } from "./PostgresForget.ts";

export const operations: ReadonlyArray<Operation> = [PostgresForget];
