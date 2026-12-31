# TagSignal

TagSignal turns public GitHub release facts into a compact SVG evidence card
that can be embedded in a README.

[Open the read-only browser workbench](https://forrestsweet.github.io/tagsignal/) |
[Use the GitHub Action](#github-action) |
[Read the evidence boundary](#what-it-does-not-prove)

![TagSignal evidence card generated for cli/cli v2.108.0](docs/cli-cli-v2.108.0.svg)

The card links a release tag to the commit it resolves to, the commit signature
verification reported by GitHub, the latest workflow attempt at that commit,
and the release asset count with SHA-256 digest presence.

The example above is a saved snapshot of public API facts for
`cli/cli` `v2.108.0` on 2026-12-31. It is a factual demonstration, not an
endorsement by or of the GitHub CLI project. The matching
[`cli-cli-v2.108.0.json`](docs/cli-cli-v2.108.0.json) retains the evidence
checked time, resolved commit, workflow URLs, and asset digests. The evidence
boundary is stated below and on the rendered card.

TagSignal is intentionally narrow. It reports public facts; it does not score
code, execute repository content, download release assets, or claim an
independent endorsement.

## What it reports

- The requested release and its tag.
- Lightweight or annotated tag resolution to a commit, with annotated-tag
  nesting limited to eight hops.
- GitHub's commit-signature verification status.
- The latest Actions attempt per workflow for the resolved commit.
- Release asset count, total size, and how many assets expose a SHA-256 digest.
- Conservative CI states:
  - `running` when any latest workflow attempt is unfinished;
  - `failed` when a latest attempt failed;
  - `inconclusive` when the API list is truncated or the available evidence
    cannot support a clear conclusion;
  - `none` when GitHub reports no workflow runs for the commit.

The CLI refuses private repositories. Temporary GitHub `502`, `503`, and `504`
responses and network interruptions are retried; input and hard API errors are
not retried.

## Quick start

TagSignal requires Python 3.9 or newer and uses only the standard library.

Unauthenticated GitHub API requests are limited to 60 requests per hour per IP.
Shared networks can exhaust that quota before your first request. If a command
below returns HTTP 403 or 429 with `API rate limit exceeded`, use a fine-grained
token limited to public repositories with read-only `Contents` and `Actions`
permissions. Load it without echoing it or writing it to shell history:

```sh
printf "GitHub token: "
read -r -s GITHUB_TOKEN
printf "\n"
export GITHUB_TOKEN
```

TagSignal reads the token only from the environment, never prints it, and does
not need write permissions. Run `unset GITHUB_TOKEN` to clear it from that shell
afterward.

Inspect the latest published release without looking up its tag:

```sh
python3 tagsignal.py cli/cli --latest \
  --output tagsignal.svg \
  --evidence-output tagsignal-evidence.json
```

`--latest` reads GitHub's latest-release endpoint, which selects the most
recent published release that is neither a draft nor a prerelease. If that
endpoint returns no matching release, use an explicit tag instead.

Inspect a known tag:

```sh
python3 tagsignal.py forrestsweet/shipskeptic v0.3.1 \
  --output tagsignal.svg \
  --evidence-output tagsignal-evidence.json
```

Inspect the output without writing files:

```sh
python3 tagsignal.py owner/repository v1.0.0 --json
python3 tagsignal.py owner/repository v1.0.0 --output -
```

Set `--require-success` to exit with code `1` unless CI evidence is complete
and has at least one successful workflow with no failures or running attempts.
Input, API, and write failures exit with code `2`.

## GitHub Action

```yaml
name: release-card

on:
  release:
    types: [published]

permissions:
  contents: read
  actions: read

jobs:
  evidence:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: forrestsweet/tagsignal@v0.2.0
        with:
          repository: ${{ github.repository }}
          tag: ${{ github.event.release.tag_name }}
          output: tagsignal.svg
          evidence-output: tagsignal-evidence.json
          require-success: "true"
      - uses: actions/upload-artifact@v4
        with:
          name: tagsignal-evidence
          path: |
            tagsignal.svg
            tagsignal-evidence.json
```

The Action excludes its own `GITHUB_RUN_ID`. Without that exclusion, a release
workflow that invokes TagSignal would see itself in the commit's workflow list
and could only report `CI RUNNING`.

## Browser workbench

The static page in [`site/`](site/) opens with a saved `cli/cli` `v2.108.0`
public API snapshot. A live request runs only after the form is submitted or
`?repo=owner/name&tag=v1.0.0` is present.

The browser:

- calls only GitHub's public API;
- accepts no token;
- reads no private repository;
- has no third-party scripts, fonts, analytics, accounts, or cookies;
- renders external strings through DOM text nodes or XML escaping.

Downloading the editable SVG or copying a README snippet happens locally in
the browser.

The static page includes a canonical URL, Open Graph and Twitter preview
metadata, `SoftwareApplication` JSON-LD, `robots.txt`, and a sitemap. Its
1200x630 social image is a rendered screenshot of the saved `cli/cli`
`v2.108.0` snapshot; it is not an endorsement by that project.

## What it does not prove

- Passing CI does **not** prove test quality, coverage, maintainability, or
  security.
- A GitHub-verified signature does **not** prove that the code is safe.
- An asset SHA-256 digest does **not** prove that the download is trustworthy;
  TagSignal only reports whether GitHub exposed a digest.
- A release snapshot can become stale after workflow reruns, release edits, or
  deleted evidence.

Keep the JSON evidence file with the SVG when you need a reproducible audit
record. The JSON includes the checked timestamp, API-backed facts, repository
identity, resolved commit, workflow URLs, and asset download URLs.

## Development

```sh
python3 -m unittest discover -s tests -v
node --test tests/site.test.mjs
python3 -m py_compile tagsignal.py
node --check site/core.js
node --check site/app.js
```

Serve the static page locally:

```sh
python3 -m http.server 4174 --directory site
```

The GitHub workflows run Python 3.9 through 3.13, Node 20 tests, a live
composite-Action smoke test, Pages deployment, and release-evidence generation.

## AI assistance

This project was created from scratch with AI assistance for implementation,
tests, security review, documentation, and release preparation. The maintainer
is responsible for reviewing and accepting every committed change. Automation
is disclosed rather than presented as independent human authorship,
endorsement, or endorsement by any inspected project.

TagSignal does not ask for stars, follows, or reciprocal engagement, and it
must not be presented as proof of quality beyond the public GitHub facts it
reports.

## License

MIT. See [`LICENSE`](LICENSE).
