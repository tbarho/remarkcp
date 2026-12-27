// Tests truncate page_* tables: they must never reach a hosted database.
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const isLocalHost = (host: string) => LOCAL_HOSTS.has(host.toLowerCase());

// The postgres driver lets ?host= override the URL's host (and accepts a comma separated list).
const queryHostsAreLocal = (url: URL) =>
  ["host", "hostaddr"].every((key) => url.searchParams.getAll(key).every((value) => value.split(",").every(isLocalHost)));

// Hosts as the postgres driver reads them (parseUrl): authority ends at the first / or ?, hosts follow the last @.
// WHATWG URL ends the authority at # and \\ too, so those could hide a different host from the check below.
const driverHostsAreLocal = (url: string) => {
  const rest = url.slice(url.indexOf("://") + 3);
  const authority = rest.split(/[/?]/, 1)[0];
  return authority
    .slice(authority.lastIndexOf("@") + 1)
    .split(",")
    .filter(Boolean)
    .every((target) => {
      const host = (target.match(/^\[([^\]]*)\]/) ?? target.match(/^([^:]*)/))?.[1] ?? target;
      try {
        return isLocalHost(decodeURIComponent(host));
      } catch {
        return false;
      }
    });
};

/** False when DATABASE_URL is unset or empty, true when it is local; throws for anything else. */
export function isLocalDatabase(url: string | undefined = process.env.DATABASE_URL): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Tests refuse to run: DATABASE_URL is not a parseable URL.");
  }
  if (/[#\\\s]/.test(url) || !driverHostsAreLocal(url) || !isLocalHost(parsed.hostname) || !queryHostsAreLocal(parsed)) {
    throw new Error("Tests refuse to run against a non-local database: DATABASE_URL must point at localhost, 127.0.0.1 or ::1.");
  }
  return true;
}

/** Throws unless DATABASE_URL is unset or local. Call before any connection or TRUNCATE. */
export function assertLocalDatabase(url: string | undefined = process.env.DATABASE_URL): void {
  isLocalDatabase(url);
}
