import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  EvidenceError,
  SAMPLE_EVIDENCE,
  collectEvidence,
  renderSvg,
  summarizeCi,
  validateRepository,
  validateTag,
} from "../site/core.js";

const siteRoot = new URL("../site/", import.meta.url);
const html = readFileSync(new URL("index.html", siteRoot), "utf8");
const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

function metaValue(attribute, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<meta\\s+[^>]*${attribute}="${escaped}"[^>]*content="([^"]+)"`,
    "i",
  );
  const match = html.match(pattern);
  assert.ok(match, `missing ${attribute}="${key}" metadata`);
  return match[1].replaceAll("&amp;", "&");
}

function fakeFetch(responses) {
  const calls = [];
  async function impl(url) {
    calls.push(url);
    const parsed = new URL(url);
    const key = parsed.pathname;
    if (!(key in responses)) {
      throw new Error("Unexpected request: " + url);
    }
    const value = responses[key];
    return {
      ok: true,
      status: 200,
      async json() {
        return value;
      },
    };
  }
  impl.calls = calls;
  return impl;
}

function exampleResponses() {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  return {
    "/repos/acme/demo": {
      full_name: "acme/demo",
      private: false,
    },
    "/repos/acme/demo/releases/tags/v1.2.3": {
      tag_name: "v1.2.3",
      html_url: "https://github.com/acme/demo/releases/tag/v1.2.3",
      published_at: "2026-12-30T12:00:00Z",
      draft: false,
      prerelease: false,
      assets: [
        {
          name: "demo.tar.gz",
          size: 2048,
          digest: "sha256:abc123",
          browser_download_url: "https://example.invalid/demo.tar.gz",
        },
      ],
    },
    "/repos/acme/demo/git/ref/tags/v1.2.3": {
      object: { type: "tag", sha: "tag-object-sha" },
    },
    "/repos/acme/demo/git/tags/tag-object-sha": {
      object: { type: "commit", sha },
    },
    ["/repos/acme/demo/commits/" + sha]: {
      sha,
      html_url: "https://github.com/acme/demo/commit/" + sha,
      commit: {
        tree: { sha: "tree-sha" },
        verification: { verified: true, reason: "valid" },
      },
    },
    "/repos/acme/demo/actions/runs": {
      total_count: 3,
      workflow_runs: [
        {
          id: 10,
          workflow_id: 1,
          run_number: 1,
          name: "Tests",
          head_sha: sha,
          status: "completed",
          conclusion: "failure",
          html_url: "https://example.invalid/old",
        },
        {
          id: 11,
          workflow_id: 1,
          run_number: 2,
          name: "Tests",
          head_sha: sha,
          status: "completed",
          conclusion: "success",
          html_url: "https://example.invalid/latest",
        },
        {
          id: 12,
          workflow_id: 2,
          run_number: 1,
          name: "Docs",
          head_sha: sha,
          status: "completed",
          conclusion: "skipped",
          html_url: "https://example.invalid/docs",
        },
      ],
    },
  };
}

test("repository and tag validation rejects unsafe input", () => {
  assert.equal(validateRepository("acme/demo"), "acme/demo");
  assert.throws(() => validateRepository("acme/demo?token=x"), EvidenceError);
  assert.equal(validateTag("v1.0.0"), "v1.0.0");
  assert.throws(() => validateTag("v1\nnext"), EvidenceError);
});

