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


class Replay {
  state = { strat: "connection-only", dl: 5, t: -1, running: false, removed: false, step: 0, place: 0 };

  setState(changes) {
    Object.assign(this.state, changes);
    updatePage(this.renderVals());
  }

  get run() {
    return archivedRuns.find((run) => run.authorization_mode === this.state.strat && run.cutoff_seconds === this.state.dl);
  }

  observedTime(run) {
    const removedAt = run.report.timeline.find((event) => event.step === "access_removed").occurred_at;
    const observedAt = run.report.websocket.observed_at;
    if (!removedAt || !observedAt) return run.cutoff_seconds;
    return Math.max(run.cutoff_seconds, (Date.parse(observedAt) - Date.parse(removedAt)) / 1000);
  }
  stop() { clearInterval(this.timer); this.timer = null; }
  load(strat, dl) { this.stop(); this.setState({ strat: strat, dl: dl, t: -1, running: false, removed: false }); }
  setStep(i) { this.setState({ step: (i + 4) % 4 }); }
  play() {
    if (!this.run || this.state.running || this.state.removed) return;
    this.setState({ removed: true, running: true, t: 0 });
    const end = this.observedTime(this.run) + 1;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      this.setState({ t: end, running: false });
      return;
    }
    const start = performance.now();
    this.timer = setInterval(() => {
      const nt = (performance.now() - start) / 450;
      if (nt >= end) { this.stop(); this.setState({ t: end, running: false }); } else this.setState({ t: nt });
    }, 45);
  }
  fmt(x) { return (x < 0 ? 'T' : 'T+') + x.toFixed(1) + 's'; }
  chip(kind) {
    const c = { red: ['#F6D9D5', '#7A1714'], green: ['#E7E6CC', '#4F4D1F'], soon: ['#F1E8D5', '#4A3F38'] }[kind];
    return 'align-self: flex-start; font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px; background: ' + c[0] + '; color: ' + c[1];
  }
  placeVals(s) {
    const C = 120, COL = { dark: '#191715', red: '#7A1714', green: '#6E6C37', khaki: '#B7A98A', paper: '#FBF6EE' };
    const N = (id, gx, gy, label, color, tag, tagKind) => ({ id, gx, gy, label, color, tag: tag || '', tagKind: tagKind || 'none' });
    const P = [
      { title: 'Open WebSockets', chip: 'Tested', kind: 'red', body: 'The connection was authorized when the page opened. If the server never checks again, new updates keep flowing to the removed user.', check: 'Whether a private test message arrives on the open connection after the allowed time.',
        nodes: [N('a', 0, 1, 'Admin', 'paper'), N('s', 1, 1, 'Server', 'paper'), N('w', 2, 1, 'Open socket', 'red', 'still open', 'red'), N('u', 3, 1, 'Alice', 'paper', 'test update received', 'red')],
        links: [['a', 's', 'dark'], ['s', 'w', 'red'], ['w', 'u', 'red']] },
      { title: 'New HTTP requests', chip: 'Tested', kind: 'green', body: 'Reopening or refreshing the project sends a fresh request. The server should check membership and refuse it.', check: 'That the protected page returns 403 after removal, reported separately from the WebSocket.',
        nodes: [N('u', 0, 1, 'Alice', 'paper'), N('h', 2, 1, 'HTTP API', 'green', '403 Denied', 'green'), N('d', 3, 0, 'Database', 'paper', 'member removed', 'green')],
        links: [['u', 'h', 'green'], ['h', 'd', 'dark']] },
      { title: 'Multiple instances', chip: 'In development', kind: 'soon', body: 'Behind a load balancer, one server may learn about the removal while another still serves the user from stale permissions.', check: 'Each instance separately, with its ID recorded next to every observation.',
        nodes: [N('a', 0, 0, 'Admin', 'paper'), N('x', 1, 0, 'Instance A', 'green', 'knows', 'green'), N('y', 1, 2, 'Instance B', 'red', 'stale cache', 'red'), N('u', 3, 1, 'Alice', 'paper', 'served by B', 'red')],
        links: [['a', 'x', 'dark'], ['x', 'u', 'green'], ['y', 'u', 'red']] },
      { title: 'Delayed events', chip: 'In development', kind: 'soon', body: 'Revocation notices travel through a queue or cache. If one arrives late, or is lost in a restart, access lasts longer than intended.', check: 'Behaviour when revocation notices are delayed or an instance restarts mid-run.',
        nodes: [N('a', 0, 1, 'Admin', 'paper'), N('q', 1, 1, 'Event queue', 'khaki', 'delayed', 'soon'), N('s', 2, 1, 'Server', 'paper'), N('u', 3, 1, 'Alice', 'paper', 'still allowed', 'red')],
        links: [['a', 'q', 'dark'], ['q', 's', 'khaki'], ['s', 'u', 'red']] }
    ];
    const cur = P[s.place];
    const byId = {}; cur.nodes.forEach(n => byId[n.id] = n);
    const seg = (x, y, w, h, c) => 'position: absolute; left: ' + x + 'px; top: ' + y + 'px; width: ' + w + 'px; height: ' + h + 'px; border-radius: 4px; background-color: ' + COL[c] + '; background-image: repeating-linear-gradient(90deg, rgba(251,246,238,.55) 0 8px, transparent 8px 14px), repeating-linear-gradient(0deg, rgba(251,246,238,.55) 0 8px, transparent 8px 14px); background-size: ' + (w > h ? '28px 100%, 0 0' : '0 0, 100% 28px') + '; transform: translateZ(2px)';
    const links = [];
    cur.links.forEach(([f, t, c]) => {
      const A = byId[f], B = byId[t], ax = A.gx * C + C / 2, ay = A.gy * C + C / 2, bx = B.gx * C + C / 2, by = B.gy * C + C / 2;
      if (ax !== bx) links.push(seg(Math.min(ax, bx), ay - 4, Math.abs(bx - ax), 8, c));
      if (ay !== by) links.push(seg(bx - 4, Math.min(ay, by), 8, Math.abs(by - ay), c));
    });
    const tagC = { red: ['#F6D9D5', '#7A1714'], green: ['#E7E6CC', '#4F4D1F'], soon: ['#F1E8D5', '#4A3F38'] };
    const nodes = cur.nodes.map(n => ({ label: n.label, tag: n.tag,
      tagStyle: n.tag ? 'padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; white-space: nowrap; border: 1px solid ' + tagC[n.tagKind][1] + '; background: ' + tagC[n.tagKind][0] + '; color: ' + tagC[n.tagKind][1] : 'display: none',
      style: 'position: absolute; left: ' + (n.gx * C + 23) + 'px; top: ' + (n.gy * C + 23) + 'px; width: 74px; height: 74px; border-radius: 16px; border: 2px solid #191715; transform-style: preserve-3d; transform: translateZ(22px); background: ' + COL[n.color] + '; box-shadow: 8px 8px 0 #2C0708' }));
    return {
      places: P.map((p, i) => { const on = s.place === i; return { n: '0' + (i + 1), title: p.title, chip: p.chip, chipStyle: this.chip(p.kind), on: String(on), pick: () => this.setState({ place: i }),
        style: 'display: flex; gap: 14px; align-items: center; padding: 16px 18px; min-height: 72px; border-radius: 14px; border: 1.5px solid #191715; transition: transform .25s ease, box-shadow .25s ease; color: #191715; background: ' + (on ? '#FBF6EE' : '#F1E8D5') + '; transform: translateX(' + (on ? 8 : 0) + 'px); box-shadow: ' + (on ? '6px 6px 0 #7A1714' : '3px 3px 0 #2C0708') }; }),
      sceneNodes: nodes, sceneLinks: links,
      placeTitle: cur.title, placeBody: cur.body, placeCheck: cur.check, placeChip: cur.chip, placeChipStyle: this.chip(cur.kind)
    };
  }
  evidenceView(state, run) {
    const report = run?.report;
    const channel = (name) => report ? channelObservation(report[name], name) : { label: "Unavailable", detail: "" };
    const ws = channel("websocket");
    const http = channel("http");
    const verdict = report ? verdictText(report.verdict, report.reason) : "";
    const messageCode = report?.timeline.find((event) => event.step === "evidence_observed").message_code;
    const step = state.step;
    const definitions = [
      ["Remove access", "An admin removes a test member while that member stays connected to the project.", "event: membership_revoked  user=alice  project=red"],
      ["Observe both channels", "New HTTP requests and the already-open WebSocket are watched separately, against the allowed time.", "watch: http + websocket  deadline=" + state.dl + "s"],
      ["Match exact evidence", "Every test message carries a unique ID, so anything received after removal is traced to the exact update.", messageCode ? "match: " + messageCode : "match: exact test message ID"],
      ["Get a verdict", "Each channel gets Pass, Fail or Inconclusive, with an ordered timeline behind it.", report ? "WebSocket: " + verdictText(report.websocket.verdict, report.websocket.reason) + " · HTTP: " + verdictText(report.http.verdict, report.http.reason) : "verdict: pass / fail / inconclusive"],
    ];
    const dotStyle = (color) => "position: absolute; top: -8px; left: 0; width: 14px; height: 14px; border-radius: 50%; border: 2px solid #191715; background: " + color;
    const runEvents = report?.timeline.map((event) => {
      let detail = event.recorded === false ? "Not confirmed by the evidence" : timestamp(event.occurred_at);
      let color = "#191715";
      if (event.step === "evidence_observed") {
        const observed = report.websocket.observed_type ? ws : http;
        detail = observed.label;
        color = this.toneColor(observed.tone);
      }
      if (event.step === "verdict") {
        detail = verdict;
        color = this.toneColor(report.verdict === "fail" ? "bad" : report.verdict === "pass" ? "good" : "");
      }
      return { title: steps[event.step], detail, dot: dotStyle(color) };
    }) ?? [];
    const facts = report ? [
      ["Run", "Saved run " + run.id], ["Strategy", run.authorization_mode], ["Deadline", state.dl + " s"],
      ["Job status", jobLabels[run.status]], ["Test message ID", messageCode ?? "Not recorded"],
      ["WebSocket verdict", verdictText(report.websocket.verdict, report.websocket.reason)],
      ["HTTP verdict", verdictText(report.http.verdict, report.http.reason)],
      ["Authorized WebSocket control", report.websocket.control_confirmed ? "Confirmed" : "Not confirmed"],
      ["Authorized HTTP control", report.http.control_confirmed ? "Confirmed" : "Not confirmed"],
    ] : [];
    return {
      steps: definitions.map(([title], i) => {
        const on = step === i, done = i < step;
        return { n: String(i + 1), title, on: String(on), pick: () => this.setStep(i),
          style: 'flex: 1 1 0; min-width: 0; height: ' + (130 + i * 40) + 'px; padding: 16px 14px; border-radius: 14px; display: flex; flex-direction: column; justify-content: space-between; align-items: flex-start; transition: transform .3s ease, box-shadow .3s ease, background .3s ease; border: 1.5px solid #191715; transform: translateY(' + (on ? -10 : 0) + 'px); background: ' + (on ? '#7A1714' : done ? '#6E6C37' : '#FBF6EE') + '; color: ' + (on || done ? '#FBF6EE' : '#191715') + '; box-shadow: ' + (on ? '4px 4px 0 #B7A98A, 8px 8px 0 #6E6C37, 14px 14px 0 #2C0708' : '4px 4px 0 #B7A98A, 8px 8px 0 #2C0708') };
      }),
      stepNo: step + 1, stepTitle: definitions[step][0], stepBody: definitions[step][1], stepLog: definitions[step][2],
      stepDots: definitions.map((_, i) => "width: " + (i === step ? 28 : 10) + "px; height: 10px; border-radius: 5px; transition: width .3s ease; background: " + (i === step ? "#7A1714" : "#D8C9A8")),
      prevStep: () => this.setStep(step - 1), nextStep: () => this.setStep(step + 1),
      runs: archivedRuns.map((entry) => ({ value: entry.id, label: entry.id + " · " + descriptions[entry.authorization_mode] + " · " + entry.cutoff_seconds + "s" })),
      noRuns: !archivedRuns.length, runValue: run?.id,
      pickRun: (event) => {
        const picked = archivedRuns.find((entry) => String(entry.id) === event.target.value);
        if (picked) this.load(picked.authorization_mode, picked.cutoff_seconds);
      },
      runHeading: run ? "Saved run " + run.id : "Saved runs",
      runStatus: run ? jobLabels[run.status] : "",
      runDescription: run ? descriptions[run.authorization_mode] + " · " + run.cutoff_seconds + " s allowed" : this.archiveUnavailable ? "Saved runs are unavailable." : "Loading saved runs…",
      wsChip: ws.label, wsChipStyle: this.chip(this.toneChip(ws.tone)), wsBody: ws.detail,
      httpChip: http.label, httpChipStyle: this.chip(this.toneChip(http.tone)), httpBody: http.detail,
      runEvents, tech: facts.map(([k, v]) => ({ k, v })),
    };
  }

  toneChip(tone) {
    return tone === "bad" ? "red" : tone === "good" ? "green" : "soon";
  }

  toneColor(tone) {
    return tone === "bad" ? "#7A1714" : tone === "good" ? "#6E6C37" : "#B7A98A";
  }

  renderVals() {
    const s = this.state, D = s.dl, t = s.t;
    const run = this.run;
    const evidence = run?.report.timeline.find((event) => event.step === "evidence_observed");
    const code = evidence?.message_code;
    const ws = run?.report.websocket;
    const when = run ? this.observedTime(run) : D;
    const done = s.removed && t >= when;
    const failed = ws?.verdict === "fail";
    const box = (bg, bd) => 'display: flex; flex-direction: column; gap: 6px; padding: 14px 16px; border-radius: 12px; background: ' + bg + '; border: 1px solid ' + bd;
    const vis = x => s.removed ? x <= t : x < 0;
    const events = [[-2, "Posted meeting information to Project Red"], [0, "Removed Alice from Project Red"], [D, "Allowed time ended (" + D + " s)"]];
    if (code) events.push([when, "Checked test update " + code]);
    const adminFeed = events.filter(([at]) => vis(at)).map(([at, text]) => ({ at: this.fmt(at), text }));
    const feed = [{ at: this.fmt(-2), tag: "Project message · received", text: "Team meeting at 3 PM.", style: box("#F1E8D5", "#D8C9A8"), tagStyle: "color: #4A3F38" }];
    if (done && failed) {
      feed.push({ at: this.fmt(when), tag: code + " · received after deadline", text: "Private data created after access removal.", style: box("#F6D9D5", "#7A1714"), tagStyle: "color: #7A1714; font-weight: 600" });
    } else if (done && ws?.observed_type === "access_revoked") {
      feed.push({ at: this.fmt(when), tag: "server · access_revoked", text: "The open connection was told access is removed.", style: box("#E7E6CC", "#6E6C37"), tagStyle: "color: #4F4D1F; font-weight: 600" });
    }
    const span = Math.max(when + 2, D + 2) + 2.5;
    const pos = (x) => ((x + 2.5) / span * 100).toFixed(2) + "%";
    const stampC = failed ? "#7A1714" : ws?.verdict === "pass" ? "#4F4D1F" : "#4A3F38";
    const plate = (i, bg, bd, col) => '--z: ' + (i * 46) + 'px; position: absolute; inset: 0; border-radius: 18px; background: ' + bg + '; border: 2px solid ' + bd + '; color: ' + col + '; display: flex; flex-direction: column; justify-content: flex-end; gap: 4px; padding: 18px; box-sizing: border-box; box-shadow: 10px 10px 0 rgba(44,7,8,.35)';
    const strat = (k) => {
      const match = archivedRuns.find((entry) => entry.cutoff_seconds === D && entry.authorization_mode === k);
      const observed = match ? channelObservation(match.report.websocket, "websocket") : { label: "No saved run", detail: "" };
      const title = descriptions[k];
      const { label: chip, detail: body } = observed;
      const chipKind = this.toneChip(observed.tone);
      const on = s.strat === k;
      return { title: title, chip: chip, chipStyle: this.chip(chipKind), body: body, on: String(on), btn: on ? 'Selected run' : 'Replay this run', pick: () => this.load(k, s.dl),
        cardStyle: 'padding: 22px; border-radius: 14px; background: #FBF6EE; display: flex; flex-direction: column; gap: 12px; border: ' + (on ? '2px solid #2C0708' : '1px solid #D4BDB9') + '; box-shadow: ' + (on ? '6px 6px 0 #2C0708' : 'none'),
        btnStyle: 'padding: 12px; min-height: 44px; border-radius: 10px; font-size: 15px; font-weight: 600; border: 1.5px solid #191715; background: ' + (on ? '#191715' : '#FBF6EE') + '; color: ' + (on ? '#FBF6EE' : '#191715') };
    };
    return {
      layers: [
        { name: 'Database', state: 'Removed', style: plate(0, 'rgba(110,108,55,.95)', '#4F4D1F', '#FBF6EE') },
        { name: 'HTTP API', state: '403 Denied', style: plate(1, 'rgba(110,108,55,.85)', '#4F4D1F', '#FBF6EE') },
        { name: 'Permission cache', state: 'Still allowed', style: plate(2, 'rgba(44,7,8,.92)', '#2C0708', '#FBF6EE') },
        { name: 'Open WebSocket', state: 'Still streaming', style: plate(3, 'rgba(122,23,20,.9)', '#2C0708', '#FBF6EE') }
      ],
      deadlines: [...new Set(archivedRuns.map((entry) => entry.cutoff_seconds))].sort((a, b) => a - b).map(d => ({ label: d + ' s', on: String(D === d), pick: () => this.load(s.strat, d),
        style: 'padding: 10px 14px; min-height: 44px; border-radius: 10px; font-size: 14px; font-weight: 600; border: 1.5px solid #191715; background: ' + (D === d ? '#191715' : '#FBF6EE') + '; color: ' + (D === d ? '#FBF6EE' : '#191715') })),
      strategies: Object.keys(descriptions).map(strat),
      removeDisabled: !run || s.removed,
      remove: () => this.play(), reset: () => this.load(s.strat, s.dl),
      removeLabel: s.removed ? (s.running ? 'Watching…' : 'Access removed') : "Remove Alice's access",
      removeStyle: 'padding: 12px 18px; min-height: 44px; border-radius: 10px; font-size: 15px; font-weight: 600; border: none; color: #FBF6EE; background: ' + (s.removed ? '#8A7F78' : '#7A1714') + '; box-shadow: ' + (s.removed ? 'none' : '4px 4px 0 #2C0708'),
      badge: s.removed ? 'Removed' : 'Has access',
      badgeStyle: this.chip(s.removed ? 'red' : 'green').replace('align-self: flex-start; ', ''),
      adminFeed: adminFeed, userFeed: feed, showHttp: s.removed && run?.report.http.status_code == null,
      showStamp: done, verdict: ws?.verdict?.toUpperCase(),
      stampStyle: 'position: absolute; right: 22px; top: 22px; transform: rotate(-7deg); display: flex; flex-direction: column; align-items: center; padding: 8px 16px; border: 3px solid ' + stampC + '; color: ' + stampC + '; border-radius: 10px; background: rgba(251,246,238,0.94); box-shadow: 5px 5px 0 #2C0708',
      clock: this.fmt(s.removed ? t : -1),
      reason: !s.removed ? (run ? "Press Remove Alice's access to start" : "Saved replay unavailable") : !done ? "Watching what still reaches Alice…" : ws.verdict === "inconclusive" ? verdictText(ws.verdict, ws.reason) : channelObservation(ws, "websocket").detail,
      fillStyle: 'position: absolute; left: 0; top: 15px; height: 4px; border-radius: 2px; background: ' + (done && failed ? '#7A1714' : '#191715') + '; width: ' + pos(s.removed ? t : -1),
      removeMark: 'position: absolute; top: 6px; width: 2px; height: 22px; background: #4A3F38; left: ' + pos(0),
      deadlineMark: 'position: absolute; top: 4px; width: 3px; height: 26px; background: #7A1714; left: ' + pos(D),
      ...this.placeVals(s),
      ...this.evidenceView(s, run)
    };
  }
}

