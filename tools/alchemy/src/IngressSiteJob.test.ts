import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { removeJobSpec, routesFolder, releasesFolder, writeJobSpec } from "./IngressSiteJob.ts";

const digest = "e".repeat(64);

describe("writeJobSpec", () => {
  const spec = writeJobSpec({
    nomadJob: "site-write-shop-1a2b3c4d",
    name: "shop",
    digest,
    tarUrl: "http://garage/builds/site.tar?sig",
    routeUrl: "http://garage/builds/site.toml?sig",
  });
  const task = spec.TaskGroups[0].Tasks[0];

  it("runs on the ingress host as a batch job that does not retry", () => {
    assert.equal(spec.Type, "batch");
    assert.deepEqual(spec.Constraints, [
      { LTarget: "${meta.ingress}", Operand: "=", RTarget: "true" },
    ]);
    assert.deepEqual(spec.TaskGroups[0].RestartPolicy, { Attempts: 0, Mode: "fail" });
  });

  it("binds the release and route folders by path, and Traefik's folder is the one it reads", () => {
    assert.deepEqual(task.Config.volumes, [
      `${releasesFolder}:${releasesFolder}`,
      `${routesFolder}:/routes`,
    ]);
  });

  it("holds no credential: the client fetches both artifacts, and no identity reaches the task", () => {
    assert.ok(!("Identity" in task));
    assert.deepEqual(task.Env, { SITE: "shop", RELEASE: digest });
    assert.deepEqual(task.Artifacts, [
      { GetterSource: "http://garage/builds/site.tar?sig", RelativeDest: "local/site" },
      {
        GetterSource: "http://garage/builds/site.toml?sig",
        GetterMode: "file",
        RelativeDest: "local/route.toml",
      },
    ]);
  });

  it("writes through a temporary name and renames, for the folder and the route", () => {
    const script = task.Config.args[1];
    assert.match(script, /cp -R \/local\/site .*\.\$RELEASE\.tmp/);
    assert.match(script, /mv .*\.\$RELEASE\.tmp" "\$release"/);
    assert.match(script, /mv "\/routes\/\.site-\$SITE\.toml\.tmp" "\/routes\/site-\$SITE\.toml"/);
    assert.doesNotMatch(script, /\/routes\/[^"]*\/[^"]*\.toml"/);
    assert.match(script, /if \[ ! -d "\$release" \]/);
  });

  it("puts nothing the site's owner chooses in the spec: no route text, one interpolation", () => {
    const text = JSON.stringify(spec);
    // The constraint is the only Nomad interpolation, and this module wrote it.
    assert.equal(text.split("${").length - 1, 1);
    assert.doesNotMatch(text, /Host\(|X-Site/);
  });
});

describe("removeJobSpec", () => {
  const spec = removeJobSpec({ nomadJob: "site-remove-shop-1a2b3c4d", name: "shop" });
  const task = spec.TaskGroups[0].Tasks[0];

  it("mounts only the routes folder and removes the one route file", () => {
    assert.deepEqual(task.Config.volumes, [`${routesFolder}:/routes`]);
    assert.deepEqual(task.Artifacts, []);
    assert.match(task.Config.args[1], /rm -f "\/routes\/site-\$SITE\.toml"/);
    assert.doesNotMatch(task.Config.args[1], /srv\/www/);
  });
});
