/**
 * A preload for the operator test: replaces the fleet endpoint module with the fake service the
 * test names. Production imports the fixed loopback endpoint; only this process sees the fake.
 */
// The test runner is Bun; the project carries no Bun type definitions, so name the one API used.
declare const Bun: {
  plugin(options: {
    readonly name: string;
    readonly setup: (build: {
      readonly onLoad: (
        options: { readonly filter: RegExp },
        load: () => { readonly contents: string; readonly loader: "ts" },
      ) => void;
    }) => void;
  }): void;
};

const url = process.env.ALCHEMY_TEST_FLEET_URL;
if (url === undefined || url === "") {
  throw new Error("ALCHEMY_TEST_FLEET_URL must name the fake fleet service");
}

Bun.plugin({
  name: "alchemy-test-fleet-endpoint",
  setup(build) {
    build.onLoad({ filter: /fleet[\\/]Endpoint\.ts$/ }, () => ({
      contents: `export const fleetUrl = ${JSON.stringify(url)};`,
      loader: "ts",
    }));
  },
});
