#!/usr/bin/env python3
"""Build a compact, evidence-linked release card from the public GitHub API."""

import argparse
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


API_ROOT = "https://api.github.com"
USER_AGENT = "TagSignal/0.2.1"
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
FAILED_CONCLUSIONS = {"failure", "timed_out", "action_required", "startup_failure"}
RUNNING_STATUSES = {"queued", "in_progress", "waiting", "requested", "pending"}
NEUTRAL_CONCLUSIONS = {"skipped", "neutral", "cancelled", "stale"}


class EvidenceError(Exception):
    """Raised when GitHub facts are missing or cannot be interpreted safely."""


class ApiClient:
    def __init__(self, token=None, timeout=20, attempts=3, retry_delay=0.5):
        self.token = token
        self.timeout = timeout
        self.attempts = max(1, attempts)
        self.retry_delay = max(0.0, retry_delay)

    def get_json(self, path, params=None):
        url = API_ROOT + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": USER_AGENT,
        }
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        request = urllib.request.Request(url, headers=headers)
        last_network_error = None
        for attempt in range(self.attempts):
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    return json.loads(response.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    payload = json.loads(exc.read().decode("utf-8"))
                    detail = str(payload.get("message", "")).strip()
                except Exception:
                    pass
                if exc.code in {502, 503, 504} and attempt + 1 < self.attempts:
                    last_network_error = "HTTP %s" % exc.code
                    time.sleep(self.retry_delay * (attempt + 1))
                    continue
                suffix = ": " + detail if detail else ""
                if exc.code in {403, 429} and "rate limit" in detail.lower():
                    suffix += (
                        ". Set GITHUB_TOKEN to a read-only token with public-repository "
                        "Contents and Actions access; see the README quick start"
                    )
                raise EvidenceError("GitHub API returned HTTP %s%s" % (exc.code, suffix))
            except urllib.error.URLError as exc:
                last_network_error = str(exc.reason)
                if attempt + 1 < self.attempts:
                    time.sleep(self.retry_delay * (attempt + 1))
                    continue
                raise EvidenceError("Could not reach the GitHub API: %s" % exc.reason)
            except (ValueError, UnicodeDecodeError) as exc:
                raise EvidenceError("GitHub API returned unreadable JSON: %s" % exc)
        raise EvidenceError(
            "Could not reach the GitHub API after %d attempts: %s"
            % (self.attempts, last_network_error or "unknown error")
        )


def validate_repository(repository):
    if not isinstance(repository, str) or not REPO_RE.fullmatch(repository):
        raise EvidenceError("Repository must use the owner/name form.")
    return repository


def validate_tag(tag):
    if not isinstance(tag, str) or not tag or len(tag) > 128:
        raise EvidenceError("Tag must be a non-empty string of at most 128 characters.")
    if any(ord(char) < 32 or ord(char) == 127 for char in tag):
        raise EvidenceError("Tag cannot contain control characters.")
    return tag


def _quote(value):
    return urllib.parse.quote(value, safe="")


def resolve_tag_commit(client, repository, tag):
    encoded_repo = "/".join(_quote(part) for part in repository.split("/", 1))
    path = "/repos/%s/git/ref/tags/%s" % (encoded_repo, _quote(tag))
    current = client.get_json(path)
    visited = set()

    for _ in range(8):
        obj = current.get("object") if isinstance(current, dict) else None
        if not isinstance(obj, dict):
            raise EvidenceError("GitHub returned an invalid tag reference.")
        object_type = obj.get("type")
        sha = obj.get("sha")
        if object_type == "commit" and isinstance(sha, str):
            return sha
        if object_type != "tag" or not isinstance(sha, str) or sha in visited:
            raise EvidenceError("Tag does not resolve to a commit.")
        visited.add(sha)
        current = client.get_json("/repos/%s/git/tags/%s" % (encoded_repo, sha))
    raise EvidenceError("Annotated tag nesting exceeded the supported limit.")


def resolve_latest_tag(repository, client):
    repository = validate_repository(repository)
    encoded_repo = "/".join(_quote(part) for part in repository.split("/", 1))
    repository_info = client.get_json("/repos/%s" % encoded_repo)
    if not isinstance(repository_info, dict):
        raise EvidenceError("GitHub did not return repository metadata.")
    if repository_info.get("private") is not False:
        raise EvidenceError("TagSignal reads public repositories only.")

    release = client.get_json("/repos/%s/releases/latest" % encoded_repo)
    if not isinstance(release, dict):
        raise EvidenceError("GitHub did not return the latest release.")
    tag = release.get("tag_name")
    if not isinstance(tag, str) or not tag:
        raise EvidenceError("The latest release did not include a tag name.")
    return validate_tag(tag)


def _normalize_run_id(value):
    if value is None or value == "":
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        raise EvidenceError("Excluded workflow run ID must be an integer.")


def summarize_ci(runs_payload, commit_sha, exclude_run_id=None):
    raw_runs = runs_payload.get("workflow_runs")
    if not isinstance(raw_runs, list):
        raise EvidenceError("GitHub returned an invalid workflow-run list.")
    total_reported = runs_payload.get("total_count", len(raw_runs))
    if not isinstance(total_reported, int):
        total_reported = len(raw_runs)
    excluded_id = _normalize_run_id(exclude_run_id)
    excluded_count = 0
    visible_raw_runs = []
    for run in raw_runs:
        if (
            excluded_id is not None
            and isinstance(run, dict)
            and run.get("id") == excluded_id
        ):
            excluded_count += 1
            continue
        visible_raw_runs.append(run)
    total_reported = max(0, total_reported - excluded_count)

    latest = {}
    for run in visible_raw_runs:
        if not isinstance(run, dict) or run.get("head_sha") != commit_sha:
            continue
        workflow_id = run.get("workflow_id")
        if workflow_id is None:
            workflow_id = "run-" + str(run.get("id", "unknown"))
        order_key = (run.get("run_number") or 0, run.get("id") or 0)
        previous = latest.get(workflow_id)
        if previous is None or order_key > previous[0]:
            latest[workflow_id] = (order_key, run)

    selected = [item[1] for item in latest.values()]
    selected.sort(
        key=lambda item: (
            str(item.get("name") or "").lower(),
            item.get("id") or 0,
        )
    )

    counts = {"success": 0, "failed": 0, "running": 0, "neutral": 0}
    runs = []
    for run in selected:
        status = str(run.get("status") or "unknown")
        conclusion = run.get("conclusion")
        if status != "completed" or status in RUNNING_STATUSES:
            bucket = "running"
        elif conclusion in FAILED_CONCLUSIONS:
            bucket = "failed"
        elif conclusion == "success":
            bucket = "success"
        else:
            bucket = "neutral"
        counts[bucket] += 1
        runs.append(
            {
                "workflow": str(run.get("name") or "Unnamed workflow"),
                "status": status,
                "conclusion": str(conclusion) if conclusion is not None else None,
                "url": run.get("html_url"),
            }
        )

    complete_list = total_reported <= len(visible_raw_runs)
    if not complete_list:
        state = "inconclusive"
    elif counts["running"]:
        state = "running"
    elif counts["failed"]:
        state = "failed"
    elif counts["success"] and not counts["running"]:
        state = "success"
    elif not selected:
        state = "none"
    else:
        state = "inconclusive"

    return {
        "state": state,
        "basis": "latest attempt per workflow at the resolved commit",
        "complete": complete_list,
        "total_reported": total_reported,
        "examined_runs": len(selected),
        "success": counts["success"],
        "failed": counts["failed"],
        "running": counts["running"],
        "neutral": counts["neutral"],
        "runs": runs,
    }


def collect_evidence(
    repository, tag, client, checked_at=None, exclude_run_id=None
):
    repository = validate_repository(repository)
    tag = validate_tag(tag)
    encoded_repo = "/".join(_quote(part) for part in repository.split("/", 1))

    repository_info = client.get_json("/repos/%s" % encoded_repo)
    if not isinstance(repository_info, dict):
        raise EvidenceError("GitHub did not return repository metadata.")
    if repository_info.get("private") is not False:
        raise EvidenceError("TagSignal reads public repositories only.")

    release = client.get_json(
        "/repos/%s/releases/tags/%s" % (encoded_repo, _quote(tag))
    )
    if not isinstance(release, dict) or release.get("tag_name") != tag:
        raise EvidenceError("GitHub did not return the requested release.")

    commit_sha = resolve_tag_commit(client, repository, tag)
    commit = client.get_json("/repos/%s/commits/%s" % (encoded_repo, commit_sha))
    if not isinstance(commit, dict) or commit.get("sha") != commit_sha:
        raise EvidenceError("GitHub did not return the resolved commit.")

    runs = client.get_json(
        "/repos/%s/actions/runs" % encoded_repo,
        {"head_sha": commit_sha, "per_page": 100},
    )
    ci = summarize_ci(runs, commit_sha, exclude_run_id=exclude_run_id)

    assets = release.get("assets")
    if not isinstance(assets, list):
        assets = []
    digest_count = 0
    asset_rows = []
    total_bytes = 0
    for asset in assets:
        if not isinstance(asset, dict):
            continue
        digest = asset.get("digest")
        has_digest = isinstance(digest, str) and digest.startswith("sha256:")
        if has_digest:
            digest_count += 1
        size = asset.get("size")
        if isinstance(size, int) and size >= 0:
            total_bytes += size
        asset_rows.append(
            {
                "name": str(asset.get("name") or "unnamed"),
                "size": size if isinstance(size, int) and size >= 0 else None,
                "digest": digest if has_digest else None,
                "url": asset.get("browser_download_url"),
            }
        )

    commit_data = commit.get("commit") if isinstance(commit.get("commit"), dict) else {}
    verification = (
        commit_data.get("verification")
        if isinstance(commit_data.get("verification"), dict)
        else {}
    )
    tree = commit_data.get("tree") if isinstance(commit_data.get("tree"), dict) else {}

    if checked_at is None:
        checked_at = dt.datetime.now(dt.timezone.utc)
    if isinstance(checked_at, dt.datetime):
        checked_at_value = checked_at.isoformat().replace("+00:00", "Z")
    else:
        checked_at_value = str(checked_at)

    return {
        "schema": 1,
        "repository": repository,
        "checked_at": checked_at_value,
        "release": {
            "tag": tag,
            "url": release.get("html_url"),
            "published_at": release.get("published_at"),
            "draft": bool(release.get("draft")),
            "prerelease": bool(release.get("prerelease")),
            "assets_count": len(asset_rows),
            "assets_with_sha256": digest_count,
            "assets_total_bytes": total_bytes,
            "assets": asset_rows,
        },
        "commit": {
            "sha": commit_sha,
            "url": commit.get("html_url"),
            "tree_sha": tree.get("sha"),
            "verification_status": verification.get("verified") is True
            and "verified"
            or "unverified",
            "verification_reason": verification.get("reason"),
        },
        "ci": ci,
    }


def _xml_escape(value):
    text = str(value)
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


def _shorten(value, limit):
    text = str(value)
    if len(text) <= limit:
        return text
    return text[: max(1, limit - 1)] + "\u2026"


def _format_date(value):
    if not isinstance(value, str) or len(value) < 10:
        return "not published"
    return value[:10]


def _format_bytes(value):
    if not isinstance(value, int) or value < 0:
        return "size unknown"
    if value < 1024:
        return "%d B" % value
    if value < 1024 * 1024:
        return "%.1f KiB" % (value / 1024.0)
    return "%.1f MiB" % (value / (1024.0 * 1024.0))


def _ci_presentation(ci):
    state = ci.get("state")
    success = ci.get("success", 0)
    failed = ci.get("failed", 0)
    running = ci.get("running", 0)
    neutral = ci.get("neutral", 0)
    if state == "success":
        return (
            "CI SUCCESS",
            "%d successful%s"
            % (success, ", %d other" % neutral if neutral else ""),
            "#147a58",
            "#e8f3ee",
        )
    if state == "failed":
        return (
            "CI FAILED",
            "%d failed%s"
            % (failed, ", %d successful" % success if success else ""),
            "#aa372a",
            "#f8e9e5",
        )
    if state == "running":
        return (
            "CI RUNNING",
            "%d running%s"
            % (running, ", %d successful" % success if success else ""),
            "#94600d",
            "#f8f0dc",
        )
    if state == "none":
        return ("CI NOT FOUND", "no runs for this commit", "#66736c", "#edf0ed")
    return ("CI REVIEW", "evidence is incomplete", "#94600d", "#f8f0dc")


def render_svg(evidence):
    repository = _xml_escape(_shorten(evidence["repository"], 52))
    release = evidence["release"]
    commit = evidence["commit"]
    ci = evidence["ci"]
    tag = _xml_escape(_shorten(release["tag"], 26))
    sha = _shorten(commit["sha"], 8)
    ci_label, ci_detail, ci_color, ci_fill = _ci_presentation(ci)

    signed = commit.get("verification_status") == "verified"
    signature_detail = "GitHub-verified signature" if signed else "no verified signature"
    signature_color = "#147a58" if signed else "#66736c"

    assets_count = release.get("assets_count", 0)
    with_digest = release.get("assets_with_sha256", 0)
    asset_detail = (
        "%d asset%s, %d with SHA-256" % (assets_count, "" if assets_count == 1 else "s", with_digest)
        if assets_count
        else "no release assets"
    )
    flags = []
    if release.get("draft"):
        flags.append("draft")
    if release.get("prerelease"):
        flags.append("pre-release")
    flag_badge = ""
    if flags:
        flag_badge = (
            '\n  <text x="748" y="67" text-anchor="end" font-size="12" '
            'font-family="ui-monospace, SFMono-Regular, Menlo, monospace" '
            'fill="#94600d">%s</text>'
            % _xml_escape(" / ".join(flags))
        )

    svg = """<svg xmlns="http://www.w3.org/2000/svg" width="900" height="276" viewBox="0 0 900 276" role="img" aria-labelledby="title desc">
  <title id="title">TagSignal release evidence for {repository} {tag}</title>
  <desc id="desc">Public GitHub release evidence: tag {tag}, commit {sha}, {ci_label}, {asset_detail}.</desc>
  <rect width="900" height="276" fill="#edf3ef"/>
  <rect x="12" y="12" width="876" height="252" rx="10" fill="#fbfcf8" stroke="#b8c7bd"/>
  <rect x="12" y="12" width="9" height="252" rx="4.5" fill="#1f6f54"/>
  <text x="42" y="48" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="700" letter-spacing="1.6" fill="#52635a">TAGSIGNAL / PUBLIC RELEASE EVIDENCE</text>
  <text x="858" y="48" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" fill="#66736c">{date}</text>{flag_badge}
  <text x="42" y="91" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="27" font-weight="720" fill="#17211d">{repository}</text>
  <text x="42" y="123" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15" fill="#52635a">release <tspan fill="#17211d">{tag}</tspan></text>
  <rect x="706" y="78" width="152" height="35" rx="7" fill="{ci_fill}" stroke="{ci_color}"/>
  <circle cx="724" cy="95.5" r="4" fill="{ci_color}"/>
  <text x="737" y="100" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="700" fill="{ci_color}">{ci_label}</text>
  <line x1="42" y1="143" x2="858" y2="143" stroke="#d5ded7"/>
  <text x="42" y="171" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700" letter-spacing="1.2" fill="#6c7a72">COMMIT</text>
  <text x="42" y="197" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="16" font-weight="700" fill="#17211d">{sha}</text>
  <text x="42" y="219" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="12" fill="{signature_color}">{signature_detail}</text>
  <text x="258" y="171" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700" letter-spacing="1.2" fill="#6c7a72">CI SIGNAL</text>
  <text x="258" y="197" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="16" font-weight="700" fill="#17211d">{ci_detail}</text>
  <text x="258" y="219" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="12" fill="#66736c">latest attempt per workflow</text>
  <text x="548" y="171" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700" letter-spacing="1.2" fill="#6c7a72">ASSETS</text>
  <text x="548" y="197" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="16" font-weight="700" fill="#17211d">{asset_detail}</text>
  <text x="548" y="219" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="12" fill="#66736c">{asset_size}</text>
  <line x1="42" y1="238" x2="858" y2="238" stroke="#d5ded7"/>
  <text x="42" y="255" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="11" fill="#66736c">Snapshot of public GitHub facts. This is not a code-quality or security endorsement.</text>
</svg>
""".format(
        repository=repository,
        tag=tag,
        sha=_xml_escape(sha),
        ci_label=_xml_escape(ci_label),
        ci_detail=_xml_escape(ci_detail),
        ci_color=ci_color,
        ci_fill=ci_fill,
        date=_xml_escape(_format_date(evidence.get("checked_at"))),
        flag_badge=flag_badge,
        signature_detail=_xml_escape(signature_detail),
        signature_color=signature_color,
        asset_detail=_xml_escape(asset_detail),
        asset_size=_xml_escape(_format_bytes(release.get("assets_total_bytes"))),
    )
    return svg


def build_parser():
    parser = argparse.ArgumentParser(
        description="Build an evidence-linked SVG card for a public GitHub release."
    )
    parser.add_argument("repository", help="Public repository in owner/name form")
    parser.add_argument(
        "tag",
        nargs="?",
        help="Release tag to inspect; omit when using --latest",
    )
    parser.add_argument(
        "--latest",
        action="store_true",
        help="Inspect the repository's latest published release instead of an explicit tag",
    )
    parser.add_argument(
        "--output",
        default="tagsignal.svg",
        help="SVG path, or - for standard output (default: tagsignal.svg)",
    )
    parser.add_argument(
        "--evidence-output",
        help="Optional path for the machine-readable evidence JSON",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print evidence JSON to standard output",
    )
    parser.add_argument(
        "--require-success",
        action="store_true",
        help="Exit non-zero unless at least one CI run succeeded without failures or incomplete runs",
    )
    parser.add_argument(
        "--exclude-run-id",
        default=os.environ.get("TAGSIGNAL_EXCLUDE_RUN_ID"),
        help="Ignore one workflow run ID, such as the current composite Action run",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=20,
        help="GitHub API timeout in seconds (default: 20)",
    )
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    if args.output == "-" and args.json:
        print("Use either --output - or --json, not both.", file=sys.stderr)
        return 2
    if (args.tag is not None) == args.latest:
        print("Provide either a release tag or --latest, not both or neither.", file=sys.stderr)
        return 2
    if args.timeout < 1 or args.timeout > 120:
        print("--timeout must be between 1 and 120 seconds.", file=sys.stderr)
        return 2

    client = ApiClient(token=os.environ.get("GITHUB_TOKEN"), timeout=args.timeout)
    try:
        tag = resolve_latest_tag(args.repository, client) if args.latest else args.tag
        evidence = collect_evidence(
            args.repository,
            tag,
            client,
            exclude_run_id=args.exclude_run_id,
        )
        svg = render_svg(evidence)
    except EvidenceError as exc:
        print("TagSignal error: %s" % exc, file=sys.stderr)
        return 2

    if args.evidence_output:
        try:
            with open(args.evidence_output, "w", encoding="utf-8") as handle:
                json.dump(evidence, handle, indent=2, sort_keys=True)
                handle.write("\n")
        except OSError as exc:
            print("Could not write evidence JSON: %s" % exc, file=sys.stderr)
            return 2

    if args.json:
        json.dump(evidence, sys.stdout, indent=2, sort_keys=True)
        sys.stdout.write("\n")
    elif args.output == "-":
        sys.stdout.write(svg)
    else:
        try:
            with open(args.output, "w", encoding="utf-8") as handle:
                handle.write(svg)
        except OSError as exc:
            print("Could not write SVG: %s" % exc, file=sys.stderr)
            return 2
        print(
            "Wrote %s: %s %s, CI=%s, assets=%d"
            % (
                args.output,
                args.repository,
                evidence["release"]["tag"],
                evidence["ci"]["state"],
                evidence["release"]["assets_count"],
            )
        )

    if args.require_success and evidence["ci"]["state"] != "success":
        print(
            "CI requirement not met: state is %s." % evidence["ci"]["state"],
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
