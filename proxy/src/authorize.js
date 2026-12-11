// Which anaconda.org API calls the proxy forwards, and for whom.

// Events whose runs execute with the base repository's identity on behalf of
// someone else's pull request: an OIDC token from one of them proves nothing
// about who wrote the code that is asking to upload.
const DENIED_EVENTS = new Set(["pull_request_target"]);

// PEP 503 name normalization, which also matches how wheel filenames escape
// the distribution name.
export function normalize(name) {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

// The anaconda.org API calls `anaconda upload --force --user <org>` makes for a
// wheel, as of anaconda-client 1.14. Anything else is refused.
//   - path segment names; `pkg` must be a package the caller may publish
//   - methods allowed on it
const ROUTES = [
  { prefix: "user", segments: ["owner"], methods: ["GET"] },
  { prefix: "package", segments: ["owner", "pkg"], methods: ["GET", "POST", "DELETE"] },
  { prefix: "release", segments: ["owner", "pkg", "version"], methods: ["GET", "POST", "DELETE"] },
  { prefix: "dist", segments: ["owner", "pkg", "version", "basename"], methods: ["GET", "DELETE"] },
  { prefix: "stage", segments: ["owner", "pkg", "version", "basename"], methods: ["POST"] },
  { prefix: "commit", segments: ["owner", "pkg", "version", "basename"], methods: ["POST"] },
];

export class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Parses an API path such as /stage/<org>/<pkg>/<version>/<file>.whl into its
// route and named segments, or throws Refused.
export function parseRoute(method, pathname, org) {
  const [, prefix, ...rest] = pathname.split("/");
  const route = ROUTES.find((r) => r.prefix === prefix && r.segments.length === rest.length);
  if (!route) throw new Refused(404, `the proxy does not forward ${pathname}`);
  if (!route.methods.includes(method)) {
    throw new Refused(405, `the proxy does not forward ${method} ${pathname}`);
  }

  let params;
  try {
    params = Object.fromEntries(route.segments.map((name, i) => [name, decodeURIComponent(rest[i])]));
  } catch {
    throw new Refused(400, `malformed path ${pathname}`);
  }
  if (Object.values(params).some((value) => value === "" || value.includes("/"))) {
    throw new Refused(400, `malformed path ${pathname}`);
  }
  if (params.owner !== org) throw new Refused(403, `the proxy only uploads to ${org}`);
  if (params.basename !== undefined) {
    if (!params.basename.endsWith(".whl")) throw new Refused(403, "the proxy only uploads wheels");
    const distribution = params.basename.split("-")[0];
    if (normalize(distribution) !== normalize(params.pkg)) {
      throw new Refused(403, `${params.basename} is not a wheel of ${params.pkg}`);
    }
  }
  return { route, params };
}

// The packages the workflow run behind `claims` may publish.
export function allowedPackages(claims, registry) {
  if (DENIED_EVENTS.has(claims.event_name)) return [];
  return Object.entries(registry)
    .filter(([, entry]) => entryMatches(entry, claims))
    .map(([name]) => normalize(name));
}

function entryMatches(entry, claims) {
  // Compare the numeric ids rather than names: a name can be freed by a rename
  // or deletion and claimed by somebody else, an id cannot.
  if (String(entry.repository_id) !== String(claims.repository_id)) return false;
  if (String(entry.repository_owner_id) !== String(claims.repository_owner_id)) return false;
  if (entry.workflow !== undefined) {
    // workflow_ref looks like owner/repo/.github/workflows/nightly.yml@refs/heads/main
    const path = String(claims.workflow_ref ?? "").split("@")[0];
    if (!path.endsWith(`/${entry.workflow}`)) return false;
  }
  if (entry.environment !== undefined && entry.environment !== claims.environment) return false;
  return true;
}

// Throws Refused unless the run behind `claims` may make this call.
export function authorize(claims, registry, params) {
  const allowed = allowedPackages(claims, registry);
  if (allowed.length === 0) {
    throw new Refused(
      403,
      `${claims.repository} is not registered to upload to the nightly channel ` +
        "(see https://github.com/scientific-python/upload-nightly-action#trusted-publishing)",
    );
  }
  if (params.pkg !== undefined && !allowed.includes(normalize(params.pkg))) {
    throw new Refused(
      403,
      `${claims.repository} may upload ${allowed.join(", ")}, not ${params.pkg}`,
    );
  }
  return allowed;
}
