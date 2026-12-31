import { collectEvidence, renderSvg, SAMPLE_EVIDENCE } from "./core.js";

const form = document.querySelector("#inspect-form");
const repositoryInput = document.querySelector("#repository");
const tagInput = document.querySelector("#tag");
const submitButton = document.querySelector("#inspect-button");
const exampleButton = document.querySelector("#example-button");
const statusNode = document.querySelector("#status");
const cardNode = document.querySelector("#card");
const detailsNode = document.querySelector("#details");
const downloadButton = document.querySelector("#download-button");
const copyButton = document.querySelector("#copy-button");

let currentEvidence = SAMPLE_EVIDENCE;
let currentSvg = renderSvg(currentEvidence);
let isLoading = false;

function safeHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch (_) {
    return null;
  }
}

function addFact(label, value, href = null) {
  const item = document.createElement("div");
  item.className = "fact";
  const term = document.createElement("dt");
  term.textContent = label;
  const description = document.createElement("dd");
  const safeHref = href ? safeHttpUrl(href) : null;
  if (safeHref) {
    const link = document.createElement("a");
    link.href = safeHref;
    link.textContent = value;
    link.rel = "noreferrer";
    description.append(link);
  } else {
    description.textContent = value;
  }
  item.append(term, description);
  return item;
}

function renderDetails(evidence) {
  detailsNode.replaceChildren();
  detailsNode.append(
    addFact(
      "Resolved commit",
      evidence.commit.sha.slice(0, 12),
      evidence.commit.url,
    ),
    addFact(
      "Commit signature",
      evidence.commit.verification_status === "verified"
        ? "GitHub-verified signature"
        : "No verified signature",
    ),
    addFact(
      "CI result",
      evidence.ci.state,
      evidence.ci.runs.length ? evidence.ci.runs[0].url : null,
    ),
    addFact(
      "Published",
      evidence.release.published_at
        ? evidence.release.published_at.slice(0, 10)
        : "Not published",
      evidence.release.url,
    ),
    addFact(
      "Release assets",
      evidence.release.assets_count +
        " total, " +
        evidence.release.assets_with_sha256 +
        " with SHA-256",
    ),
  );
  const runList = document.createElement("ul");
  runList.className = "run-list";
  for (const run of evidence.ci.runs) {
    const row = document.createElement("li");
    const result = run.conclusion || run.status;
    const text = document.createElement("span");
    text.textContent = run.workflow + " - " + result;
    row.append(text);
    const href = safeHttpUrl(run.url);
    if (href) {
      const link = document.createElement("a");
      link.href = href;
      link.rel = "noreferrer";
      link.textContent = "run";
      row.append(link);
    }
    runList.append(row);
  }
  if (evidence.ci.runs.length) {
    detailsNode.append(runList);
  }
}

function setCard(evidence) {
  currentEvidence = evidence;
  currentSvg = renderSvg(evidence);
  cardNode.innerHTML = currentSvg;
  renderDetails(evidence);
  downloadButton.disabled = false;
  copyButton.disabled = false;
}

function setStatus(message, tone = "neutral") {
  statusNode.textContent = message;
  statusNode.dataset.tone = tone;
}

function setLoading(loading) {
  isLoading = loading;
  submitButton.disabled = loading;
  exampleButton.disabled = loading;
  submitButton.textContent = loading ? "Inspecting..." : "Inspect release";
}

async function inspect(repository, tag) {
  if (isLoading) return;
  setLoading(true);
  setStatus("Reading public GitHub facts...", "neutral");
  try {
    const evidence = await collectEvidence(repository, tag);
    setCard(evidence);
    setStatus(
      "Live snapshot loaded for " + repository + " " + tag + ".",
      evidence.ci.state === "failed" ? "warning" : "good",
    );
  } catch (error) {
    setStatus(
      error && error.message
        ? error.message
        : "The release could not be inspected.",
      "error",
    );
  } finally {
    setLoading(false);
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  inspect(repositoryInput.value.trim(), tagInput.value.trim());
});

exampleButton.addEventListener("click", () => {
  repositoryInput.value = SAMPLE_EVIDENCE.repository;
  tagInput.value = SAMPLE_EVIDENCE.release.tag;
  setCard(SAMPLE_EVIDENCE);
  setStatus("Showing the saved example snapshot.", "neutral");
});

downloadButton.addEventListener("click", () => {
  const blob = new Blob([currentSvg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const repoSlug = currentEvidence.repository.replace(/[^A-Za-z0-9_.-]+/g, "-");
  const tagSlug = currentEvidence.release.tag.replace(/[^A-Za-z0-9_.-]+/g, "-");
  link.href = url;
  link.download = "tagsignal-" + repoSlug + "-" + tagSlug + ".svg";
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
});

copyButton.addEventListener("click", async () => {
  const text =
    "![TagSignal release evidence for " +
    currentEvidence.repository +
    " " +
    currentEvidence.release.tag +
    "](tagsignal.svg)";
  try {
    await navigator.clipboard.writeText(text);
    setStatus("README image snippet copied.", "good");
  } catch (_) {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.setAttribute("readonly", "");
    helper.className = "clipboard-helper";
    document.body.append(helper);
    helper.select();
    const copied = document.execCommand("copy");
    helper.remove();
    setStatus(
      copied
        ? "README image snippet copied."
        : "Clipboard access was blocked. Download the SVG and embed it manually.",
      copied ? "good" : "warning",
    );
  }
});

const initialUrl = new URL(window.location.href);
const initialRepo = initialUrl.searchParams.get("repo");
const initialTag = initialUrl.searchParams.get("tag");
repositoryInput.value = initialRepo || SAMPLE_EVIDENCE.repository;
tagInput.value = initialTag || SAMPLE_EVIDENCE.release.tag;
setCard(SAMPLE_EVIDENCE);
renderDetails(SAMPLE_EVIDENCE);
setStatus("Showing the saved example snapshot.", "neutral");
if (initialRepo && initialTag) {
  inspect(initialRepo, initialTag);
}
