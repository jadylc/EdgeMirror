import worker from "../src/index.js";

const BASE_URL = "https://edge.example.com";
const SECRET = "test-secret-value";
const ALLOWED = "image.tmdb.org,api.themoviedb.org,*.pixhost.to";

const realFetch = globalThis.fetch;
const fetchCalls = [];
globalThis.fetch = async (input, init = {}) => {
  const request = input instanceof Request ? input : new Request(input, init);
  fetchCalls.push({ url: request.url, headers: new Headers(request.headers), cache: init.cache });
  if (request.url.includes("/v2/")) {
    return new Response(null, {
      status: 401,
      headers: { "Www-Authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
    });
  }
  return new Response("upstream-body", {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
};

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function call(path, init) {
  return worker.fetch(new Request(`${BASE_URL}${path}`, init), {});
}

try {
  // 1. No configuration keeps the gateway open, exactly as before.
  const openHealth = await call("/healthz");
  assert(openHealth.status === 200, "unconfigured gateway should keep serving health");
  const openProxy = await call("/proxy/https://anything.example/file.txt");
  assert(openProxy.status === 200, "unconfigured gateway should keep proxying");
  console.log("ok unconfigured gateway stays open");

  // 2. With MIRROR_KEY every request needs the key.
  const keyedEnv = { MIRROR_KEY: SECRET };

  const denied = await worker.fetch(new Request(`${BASE_URL}/healthz`), keyedEnv);
  const deniedBody = await denied.text();
  assert(denied.status === 404, "missing key must be answered with 404");
  assert(deniedBody === "", "denied response must not describe the gateway");
  assert(denied.headers.get("cache-control") === "no-store", "denied response must not be cached");

  const wrongKey = await worker.fetch(
    new Request(`${BASE_URL}/healthz`, { headers: { "X-Mirror-Key": "nope" } }),
    keyedEnv,
  );
  assert(wrongKey.status === 404, "wrong key must be answered with 404");

  const headerKey = await worker.fetch(
    new Request(`${BASE_URL}/healthz`, { headers: { "X-Mirror-Key": SECRET } }),
    keyedEnv,
  );
  assert(headerKey.status === 200, "header key should authorize");

  const queryKey = await worker.fetch(new Request(`${BASE_URL}/healthz?key=${SECRET}`), keyedEnv);
  assert(queryKey.status === 200, "query key should authorize");

  const pathKey = await worker.fetch(new Request(`${BASE_URL}/k/${SECRET}/healthz`), keyedEnv);
  assert(pathKey.status === 200, "path key should authorize");

  fetchCalls.length = 0;
  const keyedProxy = await worker.fetch(
    new Request(`${BASE_URL}/proxy/https://image.tmdb.org/t/p/w500/x.jpg?key=${SECRET}`),
    keyedEnv,
  );
  assert(keyedProxy.status === 200, "keyed proxy request should succeed");
  assert(
    fetchCalls[0]?.url === "https://image.tmdb.org/t/p/w500/x.jpg",
    "key must be stripped from the upstream URL",
  );
  assert(
    fetchCalls[0]?.headers.get("x-mirror-key") === null,
    "key header must never be forwarded upstream",
  );

  const headerLeak = await worker.fetch(
    new Request(`${BASE_URL}/mirrors/https://image.tmdb.org/x.jpg`, {
      headers: { "X-Mirror-Key": SECRET },
    }),
    keyedEnv,
  );
  assert(headerLeak.status === 200, "keyed mirrors request should succeed");
  assert(
    fetchCalls.at(-1)?.headers.get("x-mirror-key") === null,
    "key header must not reach a mirrored upstream either",
  );

  // docker pull can only carry the key as a path segment
  fetchCalls.length = 0;
  const registryKey = await worker.fetch(
    new Request(`${BASE_URL}/v2/${SECRET}/ghcr/metacubex/metacubexd/manifests/latest`),
    keyedEnv,
  );
  assert(registryKey.status === 401, "keyed registry request should reach the upstream auth challenge");
  assert(
    fetchCalls[0]?.url === "https://ghcr.io/v2/metacubex/metacubexd/manifests/latest",
    "registry key segment must be stripped before routing",
  );
  console.log("ok MIRROR_KEY guard, stripping and docker-compatible path key");

  // 3. ALLOWED_UPSTREAM_HOSTS limits the open-ended forwarders.
  const allowEnv = { ALLOWED_UPSTREAM_HOSTS: ALLOWED };

  const blockedProxy = await worker.fetch(
    new Request(`${BASE_URL}/proxy/https://evil.example/payload`),
    allowEnv,
  );
  assert(blockedProxy.status === 404, "non-allowlisted proxy target must be rejected");

  const allowedProxy = await worker.fetch(
    new Request(`${BASE_URL}/proxy/https://image.tmdb.org/t/p/w500/x.jpg`),
    allowEnv,
  );
  assert(allowedProxy.status === 200, "allowlisted proxy target must still work");

  const wildcardProxy = await worker.fetch(
    new Request(`${BASE_URL}/proxy/https://a.pixhost.to/images/1.png`),
    allowEnv,
  );
  assert(wildcardProxy.status === 200, "wildcard allowlist entry must match");

  const blockedMirror = await worker.fetch(
    new Request(`${BASE_URL}/mirrors/https://evil.example/payload`),
    allowEnv,
  );
  assert(blockedMirror.status === 404, "non-allowlisted mirrors target must be rejected");

  const metadataProbe = await worker.fetch(
    new Request(`${BASE_URL}/proxy/http://169.254.169.254/latest/meta-data`),
    {},
  );
  assert(metadataProbe.status === 404, "internal addresses must be rejected even without an allowlist");

  const loopbackProbe = await worker.fetch(
    new Request(`${BASE_URL}/proxy/http://127.0.0.1:8080/`),
    {},
  );
  assert(loopbackProbe.status === 404, "loopback targets must be rejected");
  console.log("ok ALLOWED_UPSTREAM_HOSTS and internal address blocking");

  // 4. Key and allowlist compose.
  const strictEnv = { MIRROR_KEY: SECRET, ALLOWED_UPSTREAM_HOSTS: ALLOWED };
  const strictDenied = await worker.fetch(
    new Request(`${BASE_URL}/proxy/https://image.tmdb.org/x.jpg`),
    strictEnv,
  );
  assert(strictDenied.status === 404, "keyless request must stay denied under both knobs");
  const strictAllowed = await worker.fetch(
    new Request(`${BASE_URL}/k/${SECRET}/proxy/https://image.tmdb.org/x.jpg`),
    strictEnv,
  );
  assert(strictAllowed.status === 200, "keyed request to an allowlisted host must pass both checks");
  console.log("ok key and allowlist compose");
} finally {
  globalThis.fetch = realFetch;
}

console.log("all access-control checks passed");