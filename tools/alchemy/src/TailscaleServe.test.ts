import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import {
  leasedPort,
  routeUrl,
  ServeStatus,
  servesPort,
  serviceTarget,
  TailscaleStatus,
} from "./TailscaleServe.ts";

describe("Tailscale JSON schemas", () => {
  it("decodes the local MagicDNS name and removes no data at the boundary", () => {
    assert.deepEqual(
      S.decodeUnknownSync(TailscaleStatus)({ Self: { DNSName: "cynic.tail.example." } }),
      { Self: { DNSName: "cynic.tail.example." } },
    );
  });

  it("decodes an empty Serve config, which Tailscale prints as {}", () => {
    assert.deepEqual(S.decodeUnknownSync(ServeStatus)({}), { Web: {}, Services: {} });
  });
});

describe("Tailscale Service target", () => {
  const target = "http://10.13.37.83:18081/_tailnet/openobserve/";
  const status = S.decodeUnknownSync(ServeStatus)({
    TCP: { "443": { HTTPS: true } },
    Services: {
      "svc:openobserve": {
        TCP: { "443": { HTTPS: true } },
        Web: { "openobserve.tail.example:443": { Handlers: { "/": { Proxy: target } } } },
      },
    },
  });

  it("reads the target that the job's Service proxies to", () => {
    assert.deepEqual(serviceTarget(status, "openobserve"), Option.some(target));
  });

  it("reads none for a job whose Service the host does not serve", () => {
    assert.deepEqual(serviceTarget(status, "forgejo"), Option.none());
  });
});

describe("Tailnet route address", () => {
  it("puts the job's name in place of the host's in the MagicDNS name", () => {
    const self = { Self: { DNSName: "cynic.tail.example.ts.net." } };
    assert.equal(routeUrl(self, "forgejo"), "https://forgejo.tail.example.ts.net");
  });
});

describe("Port lease of a route made before Services", () => {
  const status = S.decodeUnknownSync(ServeStatus)({
    Web: {
      "cynic.tail.example:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } },
      "cynic.tail.example:9001": { Handlers: { "/": { Proxy: "http://10.13.37.83:18081/" } } },
    },
  });

  it("reads the port an old output recorded, and none from a new output", () => {
    assert.deepEqual(leasedPort({ id: "x", port: 9001, url: "u" }), Option.some(9001));
    assert.deepEqual(leasedPort({ id: "x", service: "svc:x", url: "u" }), Option.none());
  });

  it("finds whether the host still serves that port", () => {
    assert.equal(servesPort(status, 9001), true);
    assert.equal(servesPort(status, 9002), false);
  });
});
