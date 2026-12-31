# Changelog

All notable changes are recorded here. Versions follow semantic versioning.

## 0.2.1 - 2026-12-31

### Fixed

- Point rate-limited CLI failures at the read-only `GITHUB_TOKEN` setup instead
  of leaving users with only GitHub's raw 403 or 429 error.

### Added

- Add a canonical URL, Open Graph and Twitter preview metadata, and
  `SoftwareApplication` JSON-LD to the public browser workbench.
- Add `robots.txt`, `sitemap.xml`, and a 1200x630 social image rendered from
  the real saved `cli/cli` `v2.108.0` workbench snapshot.

### Tests

- Add Node regression coverage for the crawler and social metadata, sitemap,
  robots file, JSON-LD, and PNG dimensions.

### Documentation

- Explain the unauthenticated shared-IP quota before the first Quick start
  command and show how to load a read-only token without echoing it or writing
  it to shell history.
- Add contributor editor defaults for line endings, final newlines, whitespace,
  and per-language indentation.
- Document the public page's machine-readable metadata and the factual
  boundaries of the social image.

## 0.2.0 - 2026-12-31

### Added

- Add `--latest` to the CLI so a public repository can be inspected without
  first looking up its current release tag. Explicit tags and `--latest` are
  mutually exclusive, and the resolved tag is written to the evidence JSON,
  SVG, and status output.
- Check that the repository is public before reading its latest-release
  endpoint.

### Changed

- Refresh the browser workbench sample with public API evidence for
  `cli/cli` `v2.108.0`, including a GitHub-verified commit signature, 22
  release assets with SHA-256 digests, and 15 successful workflows.

## 0.1.1 - 2026-12-31

### Fixed

- Limit the test workflow's push trigger to the `main` branch so pushing a
  release tag does not race the release-evidence workflow.
- Pin the Python matrix to Ubuntu 22.04, where GitHub provides builds for
  Python 3.9 through 3.13.

## 0.1.0 - 2026-12-31

### Added

- Read-only Python CLI for public GitHub release evidence.
- Annotated and lightweight tag resolution, commit signature status, workflow
  conclusions, and release asset SHA-256 presence.
- Conservative handling of running, truncated, missing, failed, and neutral CI
  evidence.
- Static browser workbench with a saved sample and live public API inspection.
- Composite GitHub Action with current-run exclusion to avoid self-referential
  `CI RUNNING` cards.
- Python, Node, GitHub Action, GitHub Pages, and release-evidence workflows.

### Boundaries

- A pass does not establish test quality, code security, asset trust, or an
  independent endorsement.
- Snapshots can become stale. Save the JSON evidence with the SVG when an audit
  trail matters.
