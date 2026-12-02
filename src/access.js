/**
 * Access control for a gateway that must stay usable after its hostname leaks.
 *
 * Two independent knobs, both driven by the Worker environment:
 *
 *   MIRROR_KEY              shared secret; when set, every request needs it
 *   ALLOWED_UPSTREAM_HOSTS  comma separated hosts ("*.pixhost.to"), limits the
 *                           open-ended /proxy and /mirrors forwarders
 *
 * With neither set the gateway behaves exactly as before, so the change can be
 * rolled out without breaking existing clients.
 */

export const KEY_HEADER = "x-mirror-key";
export const KEY_QUERY = "key";
export const KEY_PATH_SEGMENT = "k";

/**
 * Returns the request to route, with any key material removed, or null when the
 * request must be answered with a bare 404.
 */
export function authorize(request, env) {
  const secret = readSecret(env);
  if (!secret) {
    return request;
  }

  const url = new URL(request.url);
  const headerKey = request.headers.get(KEY_HEADER);
  const queryKey = url.searchParams.get(KEY_QUERY);
  const pathMatch = splitPathKey(url.pathname);

  const provided = headerKey ?? queryKey ?? pathMatch?.key;
  if (!provided || !equalsConstantTime(provided, secret)) {
    return null;
  }

  const nextUrl = new URL(url);
  if (queryKey !== null) {
    nextUrl.searchParams.delete(KEY_QUERY);
  }
  if (pathMatch) {
    nextUrl.pathname = pathMatch.rest;
  }

  const headers = new Headers(request.headers);
  headers.delete(KEY_HEADER);

  return rebuildRequest(request, nextUrl, headers);
}

function readSecret(env) {
  const raw = env?.MIRROR_KEY;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Accepts the key either as /k/<key>/... or as the first repository segment of a
 * registry request (/v2/<key>/...), which is the only form `docker pull` can use.
 */
function splitPathKey(pathname) {
  const segments = pathname.split("/");
  if (segments.length < 4) {
    return null;
  }
  if (segments[1] === KEY_PATH_SEGMENT && segments[2]) {
    return { key: decodeURIComponent(segments[2]), rest: `/${segments.slice(3).join("/")}` };
  }
  if (segments[1] === "v2" && segments[2]) {
    return {
      key: decodeURIComponent(segments[2]),
      rest: `/v2/${segments.slice(3).join("/")}`,
    };
  }
  return null;
}

function equalsConstantTime(left, right) {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a[index] ^ b[index];
  }
  return diff === 0;
}

function rebuildRequest(request, nextUrl, headers) {
  const init = {
    method: request.method,
    headers,
    redirect: request.redirect,
  };
  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    init.body = request.body;
    init.duplex = "half";
  }
  return new Request(nextUrl.toString(), init);
}

/** Parses ALLOWED_UPSTREAM_HOSTS; an empty value keeps the forwarders open. */
export function parseAllowedHosts(env) {
  const raw = env?.ALLOWED_UPSTREAM_HOSTS;
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function isHostAllowed(hostname, patterns) {
  if (!patterns) {
    return true;
  }
  const host = String(hostname || "").toLowerCase();
  return patterns.some((pattern) => {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1);
      return host.endsWith(suffix) || host === pattern.slice(2);
    }
    return host === pattern;
  });
}

/**
 * Rejects non-HTTP schemes and internal addresses so the forwarders cannot be
 * turned into a metadata/loopback probe.
 */
export function isPublicHttpUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "::1") {
    return false;
  }
  if (/^(127\.|10\.|169\.254\.|192\.168\.)/.test(host)) {
    return false;
  }
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
    return false;
  }
  return true;
}

/** Bare 404: identical for unknown routes, wrong keys and blocked upstreams. */
export function notFoundResponse() {
  return new Response(null, {
    status: 404,
    headers: {
      "Cache-Control": "no-store",
      "CDN-Cache-Control": "no-store",
      "Cloudflare-CDN-Cache-Control": "no-store",
    },
  });
}