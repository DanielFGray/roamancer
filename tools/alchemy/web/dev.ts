/**
 * The fleet page in Bun's dev server, for work on a workstation: it bundles web/
 * on request and forwards `/api` to a fleet service reached through an ssh
 * forward on loopback. Start the forward first:
 *
 *   ssh -L 8780:127.0.0.1:8780 <control host>
 *   bun run dev:web
 */
// A module, so the HTML import can be awaited at the top level.
export {};

const fleet = new URL("http://127.0.0.1:8780");
const page = (await import("./index.html")).default;

const server = Bun.serve({
  port: 5173,
  development: true,
  routes: {
    "/api/*": (request) => {
      const url = new URL(request.url);
      return fetch(new URL(`${url.pathname}${url.search}`, fleet), request);
    },
    "/*": page,
  },
});

console.log(`fleet page: ${server.url}`);
