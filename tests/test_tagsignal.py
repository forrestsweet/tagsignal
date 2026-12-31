import contextlib
import datetime as dt
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
import xml.etree.ElementTree as ET


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import tagsignal


class FakeClient:
    def __init__(self, responses):
        self.responses = responses
        self.calls = []

    def get_json(self, path, params=None):
        self.calls.append((path, params))
        value = self.responses[path]
        if isinstance(value, Exception):
            raise value
        return value


def sample_responses():
    sha = "0123456789abcdef0123456789abcdef01234567"
    return {
        "/repos/acme/demo": {
            "full_name": "acme/demo",
            "private": False,
        },
        "/repos/acme/demo/releases/tags/v1.2.3": {
            "tag_name": "v1.2.3",
            "html_url": "https://github.com/acme/demo/releases/tag/v1.2.3",
            "published_at": "2026-12-30T12:00:00Z",
            "draft": False,
            "prerelease": False,
            "assets": [
                {
                    "name": "demo.tar.gz",
                    "size": 2048,
                    "digest": "sha256:abc123",
                    "browser_download_url": "https://example.invalid/demo.tar.gz",
                }
            ],
        },
        "/repos/acme/demo/releases/latest": {
            "tag_name": "v1.2.3",
            "html_url": "https://github.com/acme/demo/releases/tag/v1.2.3",
        },
        "/repos/acme/demo/git/ref/tags/v1.2.3": {
            "object": {"type": "tag", "sha": "tag-object-sha"}
        },
        "/repos/acme/demo/git/tags/tag-object-sha": {
            "object": {"type": "commit", "sha": sha}
        },
        "/repos/acme/demo/commits/" + sha: {
            "sha": sha,
            "html_url": "https://github.com/acme/demo/commit/" + sha,
            "commit": {
                "tree": {"sha": "tree-sha"},
                "verification": {"verified": True, "reason": "valid"},
            },
        },
        "/repos/acme/demo/actions/runs": {
            "total_count": 3,
            "workflow_runs": [
                {
                    "id": 10,
                    "workflow_id": 1,
                    "run_number": 1,
                    "name": "Tests",
                    "head_sha": sha,
                    "status": "completed",
                    "conclusion": "failure",
                    "html_url": "https://example.invalid/old",
                },
                {
                    "id": 11,
                    "workflow_id": 1,
                    "run_number": 2,
                    "name": "Tests",
                    "head_sha": sha,
                    "status": "completed",
                    "conclusion": "success",
                    "html_url": "https://example.invalid/latest",
                },
                {
                    "id": 12,
                    "workflow_id": 2,
                    "run_number": 1,
                    "name": "Docs",
                    "head_sha": sha,
                    "status": "completed",
                    "conclusion": "skipped",
                    "html_url": "https://example.invalid/docs",
                },
            ],
        },
    }


class ValidationTests(unittest.TestCase):
    def test_repository_validation(self):
        self.assertEqual(tagsignal.validate_repository("acme/demo"), "acme/demo")
        for bad in ("acme", "acme/demo/extra", "acme/demo?x=1", "", None):
            with self.assertRaises(tagsignal.EvidenceError):
                tagsignal.validate_repository(bad)

    def test_tag_validation(self):
        self.assertEqual(tagsignal.validate_tag("v1.0.0"), "v1.0.0")
        for bad in ("", "bad\nline", "x" * 129, None):
            with self.assertRaises(tagsignal.EvidenceError):
                tagsignal.validate_tag(bad)


