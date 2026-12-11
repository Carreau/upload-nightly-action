# Trusted publishing proxy

A Cloudflare Worker that lets projects upload nightly wheels with their GitHub Actions OIDC token instead of an anaconda.org token of their own.
The channel's maintainers hold the only anaconda.org token, as a secret of the Worker.

## How it works

With `use_trusted_publishing: true`, `upload_wheels.sh` points anaconda-client at the Worker as its API server and passes the workflow's OIDC token, with audience `scientific-python-nightly-wheels`, where the client would pass its own token.
For every call the Worker:

1. Verifies the token's signature against GitHub's published keys, along with its issuer, audience, and expiry.
2. Looks the calling repository up in `packages.json` by its numeric repository and owner ids, not by name, so that a renamed or deleted repository's name cannot be claimed by somebody else.
   An entry may also require a given `workflow` file or deployment `environment`.
3. Forwards only the calls `anaconda upload --force` makes for a wheel of a package the repository is registered for, swapping in the real token.
   It refuses to delete a package or release that still holds files.

The wheel does not pass through the Worker.
anaconda.org's `stage` call returns a presigned S3 URL and anaconda-client uploads straight to it, so only small JSON requests reach the Worker and Cloudflare's request size limits do not matter.

Every authorized call is logged with the repository, workflow, commit, and run, because anaconda.org will attribute all uploads to the account whose token the Worker holds.

`GET /_check?package=<name>` with the token as a `Bearer` header says whether a workflow may publish a package, without touching anaconda.org.

## Testing on the free plan

The free plan limits a Worker to 10 ms of CPU time per request.
Checking an RS256 signature with WebCrypto takes about 0.15 ms, and importing GitHub's keys on a cold start about 1.4 ms, measured under Node, so the limit should leave plenty of room.
To confirm it on Cloudflare without uploading anything:

1. Deploy with `DRY_RUN = "true"` as it is in `wrangler.toml`.
   In dry run mode the Worker checks and authorizes every call but forwards none, so it needs no `ANACONDA_TOKEN`.

   ```sh
   cd proxy
   npm ci
   npx wrangler login
   npx wrangler deploy
   ```

2. Run the **Trusted publishing proxy dry run** workflow with the URL wrangler printed.
   It checks that a token for another audience and a request for an unregistered package are both refused, sends a few hundred token checks, and runs the action itself through the proxy, which should stop at the first call it would have forwarded.
3. In the Cloudflare dashboard, look at the Worker's **Observability** logs: each request records its CPU time.
   A request over the limit would fail with error 1102 and make the workflow fail.

## Going live

- Create an organization token for `scientific-python-nightly-wheels` itself, with the API write and Python upload scopes, from the organization's Access settings or with `anaconda auth --create --org scientific-python-nightly-wheels`.
  No extra account is needed, and uploads are attributed to the organization.
- `npx wrangler secret put ANACONDA_TOKEN`, then set `DRY_RUN = "false"` and deploy.
- Replace the placeholder default of `trusted_publishing_url` in `action.yml` with the Worker's real URL, so that projects only need `use_trusted_publishing: true`.
- Deploy from a workflow on `main` rather than from a laptop, so that the registry in `packages.json` is reviewed before it takes effect.
  Whoever can deploy the Worker can upload anything to the channel.

## Registering a package

Add an entry to `packages.json`, keyed by the package name:

```json
"numpy": {
  "repository": "numpy/numpy",
  "repository_id": 908607,
  "repository_owner_id": 288276
}
```

The ids come from `gh api repos/<owner>/<repo> --jq '{id, owner_id: .owner.id}'`.
`repository` is only there for people reading the file; the Worker matches on the ids.

## Development

`npm test` runs the tests under Node, with a locally generated signing key and a stub in place of anaconda.org.
`npx wrangler dev` runs the Worker locally.
