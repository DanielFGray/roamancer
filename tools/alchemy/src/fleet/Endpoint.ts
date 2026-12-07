/**
 * Where the operator executor reaches the fleet service: the control host's fixed loopback
 * endpoint. The executor runs on that host, so no configuration and no remote host can move it.
 */
import { port } from "./Api.ts";

export const fleetUrl = `http://127.0.0.1:${port}`;