class ApiClientTests(unittest.TestCase):
    def test_retries_transient_network_error(self):
        original = tagsignal.urllib.request.urlopen
        calls = []

        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read(self):
                return b'{"ok": true}'

        def fake_urlopen(request, timeout):
            calls.append((request.full_url, timeout))
            if len(calls) == 1:
                raise urllib.error.URLError("temporary EOF")
            return Response()

        tagsignal.urllib.request.urlopen = fake_urlopen
        try:
            client = tagsignal.ApiClient(timeout=7, attempts=2, retry_delay=0)
            self.assertEqual(client.get_json("/ok"), {"ok": True})
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][1], 7)
        finally:
            tagsignal.urllib.request.urlopen = original

    def test_rate_limit_error_points_to_read_only_token(self):
        original = tagsignal.urllib.request.urlopen
        error = urllib.error.HTTPError(
            "https://api.github.com/repos/acme/demo",
            403,
            "Forbidden",
            {},
            io.BytesIO(b'{"message":"API rate limit exceeded"}'),
        )

        def fake_urlopen(request, timeout):
            raise error

        tagsignal.urllib.request.urlopen = fake_urlopen
        try:
            client = tagsignal.ApiClient(attempts=1, retry_delay=0)
            with self.assertRaises(tagsignal.EvidenceError) as raised:
                client.get_json("/repos/acme/demo")
            self.assertIn("API rate limit exceeded", str(raised.exception))
            self.assertIn("GITHUB_TOKEN", str(raised.exception))
            self.assertIn("read-only", str(raised.exception))
        finally:
            tagsignal.urllib.request.urlopen = original


