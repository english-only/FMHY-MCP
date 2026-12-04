// Trimmed, hand-written sample of a Next.js client chunk + router table.
// Exercised by test/sites.test.ts for route extraction only.
const router = {
  path: "/movie/:id",
  children: [{ path: '/tv/:id/:season/:episode' }, { path: `/person/:id` }],
};
const search = '/search?q=';
const legacy = ["/watch/:id", "/anime/:id/:episode"];
const assets = ["/assets/app.js", "/static/logo.png", "/api/health"];
export { router, search, legacy, assets };