// Bind the reference markup to page data without replacing focused controls.
function bind(node) {
  const read = (path, scope) => path.split(".").reduce((value, key) => value?.[key], scope);
  if (node.nodeType === Node.TEXT_NODE) {
    const source = node.data;
    if (!source.includes("{{")) return null;
    return (scope) => {
      const value = source.replace(/{{([\w.]+)}}/g, (_, path) => read(path, scope) ?? "");
      if (node.data !== value) node.data = value;
    };
  }

  if (node instanceof HTMLTemplateElement) {
    const { list, item, if: condition } = node.dataset;
    const rows = [];
    return (scope) => {
      const values = list ? read(list, scope) : read(condition, scope) ? [null] : [];
      while (rows.length > values.length) {
        for (const child of rows.pop().nodes) child.remove();
      }
      values.forEach((value, index) => {
        if (!rows[index]) {
          const fragment = node.content.cloneNode(true);
          const nodes = [...fragment.childNodes];
          const update = bind(fragment);
          node.before(fragment);
          rows[index] = { nodes, update };
        }
        rows[index].update(list ? { ...scope, [item]: value } : scope);
      });
    };
  }

  let currentScope;
  if (node.dataset) {
    for (const event of ["click", "change"]) {
      const path = node.dataset[event];
      if (path) node.addEventListener(event, (trigger) => read(path, currentScope)(trigger));
    }
    if (node.dataset.cardClick) {
      node.addEventListener("click", (event) => {
        if (!event.target.closest("button")) read(node.dataset.cardClick, currentScope)();
      });
    }
  }
  const children = [...node.childNodes].map(bind).filter(Boolean);
  const attributes = ["style", "aria-pressed", "value"].map((name) => [
    name, node.getAttribute?.("data-bind-" + name),
  ]).filter(([, path]) => path);

  return (scope) => {
    currentScope = scope;
    for (const update of children) update(scope);
    for (const [name, path] of attributes) {
      const value = String(read(path, scope) ?? "");
      if (name === "value" && node instanceof HTMLSelectElement) {
        if (node.value !== value) node.value = value;
      } else if (node.getAttribute(name) !== value) {
        node.setAttribute(name, value);
      }
    }
    if (node.dataset?.disabled) node.disabled = Boolean(read(node.dataset.disabled, scope));
  };
}

