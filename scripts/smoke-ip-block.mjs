import worker from "../src/index.js";

const BASE_URL = "https://edge.example.com";
const realFetch = globalThis.fetch;
let upstreamCalls = 0;
globalThis.fetch = async () => {
  upstreamCalls += 1;
  return new Response("upstream", { status: 200, headers: { "content-type": "text/plain" } });
};

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function request(path, ip) {
  const headers = ip ? { "cf-connecting-ip": ip } : {};
  return new Request(`${BASE_URL}${path}`, { headers });
}

try {
  // 1. No blocklist configured: nothing changes.
  const open = await worker.fetch(request("/healthz", "112.65.91.51"), {});
  assert(open.status === 200, "unconfigured blocklist must not block anyone");
  console.log("ok no blocklist keeps serving");

  // 2. Exact address.
  const blockEnv = { BLOCKED_IPS: "112.65.91.51" };
  upstreamCalls = 0;
  const blocked = await worker.fetch(request("/healthz", "112.65.91.51"), blockEnv);
  const blockedBody = await blocked.text();
  assert(blocked.status === 404, "blocked address must receive 404");
  assert(blockedBody === "", "blocked response must not describe the gateway");
  assert(blocked.headers.get("cache-control") === "no-store", "blocked response must not be cached");
  assert(upstreamCalls === 0, "blocked request must not reach any upstream");

  const allowed = await worker.fetch(request("/healthz", "112.65.91.52"), blockEnv);
  assert(allowed.status === 200, "unlisted address must still be served");
  console.log("ok exact address blocking");

  // 3. CIDR range.
  const cidrEnv = { BLOCKED_IPS: "112.65.0.0/16" };
  const inRange = await worker.fetch(request("/", "112.65.200.9"), cidrEnv);
  assert(inRange.status === 404, "address inside the CIDR must be blocked");
  const outOfRange = await worker.fetch(request("/", "112.66.200.9"), cidrEnv);
  assert(outOfRange.status === 200, "address outside the CIDR must be served");
  console.log("ok CIDR blocking");

  // 4. Wildcard octets.
  const wildcardEnv = { BLOCKED_IPS: "203.0.113.*,203.0.*.*" };
  const wildcardHit = await worker.fetch(request("/healthz", "203.0.113.42"), wildcardEnv);
  assert(wildcardHit.status === 404, "wildcard entry must block matching addresses");
  const wildcardWild = await worker.fetch(request("/healthz", "203.0.77.1"), wildcardEnv);
  assert(wildcardWild.status === 404, "leading wildcards must block matching addresses");
  const wildcardMiss = await worker.fetch(request("/healthz", "203.1.114.42"), wildcardEnv);
  assert(wildcardMiss.status === 200, "wildcard entry must not block other addresses");
  console.log("ok wildcard blocking");

  // 5. Missing address and malformed entries never take the gateway down.
  const noIp = await worker.fetch(new Request(`${BASE_URL}/healthz`), blockEnv);
  assert(noIp.status === 200, "requests without CF-Connecting-IP must not be blocked");

  const messyEnv = { BLOCKED_IPS: " not-an-ip , 10.0.0.0/99 , 198.51.100.9 , 300.1.1.1 " };
  const messyValid = await worker.fetch(request("/healthz", "198.51.100.9"), messyEnv);
  assert(messyValid.status === 404, "valid entries must still work next to malformed ones");
  const messyOther = await worker.fetch(request("/healthz", "198.51.100.10"), messyEnv);
  assert(messyOther.status === 200, "malformed entries must not block unrelated addresses");
  console.log("ok missing and malformed input handling");

  // 6. IPv6 entries match exactly.
  const v6Env = { BLOCKED_IPS: "2001:db8::1" };
  const v6Blocked = await worker.fetch(request("/healthz", "2001:DB8::1"), v6Env);
  assert(v6Blocked.status === 404, "IPv6 entries must match case-insensitively");
  console.log("ok IPv6 exact matching");

  // 7. Several entries at once.
  const multiEnv = { BLOCKED_IPS: "112.65.91.51,203.0.113.0/24,2001:db8::1" };
  for (const ip of ["112.65.91.51", "203.0.113.99", "2001:db8::1"]) {
    const response = await worker.fetch(request("/healthz", ip), multiEnv);
    assert(response.status === 404, `${ip} should be blocked by the combined list`);
  }
  const control = await worker.fetch(request("/healthz", "8.8.8.8"), multiEnv);
  assert(control.status === 200, "unlisted address must pass the combined list");
  console.log("ok combined blocklist");
} finally {
  globalThis.fetch = realFetch;
}

console.log("all IP blocklist checks passed");