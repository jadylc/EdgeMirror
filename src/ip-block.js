/**
 * Client IP blocking for the public gateway.
 *
 * Cloudflare always overwrites CF-Connecting-IP at the edge, so it is the only
 * trustworthy source address in a Worker. A blocked client gets the same bare
 * 404 as a wrong route, so a block cannot be distinguished from a missing path.
 *
 * BLOCKED_IPS accepts a comma separated list of:
 *   exact address      112.65.91.51
 *   wildcard octets    112.65.91.*  /  112.65.*.*
 *   IPv4 CIDR          112.65.91.0/24
 * IPv6 entries are matched as exact lowercase strings.
 */

const CACHE_LIMIT = 16;
const cache = new Map();

export function parseBlockedIps(env) {
  const raw = typeof env?.BLOCKED_IPS === "string" ? env.BLOCKED_IPS.trim() : "";
  if (!raw) {
    return [];
  }

  const cached = cache.get(raw);
  if (cached) {
    return cached;
  }

  const parsed = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(compilePattern)
    .filter(Boolean);

  if (cache.size >= CACHE_LIMIT) {
    cache.clear();
  }
  cache.set(raw, parsed);
  return parsed;
}

export function clientIp(request) {
  const value = request.headers.get("cf-connecting-ip");
  return value ? value.trim().toLowerCase() : "";
}

export function isBlockedClient(request, env) {
  const patterns = parseBlockedIps(env);
  if (patterns.length === 0) {
    return false;
  }
  const ip = clientIp(request);
  if (!ip) {
    return false;
  }
  return patterns.some((pattern) => matches(ip, pattern));
}

function compilePattern(raw) {
  const value = raw.toLowerCase();

  if (value.includes("/")) {
    const [base, bitsRaw] = value.split("/");
    const bits = Number(bitsRaw);
    const address = ipv4ToInt(base);
    if (address === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
      return null;
    }
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return { kind: "cidr", network: (address & mask) >>> 0, mask };
  }

  if (value.includes("*")) {
    const parts = value.split(".");
    if (parts.length !== 4) {
      return null;
    }
    const octets = parts.map((part) => {
      if (part === "*") {
        return null;
      }
      const octet = Number(part);
      return Number.isInteger(octet) && octet >= 0 && octet <= 255 ? octet : Number.NaN;
    });
    if (octets.some((octet) => Number.isNaN(octet))) {
      return null;
    }
    return { kind: "wildcard", octets };
  }

  return { kind: "exact", value };
}

function matches(ip, pattern) {
  if (pattern.kind === "exact") {
    return ip === pattern.value;
  }
  if (pattern.kind === "cidr") {
    const address = ipv4ToInt(ip);
    return address !== null && ((address & pattern.mask) >>> 0) === pattern.network;
  }
  if (pattern.kind === "wildcard") {
    const parts = ip.split(".");
    if (parts.length !== 4) {
      return false;
    }
    return pattern.octets.every((octet, index) => octet === null || Number(parts[index]) === octet);
  }
  return false;
}

function ipv4ToInt(value) {
  const parts = String(value).split(".");
  if (parts.length !== 4) {
    return null;
  }
  let result = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return null;
    }
    result = ((result << 8) | octet) >>> 0;
  }
  return result >>> 0;
}

/** Bare 404 shared by every denial path, so probes learn nothing. */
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