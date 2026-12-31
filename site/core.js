const API_ROOT = "https://api.github.com";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
]);
const RUNNING_STATUSES = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);

export class EvidenceError extends Error {}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(path, params, fetchImpl, attempts = 3) {
  const url = new URL(API_ROOT + path);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, String(value));
    }
  }
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url.toString(), {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      if (!response.ok) {
        let detail = "";
        try {
          const payload = await response.json();
          detail = payload && payload.message ? String(payload.message) : "";
        } catch (_) {
          detail = "";
        }
        if ([502, 503, 504].includes(response.status) && attempt + 1 < attempts) {
          lastError = new Error("HTTP " + response.status);
          await sleep(350 * (attempt + 1));
          continue;
        }
        throw new EvidenceError(
          "GitHub API returned HTTP " +
            response.status +
            (detail ? ": " + detail : ""),
        );
      }
      return await response.json();
    } catch (error) {
      if (error instanceof EvidenceError) {
        throw error;
      }
      lastError = error;
      if (attempt + 1 < attempts) {
        await sleep(350 * (attempt + 1));
        continue;
      }
    }
  }
  throw new EvidenceError(
    "Could not reach GitHub after retries: " +
      (lastError && lastError.message ? lastError.message : "network error"),
  );
}

export function validateRepository(repository) {
  if (typeof repository !== "string" || !REPO_RE.test(repository)) {
    throw new EvidenceError("Use the owner/name form, for example octocat/Hello-World.");
  }
  return repository;
}

export function validateTag(tag) {
  if (
    typeof tag !== "string" ||
    tag.length === 0 ||
    tag.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(tag)
  ) {
    throw new EvidenceError("Tag must be a non-empty value of at most 128 characters.");
  }
  return tag;
}