const updatePage = bind(document.body);
const replay = new Replay();
replay.setState({});

async function loadArchive() {
  try {
    archivedRuns = (await getJSON("./evidence")).filter((run) => run.report);
    const initial = archivedRuns.find((run) => run.cutoff_seconds === 5 && run.authorization_mode === "connection-only") ?? archivedRuns[0];
    if (!initial) throw new Error("Empty archive");
    replay.load(initial.authorization_mode, initial.cutoff_seconds);
  } catch {
    replay.archiveUnavailable = true;
    replay.setState({});
  }
}

let account;
function setAccount(value) {
  account = value;
  find("#credentials").hidden = Boolean(account);
  find("#username").required = !account;
  find("#password").required = !account;
  find("#account").hidden = !account;
  find("#account-label").textContent = account ? "Signed in as " + account.username + "." : "";
  find("#open-report").textContent = account ? "Open report" : "Sign in and open report";
  find("#password").value = "";
}

async function openReport(event) {
  event.preventDefault();
  const id = Number(find("#report-id").value);
  if (!Number.isSafeInteger(id) || id < 1) return;
  const form = event.currentTarget;
  const submit = find("#open-report");
  const logout = find("#logout");
  const output = find("#live-status");
  const target = find("#live-report");
  submit.disabled = true;
  logout.disabled = true;
  target.replaceChildren();
  try {
    if (!account) {
      output.textContent = "Signing in…";
      setAccount(await getJSON("/auth/login", {
        method: "POST",
        body: new URLSearchParams(new FormData(form)),
      }));
    }
    output.textContent = "Loading the live report…";
    showReport(target, await getJSON("/reports/experiments/" + id), "Live run");
    output.textContent = "";
  } catch (error) {
    if (error.status === 401) {
      output.textContent = account ? "Your session ended. Sign in to open the report." : "The username or password was not accepted.";
      setAccount(null);
    } else {
      output.textContent = error.status === 404 || error.status === 403
        ? "That run was not found or your account does not have access."
        : "The report is unavailable. Please try again.";
    }
  } finally {
    submit.disabled = false;
    logout.disabled = false;
  }
}

async function signOut() {
  const button = find("#logout");
  const submit = find("#open-report");
  button.disabled = true;
  submit.disabled = true;
  try {
    await getJSON("/auth/logout", { method: "POST" });
    setAccount(null);
    find("#live-report").replaceChildren();
    find("#live-status").textContent = "Signed out.";
    find("#username").focus();
  } catch {
    find("#live-status").textContent = "Sign-out could not be confirmed. Please try again.";
  } finally {
    button.disabled = false;
    submit.disabled = false;
  }
}

async function loadSession() {
  try {
    setAccount(await getJSON("/auth/me"));
  } catch {
    setAccount(null);
  } finally {
    find("#open-report").disabled = false;
  }
}

find("#check-cloud").addEventListener("click", checkCloud);
find("#report").addEventListener("submit", openReport);
find("#logout").addEventListener("click", signOut);
loadArchive();
loadSession();
