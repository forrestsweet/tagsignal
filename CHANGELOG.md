# Changelog

All notable changes are recorded here. Versions follow semantic versioning.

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
