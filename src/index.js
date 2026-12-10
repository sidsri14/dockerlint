// Lint Dockerfiles offline before they become images.
//
// A Dockerfile fails in boring, repeatable ways: FROM :latest makes every build
// unrepeatable, no USER means everything runs as root, a secret in ENV is baked
// into the image layers forever, apt-get without cleanup bloats every layer,
// ADD fetches URLs and unpacks tarballs by surprise, no HEALTHCHECK means the
// orchestrator cannot tell a hung process from a healthy one.
//
// It reads the Dockerfile as text. It does not build anything, resolve ARGs from
// the build command, or inspect the base image. A clean report means "these
// instructions are well-formed", not "this image is safe".

const SECRET_HINT = /(password|passwd|secret|token|api[_-]?key|private[_-]?key)/i;
const LATEST_TAG = /:(latest)?$/;

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === "#" && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function joinContinuations(text) {
  const physical = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const logical = [];
  let buf = "";
  let startLine = 1;
  physical.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const trimmedEnd = raw.replace(/\s+$/, "");
    if (trimmedEnd.endsWith("\\")) {
      if (buf === "") startLine = lineNo;
      buf += trimmedEnd.slice(0, -1) + " ";
    } else {
      if (buf === "") startLine = lineNo;
      buf += raw;
      logical.push({ line: startLine, raw: buf });
      buf = "";
    }
  });
  if (buf.trim() !== "") logical.push({ line: startLine, raw: buf });
  return logical;
}

/** Parse a Dockerfile into instructions with line numbers. */
export function parseDockerfile(text) {
  if (typeof text !== "string") throw new TypeError("dockerfile must be a string");
  if (text.trim() === "") throw new TypeError("dockerfile is empty");
  const instructions = [];
  for (const { line, raw } of joinContinuations(text)) {
    const noComment = stripComment(raw).trim();
    if (noComment === "" || noComment.startsWith("#")) continue;
    const m = noComment.match(/^([A-Za-z]+)\s*(.*)$/);
    if (!m) continue;
    instructions.push({ line, keyword: m[1].toUpperCase(), args: (m[2] || "").trim(), raw: raw.trim() });
  }
  if (!instructions.length) throw new TypeError("no instructions found");
  if (!instructions.some((i) => i.keyword === "FROM")) throw new TypeError("no FROM instruction found");
  return instructions;
}

function baseImageTag(fromArgs) {
  const first = fromArgs.split(/\s+/)[0] || "";
  if (/^scratch$/i.test(first)) return { image: first, tag: null, pinned: true };
  const withoutDigest = first.split("@")[0];
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  if (lastColon > lastSlash) return { image: withoutDigest.slice(0, lastColon), tag: withoutDigest.slice(lastColon + 1), pinned: true };
  return { image: withoutDigest, tag: null, pinned: false };
}

export function scanDockerfile(text) {
  const instructions = parseDockerfile(text);
  const froms = instructions.filter((i) => i.keyword === "FROM");
  const runs = instructions.filter((i) => i.keyword === "RUN");
  const fullRunText = runs.map((r) => r.args).join("\n");
  return {
    instructions,
    froms: froms.map((f) => ({ line: f.line, ...baseImageTag(f.args) })),
    hasUser: instructions.some((i) => i.keyword === "USER"),
    hasHealthcheck: instructions.some((i) => i.keyword === "HEALTHCHECK"),
    hasWorkdir: instructions.some((i) => i.keyword === "WORKDIR"),
    runText: fullRunText,
    text,
  };
}

const WEIGHT = { high: 10, medium: 5, low: 2 };

