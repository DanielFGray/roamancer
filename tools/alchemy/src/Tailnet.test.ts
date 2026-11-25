import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { isRouteService } from "./Tailnet.ts";

describe("Tailnet route Service", () => {
  it("leaves a Service that has the route's tag and ports as it is", () => {
    assert.equal(isRouteService({ tags: ["tag:route"], ports: ["tcp:443"] }), true);
  });

  it("redefines a Service made by hand with another tag or more ports", () => {
    assert.equal(isRouteService({ tags: ["tag:server"], ports: ["tcp:443"] }), false);
    assert.equal(isRouteService({ tags: ["tag:route"], ports: ["tcp:443", "tcp:22"] }), false);
  });
});