test("collects annotated tag, commit, CI and asset evidence", async () => {
  const fetchImpl = fakeFetch(exampleResponses());
  const evidence = await collectEvidence(
    "acme/demo",
    "v1.2.3",
    fetchImpl,
    "2026-12-31T00:00:00Z",
  );
  assert.equal(evidence.commit.sha, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(evidence.commit.verification_status, "verified");
  assert.equal(evidence.ci.state, "success");
  assert.equal(evidence.ci.success, 1);
  assert.equal(evidence.ci.neutral, 1);
  assert.equal(evidence.ci.failed, 0);
  assert.equal(evidence.ci.examined_runs, 2);
  assert.equal(evidence.release.assets_count, 1);
  assert.equal(evidence.release.assets_with_sha256, 1);
  assert.equal(fetchImpl.calls.length, 6);
});

test("private repository evidence is rejected", async () => {
  const responses = exampleResponses();
  responses["/repos/acme/demo"].private = true;
  const fetchImpl = fakeFetch(responses);
  await assert.rejects(
    () => collectEvidence("acme/demo", "v1.2.3", fetchImpl),
    /public repositories only/,
  );
});

test("running and truncated CI evidence cannot claim success", () => {
  const running = summarizeCi(
    {
      total_count: 2,
      workflow_runs: [
        {
          id: 1,
          workflow_id: 1,
          name: "Tests",
          head_sha: "abc",
          status: "completed",
          conclusion: "success",
        },
        {
          id: 2,
          workflow_id: 2,
          name: "Build",
          head_sha: "abc",
          status: "in_progress",
          conclusion: null,
        },
      ],
    },
    "abc",
  );
  assert.equal(running.state, "running");
  const incomplete = summarizeCi(
    {
      total_count: 101,
      workflow_runs: [
        {
          id: 1,
          workflow_id: 1,
          name: "Tests",
          head_sha: "abc",
          status: "completed",
          conclusion: "success",
        },
      ],
    },
    "abc",
  );
  assert.equal(incomplete.state, "inconclusive");
});

test("SVG renderer escapes external strings", () => {
  const evidence = structuredClone(SAMPLE_EVIDENCE);
  evidence.repository = "acme/demo<&>";
  evidence.release.tag = "v1<script>";
  const svg = renderSvg(evidence);
  assert.match(svg, /&lt;script&gt;/);
  assert.doesNotMatch(svg, /<script>/);
  assert.match(svg, /^<svg xmlns=/);
  assert.match(svg, /not a code-quality or security endorsement/);
});

test("saved sample is the documented third-party public snapshot", () => {
  assert.equal(SAMPLE_EVIDENCE.repository, "cli/cli");
  assert.equal(SAMPLE_EVIDENCE.release.tag, "v2.108.0");
  assert.equal(SAMPLE_EVIDENCE.release.assets_count, 22);
  assert.equal(SAMPLE_EVIDENCE.release.assets_with_sha256, 22);
  assert.equal(SAMPLE_EVIDENCE.release.assets.length, 22);
  assert.equal(SAMPLE_EVIDENCE.commit.verification_status, "verified");
  assert.equal(SAMPLE_EVIDENCE.ci.state, "success");
  assert.equal(SAMPLE_EVIDENCE.ci.runs.length, 15);
  assert.match(renderSvg(SAMPLE_EVIDENCE), /GitHub-verified signature/);
});

test("page exposes canonical, social and structured discovery metadata", () => {
  const canonical = "https://forrestsweet.github.io/tagsignal/";
  const description =
    "Turn public GitHub release facts into a compact, evidence-linked SVG card.";
  const title = "TagSignal - Public release evidence";
  const image = `${canonical}assets/social-card.png`;
  const imageAlt =
    "TagSignal workbench showing a saved cli/cli v2.108.0 evidence card with a verified signature, 15 successful workflows, and 22 release assets with SHA-256 digests.";

  assert.match(html, new RegExp(`<link\\s+rel="canonical"\\s+href="${canonical}"`));
  assert.equal(metaValue("name", "description"), description);
  assert.equal(metaValue("property", "og:type"), "website");
  assert.equal(metaValue("property", "og:site_name"), "TagSignal");
  assert.equal(metaValue("property", "og:title"), title);
  assert.equal(metaValue("property", "og:description"), description);
  assert.equal(metaValue("property", "og:url"), canonical);
  assert.equal(metaValue("property", "og:image"), image);
  assert.equal(metaValue("property", "og:image:width"), "1200");
  assert.equal(metaValue("property", "og:image:height"), "630");
  assert.equal(metaValue("property", "og:image:alt"), imageAlt);
  assert.equal(metaValue("name", "twitter:card"), "summary_large_image");
  assert.equal(metaValue("name", "twitter:title"), title);
  assert.equal(metaValue("name", "twitter:description"), description);
  assert.equal(metaValue("name", "twitter:image"), image);
  assert.equal(metaValue("name", "twitter:image:alt"), imageAlt);

  const jsonLdMatch = html.match(
    /<script type="application\/ld\+json">\s*([\s\S]*?)\s*<\/script>/,
  );
  assert.ok(jsonLdMatch, "missing JSON-LD block");
  const jsonLd = JSON.parse(jsonLdMatch[1]);
  assert.equal(jsonLd["@context"], "https://schema.org");
  assert.equal(jsonLd["@type"], "SoftwareApplication");
  assert.equal(jsonLd.name, "TagSignal");
  assert.equal(jsonLd.url, canonical);
  assert.equal(jsonLd.description, description);
  assert.equal(jsonLd.applicationCategory, "DeveloperApplication");
  assert.equal(jsonLd.operatingSystem, "Any");
  assert.equal(jsonLd.isAccessibleForFree, true);
  assert.equal(jsonLd.softwareVersion, packageJson.version);
  assert.equal(
    jsonLd.codeRepository,
    "https://github.com/forrestsweet/tagsignal",
  );
  assert.equal(
    jsonLd.license,
    "https://github.com/forrestsweet/tagsignal/blob/main/LICENSE",
  );
  assert.equal(jsonLd.image, image);
  assert.equal(jsonLd.author.name, "forrestsweet");
  assert.equal(jsonLd.author.url, "https://github.com/forrestsweet");
});

test("crawler files and social image match the published site", () => {
  const canonical = "https://forrestsweet.github.io/tagsignal/";
  const robots = readFileSync(new URL("robots.txt", siteRoot), "utf8");
  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m);
  assert.match(
    robots,
    /^Sitemap: https:\/\/forrestsweet\.github\.io\/tagsignal\/sitemap\.xml$/m,
  );

  const sitemap = readFileSync(new URL("sitemap.xml", siteRoot), "utf8");
  assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(sitemap, /<loc>https:\/\/forrestsweet\.github\.io\/tagsignal\/<\/loc>/);
  assert.match(sitemap, /<lastmod>2026-12-31<\/lastmod>/);

  const png = readFileSync(new URL("assets/social-card.png", siteRoot));
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
});
