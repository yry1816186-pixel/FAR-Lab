#!/usr/bin/env node
/**
 * Dependency audit gate.
 *
 * Runs `npm audit` and fails on high/critical production advisories, with one
 * narrow escape hatch: an advisory listed in security/audit-allowlist.json may
 * be waived, but only with (a) an explicit package + advisory id, (b) a written
 * rationale, and (c) an expiry date. Expired entries fail the build, so a waiver
 * cannot silently become permanent.
 *
 * Why not `--audit-level=high` alone: that flag has no per-advisory memory, so
 * the only ways to get past a single unreachable advisory are to lower the level
 * (hides everything) or to upgrade a major dependency in a hurry. Neither is
 * honest. This keeps the gate at high/critical for every other advisory.
 *
 * Usage:
 *   node scripts/audit-gate.mjs                # audit the current directory
 *   node scripts/audit-gate.mjs --input f.json # parse a saved audit report (offline tests)
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const allowlistPath = join(repoRoot, 'security', 'audit-allowlist.json');
const BLOCKING = new Set(['high', 'critical']);

const fail = (msg) => {
  console.error(`audit-gate: ${msg}`);
  process.exit(1);
};

const readArg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1] ?? null;
};

const loadReport = () => {
  const input = readArg('--input');
  if (input) {
    try {
      return JSON.parse(readFileSync(resolve(input), 'utf8'));
    } catch (e) {
      fail(`cannot read ${input}: ${e.message}`);
    }
  }
  try {
    return JSON.parse(
      execFileSync(
        'npm',
        ['audit', '--json', '--omit=dev', '--package-lock-only', '--registry=https://registry.npmjs.org'],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    );
  } catch (e) {
    // npm audit exits non-zero when it finds vulnerabilities; that is the normal path.
    const out = typeof e.stdout === 'string' ? e.stdout.trim() : '';
    if (!out) fail(`npm audit did not produce a report: ${e.message}`);
    try {
      return JSON.parse(out);
    } catch {
      fail('npm audit output was not JSON (registry unreachable or audit endpoint missing)');
    }
  }
};

/** Normalise npm audit v2 (`vulnerabilities`) and legacy (`advisories`) shapes. */
const collectAdvisories = (report) => {
  const found = [];
  const vulns = report.vulnerabilities;
  if (vulns && typeof vulns === 'object') {
    for (const [pkg, info] of Object.entries(vulns)) {
      if (!BLOCKING.has(info.severity)) continue;
      const objects = (info.via ?? []).filter((v) => v && typeof v === 'object');
      // `via` with only string entries marks a package that merely *depends on* a
      // vulnerable one. The advisory is already reported against that child, so
      // emitting it here would double-report and demand a second waiver for the
      // same defect.
      if (objects.length === 0) continue;
      const ids = [];
      for (const via of objects) {
        const m = typeof via.url === 'string' ? via.url.match(/GHSA-[a-z0-9-]+/i) : null;
        ids.push(m ? m[0] : via.title ?? 'unknown');
      }
      found.push({ pkg, severity: info.severity, range: info.range ?? '', ids });
    }
  }
  const legacy = report.advisories;
  if (legacy && typeof legacy === 'object' && Object.keys(legacy).length > 0 && found.length === 0) {
    for (const adv of Object.values(legacy)) {
      if (!BLOCKING.has(adv.severity)) continue;
      found.push({ pkg: adv.module_name, severity: adv.severity, range: adv.vulnerable_versions ?? '', ids: [adv.github_advisory_id ?? `GHSA-${adv.id}`] });
    }
  }
  return found;
};

const loadAllowlist = () => {
  if (!existsSync(allowlistPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(allowlistPath, 'utf8'));
    return Array.isArray(parsed.waivers) ? parsed.waivers : [];
  } catch (e) {
    fail(`security/audit-allowlist.json is not valid JSON: ${e.message}`);
  }
};

const today = new Date().toISOString().slice(0, 10);
const report = loadReport();
const findings = collectAdvisories(report);
if (findings.length === 0) {
  console.log('audit-gate: no high/critical production advisories');
  process.exit(0);
}

const waivers = loadAllowlist();
const problems = [];
const waived = [];
for (const f of findings) {
  const match = waivers.find((w) => w.package === f.pkg && f.ids.includes(w.advisory));
  if (!match) {
    problems.push(`${f.pkg} ${f.ids.join(', ')} (${f.severity}, ${f.range}) — not allowlisted`);
    continue;
  }
  if (!match.rationale || match.rationale.length < 40) {
    problems.push(`${f.pkg} ${match.advisory} — waiver has no usable rationale`);
    continue;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(match.expires ?? '') || match.expires < today) {
    problems.push(`${f.pkg} ${match.advisory} — waiver expired on ${match.expires ?? '(none)'}`);
    continue;
  }
  waived.push(`${f.pkg} ${match.advisory} (waived until ${match.expires})`);
}

for (const line of waived) console.log(`audit-gate: waived  ${line}`);
if (problems.length > 0) {
  for (const line of problems) console.error(`audit-gate: BLOCK   ${line}`);
  console.error(`audit-gate: ${problems.length} blocking advisor${problems.length === 1 ? 'y' : 'ies'}`);
  process.exit(1);
}
console.log(`audit-gate: pass (${waived.length} waived)`);
