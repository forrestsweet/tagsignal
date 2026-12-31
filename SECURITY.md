# Security Policy

## Reporting

Please report suspected vulnerabilities through GitHub's private vulnerability
reporting for this repository. Do not open a public issue containing exploit
details, credentials, or private repository data.

Include the affected version or commit, a minimal reproduction, and the impact
you believe is possible. Maintainers will acknowledge the report and coordinate
disclosure in the private advisory.

## Scope

TagSignal is a read-only evidence renderer. It does not execute inspected
repositories, download release assets, or verify whether code or assets are
safe. Reports about misleading evidence boundaries, unsafe URL handling, XML
injection, credential exposure, or unexpected file writes are in scope.

Never include a GitHub token in an issue, screenshot, generated SVG, or evidence
JSON file.
