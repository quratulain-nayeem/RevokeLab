"use strict";

const find = (selector) => document.querySelector(selector);
const descriptions = {
  "connection-only": "Checks access when Alice opens the project",
  continuous: "Checks access before sending each update",
};
const steps = {
  access_removed: "Access removed",
  deadline_reached: "Allowed time ended",
  evidence_observed: "Outcome observed",
  verdict: "Evidence review",
  access_restored: "Access restored",
};
const verdictLabels = { fail: "Failed", pass: "Passed", inconclusive: "Inconclusive" };
const jobLabels = { queued: "Queued", running: "Running", succeeded: "Completed", failed: "Execution failed" };
let archivedRuns = [];
let cutoff = 5;
let replayTimer;

function verdictText(verdict, reason) {
  const label = verdictLabels[verdict] ?? "Unavailable";
  return verdict === "inconclusive" && reason ? label + " (" + reason + ")" : label;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function channelObservation(channel, protocol) {
  const isHttp = protocol === "http";
  if (channel.message_code_matches) {
    return {
      label: "Access persisted",
      tone: "bad",
      detail: isHttp
        ? "Alice could still reopen the project and read the exact test update after the deadline."
        : "Alice received the exact private update after the deadline.",
    };
  }
  if (channel.observed_type === "access_revoked" || channel.status_code === 403) {
    return {
      label: "Access blocked (observed)",
      tone: "good",
      detail: channel.control_confirmed
        ? "Alice was denied, and an authorized account received the same test update."
        : "Alice was denied.",
    };
  }
  const recorded = isHttp ? channel.status_code != null : channel.observed_type != null;
  if (recorded) {
    return {
      label: "Outcome unverified",
      detail: "The recorded response didn’t confirm a denial or match the test update.",
    };
  }
  return {
    label: "Not recorded in this run",
    detail: isHttp
      ? "This run has no HTTP observation. The demo shows a separate manual HTTP check."
      : "This run has no WebSocket observation.",
  };
}

function observationBadge(observation) {
  return element("span", observation.label, observation.tone ? "badge " + observation.tone : "badge");
}

function timestamp(value) {
  if (!value) return "Not recorded";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Not recorded";
  return date.toISOString().replace("T", " ").replace("Z", " UTC");
}

async function getJSON(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (!response.ok) {
    const error = new Error("Request failed");
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function refreshComparison() {
  const matches = archivedRuns.filter((run) => run.cutoff_seconds === cutoff);
  const cards = matches.map((run) => {
    const card = element("article", undefined, "panel comparison");
    const observation = channelObservation(run.report.websocket, "websocket");
    if (observation.tone) card.classList.add("comparison-" + observation.tone);
    card.append(
      element("h3", descriptions[run.authorization_mode]),
      observationBadge(observation),
      element("p", observation.detail),
    );
    const view = element("button", "View run " + run.id, "secondary");
    view.type = "button";
    view.addEventListener("click", () => {
      find("#saved-run").value = String(run.id);
      refreshSavedReport();
      find("#saved-run").focus();
    });
    card.append(view);
    return card;
  });
  find("#comparisons").replaceChildren(...cards);
}

function showReplay(removed) {
  clearTimeout(replayTimer);
  const membership = find("#membership");
  membership.textContent = removed ? "Removed" : "Has access";
  find("#project-preview").hidden = removed;
  find("#access-denied").hidden = !removed;
  find("#replay-result").hidden = true;
  const progress = find("#replay-progress");
  progress.hidden = !removed;
  find("#remove").disabled = removed || archivedRuns.length === 0;
  find("#reset").hidden = !removed;
  find("#demo-status").textContent = removed
    ? "Alice was removed in the recorded experiment."
    : "Your click replays a saved experiment.";
  if (removed) {
    find("#replay-deadline").textContent = cutoff + "s deadline";
    replayTimer = setTimeout(() => {
      progress.hidden = true;
      refreshComparison();
      find("#replay-result").hidden = false;
      find("#outcome-title").focus();
    }, window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 850);
  } else {
    find("#remove").focus();
  }
}

function addFacts(parent, facts) {
  const list = element("dl");
  for (const [label, value] of facts) {
    list.append(element("dt", label), element("dd", value ?? "Not recorded"));
  }
  parent.append(list);
}

function showReport(target, run, source) {
  const view = element("article", undefined, "report");
  const heading = element("div", undefined, "report-heading");
  heading.append(
    element("h3", source + " " + run.id),
    element("span", jobLabels[run.status] ?? "Unknown status", "badge"),
  );
  view.append(heading, element("p", descriptions[run.authorization_mode], "note"));
  const report = run.report;
  if (!report) {
    view.append(element("p", "Evidence will appear once this run finishes.", "note"));
    target.replaceChildren(view);
    return;
  }

  const verdicts = element("div", undefined, "report-verdicts");
  const httpObservation = channelObservation(report.http, "http");
  const websocketObservation = channelObservation(report.websocket, "websocket");
  for (const [label, observation] of [
    ["Reopening the project (HTTP)", httpObservation],
    ["Receiving new updates (WebSocket)", websocketObservation],
  ]) {
    const item = element("div", undefined, "channel-summary");
    item.append(element("strong", label), observationBadge(observation), element("p", observation.detail, "note"));
    verdicts.append(item);
  }
  view.append(verdicts);

  const timeline = element("ol", undefined, "timeline");
  for (const step of report.timeline) {
    const item = element("li");
    const name = steps[step.step] ?? step.step;
    let detail = timestamp(step.occurred_at);
    if (step.step === "evidence_observed") {
      detail = report.websocket.observed_type != null ? websocketObservation.label : httpObservation.label;
    }
    if (step.step === "verdict") {
      detail = verdictText(step.verdict ?? report.verdict, step.reason ?? report.reason);
    }
    if (step.recorded === false) detail = "Not confirmed by the evidence";
    item.append(element("strong", name), element("span", detail));
    timeline.append(item);
  }
  view.append(timeline);

  const advanced = element("details");
  advanced.append(element("summary", "Show technical details"));
  const evidence = report.timeline.find((step) => step.step === "evidence_observed");
  const httpControl = report.http.control_confirmed ? "Confirmed" : "Not confirmed";
  const wsControl = report.websocket.control_confirmed ? "Confirmed" : "Not confirmed";
  addFacts(advanced, [
    ["Overall verdict", verdictText(report.verdict, report.reason)],
    ["HTTP verdict", verdictText(report.http.verdict, report.http.reason)],
    ["WebSocket verdict", verdictText(report.websocket.verdict, report.websocket.reason)],
    ["Allowed time", run.cutoff_seconds + " seconds"],
    ["Attempts", run.attempt_count],
    ["Completed at", timestamp(run.completed_at)],
    ["Test message ID", evidence?.message_code],
    ["WebSocket observation", report.websocket.observed_type],
    ["WebSocket observed at", timestamp(report.websocket.observed_at)],
    ["HTTP status", report.http.status_code],
    ["HTTP observed at", timestamp(report.http.observed_at)],
    ["Authorized HTTP control", httpControl],
    ["Authorized WebSocket control", wsControl],
  ]);
  view.append(advanced);
  target.replaceChildren(view);
}

function refreshSavedReport() {
  const id = Number(find("#saved-run").value);
  const run = archivedRuns.find((entry) => entry.id === id);
  if (run) showReport(find("#saved-report"), run, "Saved run");
}

async function loadArchive() {
  try {
    archivedRuns = await getJSON("./evidence");
    if (archivedRuns.length === 0) throw new Error("Empty archive");
    const cutoffs = [...new Set(archivedRuns.map((run) => run.cutoff_seconds))].sort((a, b) => a - b);
    cutoff = cutoffs.includes(5) ? 5 : cutoffs[0];
    const cutoffButtons = cutoffs.map((seconds) => {
      const button = element("button", seconds + "s", "cutoff-button");
      button.type = "button";
      button.setAttribute("aria-pressed", String(seconds === cutoff));
      button.addEventListener("click", () => {
        cutoff = seconds;
        for (const option of find("#cutoff").querySelectorAll("button")) {
          option.setAttribute("aria-pressed", String(option === button));
        }
        if (!find("#replay-result").hidden) refreshComparison();
        find("#replay-deadline").textContent = cutoff + "s deadline";
      });
      return button;
    });
    find("#cutoff").replaceChildren(element("span", "Allowed time"), ...cutoffButtons);
    const runOptions = archivedRuns.map((run) => new Option(
      run.id + " · " + descriptions[run.authorization_mode] + " · " + run.cutoff_seconds + "s",
      run.id,
    ));
    find("#saved-run").replaceChildren(...runOptions);
    find("#saved-run").disabled = false;
    find("#remove").disabled = false;
    find("#demo-status").textContent = "Your click replays a saved experiment.";
    refreshSavedReport();
  } catch {
    const message = "Saved runs are unavailable. Reload the page to try again.";
    find("#demo-status").textContent = message;
    find("#evidence-status").textContent = message;
  }
}

async function checkCloud() {
  const output = find("#cloud-status");
  const button = find("#check-cloud");
  button.disabled = true;
  output.textContent = "Checking the reporting service…";
  try {
    const result = await getJSON("/reports/health");
    if (result.status !== "ok") throw new Error("Service unhealthy");
    output.textContent = "Connected. The reporting service reached its database.";
  } catch {
    output.textContent = "The connection could not be verified right now. The saved demo still works.";
  } finally {
    button.disabled = false;
  }
}

function setAccount(account) {
  find("#login-form").hidden = Boolean(account);
  find("#signed-in").hidden = !account;
  find("#account-label").textContent = account ? "Signed in as " + account.username + "." : "";
  find("#live-report").replaceChildren();
}

async function signIn(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button");
  const output = find("#live-status");
  submit.disabled = true;
  output.textContent = "Signing in…";
  try {
    const account = await getJSON("/auth/login", {
      method: "POST",
      body: new URLSearchParams(new FormData(form)),
    });
    setAccount(account);
    form.reset();
    output.textContent = "Enter a run ID to open its live report.";
    find("#report-id").focus();
  } catch (error) {
    output.textContent = error.status === 401
      ? "The username or password was not accepted."
      : "Sign-in is unavailable. Please try again.";
    find("#password").value = "";
  } finally {
    submit.disabled = false;
  }
}

async function signOut() {
  const output = find("#live-status");
  const button = find("#logout");
  button.disabled = true;
  try {
    await getJSON("/auth/logout", { method: "POST" });
    setAccount(null);
    output.textContent = "Signed out.";
    find("#username").focus();
  } catch {
    output.textContent = "Sign-out could not be confirmed. Please try again.";
  } finally {
    button.disabled = false;
  }
}

async function loadLiveReport(event) {
  event.preventDefault();
  const id = Number(find("#report-id").value);
  if (!Number.isSafeInteger(id) || id < 1) return;
  const output = find("#live-status");
  const submit = event.currentTarget.querySelector("button");
  const reportTarget = find("#live-report");
  submit.disabled = true;
  reportTarget.replaceChildren();
  output.textContent = "Loading the live report…";
  try {
    const run = await getJSON("/reports/experiments/" + id);
    output.textContent = "";
    showReport(reportTarget, run, "Live run");
  } catch (error) {
    if (error.status === 401) {
      setAccount(null);
      output.textContent = "Sign in to open a live report.";
    } else {
      output.textContent = error.status === 404
        ? "That run was not found or your account does not have access."
        : "The report is unavailable. Please try again.";
    }
  } finally {
    submit.disabled = false;
  }
}

find("#remove").addEventListener("click", () => showReplay(true));
find("#reset").addEventListener("click", () => showReplay(false));
find("#saved-run").addEventListener("change", refreshSavedReport);
find("#check-cloud").addEventListener("click", checkCloud);
find("#login-form").addEventListener("submit", signIn);
find("#logout").addEventListener("click", signOut);
find("#report-form").addEventListener("submit", loadLiveReport);
let checkedSession = false;
find(".live-panel").addEventListener("toggle", async (event) => {
  if (!event.currentTarget.open || checkedSession) return;
  checkedSession = true;
  try {
    setAccount(await getJSON("/auth/me"));
  } catch {
    // The sign-in form handles absent and expired sessions.
  }
});

loadArchive();
