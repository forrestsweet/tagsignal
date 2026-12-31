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
  repository: "cli/cli",
  checked_at: "2026-12-31T08:54:19.977827Z",
  release: {
    tag: "v2.108.0",
    url: "https://github.com/cli/cli/releases/tag/v2.108.0",
    published_at: "2026-12-16T21:45:37Z",
    draft: false,
    prerelease: false,
    assets_count: 22,
    assets_with_sha256: 22,
    assets_total_bytes: 324517898,
    assets: [
      {
        name: "gh_2.108.0_checksums.txt",
        size: 1971,
        digest: "sha256:4fd0bf8b248d6a2c9f8a2701af24241e577d0995c5bba6cdcc2e4cf81ed13cac",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_checksums.txt",
      },
      {
        name: "gh_2.108.0_linux_386.deb",
        size: 14366756,
        digest: "sha256:12bccbf21c9e85fc4a291a1cc701b875534f460433197ef4aa7924cfbe2d7554",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_386.deb",
      },
      {
        name: "gh_2.108.0_linux_386.rpm",
        size: 14879398,
        digest: "sha256:10dfcb7c4e9a608ac78e2cbab968987dd3b4bc3dba672405a17ac4cf296ad96e",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_386.rpm",
      },
      {
        name: "gh_2.108.0_linux_386.tar.gz",
        size: 14306809,
        digest: "sha256:d49bb99ea094b012a1581b318b393c405cca8ff6e3b7f062cfe5678b8bd7ecaf",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_386.tar.gz",
      },
      {
        name: "gh_2.108.0_linux_amd64.deb",
        size: 15327042,
        digest: "sha256:76a64c047e63e296c7dc193ec56918dd852b6da8f1dbeeab5e60eb1faed01b7f",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.deb",
      },
      {
        name: "gh_2.108.0_linux_amd64.rpm",
        size: 15902225,
        digest: "sha256:bad80687c1da7ef3b72c1e5e1dfec110c2aa45bef43c68f888465ee7c191ac80",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.rpm",
      },
      {
        name: "gh_2.108.0_linux_amd64.tar.gz",
        size: 15257291,
        digest: "sha256:09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.tar.gz",
      },
      {
        name: "gh_2.108.0_linux_arm64.deb",
        size: 13929354,
        digest: "sha256:dc79baf37de1cd59e48ea51176ab2e2f86822da14fc1f7aec7a9c5f6792843ac",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_arm64.deb",
      },
      {
        name: "gh_2.108.0_linux_arm64.rpm",
        size: 14408339,
        digest: "sha256:34dc7da5571fb62d2f020126816494cd85bb846509b0fccd6938fc8bfb4ac4e9",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_arm64.rpm",
      },
      {
        name: "gh_2.108.0_linux_arm64.tar.gz",
        size: 13866349,
        digest: "sha256:46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_arm64.tar.gz",
      },
      {
        name: "gh_2.108.0_linux_armv6.deb",
        size: 14491708,
        digest: "sha256:5260581d82409079b77fbd6dfb16e31566f57079fc7959cd0be27e915d2f357e",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_armv6.deb",
      },
      {
        name: "gh_2.108.0_linux_armv6.rpm",
        size: 15002609,
        digest: "sha256:e81b366d588bd1dbd27b322f3c188c3832f1c768614eb64bfa6f8c0e86ffbe7e",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_armv6.rpm",
      },
      {
        name: "gh_2.108.0_linux_armv6.tar.gz",
        size: 14437557,
        digest: "sha256:f29480e946c6db6033b9da3ef9e335a123047db7f8b5093b01a742801d876460",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_armv6.tar.gz",
      },
      {
        name: "gh_2.108.0_macOS_amd64.zip",
        size: 15944025,
        digest: "sha256:6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_amd64.zip",
      },
      {
        name: "gh_2.108.0_macOS_arm64.zip",
        size: 14320655,
        digest: "sha256:1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_arm64.zip",
      },
      {
        name: "gh_2.108.0_macOS_universal.pkg",
        size: 29309884,
        digest: "sha256:920cd3e771c54a1feebf0e86efd6ed2cec32de72fe6a71d9fcf8a4a5ae2a3ada",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_universal.pkg",
      },
      {
        name: "gh_2.108.0_windows_386.msi",
        size: 15044608,
        digest: "sha256:fec32102e173bb24457648a928e3bd74b1a60cbe26963777991de3d3224deefc",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_386.msi",
      },
      {
        name: "gh_2.108.0_windows_386.zip",
        size: 14762012,
        digest: "sha256:98b271472aad678952b86dae3dc9a564b0f9699e1d9d43f48977e35c8407f47d",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_386.zip",
      },
      {
        name: "gh_2.108.0_windows_amd64.msi",
        size: 15667200,
        digest: "sha256:1b2c948f86d2735862ba60198e206139b8e1ddfe26e88f14d8278da8495dfa5c",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_amd64.msi",
      },
      {
        name: "gh_2.108.0_windows_amd64.zip",
        size: 15420133,
        digest: "sha256:fbf16c540c4c167fd0b55da15e52cd62ee47a36bdb54e3092583699eff301ef7",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_amd64.zip",
      },
      {
        name: "gh_2.108.0_windows_arm64.msi",
        size: 14032896,
        digest: "sha256:024b247ddbd39e8e3b565db15eff251ef6e575a2d2b3ef3520fdcb8c104c2d70",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_arm64.msi",
      },
      {
        name: "gh_2.108.0_windows_arm64.zip",
        size: 13839077,
        digest: "sha256:b5c83ab9c836e89ebbe779902495565903b9eddf98688c7bf4af8898693c087e",
        url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_arm64.zip",
      },
    ],
  },
  commit: {
    sha: "2f28d66fec4786d7e0fe6e549407932b73435b81",
    url: "https://github.com/cli/cli/commit/2f28d66fec4786d7e0fe6e549407932b73435b81",
    tree_sha: "692936cb28dd19f3f51c86d8d7beb5a2b178f085",
    verification_status: "verified",
    verification_reason: "valid",
  },
  ci: {
    state: "success",
    basis: "latest attempt per workflow at the resolved commit",
    complete: true,
    total_reported: 92,
    examined_runs: 15,
    success: 15,
    failed: 0,
    running: 0,
    neutral: 0,
    runs: [
      {
        workflow: "Agentic Maintenance",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/49944518623",
      },
      {
        workflow: "Bump Go",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/49965419987",
      },
      {
        workflow: "Code Scanning",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/49898620914",
      },
      {
        workflow: "Dependabot PR Triage Scheduler",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/50110821602",
      },
      {
        workflow: "Dependabot triage PR #15376",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/50073247183",
      },
      {
        workflow: "github_actions in /. - Update #1798428795",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/50070319964",
      },
      {
        workflow: "Go Vulnerability Check",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/49937100995",
      },
      {
        workflow: "Issue Triage (skills-driven)",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/50053084283",
      },
      {
        workflow: "Issue Triaging",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/50094734069",
      },
      {
        workflow: "Lint",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/49898620894",
      },
      {
        workflow: "PR Triaging",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/49972469526",
      },
      {
        workflow: "Running Copilot cloud agent",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/50071851223",
      },
      {
        workflow: "Triage Scheduled Tasks",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/50110336188",
      },
      {
        workflow: "Unit and Integration Tests",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/49898621440",
      },
      {
        workflow: "v2.108.0 / production",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/cli/cli/actions/runs/49898843460",
      },
    ],
  },
};