export const RULES = [
  {
    id: "D001",
    severity: "high",
    title: "No USER instruction (runs as root)",
    test(ctx) {
      if (ctx.hasUser) return null;
      return "no USER instruction; everything runs as root by default";
    },
    fix: "Add USER appuser (with a numeric UID) after creating the user; a root container turns any RCE into host-adjacent access.",
  },
  {
    id: "D002",
    severity: "high",
    title: "Base image uses :latest or no tag",
    test(ctx) {
      const bad = ctx.froms.filter((f) => !f.pinned || LATEST_TAG.test(`${f.image}:${f.tag ?? "latest"}`));
      if (!bad.length) return null;
      return bad.map((f) => `line ${f.line} (${f.image}${f.tag ? `:${f.tag}` : " (untagged)"})`).join(", ");
    },
    fix: "Pin an immutable tag or digest (image:1.4.2 or image@sha256:...); :latest makes every build unrepeatable.",
  },
  {
    id: "D003",
    severity: "high",
    title: "Secret-looking value in ENV or ARG",
    test(ctx) {
      const bad = ctx.instructions.filter((i) => (i.keyword === "ENV" || i.keyword === "ARG") && SECRET_HINT.test(i.args));
      if (!bad.length) return null;
      return bad.slice(0, 6).map((i) => `line ${i.line} ${i.keyword} ${i.args.slice(0, 40)}`).join("; ");
    },
    fix: "Pass secrets at runtime (mounted files, secret stores), never in ENV/ARG; every value here is baked into a layer forever.",
  },
  {
    id: "D004",
    severity: "medium",
    title: "Package cache left behind",
    test(ctx) {
      const issues = [];
      if (/apt-get\s+.*install/i.test(ctx.runText) && !/rm\s+-rf\s+\/var\/lib\/apt\/lists/i.test(ctx.runText)) {
        issues.push("apt-get install without rm -rf /var/lib/apt/lists");
      }
      if (/\bapk\s+add\b/.test(ctx.runText) && !/apk\s+add[^\n]*--no-cache/.test(ctx.runText)) {
        issues.push("apk add without --no-cache");
      }
      return issues.length ? issues.join("; ") : null;
    },
    fix: "Clean in the same RUN layer (apt-get ... && rm -rf /var/lib/apt/lists/*) or use --no-cache; otherwise the cache ships in the image.",
  },
  {
    id: "D005",
    severity: "medium",
    title: "ADD used instead of COPY",
    test(ctx) {
      const bad = ctx.instructions.filter((i) => i.keyword === "ADD");
      if (!bad.length) return null;
      return bad.slice(0, 6).map((i) => `line ${i.line}`).join(", ");
    },
    fix: "Use COPY for files; ADD fetches remote URLs and auto-extracts tarballs, which is a surprise on rebuild.",
  },
  {
    id: "D006",
    severity: "medium",
    title: "No HEALTHCHECK",
    test(ctx) {
      if (ctx.hasHealthcheck) return null;
      return "no HEALTHCHECK instruction";
    },
    fix: "Add HEALTHCHECK so the orchestrator can tell a hung process from a healthy one; without it a deadlocked container stays in service.",
  },
  {
    id: "D007",
    severity: "low",
    title: "No WORKDIR set",
    test(ctx) {
      if (ctx.hasWorkdir) return null;
      return "no WORKDIR instruction";
    },
    fix: "Set WORKDIR to an absolute path; without it every relative path depends on the base image default.",
  },
  {
    id: "D008",
    severity: "low",
    title: "Risky shell pattern in RUN",
    test(ctx) {
      const hits = [];
      for (const i of ctx.instructions.filter((x) => x.keyword === "RUN")) {
        if (/chmod\s+(-R\s+)?777/.test(i.args)) hits.push(`line ${i.line} chmod 777`);
        else if (/curl[^|]*\|\s*(sudo\s+)?(ba|z|k)?sh/.test(i.args)) hits.push(`line ${i.line} curl|sh`);
      }
      return hits.length ? hits.slice(0, 6).join("; ") : null;
    },
    fix: "Use the minimal permission and verify downloads (checksum/signature) before executing; 777 and curl|sh ship the build machine's trust into the image.",
  },
];

export function auditDockerfile(text) {
  const ctx = scanDockerfile(text);
  const findings = [];
  for (const rule of RULES) {
    let message = null;
    try {
      message = rule.test(ctx);
    } catch {
      message = null;
    }
    if (message) findings.push({ rule: rule.id, severity: rule.severity, title: rule.title, message, fix: rule.fix });
  }
  return {
    schema: "dockerlint/report/v1",
    instructions: ctx.instructions.length,
    stages: ctx.froms.length,
    findings,
    counts: countBySeverity(findings),
    score: scoreOf(findings),
    pass: findings.every((f) => f.severity !== "high"),
  };
}

export function countBySeverity(findings) {
  const counts = { high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;
  return counts;
}

export function scoreOf(findings) {
  const penalty = findings.reduce((sum, f) => sum + (WEIGHT[f.severity] ?? 0), 0);
  return Math.max(0, 100 - penalty);
}

export function formatReport(report) {
  const lines = [
    `dockerlint ${report.schema} instructions=${report.instructions} stages=${report.stages}`,
    `score=${report.score} high=${report.counts.high} medium=${report.counts.medium} low=${report.counts.low} pass=${report.pass}`,
  ];
  for (const f of report.findings) {
    lines.push(`${f.severity.toUpperCase()} ${f.rule} ${f.title}`);
    lines.push(`  what: ${f.message}`);
    lines.push(`  fix:  ${f.fix}`);
  }
  if (report.findings.length === 0) lines.push("no findings");
  return lines.join("\n");
}

export function ruleSummary() {
  return RULES.map((r) => ({ id: r.id, severity: r.severity, title: r.title }));
}
