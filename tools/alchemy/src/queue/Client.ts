/**
 * One JSON-line request over the submit socket.
 */
import { requestOver } from "../gate/LineClient.ts";
import { Request, Response } from "./Protocol.ts";

/** One request to the queue front end. */
export const request = (socketPath: string, body: Request) =>
  requestOver(Request, Response)(socketPath, body);