function encodeRepo(repository) {
  return repository
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

async function resolveTagCommit(repository, tag, fetchImpl) {
  const encodedRepo = encodeRepo(repository);
  let current = await fetchJson(
    "/repos/" + encodedRepo + "/git/ref/tags/" + encodeURIComponent(tag),
    null,
    fetchImpl,
  );
  const visited = new Set();
  for (let depth = 0; depth < 8; depth += 1) {
    const object = current && current.object;
    if (!object || typeof object !== "object") {
      throw new EvidenceError("GitHub returned an invalid tag reference.");
    }
    if (object.type === "commit" && typeof object.sha === "string") {
      return object.sha;
    }
    if (
      object.type !== "tag" ||
      typeof object.sha !== "string" ||
      visited.has(object.sha)
    ) {
      throw new EvidenceError("Tag does not resolve to a commit.");
    }
    visited.add(object.sha);
    current = await fetchJson(
      "/repos/" + encodedRepo + "/git/tags/" + object.sha,
      null,
      fetchImpl,
    );
  }
  throw new EvidenceError("Annotated tag nesting exceeded the supported limit.");
}

export function summarizeCi(runsPayload, commitSha) {
  const rawRuns = runsPayload && runsPayload.workflow_runs;
  if (!Array.isArray(rawRuns)) {
    throw new EvidenceError("GitHub returned an invalid workflow-run list.");
  }
  const totalReported =
    Number.isInteger(runsPayload.total_count) && runsPayload.total_count >= 0
      ? runsPayload.total_count
      : rawRuns.length;
  const latest = new Map();
  for (const run of rawRuns) {
    if (!run || run.head_sha !== commitSha) {
      continue;
    }
    const workflowId =
      run.workflow_id === undefined ? "run-" + String(run.id || "unknown") : run.workflow_id;
    const orderKey = [Number(run.run_number || 0), Number(run.id || 0)];
    const previous = latest.get(workflowId);
    if (
      !previous ||
      orderKey[0] > previous.orderKey[0] ||
      (orderKey[0] === previous.orderKey[0] &&
        orderKey[1] > previous.orderKey[1])
    ) {
      latest.set(workflowId, { orderKey, run });
    }
  }
  const selected = Array.from(latest.values())
    .map((entry) => entry.run)
    .sort((left, right) => {
      const byName = String(left.name || "").localeCompare(String(right.name || ""));
      return byName !== 0 ? byName : Number(left.id || 0) - Number(right.id || 0);
    });
  const counts = { success: 0, failed: 0, running: 0, neutral: 0 };
  const runs = selected.map((run) => {
    const status = String(run.status || "unknown");
    const conclusion = run.conclusion === undefined ? null : run.conclusion;
    let bucket = "neutral";
    if (status !== "completed" || RUNNING_STATUSES.has(status)) {
      bucket = "running";
    } else if (FAILED_CONCLUSIONS.has(conclusion)) {
      bucket = "failed";
    } else if (conclusion === "success") {
      bucket = "success";
    }
    counts[bucket] += 1;
    return {
      workflow: String(run.name || "Unnamed workflow"),
      status,
      conclusion: conclusion === null ? null : String(conclusion),
      url: run.html_url || null,
    };
  });
  const complete = totalReported <= rawRuns.length;
  let state = "inconclusive";
  if (!complete) {
    state = "inconclusive";
  } else if (counts.running) {
    state = "running";
  } else if (counts.failed) {
    state = "failed";
  } else if (counts.success) {
    state = "success";
  } else if (!selected.length) {
    state = "none";
  }
  return {
    state,
    basis: "latest attempt per workflow at the resolved commit",
    complete,
    total_reported: totalReported,
    examined_runs: selected.length,
    success: counts.success,
    failed: counts.failed,
    running: counts.running,
    neutral: counts.neutral,
    runs,
  };
}

export async function collectEvidence(
  repository,
  tag,
  fetchImpl = globalThis.fetch,
  checkedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
) {
  validateRepository(repository);
  validateTag(tag);
  const encodedRepo = encodeRepo(repository);
  const repositoryInfo = await fetchJson(
    "/repos/" + encodedRepo,
    null,
    fetchImpl,
  );
  if (!repositoryInfo || typeof repositoryInfo !== "object") {
    throw new EvidenceError("GitHub did not return repository metadata.");
  }
  if (repositoryInfo.private !== false) {
    throw new EvidenceError("TagSignal reads public repositories only.");
  }
  const release = await fetchJson(
    "/repos/" + encodedRepo + "/releases/tags/" + encodeURIComponent(tag),
    null,
    fetchImpl,
  );
  if (!release || release.tag_name !== tag) {
    throw new EvidenceError("GitHub did not return the requested release.");
  }
  const commitSha = await resolveTagCommit(repository, tag, fetchImpl);
  const commit = await fetchJson(
    "/repos/" + encodedRepo + "/commits/" + commitSha,
    null,
    fetchImpl,
  );
  if (!commit || commit.sha !== commitSha) {
    throw new EvidenceError("GitHub did not return the resolved commit.");
  }
  const runsPayload = await fetchJson(
    "/repos/" + encodedRepo + "/actions/runs",
    { head_sha: commitSha, per_page: 100 },
    fetchImpl,
  );
  const ci = summarizeCi(runsPayload, commitSha);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  let digestCount = 0;
  let totalBytes = 0;
  const assetRows = assets.map((asset) => {
    const digest =
      asset && typeof asset.digest === "string" && asset.digest.startsWith("sha256:")
        ? asset.digest
        : null;
    if (digest) {
      digestCount += 1;
    }
    const size = asset && Number.isInteger(asset.size) && asset.size >= 0 ? asset.size : null;
    if (size !== null) {
      totalBytes += size;
    }
    return {
      name: asset && asset.name ? String(asset.name) : "unnamed",
      size,
      digest,
      url: asset && asset.browser_download_url ? asset.browser_download_url : null,
    };
  });
  const commitData =
    commit.commit && typeof commit.commit === "object" ? commit.commit : {};
  const verification =
    commitData.verification && typeof commitData.verification === "object"
      ? commitData.verification
      : {};
  const tree = commitData.tree && typeof commitData.tree === "object" ? commitData.tree : {};
  return {
    schema: 1,
    repository,
    checked_at: checkedAt,
    release: {
      tag,
      url: release.html_url || null,
      published_at: release.published_at || null,
      draft: Boolean(release.draft),
      prerelease: Boolean(release.prerelease),
      assets_count: assetRows.length,
      assets_with_sha256: digestCount,
      assets_total_bytes: totalBytes,
      assets: assetRows,
    },
    commit: {
      sha: commitSha,
      url: commit.html_url || null,
      tree_sha: tree.sha || null,
      verification_status: verification.verified === true ? "verified" : "unverified",
      verification_reason: verification.reason || null,
    },
    ci,
  };
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function shorten(value, limit) {
  const text = String(value);
  return text.length <= limit ? text : text.slice(0, Math.max(1, limit - 1)) + "\u2026";
}

function formatDate(value) {
  return typeof value === "string" && value.length >= 10 ? value.slice(0, 10) : "not published";
}

function formatBytes(value) {
  if (!Number.isInteger(value) || value < 0) {
    return "size unknown";
  }
  if (value < 1024) {
    return value + " B";
  }
  if (value < 1024 * 1024) {
    return (value / 1024).toFixed(1) + " KiB";
  }
  return (value / (1024 * 1024)).toFixed(1) + " MiB";
}

function ciPresentation(ci) {
  const success = Number(ci.success || 0);
  const failed = Number(ci.failed || 0);
  const running = Number(ci.running || 0);
  const neutral = Number(ci.neutral || 0);
  if (ci.state === "success") {
    return {
      label: "CI SUCCESS",
      detail: success + " successful" + (neutral ? ", " + neutral + " other" : ""),
      color: "#147a58",
      fill: "#e8f3ee",
    };
  }
  if (ci.state === "failed") {
    return {
      label: "CI FAILED",
      detail: failed + " failed" + (success ? ", " + success + " successful" : ""),
      color: "#aa372a",
      fill: "#f8e9e5",
    };
  }
  if (ci.state === "running") {
    return {
      label: "CI RUNNING",
      detail: running + " running" + (success ? ", " + success + " successful" : ""),
      color: "#94600d",
      fill: "#f8f0dc",
    };
  }
  if (ci.state === "none") {
    return {
      label: "CI NOT FOUND",
      detail: "no runs for this commit",
      color: "#66736c",
      fill: "#edf0ed",
    };
  }
  return {
    label: "CI REVIEW",
    detail: "evidence is incomplete",
    color: "#94600d",
    fill: "#f8f0dc",
  };
}

export function renderSvg(evidence) {
  const repository = xmlEscape(shorten(evidence.repository, 52));
  const release = evidence.release || {};
  const commit = evidence.commit || {};
  const ci = evidence.ci || {};
  const tag = xmlEscape(shorten(release.tag || "", 26));
  const sha = xmlEscape(shorten(commit.sha || "", 8));
  const ciView = ciPresentation(ci);
  const signed = commit.verification_status === "verified";
  const signatureDetail = signed ? "GitHub-verified signature" : "no verified signature";
  const signatureColor = signed ? "#147a58" : "#66736c";
  const assetsCount = Number(release.assets_count || 0);
  const digestCount = Number(release.assets_with_sha256 || 0);
  const assetDetail = assetsCount
    ? assetsCount +
      " asset" +
      (assetsCount === 1 ? "" : "s") +
      ", " +
      digestCount +
      " with SHA-256"
    : "no release assets";
  const flags = [];
  if (release.draft) flags.push("draft");
  if (release.prerelease) flags.push("pre-release");
  const flagBadge = flags.length
    ? '\n  <text x="748" y="67" text-anchor="end" font-size="12" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94600d">' +
      xmlEscape(flags.join(" / ")) +
      "</text>"
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="276" viewBox="0 0 900 276" role="img" aria-labelledby="title desc">
  <title id="title">TagSignal release evidence for ${repository} ${tag}</title>
  <desc id="desc">Public GitHub release evidence: tag ${tag}, commit ${sha}, ${xmlEscape(ciView.label)}, ${xmlEscape(assetDetail)}.</desc>
  <rect width="900" height="276" fill="#edf3ef"/>
  <rect x="12" y="12" width="876" height="252" rx="10" fill="#fbfcf8" stroke="#b8c7bd"/>
  <rect x="12" y="12" width="9" height="252" rx="4.5" fill="#1f6f54"/>
  <text x="42" y="48" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="700" letter-spacing="1.6" fill="#52635a">TAGSIGNAL / PUBLIC RELEASE EVIDENCE</text>
  <text x="858" y="48" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" fill="#66736c">${xmlEscape(formatDate(evidence.checked_at))}</text>${flagBadge}
  <text x="42" y="91" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="27" font-weight="720" fill="#17211d">${repository}</text>
  <text x="42" y="123" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15" fill="#52635a">release <tspan fill="#17211d">${tag}</tspan></text>
  <rect x="706" y="78" width="152" height="35" rx="7" fill="${ciView.fill}" stroke="${ciView.color}"/>
  <circle cx="724" cy="95.5" r="4" fill="${ciView.color}"/>
  <text x="737" y="100" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="700" fill="${ciView.color}">${xmlEscape(ciView.label)}</text>
  <line x1="42" y1="143" x2="858" y2="143" stroke="#d5ded7"/>
  <text x="42" y="171" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700" letter-spacing="1.2" fill="#6c7a72">COMMIT</text>
  <text x="42" y="197" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="16" font-weight="700" fill="#17211d">${sha}</text>
  <text x="42" y="219" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="12" fill="${signatureColor}">${xmlEscape(signatureDetail)}</text>
  <text x="258" y="171" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700" letter-spacing="1.2" fill="#6c7a72">CI SIGNAL</text>
  <text x="258" y="197" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="16" font-weight="700" fill="#17211d">${xmlEscape(ciView.detail)}</text>
  <text x="258" y="219" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="12" fill="#66736c">latest attempt per workflow</text>
  <text x="548" y="171" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700" letter-spacing="1.2" fill="#6c7a72">ASSETS</text>
  <text x="548" y="197" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="16" font-weight="700" fill="#17211d">${xmlEscape(assetDetail)}</text>
  <text x="548" y="219" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="12" fill="#66736c">${xmlEscape(formatBytes(release.assets_total_bytes))}</text>
  <line x1="42" y1="238" x2="858" y2="238" stroke="#d5ded7"/>
  <text x="42" y="255" font-family="system-ui, -apple-system, BlinkMacSystemFont, sans-serif" font-size="11" fill="#66736c">Snapshot of public GitHub facts. This is not a code-quality or security endorsement.</text>
</svg>
`;
}

export const SAMPLE_EVIDENCE = {
  schema: 1,
  repository: "forrestsweet/shipskeptic",
  checked_at: "2026-12-31T08:37:32Z",
  release: {
    tag: "v0.3.1",
    url: "https://github.com/forrestsweet/shipskeptic/releases/tag/v0.3.1",
    published_at: "2026-12-31T08:18:52Z",
    draft: false,
    prerelease: false,
    assets_count: 0,
    assets_with_sha256: 0,
    assets_total_bytes: 0,
    assets: [],
  },
  commit: {
    sha: "2310399e94da05c03eeb677bcc022e84d33c201f",
    url: "https://github.com/forrestsweet/shipskeptic/commit/2310399e94da05c03eeb677bcc022e84d33c201f",
    tree_sha: "2e219bc48cb6cd7caf80a94739dbe40edab16168",
    verification_status: "unverified",
    verification_reason: "unsigned",
  },
  ci: {
    state: "success",
    basis: "latest attempt per workflow at the resolved commit",
    complete: true,
    total_reported: 2,
    examined_runs: 2,
    success: 2,
    failed: 0,
    running: 0,
    neutral: 0,
    runs: [
      {
        workflow: "pages",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/forrestsweet/shipskeptic/actions/runs/52929940992",
      },
      {
        workflow: "tests",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/forrestsweet/shipskeptic/actions/runs/52929940972",
      },
    ],
  },
};
