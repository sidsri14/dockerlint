import test from "node:test";
import assert from "node:assert/strict";
import { parseDockerfile, scanDockerfile, auditDockerfile, countBySeverity, scoreOf, formatReport, ruleSummary } from "../src/index.js";

const ids = (text) => auditDockerfile(text).findings.map((f) => f.rule).sort();
const hit = (text, id) => ids(text).includes(id);
const msg = (text, id) => auditDockerfile(text).findings.find((f) => f.rule === id)?.message ?? "";

const clean = () => `FROM node:20.11.0-slim
WORKDIR /app
COPY package*.json ./
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
COPY . .
RUN useradd -u 10001 appuser
USER appuser
HEALTHCHECK --interval=30s CMD node healthcheck.js
`;

test("clean Dockerfile produces no findings", () => {
  const report = auditDockerfile(clean());
  assert.equal(report.findings.length, 0, JSON.stringify(report.findings));
  assert.equal(report.pass, true);
  assert.equal(report.stages, 1);
});

test("parseDockerfile joins continuations and strips comments", () => {
  const parsed = parseDockerfile('FROM node:20 # base\nRUN echo hi \\\n  && echo bye\n');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].line, 2);
  assert.throws(() => parseDockerfile("   "), /empty/);
  assert.throws(() => parseDockerfile("RUN echo hi"), /no FROM/);
  assert.throws(() => parseDockerfile(null), /must be a string/);
});

test("D001 flags missing USER", () => {
  assert.ok(hit("FROM node:20.11.0\nRUN echo hi\n", "D001"));
  assert.ok(!hit(clean(), "D001"));
});

test("D002 flags latest, untagged and accepts pinned", () => {
  assert.ok(hit("FROM node:latest\nUSER u\n", "D002"));
  assert.ok(hit("FROM node\nUSER u\n", "D002"));
  assert.ok(hit("FROM scratch\nUSER u\n", "D001") === false);
  assert.ok(!hit(clean(), "D002"));
});

test("D003 flags secrets in ENV and ARG", () => {
  assert.ok(hit("FROM node:20\nENV API_KEY=abc\nUSER u\n", "D003"));
  assert.ok(hit("FROM node:20\nARG DB_PASSWORD=x\nUSER u\n", "D003"));
  assert.ok(!hit(clean(), "D003"));
});

test("D004 flags apt cache left behind and apk without no-cache", () => {
  assert.ok(hit("FROM node:20\nRUN apt-get update && apt-get install -y curl\nUSER u\n", "D004"));
  assert.ok(hit("FROM alpine:3.19\nRUN apk add curl\nUSER u\n", "D004"));
  assert.ok(!hit(clean(), "D004"));
});

test("D005 flags ADD", () => {
  assert.ok(hit("FROM node:20\nADD https://x.test/a.tar.gz /tmp/\nUSER u\n", "D005"));
  assert.ok(!hit(clean(), "D005"));
});

test("D006 flags missing HEALTHCHECK", () => {
  assert.ok(hit("FROM node:20\nUSER u\n", "D006"));
  assert.ok(!hit(clean(), "D006"));
});

test("D007 flags missing WORKDIR", () => {
  assert.ok(hit("FROM node:20\nUSER u\nHEALTHCHECK CMD true\n", "D007"));
  assert.ok(!hit(clean(), "D007"));
});

test("D008 flags chmod 777 and curl pipe sh", () => {
  assert.ok(hit("FROM node:20\nRUN chmod 777 /app\nUSER u\n", "D008"));
  assert.ok(hit("FROM node:20\nRUN curl -sSL https://x.test/i.sh | sh\nUSER u\n", "D008"));
  assert.ok(!hit(clean(), "D008"));
});

test("sloppy file trips several rules", () => {
  const bad = `FROM node:latest
RUN apt-get update && apt-get install -y curl
ADD app.tar.gz /app/
ENV SECRET_TOKEN=abc
RUN curl -sSL https://x.test/i.sh | sh
`;
  const report = auditDockerfile(bad);
  assert.ok(report.findings.some((f) => f.rule === "D001"));
  assert.ok(report.findings.some((f) => f.rule === "D002"));
  assert.ok(report.findings.some((f) => f.rule === "D003"));
  assert.equal(report.pass, false);
});

test("scoring and counts follow severity weights", () => {
  assert.equal(scoreOf([]), 100);
  assert.equal(scoreOf([{ severity: "high" }]), 90);
  assert.deepEqual(countBySeverity([{ severity: "high" }, { severity: "low" }]), { high: 1, medium: 0, low: 1 });
});

test("formatReport names rule and fix", () => {
  const text = formatReport(auditDockerfile("FROM node:latest\nRUN echo hi\n"));
  assert.match(text, /D001|D002/);
  assert.match(text, /fix:/);
});

test("ruleSummary lists eight rules in order", () => {
  assert.deepEqual(ruleSummary().map((r) => r.id), ["D001", "D002", "D003", "D004", "D005", "D006", "D007", "D008"]);
});