class EvidenceTests(unittest.TestCase):
    def test_resolves_latest_tag_after_public_repository_check(self):
        client = FakeClient(sample_responses())
        tag = tagsignal.resolve_latest_tag("acme/demo", client)
        self.assertEqual(tag, "v1.2.3")
        self.assertEqual(
            [path for path, _ in client.calls],
            ["/repos/acme/demo", "/repos/acme/demo/releases/latest"],
        )

    def test_latest_tag_rejects_private_repository_without_reading_release(self):
        responses = sample_responses()
        responses["/repos/acme/demo"]["private"] = True
        client = FakeClient(responses)
        with self.assertRaisesRegex(
            tagsignal.EvidenceError, "public repositories only"
        ):
            tagsignal.resolve_latest_tag("acme/demo", client)
        self.assertEqual([path for path, _ in client.calls], ["/repos/acme/demo"])

    def test_latest_tag_requires_a_tag_name(self):
        responses = sample_responses()
        responses["/repos/acme/demo/releases/latest"] = {}
        with self.assertRaisesRegex(tagsignal.EvidenceError, "tag name"):
            tagsignal.resolve_latest_tag("acme/demo", FakeClient(responses))

    def test_collects_annotated_tag_and_latest_workflow_attempts(self):
        client = FakeClient(sample_responses())
        evidence = tagsignal.collect_evidence(
            "acme/demo",
            "v1.2.3",
            client,
            checked_at=dt.datetime(2026, 12, 31, tzinfo=dt.timezone.utc),
        )
        self.assertEqual(evidence["commit"]["sha"], "0123456789abcdef0123456789abcdef01234567")
        self.assertEqual(evidence["commit"]["verification_status"], "verified")
        self.assertEqual(evidence["ci"]["state"], "success")
        self.assertEqual(evidence["ci"]["success"], 1)
        self.assertEqual(evidence["ci"]["neutral"], 1)
        self.assertEqual(evidence["ci"]["failed"], 0)
        self.assertEqual(evidence["ci"]["examined_runs"], 2)
        self.assertEqual(evidence["release"]["assets_count"], 1)
        self.assertEqual(evidence["release"]["assets_with_sha256"], 1)
        self.assertEqual(evidence["checked_at"], "2026-12-31T00:00:00Z")

    def test_lightweight_tag_resolves_directly(self):
        responses = sample_responses()
        sha = "fedcba9876543210fedcba9876543210fedcba98"
        responses["/repos/acme/demo/git/ref/tags/v1.2.3"] = {
            "object": {"type": "commit", "sha": sha}
        }
        responses["/repos/acme/demo/commits/" + sha] = {
            "sha": sha,
            "html_url": "https://github.com/acme/demo/commit/" + sha,
            "commit": {"tree": {"sha": "tree"}, "verification": {"verified": False}},
        }
        responses["/repos/acme/demo/actions/runs"]["workflow_runs"] = []
        responses["/repos/acme/demo/actions/runs"]["total_count"] = 0
        evidence = tagsignal.collect_evidence("acme/demo", "v1.2.3", FakeClient(responses))
        self.assertEqual(evidence["commit"]["sha"], sha)
        self.assertEqual(evidence["commit"]["verification_status"], "unverified")
        self.assertEqual(evidence["ci"]["state"], "none")

    def test_private_repository_is_rejected(self):
        responses = sample_responses()
        responses["/repos/acme/demo"]["private"] = True
        with self.assertRaisesRegex(
            tagsignal.EvidenceError, "public repositories only"
        ):
            tagsignal.collect_evidence(
                "acme/demo", "v1.2.3", FakeClient(responses)
            )

    def test_reported_truncation_makes_ci_inconclusive(self):
        summary = tagsignal.summarize_ci(
            {
                "total_count": 101,
                "workflow_runs": [
                    {
                        "id": 1,
                        "workflow_id": 1,
                        "run_number": 1,
                        "name": "Tests",
                        "head_sha": "abc",
                        "status": "completed",
                        "conclusion": "success",
                    }
                ],
            },
            "abc",
        )
        self.assertEqual(summary["state"], "inconclusive")
        self.assertFalse(summary["complete"])

    def test_running_workflow_takes_priority_over_success(self):
        summary = tagsignal.summarize_ci(
            {
                "total_count": 2,
                "workflow_runs": [
                    {
                        "id": 1,
                        "workflow_id": 1,
                        "name": "Tests",
                        "head_sha": "abc",
                        "status": "completed",
                        "conclusion": "success",
                    },
                    {
                        "id": 2,
                        "workflow_id": 2,
                        "name": "Build",
                        "head_sha": "abc",
                        "status": "in_progress",
                        "conclusion": None,
                    },
                ],
            },
            "abc",
        )
        self.assertEqual(summary["state"], "running")

    def test_current_action_run_can_be_excluded(self):
        summary = tagsignal.summarize_ci(
            {
                "total_count": 2,
                "workflow_runs": [
                    {
                        "id": 99,
                        "workflow_id": 1,
                        "run_number": 1,
                        "name": "Tests",
                        "head_sha": "abc",
                        "status": "completed",
                        "conclusion": "success",
                    },
                    {
                        "id": 100,
                        "workflow_id": 2,
                        "run_number": 1,
                        "name": "Release evidence",
                        "head_sha": "abc",
                        "status": "in_progress",
                        "conclusion": None,
                    },
                ],
            },
            "abc",
            exclude_run_id="100",
        )
        self.assertEqual(summary["state"], "success")
        self.assertEqual(summary["examined_runs"], 1)
        self.assertEqual(summary["total_reported"], 1)
        self.assertTrue(summary["complete"])

    def test_invalid_excluded_run_id_is_rejected(self):
        with self.assertRaises(tagsignal.EvidenceError):
            tagsignal.summarize_ci(
                {"total_count": 0, "workflow_runs": []},
                "abc",
                exclude_run_id="not-an-id",
            )

    def test_svg_is_well_formed_and_escaped(self):
        responses = sample_responses()
        evidence = tagsignal.collect_evidence(
            "acme/demo",
            "v1.2.3",
            FakeClient(responses),
            checked_at=dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc),
        )
        evidence["repository"] = "acme/demo<&>"
        evidence["release"]["tag"] = "v1<script>"
        svg = tagsignal.render_svg(evidence)
        parsed = ET.fromstring(svg)
        self.assertTrue(parsed.tag.endswith("svg"))
        self.assertNotIn("<script>", svg)
        self.assertIn("&lt;script&gt;", svg)

    def test_cli_writes_svg_and_json(self):
        responses = sample_responses()
        original_client = tagsignal.ApiClient

        class ClientFactory:
            def __init__(self, *args, **kwargs):
                self.inner = FakeClient(responses)

            def get_json(self, path, params=None):
                return self.inner.get_json(path, params)

        tagsignal.ApiClient = lambda token=None, timeout=20: ClientFactory()
        try:
            with tempfile.TemporaryDirectory() as temp_dir:
                svg_path = os.path.join(temp_dir, "card.svg")
                json_path = os.path.join(temp_dir, "evidence.json")
                code = tagsignal.main(
                    [
                        "acme/demo",
                        "v1.2.3",
                        "--output",
                        svg_path,
                        "--evidence-output",
                        json_path,
                        "--require-success",
                    ]
                )
                self.assertEqual(code, 0)
                with open(svg_path, encoding="utf-8") as handle:
                    self.assertIn("TagSignal release evidence", handle.read())
                with open(json_path, encoding="utf-8") as handle:
                    self.assertEqual(json.load(handle)["ci"]["state"], "success")
        finally:
            tagsignal.ApiClient = original_client

    def test_cli_accepts_exclude_run_id(self):
        responses = sample_responses()
        responses["/repos/acme/demo/actions/runs"]["workflow_runs"].append(
            {
                "id": 500,
                "workflow_id": 9,
                "run_number": 1,
                "name": "Current release evidence",
                "head_sha": "0123456789abcdef0123456789abcdef01234567",
                "status": "in_progress",
                "conclusion": None,
            }
        )
        responses["/repos/acme/demo/actions/runs"]["total_count"] += 1

        class ClientFactory:
            def __init__(self, *args, **kwargs):
                self.inner = FakeClient(responses)

            def get_json(self, path, params=None):
                return self.inner.get_json(path, params)

        original_client = tagsignal.ApiClient
        tagsignal.ApiClient = lambda token=None, timeout=20: ClientFactory()
        try:
            with tempfile.TemporaryDirectory() as temp_dir:
                json_path = os.path.join(temp_dir, "evidence.json")
                code = tagsignal.main(
                    [
                        "acme/demo",
                        "v1.2.3",
                        "--output",
                        os.path.join(temp_dir, "card.svg"),
                        "--evidence-output",
                        json_path,
                        "--exclude-run-id",
                        "500",
                        "--require-success",
                    ]
                )
                self.assertEqual(code, 0)
                with open(json_path, encoding="utf-8") as handle:
                    evidence = json.load(handle)
                self.assertEqual(evidence["ci"]["state"], "success")
                self.assertEqual(evidence["ci"]["examined_runs"], 2)
        finally:
            tagsignal.ApiClient = original_client

    def test_cli_latest_resolves_and_reports_the_actual_tag(self):
        responses = sample_responses()

        class ClientFactory:
            def __init__(self, *args, **kwargs):
                self.inner = FakeClient(responses)

            def get_json(self, path, params=None):
                return self.inner.get_json(path, params)

        original_client = tagsignal.ApiClient
        tagsignal.ApiClient = lambda token=None, timeout=20: ClientFactory()
        try:
            with tempfile.TemporaryDirectory() as temp_dir:
                svg_path = os.path.join(temp_dir, "card.svg")
                json_path = os.path.join(temp_dir, "evidence.json")
                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout):
                    code = tagsignal.main(
                        [
                            "acme/demo",
                            "--latest",
                            "--output",
                            svg_path,
                            "--evidence-output",
                            json_path,
                            "--require-success",
                        ]
                    )
                self.assertEqual(code, 0)
                self.assertIn("acme/demo v1.2.3", stdout.getvalue())
                with open(json_path, encoding="utf-8") as handle:
                    evidence = json.load(handle)
                self.assertEqual(evidence["release"]["tag"], "v1.2.3")
                self.assertEqual(evidence["ci"]["state"], "success")
        finally:
            tagsignal.ApiClient = original_client

    def test_cli_requires_exactly_one_tag_source(self):
        for argv in (["acme/demo"], ["acme/demo", "v1.2.3", "--latest"]):
            stderr = io.StringIO()
            with self.subTest(argv=argv), contextlib.redirect_stderr(stderr):
                code = tagsignal.main(argv)
            self.assertEqual(code, 2)
            self.assertIn("either a release tag or --latest", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
