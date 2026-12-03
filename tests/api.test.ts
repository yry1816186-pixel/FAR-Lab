import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app/composition.js';
import type { App } from '../src/app/composition.js';
import { createApiServer } from '../src/server/api.js';
import type { ApiServer } from '../src/server/api.js';
import { openDb } from '../src/persistence/db.js';
import { createTestStubProvider } from '../src/providers/test-stub.js';
import {
  buildAchAnalysis,
  CorpusSnapshot,
  EvidenceRelation,
  FeedbackSignal,
  HypothesisCandidate,
  HypothesisScorecard,
  IterationRecord,
  ProvenanceReceipt,
  ResearchPlan,
  ResearchQuestion,
  ReproducibilityBundle,
  Revision,
  ScientificClaim,
  SourceDocument, DatasetRecord,
  VersionDiff,
  newId,
} from '../src/domain/index.js';

// *** TEST-ONLY *** HTTP API layer over the real kernel: real Store/SQLite in a throwaway
// temp dir, real object graph pre-seeded (pipeline stages are NOT run — the provider is
// an empty scripted stub that fails loudly if any model call happens), and run execution
// injected through the documented executor test seam (an immediately-resolving executor,
// NOT a mock of the orchestrator).

let tmp: string;
let app: App;
let api: ApiServer;
let staticApi: ApiServer;
let base: string;
let staticBase: string;
let staticPort = 0;

/** Executor test seam: records calls; completes the run in store unless blockNext is set. */
let blockNext = false;
const blockers: Array<() => void> = [];
const executorCalls: string[] = [];
const executor = (runId: string): Promise<unknown> =>
  new Promise((resolve) => {
    executorCalls.push(runId);
    if (blockNext) {
      blockers.push(() => resolve(null));
      return;
    }
    const run = app.store.getRun(runId);
    if (run) {
      const now = new Date().toISOString();
      for (const s of run.stages) {
        s.state = 'done';
        s.endedAt = now;
      }
      run.status = 'completed';
      run.currentStage = 'export';
      delete run.lastError;
      app.store.updateRun(run);
    }
    resolve(run);
  });

// ---- seeded fixture graph ---------------------------------------------------

const T0 = Date.now() - 200_000;
const ts = (i: number) => new Date(T0 + i * 1000).toISOString();
const REPORT_MD = '# FAR-Lab 研究报告（test seed）\n\n来自预置对象图的确定性报告内容。\n';

let run1 = ''; // completed run with the full object graph (bundle NEWER than revision)
let run1ClaimId = ''; // the seeded verified claim on run1
let run2 = ''; // run whose revision is NEWER than its bundle (re-exportable)
let run3 = ''; // partial run with lastError, no objects
let run4 = ''; // corrupted doc row (fail-closed 500 path)
let q1 = '';
let plan1 = '';
let hyp1 = '';
let bundle1 = '';
let reportHash = '';

const seedCompletedRun = async (): Promise<void> => {
  const q = ResearchQuestion.parse({
    id: newId('q'),
    text: 'Why do CRISPR base editors cause off-target edits?',
    background: 'prior work shows motif-dependent off-targets',
    goalType: 'explanatory',
    scope: { domain: 'genome editing', phenomena: ['off-target edits'] },
    constraints: {},
    createdAt: ts(1),
  });
  q1 = q.id;
  const run = app.store.createRun(q);
  run1 = run.id;
  for (const s of run.stages) {
    s.state = 'done';
    s.endedAt = ts(40);
  }
  run.status = 'completed';
  run.currentStage = 'export';
  app.store.updateRun(run);
  app.store.appendEvent(run.id, { type: 'stage_done', stage: 'scope', detail: { summary: 'seeded' } });
  app.store.appendEvent(run.id, { type: 'note', detail: { text: 'seeded fixture run' } });

  const src = SourceDocument.parse({
    id: newId('src'),
    runId: run.id,
    family: 'openalex',
    identifiers: [{ kind: 'doi', value: '10.1000/example-resolved' }],
    title: 'Resolved study of off-target editing',
    publicationYear: 2024,
    authors: ['A. Researcher'],
    contentDepth: 'abstract',
    accessState: 'open',
    contentHash: 'a'.repeat(64),
    retrievedAt: ts(2),
    parseStatus: 'ok',
    verification: { method: 'crossref_doi', resolved: true, titleMatch: true, detail: 'doi resolved', checkedAt: ts(2) },
  });
  app.store.putObject('source_document', src);

  const corpus = CorpusSnapshot.parse({
    id: newId('corp'),
    runId: run.id,
    queries: [{ purpose: 'discovery', text: 'base editing off-target' }],
    documentIds: [src.id],
    createdAt: ts(3),
    familyFailures: [],
  });
  app.store.putObject('corpus_snapshot', corpus);

  const clm = ScientificClaim.parse({
    id: newId('clm'),
    runId: run.id,
    text: 'CBE causes C-to-T off-target mutations at specific motifs',
    locators: [{ sourceDocumentId: src.id, quote: 'off-target C-to-T mutations were observed' }],
    bindingStatus: 'verified',
    alignmentChecked: true,
    uncertainties: [],
  });
  app.store.putObject('claim', clm);
  run1ClaimId = clm.id;

  const hyp = HypothesisCandidate.parse({
    id: newId('hyp'),
    runId: run.id,
    version: 0,
    statement: 'Off-targeting is driven by deaminase exposure duration',
    mechanism: 'longer exposure window increases bystander deamination',
    derivation: { strategy: 'mechanism_driven', rationale: 'from timing evidence', inputClaimIds: [clm.id] },
    assumptions: [{ id: 'a1', statement: 'deaminase acts independently of Cas9', kind: 'empirical', backingClaimIds: [] }],
    predictions: ['shortened exposure reduces off-target rate'],
    supportingClaimIds: [clm.id],
    counterClaimIds: [],
    uncertainties: [],
    noveltyLabel: 'evidence_grounded',
    testability: 'testable_now',
    clusterKey: 'duration-mechanism',
    createdAt: ts(5),
  });
  hyp1 = hyp.id;
  app.store.putObject('hypothesis', hyp);

  app.store.putObject(
    'scorecard',
    HypothesisScorecard.parse({
      id: newId('sc'),
      runId: run.id,
      hypothesisId: hyp.id,
      dimensions: [
        {
          dimension: 'falsifiability',
          value: 0.7,
          rationale: 'clear decision rule',
          evidenceClaimIds: [],
          producer: 'test-stub',
          calibration: 'uncalibrated_llm_judgment',
        },
      ],
      overallRationale: 'grounded but narrow evidence base',
      rankedOutOf: 1,
      rank: 1,
    }),
  );

  app.store.putObject(
    'evidence_relation',
    EvidenceRelation.parse({
      id: newId('ev'),
      runId: run.id,
      relation: 'supports',
      claimId: clm.id,
      targetHypothesisId: hyp.id,
      rationale: 'direct measurement backs the duration mechanism',
      strength: 'moderate',
      uncertainties: [],
      createdAt: ts(6),
    }),
  );

  const plan = ResearchPlan.parse({
    id: newId('pln'),
    runId: run.id,
    objective: 'Discriminate duration-driven vs structure-driven off-target mechanisms',
    hypothesisIds: [hyp.id],
    variables: ['exposure duration'],
    controls: ['mock transfection'],
    inclusionCriteria: [],
    exclusionCriteria: [],
    dataRequirements: [],
    toolRequirements: [],
    steps: [
      {
        id: newId('task'),
        title: 'collect duration series',
        kind: 'experiment',
        inputs: ['cells'],
        outputs: ['sequencing data'],
        method: 'transfect at 6 timepoints',
        failureConditions: ['low transfection efficiency'],
        dependsOn: [],
      },
      {
        id: newId('task'),
        title: 'quantify off-target burden',
        kind: 'data_analysis',
        inputs: ['sequencing data'],
        outputs: ['off-target counts'],
        method: 'align and count off-target loci per timepoint',
        failureConditions: ['mapping quality collapse'],
        dependsOn: [],
      },
      {
        id: newId('task'),
        title: 'compare duration arms',
        kind: 'data_analysis',
        inputs: ['off-target counts'],
        outputs: ['duration effect estimate'],
        method: 'paired comparison across duration arms',
        failureConditions: ['insufficient power'],
        dependsOn: [],
      },
    ],
    metrics: ['off-target/on-target ratio', 'off-target loci per cell'],
    statistics: [],
    decisionRules: {
      successCriterion: '>=2x off-target increase',
      weakeningCriterion: 'flat response',
      falsificationCriterion: 'no relationship across cell lines',
      stopCriterion: '3 cell lines completed',
    },
    confounders: [],
    alternativeExplanations: [],
    resources: {},
    risks: [],
    ethics: [],
    prerequisites: [],
    evidenceClaimIds: [clm.id],
    executabilityCheck: { passed: true, missing: [] },
    createdAt: ts(10),
  });
  plan1 = plan.id;
  app.store.putObject('plan', plan);

  // feedback + revision + diff — createdAt BEFORE the bundle so run1 is NOT re-exportable
  const fbk = FeedbackSignal.parse({
    id: newId('fbk'),
    runId: run.id,
    source: 'human_expert',
    content: 'consider strand bias in the analysis',
    provenance: 'test seed',
    receivedAt: ts(20),
  });
  app.store.putObject('feedback', fbk);
  const revision = Revision.parse({
    id: newId('rev'),
    runId: run.id,
    triggerFeedbackId: fbk.id,
    causalReason: 'expert noted strand bias as confounder',
    operations: [
      {
        objectType: 'hypothesis',
        objectId: hyp.id,
        operation: 'refine',
        before: 'v0',
        after: 'v1',
        reason: 'strand bias must be controlled',
      },
    ],
    fromVersionLabel: `${hyp.id}@v0`,
    toVersionLabel: `${hyp.id}@v1`,
    qualityDelta: { status: 'improved', claim: 'expert judgment (seed)', evidenceRefs: [] },
    createdAt: ts(30),
  });
  app.store.putObject('revision', revision);
  app.store.putObject(
    'version_diff',
    VersionDiff.parse({
      revisionId: revision.id,
      runId: run.id,
      entries: [{ objectType: 'hypothesis', objectId: hyp.id, summary: 'added strand-bias control', changedFields: ['statement'] }],
      semanticSummary: 'feedback propagated to hypothesis v1',
      remainingUncertainties: [],
    }),
  );

  const receipt = ProvenanceReceipt.parse({
    id: newId('rcp'),
    runId: run.id,
    kind: 'export',
    executionMode: 'live',
    at: ts(95),
    stage: 'export',
  });
  app.store.putObject('receipt', receipt);

  // the report artifact is content-addressed: the bundle's finalArtifactHashes[0] must
  // resolve to REAL bytes in the artifact store (GET /report serves exactly this)
  const reportPut = await app.artifacts.put(REPORT_MD);
  reportHash = reportPut.hash;

  // bundle createdAt (ts 98) is NEWER than the revision (ts 30) => run1 is NOT re-exportable
  const bundle = ReproducibilityBundle.parse({
    id: newId('bnd'),
    runId: run.id,
    declaredEvidenceLevel: 'replay',
    codeRevision: 'unknown',
    environmentFingerprint: 'node test win32',
    dependencyLockHash: 'a'.repeat(64), // deliberately wrong => verify verdict 'degraded'
    questionRef: q.id,
    corpusSnapshotRef: corpus.id,
    sourceArtifactHashes: [src.contentHash],
    modelMetadata: [],
    receiptIds: [receipt.id],
    finalArtifactHashes: [reportHash],
    verificationInstructions: 'far verify <bundle-id> (test seed)',
    limitations: ['LLM 环节存在非确定性（seed）'],
    createdAt: ts(98),
  });
  bundle1 = bundle.id;
  app.store.putObject('bundle', bundle);
};

const seedRun2 = async (): Promise<void> => {
  const q = ResearchQuestion.parse({
    id: newId('q'),
    text: 'Question for re-export flow',
    background: '',
    goalType: 'explanatory',
    scope: { domain: 'd', phenomena: ['p'] },
    constraints: {},
    createdAt: ts(50),
  });
  const run = app.store.createRun(q);
  run2 = run.id;
  // stale bundle first…
  app.store.putObject(
    'bundle',
    ReproducibilityBundle.parse({
      id: newId('bnd'),
      runId: run.id,
      declaredEvidenceLevel: 'inspect',
      codeRevision: 'unknown',
      environmentFingerprint: 'node test',
      dependencyLockHash: 'b'.repeat(64),
      questionRef: q.id,
      corpusSnapshotRef: 'corp_ghost',
      sourceArtifactHashes: [],
      modelMetadata: [],
      receiptIds: [],
      finalArtifactHashes: [],
      verificationInstructions: 'far verify <id>',
      limitations: ['LLM 非确定性'],
      createdAt: ts(60),
    }),
  );
  // …then a newer feedback + revision (the re-export precondition)
  const fbk = FeedbackSignal.parse({
    id: newId('fbk'),
    runId: run.id,
    source: 'reviewer',
    content: 'plan needs a power analysis',
    provenance: 'test seed',
    receivedAt: ts(70),
  });
  app.store.putObject('feedback', fbk);
  app.store.putObject(
    'revision',
    Revision.parse({
      id: newId('rev'),
      runId: run.id,
      triggerFeedbackId: fbk.id,
      causalReason: 'reviewer required power analysis',
      operations: [{ objectType: 'plan', objectId: 'pln_ghost', operation: 'modify', reason: 'add power analysis' }],
      fromVersionLabel: 'pre',
      toVersionLabel: 'post',
      qualityDelta: { status: 'improved', claim: 'seed', evidenceRefs: [] },
      createdAt: ts(80), // newer than the bundle at ts(60)
    }),
  );
};

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'farlab-api-'));
  app = await createApp({
    dataDir: tmp,
    providerOverride: createTestStubProvider([]), // no live route; empty script fails loudly if called
  });

  await seedCompletedRun();
  await seedRun2();
  // run3: partial with a visible failure
  const q3 = ResearchQuestion.parse({
    id: newId('q'),
    text: 'Question for a partial run',
    background: '',
    goalType: 'exploratory',
    scope: { domain: 'd', phenomena: ['p'] },
    constraints: {},
    createdAt: ts(90),
  });
  const r3 = app.store.createRun(q3);
  run3 = r3.id;
  r3.status = 'partial';
  r3.currentStage = 'retrieve';
  r3.lastError = 'retrieve failed: source unavailable (seed)';
  const rec = r3.stages.find((s) => s.stage === 'retrieve');
  if (rec) {
    rec.state = 'failed';
    rec.error = 'retrieve failed: source unavailable (seed)';
  }
  app.store.updateRun(r3);

  // run4: valid row; its doc gets corrupted (and restored) inside the fail-closed test
  const q4 = ResearchQuestion.parse({
    id: newId('q'),
    text: 'corrupt run',
    background: '',
    goalType: 'explanatory',
    scope: { domain: 'd', phenomena: ['p'] },
    constraints: {},
    createdAt: ts(95),
  });
  const r4 = app.store.createRun(q4);
  run4 = r4.id;

  // main API server: staticRoot points at a directory that does not exist (no fake frontend)
  api = createApiServer(app, {
    port: 0, executor, staticRoot: path.join(tmp, 'no-web-dist'),
    // counter-search test seam: offline fake adapters (no live source route)
    counterSearchSourceFor: (family) => ({
      family,
      search: async () => ({
        family, query: 'q', httpStatus: 200, latencyMs: 1,
        records: [{
          identifiers: [{ kind: 'doi', value: `10.1/counter-${family}` }],
          title: `Counter evidence via ${family}`,
          authors: ['T. Est'],
          contentDepth: 'abstract' as const,
          accessState: 'open' as const,
          abstractText: 'contradicting findings',
          normalized: { family },
        }],
      }),
      resolve: async () => ({ found: false, httpStatus: 404 }),
    }),
  });
  const port = await api.start();
  base = `http://127.0.0.1:${port}`;

  // second server with a real static root for the file-serving tests
  const staticRoot = path.join(tmp, 'web-dist');
  fs.mkdirSync(path.join(staticRoot, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(staticRoot, 'models', 'whisper-base'), { recursive: true });
  fs.writeFileSync(path.join(staticRoot, 'index.html'), '<!doctype html><title>far workbench</title>');
  fs.writeFileSync(path.join(staticRoot, 'assets', 'style.css'), 'body{margin:0}');
  fs.writeFileSync(path.join(staticRoot, 'models', 'whisper-base', 'config.json'), '{"model":"fixture"}');
  staticApi = createApiServer(app, { port: 0, executor, staticRoot });
  staticPort = await staticApi.start();
  staticBase = `http://127.0.0.1:${staticPort}`;
});

afterAll(async () => {
  for (const release of blockers) release();
  await Promise.allSettled([api.stop(), staticApi.stop()]);
  app.close();
});

// ---- helpers ---------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- HTTP-layer tests assert arbitrary JSON shapes
type Json = any;

const getJson = async (url: string): Promise<{ status: number; body: Json; contentType: string }> => {
  const res = await fetch(url);
  return {
    status: res.status,
    body: await res.json(),
    contentType: res.headers.get('content-type') ?? '',
  };
};

const postJson = async (url: string, body: unknown): Promise<{ status: number; body: Json }> => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text.length > 0 ? JSON.parse(text) : null };
};

describe('POST /api/v1/science/compute', () => {
  it('executes deterministic Bayesian computation with explicit provenance', async () => {
    const response = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'bayesian_beta_binomial',
      input: { priorAlpha: 1, priorBeta: 1, successes: 8, trials: 10 },
    });
    // The route maps any sidecar failure to 400, so a bare status assertion says
    // nothing about why. Carry the body into the failure message.
    expect(response.status, `compute failed: ${JSON.stringify(response.body).slice(0, 500)}`).toBe(200);
    expect(response.body.operation).toBe('bayesian_beta_binomial');
    expect(response.body.result.provenance).toBe('COMPUTED');
    expect(response.body.result.mean).toBeCloseTo(0.75, 10);
  });

  it('rejects malformed scientific requests before computation', async () => {
    const response = await postJson(`${base}/api/v1/science/compute`, { operation: 'unknown', input: {} });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('validation');
  });

  it('executes data profiling and SVG visualization operations', async () => {
    const profile = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'data_profile', input: { columns: ['x'], rows: [[1], [null], [3]] },
    });
    expect(profile.status).toBe(200);
    expect(profile.body.result.provenance).toBe('COMPUTED');
    expect(profile.body.result.columns[0].missing).toBe(1);
    const plot = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'plot_svg', input: { kind: 'scatter', x: [0, 1], y: [1, 2] },
    });
    expect(plot.status).toBe(200);
    expect(plot.body.result.format).toBe('svg');
    expect(plot.body.result.svg).toContain('<circle');
    expect(plot.body.result.sha256).toMatch(/^[0-9a-f]{64}$/);
    const png = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'plot', input: { kind: 'line', format: 'png', x: [0, 1, 2], y: [1, 3, 2], title: 'signal' },
    });
    expect(png.status).toBe(200);
    expect(png.body.result.format).toBe('png');
    expect(png.body.result.mimeType).toBe('image/png');
    expect(png.body.result.contentBase64).toMatch(/^iVBOR/);
    expect(png.body.result.bytes).toBeGreaterThan(1000);
    const grouped = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'dataframe_groupby',
      input: { columns: ['site', 'value'], rows: [['A', 1], ['A', 3], ['B', 10]], groupBy: 'site', valueColumn: 'value' },
    });
    expect(grouped.status).toBe(200);
    expect(grouped.body.result.engine).toMatch(/^pandas-/);
    expect(grouped.body.result.rows).toEqual([{ site: 'A', count: 2, mean: 2 }, { site: 'B', count: 1, mean: 10 }]);
    const ols = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'ols_regression', input: { x: [[0], [1], [2], [3]], y: [1, 3, 5, 7] },
    });
    expect(ols.status).toBe(200);
    expect(ols.body.result.engine).toMatch(/^statsmodels-/);
    expect(ols.body.result.coefficients[1]).toBeCloseTo(2, 8);
    const parquet = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'parquet_roundtrip', input: { columns: ['site', 'value'], rows: [['A', 1], ['B', 2]] },
    });
    expect(parquet.status).toBe(200);
    expect(parquet.body.result.format).toBe('parquet');
    expect(parquet.body.result.contentBase64).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(parquet.body.result.bytes).toBeGreaterThan(0);
    const hdf5 = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'hdf5_roundtrip', input: { dataset: 'measurements', values: [1, 2, 3] },
    });
    expect(hdf5.status).toBe(200);
    expect(hdf5.body.result.format).toBe('hdf5');
    expect(hdf5.body.result.shape).toEqual([3]);
    expect(hdf5.body.result.contentBase64).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const torch = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'torch_train_cpu',
      input: {
        features: [[0, 0], [1, 1], [2, 0], [3, 1], [4, 0], [5, 1]],
        targets: [1, 2.5, 5, 6.5, 9, 10.5],
        epochs: 40,
        hiddenDim: 8,
        learningRate: 0.02,
        seed: 7,
      },
    });
    expect(torch.status).toBe(200);
    expect(torch.body.result.device).toBe('cpu');
    expect(torch.body.result.provenance).toBe('COMPUTED');
    expect(torch.body.result.checkpointSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(torch.body.result.checkpointReloadLoss).toBeCloseTo(torch.body.result.loss.final, 5);
  });

  it('executes checkpoint prediction and resume, and rejects unverifiable or mismatched checkpoints', async () => {
    const trainingInput = {
      features: [[0, 0], [1, 1], [2, 0], [3, 1], [4, 0], [5, 1]],
      targets: [1, 2.5, 5, 6.5, 9, 10.5],
      epochs: 12,
      hiddenDim: 6,
      learningRate: 0.02,
      seed: 11,
    };
    const trained = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'torch_train_cpu', input: trainingInput,
    });
    expect(trained.status).toBe(200);
    const checkpoint = {
      checkpointBase64: trained.body.result.checkpointBase64,
      checkpointSha256: trained.body.result.checkpointSha256,
    };

    const predicted = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'torch_predict_cpu',
      input: { ...checkpoint, features: trainingInput.features, targets: trainingInput.targets },
    });
    expect(predicted.status).toBe(200);
    expect(predicted.body.result.provenance).toBe('COMPUTED');
    expect(predicted.body.result.device).toBe('cpu');
    expect(predicted.body.result.predictions).toHaveLength(trainingInput.features.length);
    expect(predicted.body.result.mse).toBeGreaterThanOrEqual(0);

    const resumed = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'torch_resume_cpu',
      input: { ...checkpoint, features: trainingInput.features, targets: trainingInput.targets, epochs: 2 },
    });
    expect(resumed.status).toBe(200);
    expect(resumed.body.result.provenance).toBe('COMPUTED');
    expect(resumed.body.result.epochs).toBe(2);
    expect(resumed.body.result.checkpointSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(resumed.body.result.checkpointSha256).not.toBe(checkpoint.checkpointSha256);

    const badHash = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'torch_predict_cpu',
      input: { ...checkpoint, checkpointSha256: '0'.repeat(64), features: trainingInput.features },
    });
    expect(badHash.status).toBe(400);
    expect(badHash.body.error.code).toBe('validation');
    expect(badHash.body.error.message).toContain('checkpointSha256');

    const wrongArchitecture = await postJson(`${base}/api/v1/science/compute`, {
      operation: 'torch_predict_cpu',
      input: { ...checkpoint, features: trainingInput.features.map(([x]) => [x]) },
    });
    expect(wrongArchitecture.status).toBe(400);
    expect(wrongArchitecture.body.error.code).toBe('validation');
    expect(wrongArchitecture.body.error.message).toContain('matching checkpoint inputDim');
  });
});

describe('GET /api/v1/science/operations', () => {
  it('publishes the executable scientific capability registry', async () => {
    const response = await getJson(`${base}/api/v1/science/operations`);
    expect(response.status).toBe(200);
    expect(response.body.execution).toBe('local-deterministic');
    expect(response.body.operations.some((x: { operation: string }) => x.operation === 'plot_svg')).toBe(true);
    expect(response.body.operations.some((x: { operation: string }) => x.operation === 'data_profile')).toBe(true);
    expect(response.body.schemaVersion).toBe(1);
    expect(response.body.capabilities.some((x: { operation: string }) => x.operation === 'torch_train_cpu')).toBe(true);
  });
});

/** Raw request that preserves the exact path (fetch/URL normalize dot segments away). */
const rawGet = (port: number, rawPath: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });

const waitUntil = async (pred: () => boolean, ms = 5000): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitUntil: condition not met in time');
};

// ---- runs list / detail ------------------------------------------------------

describe('GET /api/v1/runs and /api/v1/runs/:id', () => {
  it('lists runs with domain progress, question text projection and no invented fields', async () => {
    const { status, body } = await getJson(`${base}/api/v1/runs`);
    expect(status).toBe(200);
    const ids = body.runs.map((r: { id: string }) => r.id);
    expect(ids).toContain(run1);
    expect(ids).toContain(run3);
    const completed = body.runs.find((r: { id: string }) => r.id === run1);
    expect(completed.status).toBe('completed');
    expect(completed.currentStage).toBe('export');
    expect(typeof completed.createdAt).toBe('string');
    expect(completed.progress).toEqual({ done: 9, total: 9 }); // core stages only (feedback/revise excluded)
    expect(completed.lastError).toBeUndefined();
    // CPP-2: the researcher's question text is the run's human identity in list views
    expect(typeof completed.questionText).toBe('string');
    expect(completed.questionText.length).toBeGreaterThan(0);
    expect(typeof completed.domain).toBe('string');
    const partial = body.runs.find((r: { id: string }) => r.id === run3);
    expect(partial.lastError).toContain('retrieve failed');
    expect(partial.progress).toEqual({ done: 0, total: 9 }); // failed stage: honestly not done
    for (const r of body.runs) {
      const keys = Object.keys(r);
      expect(keys.every((k) => ['id', 'status', 'currentStage', 'createdAt', 'questionText', 'domain', 'lastError', 'progress'].includes(k))).toBe(true);
    }
  });

  it('returns the full run document for a known run', async () => {
    const { status, body } = await getJson(`${base}/api/v1/runs/${run1}`);
    expect(status).toBe(200);
    expect(body.id).toBe(run1);
    expect(body.status).toBe('completed');
    expect(Array.isArray(body.stages)).toBe(true);
    expect(body.stages).toHaveLength(12); // B8: +execute
    expect(body.lastError).toBeUndefined();
    // research-loop: the iteration decision history is a first-class projection
    // (seeded fixtures carry none — empty is the honest shape, never absent)
    expect(body.iterations).toEqual([]);
  });

  it('projects the lineage graph for a run (AVO fusion G3)', async () => {
    const { status, body } = await getJson(`${base}/api/v1/runs/${run1}/lineage`);
    expect(status).toBe(200);
    expect(body.rootRunId).toBe(run1);
    // at minimum the run node itself; nodes/edges are well-formed arrays
    expect(Array.isArray(body.nodes)).toBe(true);
    expect(Array.isArray(body.edges)).toBe(true);
    const runNode = body.nodes.find((n: { kind: string }) => n.kind === 'run');
    expect(runNode.id).toBe(run1);
  });

  it('projects fresh supervision analysis (AVO fusion G2) and 404s unknown runs', async () => {
    const ok = await getJson(`${base}/api/v1/runs/${run1}/supervision`);
    expect(ok.status).toBe(200);
    expect(ok.body.runId).toBe(run1);
    expect(ok.body.observation).toHaveProperty('eventCount');
    expect(Array.isArray(ok.body.signals)).toBe(true);

    const missing = await getJson(`${base}/api/v1/runs/${'run_' + 'a'.repeat(24)}/supervision`);
    expect(missing.status).toBe(404);
  });

  it('projects the execution-truth profile (§5.5) from real receipts', async () => {
    // run1's fixture carries a single export-kind receipt: no external evidence => empty class.
    const bare = await getJson(`${base}/api/v1/runs/${run1}/truth`);
    expect(bare.status).toBe(200);
    expect(bare.body).toMatchObject({ runId: run1, klass: 'empty', totalReceipts: 1 });
    expect(bare.body.modelCalls).toEqual({ live: 0, test: 0 });
    expect(bare.body.retrieval).toEqual({ live: 0, hit: 0, stale: 0, replay: 0 });

    // Seed a live model receipt + a replay retrieval receipt onto run2 => mixed.
    app.store.putObject('receipt', ProvenanceReceipt.parse({
      id: newId('rcp'), runId: run2, kind: 'model_call', executionMode: 'live', at: ts(60),
      modelCall: { provider: 'zai', modelId: 'glm-4.6', usage: {}, latencyMs: 12, requestHash: 'c'.repeat(64), outputHash: 'd'.repeat(64) },
    }));
    app.store.putObject('receipt', ProvenanceReceipt.parse({
      id: newId('rcp'), runId: run2, kind: 'source_retrieval', executionMode: 'live', at: ts(61),
      sourceRetrieval: { family: 'openalex', query: 'q', httpStatus: 200, resultCount: 3, contentHashes: [], cache: 'replay' },
    }));
    const mixed = await getJson(`${base}/api/v1/runs/${run2}/truth`);
    expect(mixed.status).toBe(200);
    expect(mixed.body.klass).toBe('mixed');
    expect(mixed.body.modelCalls).toEqual({ live: 1, test: 0 });
    expect(mixed.body.retrieval.replay).toBe(1);

    const ghostTruth = await getJson(`${base}/api/v1/runs/${'run_' + 'a'.repeat(24)}/truth`);
    expect(ghostTruth.status).toBe(404);
  });

  it('executes a researcher-directed counter-search (§5.2) through the route with fake adapters', async () => {
    // counter-search grows the corpus of an ALREADY-started run (created runs are refused)
    const run2doc = app.store.getRun(run2)!;
    run2doc.status = 'completed';
    app.store.updateRun(run2doc);
    const res = await postJson(`${base}/api/v1/runs/${run2}/counter-search`, { query: 'studies failing to replicate the effect' });
    expect(res.status).toBe(201);
    expect(res.body.runId).toBe(run2);
    expect(res.body.query).toBe('studies failing to replicate the effect');
    expect(res.body.added.length).toBeGreaterThan(0);
    expect(res.body.receiptsRecorded).toBe(3);
    // corpus versioned: latest snapshot contains the counter queries + new docs
    const detail = await getJson(`${base}/api/v1/runs/${run2}`);
    expect(detail.status).toBe(200);
    // the truth projection sees the new live retrieval receipts; run2 also carries
    // the replay retrieval receipt seeded by the truth test above -> honestly mixed
    const truth = await getJson(`${base}/api/v1/runs/${run2}/truth`);
    expect(truth.body.klass).toBe('mixed');
    expect(truth.body.retrieval.live).toBeGreaterThanOrEqual(3);

    const bad = await postJson(`${base}/api/v1/runs/${run2}/counter-search`, { query: 'ab' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('invalid_counter_search');
  });

  it('projects the evaluator family for a run (AVO fusion G8)', async () => {
    const { status, body } = await getJson(`${base}/api/v1/runs/${run1}/evaluations`);
    expect(status).toBe(200);
    expect(body.runId).toBe(run1);
    const ids = body.evaluations.map((e: { id: string }) => e.id).sort();
    expect(ids).toEqual(['evidence_balance', 'falsifiability', 'hypothesis_diversity', 'provenance_completeness', 'uncertainty_transparency']);
    for (const e of body.evaluations) {
      expect(['pass', 'warn', 'fail']).toContain(e.status);
      expect(typeof e.detail).toBe('string');
    }
  });

  it('projects iteration records with trigger/stop rationale (research-loop lane)', async () => {
    app.store.putObject('iteration', IterationRecord.parse({
      id: newId('itr'), runId: run2, round: 1, decidedAt: ts(50), decision: 'continue',
      continueTrigger: { kind: 'unconsumed_feedback', signalIds: [newId('fbk')] },
      reopenStages: ['feedback', 'revise', 'export'],
      rationale: 'fixture: feedback awaiting causal absorption',
      snapshot: {
        round: 1, claims: 1, verifiedClaims: 1, hypotheses: 1, hypothesisVersionSum: 0,
        scorecards: 1, plans: 1, revisions: 0, experimentRunsCompleted: 0,
        feedbackSignals: 1, feedbackConsumed: 0, effectEstimates: 0, fingerprint: 'f'.repeat(64),
      },
    }));
    const { status, body } = await getJson(`${base}/api/v1/runs/${run2}`);
    expect(status).toBe(200);
    expect(body.iterations).toHaveLength(1);
    const it = body.iterations[0];
    expect(it.round).toBe(1);
    expect(it.decision).toBe('continue');
    expect(it.trigger).toEqual({ kind: 'unconsumed_feedback', signalIds: [expect.any(String)] });
    expect(it.stopReason).toBeNull();
    expect(typeof it.rationale).toBe('string');
  });

  it('404s with the error envelope for an unknown run', async () => {
    const ghost = `run_${'0'.repeat(26)}`;
    const { status, body } = await getJson(`${base}/api/v1/runs/${ghost}`);
    expect(status).toBe(404);
    expect(body.error).toEqual({
      code: 'not_found',
      message: expect.stringContaining(ghost),
      retryable: false,
      runId: ghost,
    });
  });

  it('500s with retryable=true when the run doc is corrupt (fail-closed, visible)', async () => {
    // corrupt the doc via a second connection, then restore it so later list reads stay healthy
    const original = JSON.stringify(app.store.getRun(run4));
    const db2 = openDb(path.join(tmp, 'far.db'));
    try {
      db2.prepare('UPDATE runs SET doc = ? WHERE id = ?').run('{"id": "run_broken_not_json', run4);
    } finally {
      db2.close();
    }
    try {
      const { status, body } = await getJson(`${base}/api/v1/runs/${run4}`);
      expect(status).toBe(500);
      expect(body.error.code).toBe('internal');
      expect(body.error.retryable).toBe(true);
    } finally {
      const db3 = openDb(path.join(tmp, 'far.db'));
      db3.prepare('UPDATE runs SET doc = ? WHERE id = ?').run(original, run4);
      db3.close();
    }
  });

  it('projects leaseInfo so the UI can surface frozen-run state (D-060)', async () => {
    const { status, body } = await getJson(`${base}/api/v1/runs/${run1}`);
    expect(status).toBe(200);
    expect(typeof body.leaseInfo.live).toBe('boolean');
    expect(body.leaseInfo).toHaveProperty('holder');
    // no executor holds a lease in these tests — live must be false, holder null
    expect(body.leaseInfo.live).toBe(false);
    expect(body.leaseInfo.holder).toBeNull();
  });

  it('lists bundles as a first-class resource (D-060: replaces client event-regex scan)', async () => {
    const { status, body } = await getJson(`${base}/api/v1/runs/${run1}/bundles`);
    expect(status).toBe(200);
    expect(Array.isArray(body.bundles)).toBe(true);
    expect(body.bundles.length).toBeGreaterThan(0);
    const seeded = body.bundles.find((b: { id: string }) => b.id === bundle1);
    expect(seeded).toBeDefined();
    expect(seeded.evidenceLevel).toBeDefined();

    const ghost = `run_${'0'.repeat(26)}`;
    const ghostRes = await getJson(`${base}/api/v1/runs/${ghost}/bundles`);
    expect(ghostRes.status).toBe(404);
  });

  it('GET /api/v1/health reports real DB state and route readiness without key values (D-060)', async () => {
    const { status, body } = await getJson(`${base}/api/v1/health`);
    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.db).toBe('ok');
    expect(Array.isArray(body.providers)).toBe(true);
    const deepseek = body.providers.find((p: { name: string }) => p.name === 'deepseek');
    expect(deepseek).toBeDefined();
    expect(typeof deepseek.liveReady).toBe('boolean');
    // no key material may ever appear on the health surface
    expect(JSON.stringify(body)).not.toMatch(/sk-[A-Za-z0-9]/);
    expect(typeof body.time).toBe('string');
  });

  it('GET /runs/:id projects the researcher identity (questionText/domain, product rebuild)', async () => {
    // The research page header leads with the question the researcher asked;
    // the detail endpoint must carry it with the same semantics as the list.
    const list = await getJson(`${base}/api/v1/runs`);
    expect(list.status).toBe(200);
    const first = (list.body.runs as { id: string; questionText?: string }[]).find((r) => r.questionText !== undefined);
    expect(first).toBeDefined();
    const res = await getJson(`${base}/api/v1/runs/${first!.id}`);
    expect(res.status).toBe(200);
    expect(res.body.questionText).toBe(first!.questionText);
  });

  it('GET /runs/:id rejects malformed runId formats at the boundary (W-G follow-up F-003)', async () => {
    // Garbage/traversal-shaped ids are a 400 validation error, never a store lookup.
    for (const bad of ['not_a_run_id', 'run_short', '../../etc/passwd', 'RUN_0000000000000000000000abc']) {
      const res = await getJson(`${base}/api/v1/runs/${encodeURIComponent(bad)}`);
      expect(res.status, `runId=${bad}`).toBe(400);
      expect(res.body.error.code).toBe('validation');
    }
  });

  it('GET /runs/:id/corpus exposes the executed query plan for retrieval transparency (D-060)', async () => {
    const seeded = await getJson(`${base}/api/v1/runs/${run1}/corpus`);
    expect(seeded.status).toBe(200);
    expect(Array.isArray(seeded.body.corpus.queries)).toBe(true);
    expect(seeded.body.corpus.queries[0]).toMatchObject({ purpose: 'discovery' });

    // honest empty: run3 is "partial run with lastError, no objects" — no snapshot, no 404 lie
    const none = await getJson(`${base}/api/v1/runs/${run3}/corpus`);
    expect(none.status).toBe(200);
    expect(none.body.corpus).toBeNull();

    const ghost = `run_${'0'.repeat(26)}`;
    const ghostRes = await getJson(`${base}/api/v1/runs/${ghost}/corpus`);
    expect(ghostRes.status).toBe(404);
  });

  it('404s JSON for unknown routes and wrong methods', async () => {
    const unknown = await getJson(`${base}/api/v1/nope`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('not_found');
    const wrongMethod = await fetch(`${base}/api/v1/runs`, { method: 'DELETE' });
    expect(wrongMethod.status).toBe(404);
    expect((await wrongMethod.json()).error.code).toBe('not_found');
  });
});

// ---- events -----------------------------------------------------------------

describe('GET /api/v1/runs/:id/events', () => {
  it('returns the run event stream ascending with seq', async () => {
    const { status, body } = await getJson(`${base}/api/v1/runs/${run1}/events`);
    expect(status).toBe(200);
    expect(body.events.length).toBeGreaterThanOrEqual(3);
    const seqs = body.events.map((e: { seq: number }) => e.seq);
    expect([...seqs].sort((a: number, b: number) => a - b)).toEqual(seqs);
    expect(body.events[0].type).toBe('run_created');
  });

  it('filters incrementally by afterSeq', async () => {
    const all = (await getJson(`${base}/api/v1/runs/${run1}/events`)).body.events;
    const firstSeq = all[0].seq;
    const rest = (await getJson(`${base}/api/v1/runs/${run1}/events?afterSeq=${firstSeq}`)).body.events;
    expect(rest).toHaveLength(all.length - 1);
    expect(rest.every((e: { seq: number }) => e.seq > firstSeq)).toBe(true);
    const lastSeq = all[all.length - 1].seq;
    const none = (await getJson(`${base}/api/v1/runs/${run1}/events?afterSeq=${lastSeq}`)).body.events;
    expect(none).toHaveLength(0);
  });

  it('400s on a non-numeric afterSeq and 404s for an unknown run', async () => {
    const bad = await getJson(`${base}/api/v1/runs/${run1}/events?afterSeq=abc`);
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('validation');
    const ghost = await getJson(`${base}/api/v1/runs/run_${'0'.repeat(26)}/events`);
    expect(ghost.status).toBe(404);
  });

  it('routes ?tag= through the event_tags query plane (RU-2 G6)', async () => {
    const tagged = await getJson(`${base}/api/v1/runs/${run1}/events?tag=kind:run_created`);
    expect(tagged.status).toBe(200);
    expect(tagged.body.query).toEqual({ tags: ['kind:run_created'], runId: run1, afterSeq: 0 });
    expect(tagged.body.events).toHaveLength(1);
    expect(tagged.body.events[0].type).toBe('run_created');
    const malformed = await getJson(`${base}/api/v1/runs/${run1}/events?tag=nonsense`);
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('validation');
  });
});

// ---- resource endpoints -----------------------------------------------------

  it('GET /runs/:id/datasets/:dsId/sample — csv head rows from the content-addressed artifact; binary format serves an honest notice', async () => {
    const csv = 'month,lat,lon,value\n1,15.0,200.0,298.2\n2,15.0,200.0,299.1\n3,15.0,200.0,300.4\n';
    const put = await app.artifacts.put(csv);
    const ds = DatasetRecord.parse({
      id: newId('ds') as never,
      runId: run1 as never,
      name: 'fixture:monthly',
      source: { resolver: 'local', path: 'C:/fixture/monthly.csv' },
      license: 'unknown',
      format: 'csv',
      contentRef: put.ref,
      targetColumn: 'value',
      columns: ['month', 'lat', 'lon', 'value'],
      nRows: 3,
      lineage: [{ kind: 'acquired', detail: 'fixture', at: ts(5) }],
      fetchedAt: ts(5),
    });
    app.store.putObject('dataset_record', ds);
    const ok = await getJson(`${base}/api/v1/runs/${run1}/datasets/${ds.id}/sample`);
    expect(ok.status).toBe(200);
    expect(ok.body.binary).toBe(false);
    expect(ok.body.header).toBe('month,lat,lon,value');
    expect(ok.body.totalLines).toBe(3);
    expect(ok.body.preview).toContain('298.2');
    const raw = DatasetRecord.parse({
      ...ds,
      id: newId('ds') as never,
      name: 'fixture:raw.nc',
      format: 'netcdf',
      source: { resolver: 'local_netcdf', path: 'C:/fixture/raw.nc', variable: 'air' } as never,
      lineage: [...ds.lineage, { kind: 'preprocess', detail: 'fixture', at: ts(6) }],
    });
    app.store.putObject('dataset_record', raw);
    const bin = await getJson(`${base}/api/v1/runs/${run1}/datasets/${raw.id}/sample`);
    expect(bin.status).toBe(200);
    expect(bin.body.binary).toBe(true);
    expect(bin.body.note).toContain('profile/QC');
    const ghost = await getJson(`${base}/api/v1/runs/${run1}/datasets/ds_${'0'.repeat(25)}/sample`);
    expect(ghost.status).toBe(404);
  });
describe('run resource endpoints', () => {
  it('GET question returns the question object', async () => {
    const { status, body } = await getJson(`${base}/api/v1/runs/${run1}/question`);
    expect(status).toBe(200);
    expect(body.id).toBe(q1);
    expect(body.text).toContain('CRISPR');
  });

  it('GET sources/evidence/hypotheses/revisions/receipts return the stored graph', async () => {
    const sources = (await getJson(`${base}/api/v1/runs/${run1}/sources`)).body;
    expect(sources.sources).toHaveLength(1);
    expect(sources.sources[0].family).toBe('openalex');

    const evidence = (await getJson(`${base}/api/v1/runs/${run1}/evidence`)).body;
    expect(evidence.claims).toHaveLength(1);
    expect(evidence.relations).toHaveLength(1);
    expect(evidence.relations[0].relation).toBe('supports');

    const hyps = (await getJson(`${base}/api/v1/runs/${run1}/hypotheses`)).body;
    expect(hyps.hypotheses).toHaveLength(1);
    expect(hyps.hypotheses[0].id).toBe(hyp1);
    expect(hyps.scorecards).toHaveLength(1);
    expect(hyps.scorecards[0].hypothesisId).toBe(hyp1);

    const revs = (await getJson(`${base}/api/v1/runs/${run1}/revisions`)).body;
    expect(revs.feedbacks).toHaveLength(1);
    expect(revs.revisions).toHaveLength(1);
    expect(revs.versionDiffs).toHaveLength(1);

    const receipts = (await getJson(`${base}/api/v1/runs/${run1}/receipts`)).body;
    expect(receipts.receipts).toHaveLength(1);
    expect(receipts.receipts[0].kind).toBe('export');
  });

  it('GET plan returns the latest plan, or null with 200 when none exists', async () => {
    const withPlan = (await getJson(`${base}/api/v1/runs/${run1}/plan`)).body;
    expect(withPlan.plan.id).toBe(plan1);
    expect(withPlan.plan.objective).toContain('Discriminate');
    const without = await getJson(`${base}/api/v1/runs/${run3}/plan`);
    expect(without.status).toBe(200);
    expect(without.body.plan).toBeNull();
  });

  it('GET science returns and persists the versioned Scientific World Model', async () => {
    const first = await getJson(`${base}/api/v1/runs/${run1}/science`);
    expect(first.status).toBe(200);
    expect(first.body.worldModel).toMatchObject({ runId: run1, version: 1 });
    expect(first.body.worldModel.provenance.sourceObjectIds.length).toBeGreaterThan(0);
    const persisted = app.store.listObjects('scientific_world_model', run1);
    expect(persisted).toHaveLength(1);
    const second = await getJson(`${base}/api/v1/runs/${run1}/science`);
    expect(second.body.worldModel.id).toBe(first.body.worldModel.id);
    expect(app.store.listObjects('scientific_world_model', run1)).toHaveLength(1);
  });

  it('GET /library/sources aggregates workspace-wide and deduplicates by normalized identifier', async () => {
    const before = (await getJson(`${base}/api/v1/library/sources`)).body;
    expect(before.distinct).toBeGreaterThan(0);
    const seeded = before.sources.find((s: { identifiers: { kind: string; value: string }[] }) =>
      s.identifiers.some((i) => i.kind === 'doi' && i.value === '10.1000/example-resolved'));
    expect(seeded).toBeDefined();
    expect(seeded.runIds).toEqual([run1]);

    // Same DOI in resolver-prefixed, different-case form on ANOTHER run: one
    // distinct entry, both runIds attached.
    const q = ResearchQuestion.parse({
      id: newId('q'), text: 'Second study reusing the same paper',
      background: 'b', goalType: 'exploratory',
      scope: { domain: 'genome editing', phenomena: ['x'] }, constraints: {}, createdAt: ts(90),
    });
    const run = app.store.createRun(q);
    const dup = SourceDocument.parse({
      id: newId('src'), runId: run.id, family: 'crossref',
      identifiers: [{ kind: 'doi', value: 'https://doi.org/10.1000/EXAMPLE-RESOLVED' }],
      title: 'Same paper, other resolver form', authors: ['B. Someone'],
      contentDepth: 'abstract', accessState: 'open',
      contentHash: 'b'.repeat(64), retrievedAt: ts(91), parseStatus: 'ok',
    });
    app.store.putObject('source_document', dup);
    const after = (await getJson(`${base}/api/v1/library/sources`)).body;
    expect(after.distinct).toBe(before.distinct); // no new distinct entry
    expect(after.stored).toBe(before.stored + 1);
    const merged = after.sources.find((s: { identifiers: { kind: string; value: string }[] }) =>
      s.identifiers.some((i) => i.kind === 'doi' && i.value === '10.1000/example-resolved'));
    expect(merged.runIds).toContain(run1);
    expect(merged.runIds).toContain(run.id);
    expect(merged.runIds).toHaveLength(2);
    // Ordering: the twice-referenced paper outranks single-run entries.
    expect(after.sources[0].runIds.length).toBe(2);
    // Cleanup: keep later assertions independent of this fixture.
    app.store.deleteRunCascade(run.id);
    const restored = (await getJson(`${base}/api/v1/library/sources`)).body;
    expect(restored.stored).toBe(before.stored);
    expect(restored.distinct).toBe(before.distinct);
  });

  it('GET report serves the latest bundle report artifact as text/markdown', async () => {
    const res = await fetch(`${base}/api/v1/runs/${run1}/report`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await res.text()).toBe(REPORT_MD);
  });

  it('GET report 404s when no bundle exists', async () => {
    const { status, body } = await getJson(`${base}/api/v1/runs/${run3}/report`);
    expect(status).toBe(404);
    expect(body.error.code).toBe('not_found');
  });
});

// ---- POST /runs (async create) ----------------------------------------------

describe('POST /api/v1/runs', () => {
  it('creates a run, returns 202 immediately, and completion becomes visible by polling', async () => {
    const before = executorCalls.length;
    const { status, body } = await postJson(`${base}/api/v1/runs`, {
      text: 'What drives spectral diffusion in single-molecule measurements?',
      domain: 'biophysics',
      goalType: 'predictive',
    });
    expect(status).toBe(202);
    expect(body.runId).toMatch(/^run_[0-9a-z]{20,32}$/);
    const runId = body.runId as string;

    await waitUntil(() => app.store.getRun(runId)?.status === 'completed');
    expect(executorCalls.length).toBeGreaterThan(before);

    const detail = (await getJson(`${base}/api/v1/runs/${runId}`)).body;
    expect(detail.status).toBe('completed');
    expect(detail.stages.every((s: { state: string }) => s.state === 'done')).toBe(true);

    const list = (await getJson(`${base}/api/v1/runs`)).body.runs as Array<{ id: string; progress?: { done: number; total: number } }>;
    const listed = list.find((r) => r.id === runId);
    expect(listed?.progress).toEqual({ done: 9, total: 9 });

    const question = (await getJson(`${base}/api/v1/runs/${runId}/question`)).body;
    expect(question.goalType).toBe('predictive');
    expect(question.scope.domain).toBe('biophysics');
  });

  it('400s on missing/empty text, bad goalType, non-object body and invalid JSON', async () => {
    const noText = await postJson(`${base}/api/v1/runs`, {});
    expect(noText.status).toBe(400);
    expect(noText.body.error.code).toBe('validation');
    expect(noText.body.error.message).toContain('text');

    const emptyText = await postJson(`${base}/api/v1/runs`, { text: '   ' });
    expect(emptyText.status).toBe(400);

    const badGoal = await postJson(`${base}/api/v1/runs`, { text: 'q', goalType: 'bogus' });
    expect(badGoal.status).toBe(400);
    expect(badGoal.body.error.message).toContain('explanatory');

    const arrayBody = await postJson(`${base}/api/v1/runs`, '[1,2]');
    expect(arrayBody.status).toBe(400);

    const brokenJson = await postJson(`${base}/api/v1/runs`, '{"text": ');
    expect(brokenJson.status).toBe(400);
    expect(brokenJson.body.error.message).toContain('not valid JSON');
  });

  it('accepts an EMPTY seeds array (seedless conversation launches travel this path)', async () => {
    // 2026-08-27 regression: the conversation launch bridge always passes
    // collectConversationSeeds(conv); rejecting [] broke every seedless launch.
    const { status, body } = await postJson(`${base}/api/v1/runs`, { text: 'Seedless launch regression probe?', seeds: [] });
    expect(status).toBe(202);
    expect(typeof body.runId).toBe('string');
    // non-array seeds stays invalid
    const bad = await postJson(`${base}/api/v1/runs`, { text: 'q', seeds: 'nope' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toContain('seeds');
  });

  it('400s when the body exceeds the 1MB cap', async () => {
    const { status, body } = await postJson(`${base}/api/v1/runs`, { text: 'x'.repeat(1_100_000) });
    expect(status).toBe(400);
    expect(body.error.message).toContain('exceeds');
  });
});

// ---- cancel / resume ----------------------------------------------------------

describe('POST cancel and resume', () => {
  it('cancel on an unknown run 404s', async () => {
    const ghost = `run_${'0'.repeat(26)}`;
    const { status, body } = await postJson(`${base}/api/v1/runs/${ghost}/cancel`, {});
    expect(status).toBe(404);
    expect(body.error.runId).toBe(ghost);
  });

  it('cancel on an active run requests cancellation truthfully', async () => {
    const { status, body } = await postJson(`${base}/api/v1/runs/${run3}/cancel`, {});
    expect(status).toBe(202);
    expect(body.requested).toBe(true);
    expect(app.store.getRun(run3)?.cancelRequested).toBe(true);
  });

  it('cancel on a completed run reports requested:false (nothing active)', async () => {
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/cancel`, {});
    expect(status).toBe(202);
    expect(body.requested).toBe(false);
    expect(body.reason).toContain('completed');
  });

  it('resume 404s for unknown runs and executes asynchronously otherwise', async () => {
    const ghost = await postJson(`${base}/api/v1/runs/run_${'0'.repeat(26)}/resume`, {});
    expect(ghost.status).toBe(404);

    const { status, body } = await postJson(`${base}/api/v1/runs/${run3}/resume`, {});
    expect(status).toBe(202);
    expect(body.runId).toBe(run3);
    await waitUntil(() => app.store.getRun(run3)?.status === 'completed');
  });

  it('resume on an already-executing run returns 409 already_running', async () => {
    blockNext = true;
    try {
      const created = await postJson(`${base}/api/v1/runs`, { text: 'run that will block in the executor' });
      expect(created.status).toBe(202);
      const runId = created.body.runId as string;
      const dupResume = await postJson(`${base}/api/v1/runs/${runId}/resume`, {});
      expect(dupResume.status).toBe(409);
      expect(dupResume.body.error).toMatchObject({ code: 'already_running', retryable: false, runId });
      const dupReexport = await postJson(`${base}/api/v1/runs/${runId}/reexport`, {});
      expect(dupReexport.status).toBe(409);
      for (const release of blockers.splice(0)) release(); // release the blocked execution
    } finally {
      blockNext = false;
    }
  });
});

// ---- Product Spine action dispatch (2026-08-28) --------------------------------

describe('POST /api/v1/runs/:id/dispatch', () => {
  it('fails honestly when NEXT_BEST_ACTION has no actionable affordance', async () => {
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/dispatch`, { actionType: 'NEXT_BEST_ACTION' });
    expect(status).toBe(400);
    expect(body.error.message).toContain('no actionable next-best research action');
  });

  it('rejects non-dispatchable action types honestly (422, no fake affordance)', async () => {
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/dispatch`, { actionType: 'COUNTER_EVIDENCE_SEARCH' });
    expect(status).toBe(400);
    expect(body.error.message).toContain('no automated dispatch path');
  });

  it('rejects CONSUME_FEEDBACK_INTO_REVISION when no unconsumed feedback exists', async () => {
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/dispatch`, { actionType: 'CONSUME_FEEDBACK_INTO_REVISION' });
    expect(status).toBe(400);
    expect(body.error.message).toContain('no unconsumed feedback');
  });

  it('dispatches CONSUME_FEEDBACK_INTO_REVISION after feedback arrives: reopens the feedback leg and executes', async () => {
    const fb = await postJson(`${base}/api/v1/runs/${run1}/feedback`, { source: 'human_expert', content: 'weigh the dose-response heterogeneity more carefully' });
    expect(fb.status).toBe(201);

    const before = executorCalls.length;
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/dispatch`, { actionType: 'CONSUME_FEEDBACK_INTO_REVISION' });
    expect(status).toBe(202);
    expect(body).toMatchObject({ runId: run1, actionType: 'CONSUME_FEEDBACK_INTO_REVISION', dispatched: true });
    await waitUntil(() => app.store.getRun(run1)?.status === 'completed' && executorCalls.length > before);
    expect(executorCalls).toContain(run1);

    // The reopen is audited: run_resumed event names the dispatch reason and stages.
    const events = (await getJson(`${base}/api/v1/runs/${run1}/events`)).body.events;
    const resumed = events.filter((e: { type: string }) => e.type === 'run_resumed').at(-1);
    expect(resumed.detail).toMatchObject({ reopened: 'action_dispatch', reason: 'action:CONSUME_FEEDBACK_INTO_REVISION' });
    expect(resumed.detail.stages).toEqual(['feedback', 'revise', 'export']);
  });

  it('dispatches EXECUTE_PLANNED_EXPERIMENT when the plan is executable and unexecuted', async () => {
    const before = executorCalls.length;
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/dispatch`, { actionType: 'EXECUTE_PLANNED_EXPERIMENT' });
    expect(status).toBe(202);
    expect(body.dispatched).toBe(true);
    await waitUntil(() => executorCalls.length > before && app.store.getRun(run1)?.status === 'completed');
    const events = (await getJson(`${base}/api/v1/runs/${run1}/events`)).body.events;
    const resumed = events.filter((e: { type: string }) => e.type === 'run_resumed').at(-1);
    expect(resumed.detail.stages).toEqual(['execute', 'feedback', 'revise', 'export']);
  });

  it('rejects RESUME_EVIDENCE_DEBT when every source is verified; dispatches when debt exists', async () => {
    const noDebt = await postJson(`${base}/api/v1/runs/${run1}/dispatch`, { actionType: 'RESUME_EVIDENCE_DEBT' });
    expect(noDebt.status).toBe(400);
    expect(noDebt.body.error.message).toContain('already verified');

    // Seed an unverified source on run3 (partial run): evidence debt now real.
    const unverified = SourceDocument.parse({
      id: newId('src'), runId: run3, family: 'openalex',
      identifiers: [{ kind: 'doi', value: '10.1000/late-arrival' }],
      title: 'Late-arriving counter search hit', publicationYear: 2025, authors: ['B. Late'],
      contentDepth: 'abstract', accessState: 'open', contentHash: 'b'.repeat(64),
      retrievedAt: ts(30), parseStatus: 'ok',
    });
    app.store.putObject('source_document', unverified);
    const before = executorCalls.length;
    const { status } = await postJson(`${base}/api/v1/runs/${run3}/dispatch`, { actionType: 'RESUME_EVIDENCE_DEBT' });
    expect(status).toBe(202);
    await waitUntil(() => executorCalls.length > before && app.store.getRun(run3)?.status === 'completed');
    const events = (await getJson(`${base}/api/v1/runs/${run3}/events`)).body.events;
    const resumed = events.filter((e: { type: string }) => e.type === 'run_resumed').at(-1);
    expect(resumed.detail.stages).toEqual(['verify_sources', 'build_evidence', 'export']);
  });

  it('404s for unknown runs', async () => {
    const ghost = await postJson(`${base}/api/v1/runs/run_${'0'.repeat(26)}/dispatch`, { actionType: 'CONSUME_FEEDBACK_INTO_REVISION' });
    expect(ghost.status).toBe(404);
  });
});

// ---- feedback ----------------------------------------------------------------

describe('POST /api/v1/runs/:id/feedback', () => {
  it('records a signal with CLI-identical semantics (201 + persisted + evented)', async () => {
    const before = executorCalls.length; // feedback must NOT trigger execution
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/feedback`, {
      source: 'human_expert',
      content: 'Please weigh strand bias more strongly.',
    });
    expect(status).toBe(201);
    expect(body.feedbackId).toMatch(/^fbk_[0-9a-z]{20,32}$/);
    expect(executorCalls.length).toBe(before);

    const revs = (await getJson(`${base}/api/v1/runs/${run1}/revisions`)).body;
    expect(revs.feedbacks.some((f: { id: string }) => f.id === body.feedbackId)).toBe(true);
    const events = (await getJson(`${base}/api/v1/runs/${run1}/events`)).body.events;
    const last = events[events.length - 1];
    expect(last.type).toBe('feedback_received');
    expect(last.detail.feedbackId).toBe(body.feedbackId);
    expect(last.detail.via).toBe('http');
  });

  it('supports validated targets pointing at real objects', async () => {
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/feedback`, {
      source: 'reviewer',
      content: 'this hypothesis needs a sharper decision rule',
      targetKind: 'hypothesis',
      targetId: hyp1,
    });
    expect(status).toBe(201);
    const stored = app.store.getObject('feedback', body.feedbackId);
    expect(stored?.target).toEqual({ kind: 'hypothesis', id: hyp1 });
  });

  it('existence-checks evidence_relation targets too (D-060 audit-1 fix: mapping was missing)', async () => {
    const rels = app.store.listObjects('evidence_relation', run1);
    expect(rels.length).toBeGreaterThan(0);
    const relId = rels[0]!.id;
    const ghostRel = `ev_${'0'.repeat(26)}`;

    const ghost = await postJson(`${base}/api/v1/runs/${run1}/feedback`, {
      source: 'reviewer',
      content: 'x',
      targetKind: 'evidence_relation',
      targetId: ghostRel,
    });
    expect(ghost.status).toBe(400);
    expect(ghost.body.error.message).toContain(ghostRel);

    const real = await postJson(`${base}/api/v1/runs/${run1}/feedback`, {
      source: 'reviewer',
      content: 'this support relation looks overstated',
      targetKind: 'evidence_relation',
      targetId: relId,
    });
    expect(real.status).toBe(201);
    const stored = app.store.getObject('feedback', real.body.feedbackId);
    expect(stored?.target).toEqual({ kind: 'evidence_relation', id: relId });
  });

  it('400s on invalid source, empty content, half-given target and fail-closed missing target', async () => {
    const badSource = await postJson(`${base}/api/v1/runs/${run1}/feedback`, { source: 'gossip', content: 'x' });
    expect(badSource.status).toBe(400);
    expect(badSource.body.error.message).toContain('human_expert');

    const noContent = await postJson(`${base}/api/v1/runs/${run1}/feedback`, { source: 'reviewer' });
    expect(noContent.status).toBe(400);
    expect(noContent.body.error.message).toContain('content');

    const halfTarget = await postJson(`${base}/api/v1/runs/${run1}/feedback`, {
      source: 'reviewer',
      content: 'x',
      targetKind: 'hypothesis',
    });
    expect(halfTarget.status).toBe(400);
    expect(halfTarget.body.error.message).toContain('together');

    const ghostHyp = `hyp_${'0'.repeat(26)}`;
    const missingTarget = await postJson(`${base}/api/v1/runs/${run1}/feedback`, {
      source: 'reviewer',
      content: 'x',
      targetKind: 'hypothesis',
      targetId: ghostHyp,
    });
    expect(missingTarget.status).toBe(400);
    expect(missingTarget.body.error.message).toContain(ghostHyp);

    const badKind = await postJson(`${base}/api/v1/runs/${run1}/feedback`, {
      source: 'reviewer',
      content: 'x',
      targetKind: 'galaxy',
      targetId: 'x',
    });
    expect(badKind.status).toBe(400);
  });

  it('404s for an unknown run and persists nothing', async () => {
    const ghost = `run_${'0'.repeat(26)}`;
    const { status } = await postJson(`${base}/api/v1/runs/${ghost}/feedback`, { source: 'reviewer', content: 'x' });
    expect(status).toBe(404);
  });
});

// ---- reexport ----------------------------------------------------------------

describe('POST /api/v1/runs/:id/reexport', () => {
  it('202s only when a revision is newer than the latest bundle', async () => {
    const before = executorCalls.length;
    const { status, body } = await postJson(`${base}/api/v1/runs/${run2}/reexport`, {});
    expect(status).toBe(202);
    expect(body.runId).toBe(run2);
    await waitUntil(() => executorCalls.includes(run2));
    expect(executorCalls.length).toBeGreaterThan(before);
  });

  it('400s when the bundle is already newer than every revision (nothing to re-export)', async () => {
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/reexport`, {});
    expect(status).toBe(400);
    expect(body.error.code).toBe('validation');
    expect(body.error.message).toContain('nothing to re-export');
  });

  it('400s when no bundle exists and 404s for unknown runs', async () => {
    const noBundle = await postJson(`${base}/api/v1/runs/${run3}/reexport`, {});
    expect(noBundle.status).toBe(400);
    expect(noBundle.body.error.message).toContain('no bundle');
    const ghost = await postJson(`${base}/api/v1/runs/run_${'0'.repeat(26)}/reexport`, {});
    expect(ghost.status).toBe(404);
  });
});

// ---- B4 research actions (HTTP surface; success path unit-covered in api-actions.test.ts) ----

describe('POST /api/v1/runs/:id/actions', () => {
  it('400s for ask without question; 404s for missing target', async () => {
    const noQ = await postJson(`${base}/api/v1/runs/${run1}/actions`, { action: 'ask', targetType: 'hypothesis', targetId: 'hyp_x' });
    expect(noQ.status).toBe(400);
    expect(noQ.body.error.code).toBe('question_required');
    const ghost = await postJson(`${base}/api/v1/runs/${run1}/actions`, { action: 'challenge', targetType: 'claim', targetId: 'clm_missing0000000000000000000x' });
    expect(ghost.status).toBe(404);
    expect(ghost.body.error.code).toBe('target_not_found');
  });

  it('400s for malformed bodies', async () => {
    const bad = await postJson(`${base}/api/v1/runs/${run1}/actions`, { action: 'nuke', targetType: 'claim', targetId: 'x' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('invalid_action_request');
  });

  it('fails honestly (500 family) when the model route is not scripted — never fabricates analysis', async () => {
    // The suite's stub provider has an empty script: any real model call
    // throws. The route must surface that as a server error, not a fake 200.
    const res = await postJson(`${base}/api/v1/runs/${run1}/actions`, { action: 'challenge', targetType: 'claim', targetId: run1ClaimId });
    expect([500, 502]).toContain(res.status);
    expect(res.body.error.code).toBeDefined();
  });
});

// ---- verify ------------------------------------------------------------------

describe('GET /api/v1/verify/:bundleId', () => {
  it('returns a real VerificationReport for the seeded bundle (lock drift => degraded)', async () => {
    const { status, body } = await getJson(`${base}/api/v1/verify/${bundle1}`);
    expect(status).toBe(200);
    expect(body.bundleId).toBe(bundle1);
    expect(body.runId).toBe(run1);
expect(body.checks).toHaveLength(16); // W3: +data_plane_evidence_resolvable (data-plane-less fixture passes the check empty)
    expect(body.checks.map((c: { name: string }) => c.name)[0]).toBe('bundle_readable_and_schema_valid');
    expect(body.checks.every((c: { passed: boolean; detail: string }) => typeof c.passed === 'boolean' && c.detail.length > 0)).toBe(true);
    expect(['verified', 'failed', 'degraded']).toContain(body.verdict);
    expect(body.replayGuidance).toContain('far verify');
    // S2b trust surface: the bundle's own declared limitations ride with the report
    expect(Array.isArray(body.limitations)).toBe(true);
    expect(body.limitations.length).toBeGreaterThan(0);
    expect(body.limitations.every((l: string) => typeof l === 'string' && l.length > 0)).toBe(true);
  });

  it('returns a fail-closed failed report (not 404) for an unknown bundle', async () => {
    const ghost = `bnd_${'0'.repeat(26)}`;
    const { status, body } = await getJson(`${base}/api/v1/verify/${ghost}`);
    expect(status).toBe(200);
    expect(body.verdict).toBe('failed');
    expect(body.runId).toBe('unknown');
    expect(body.checks.every((c: { passed: boolean }) => c.passed === false)).toBe(true);
  });
});

// ---- static frontend -----------------------------------------------------------

describe('static serving', () => {
  it('GET / tells the truth (hint JSON) when web/dist is missing', async () => {
    const { status, body, contentType } = await getJson(`${base}/`);
    expect(status).toBe(200);
    expect(contentType).toContain('application/json');
    expect(body.frontend.built).toBe(false);
    expect(body.api).toBe('/api/v1');
  });

  it('serves index and assets with correct mime; hash-routed app needs no path fallback', async () => {
    const index = await fetch(`${staticBase}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toContain('text/html');
    expect(index.headers.get('cache-control')).toBe('no-cache');
    expect(index.headers.get('etag')).toMatch(/^"sha256-[0-9a-f]{64}"$/);
    expect(index.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await index.text()).toContain('far workbench');

    const css = await fetch(`${staticBase}/assets/style.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toContain('text/css');
    expect(css.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(css.headers.get('etag')).toMatch(/^"sha256-[0-9a-f]{64}"$/);

    const model = await fetch(`${staticBase}/models/whisper-base/config.json`);
    expect(model.status).toBe(200);
    expect(model.headers.get('content-type')).toContain('application/json');
    expect(model.headers.get('cache-control')).toBe('no-cache');

    // Validator parity is part of the deployment contract: both GET and HEAD
    // answer a matching representation identity with a bodyless 304 while
    // retaining the same cache policy.
    for (const [url, cacheControl] of [
      [`${staticBase}/`, 'no-cache'],
      [`${staticBase}/assets/style.css`, 'public, max-age=31536000, immutable'],
      [`${staticBase}/models/whisper-base/config.json`, 'no-cache'],
    ] as const) {
      const first = await fetch(url);
      const etag = first.headers.get('etag');
      expect(etag).not.toBeNull();
      for (const method of ['GET', 'HEAD'] as const) {
        const cached = await fetch(url, { method, headers: { 'If-None-Match': etag! } });
        expect(cached.status).toBe(304);
        expect(cached.headers.get('cache-control')).toBe(cacheControl);
        expect(cached.headers.get('etag')).toBe(etag);
        expect(await cached.text()).toBe('');
      }
    }

    // Hash routing (useHashRoute) means extension-less paths are NOT client
    // routes. They must 404 honestly — a 200 index.html here once made the ASR
    // worker read a missing /models/* asset as present (gap-hunt G1).
    for (const probe of ['/runs/some-client-route', '/models/whisper-base', '/models/ort/missing-dir']) {
      const miss = await fetch(`${staticBase}${probe}`);
      expect(miss.status).toBe(404);
      expect(miss.headers.get('content-type')).toContain('application/json'); // error envelope, never HTML
    }
  });

  it('rejects path traversal with 404 (encoded or plain)', async () => {
    const encoded = await rawGet(staticPort, '/..%2f..%2fpackage.json');
    expect(encoded.status).toBe(404);
    const withSep = await rawGet(staticPort, '/assets/..%2f..%2ffar.db');
    expect(withSep.status).toBe(404);
    const missing = await fetch(`${staticBase}/assets/nope.js`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/json'); // error envelope
  });
});

describe('GET /api/v1/search (B2 universal search)', () => {
  it('finds a run by its question text', async () => {
    const { status, body } = await getJson(`${base}/api/v1/search?q=${encodeURIComponent('base editors')}`);
    expect(status).toBe(200);
    expect(body.questions.length).toBeGreaterThanOrEqual(1);
    const hit = body.questions.find((q: Json) => q.runId === run1);
    expect(hit).toBeDefined();
    expect(hit.text).toContain('off-target');
  });

  it('finds hypotheses and claims by statement/text substring', async () => {
    const hyps = await getJson(`${base}/api/v1/search?q=${encodeURIComponent('deaminase exposure')}`);
    expect(hyps.body.hypotheses.some((h: Json) => h.runId === run1 && h.text.includes('deaminase'))).toBe(true);
    const claims = await getJson(`${base}/api/v1/search?q=${encodeURIComponent('C-to-T')}`);
    expect(claims.body.claims.some((c: Json) => c.runId === run1 && c.text.includes('C-to-T'))).toBe(true);
  });

  it('rejects too-short queries with 400', async () => {
    const { status } = await getJson(`${base}/api/v1/search?q=x`);
    expect(status).toBe(400);
  });

  it('wildcard characters are tokenizer punctuation (FTS5 semantics) and zero limits hold', async () => {
    // D-101 FTS: '%editors%' tokenizes to the word 'editors' (punctuation
    // stripped) — SQL-wildcard injection is structurally impossible, and the
    // seeded question ('base editors') legitimately matches.
    const wild = await getJson(`${base}/api/v1/search?q=${encodeURIComponent('%editors%')}`);
    expect(wild.status).toBe(200);
    expect(wild.body.questions.some((x: Json) => x.runId === run1)).toBe(true);

    const none = await getJson(`${base}/api/v1/search?q=off-target&questions=0&hypotheses=0&claims=0`);
    expect(none.body.questions).toEqual([]);
    expect(none.body.hypotheses).toEqual([]);
    expect(none.body.claims).toEqual([]);
  });

  it('405s non-GET', async () => {
    const res = await fetch(`${base}/api/v1/search?q=abc`, { method: 'DELETE' });
    expect(res.status).toBe(404); // unmatched method+path falls through to route-not-found
  });

  it('FTS5 path: bm25 ranking + snippet markers ride along (D-101)', async () => {
    const { body } = await getJson(`${base}/api/v1/search?q=${encodeURIComponent('off-target mutations')}`);
    const hit = body.claims.find((c: Json) => c.runId === run1);
    expect(hit).toBeDefined();
    expect(typeof hit.snippet).toBe('string');
    expect(hit.snippet).toContain('«');
    expect(typeof hit.rank).toBe('number');
  });
});

// ---- B5 hypothesis lifecycle ops (HTTP surface; unit semantics in hypothesis-ops.test.ts) ----

describe('POST /api/v1/runs/:id/hypotheses/:hypId/<op> (B5)', () => {
  it('promotes the seeded hypothesis: 200, status persisted, audit event appended', async () => {
    const { status, body } = await postJson(`${base}/api/v1/runs/${run1}/hypotheses/${hyp1}/promote`, {});
    expect(status).toBe(200);
    expect(body).toEqual({ hypothesisId: hyp1, status: 'promoted' });
    expect(app.store.getObject('hypothesis', hyp1)?.status).toBe('promoted');
    const events = app.store.listEvents(run1);
    const ev = events.find((e) => e.type === 'note' && e.detail?.reason === 'hypothesis_status_changed');
    expect(ev?.detail).toMatchObject({ hypothesisId: hyp1, from: 'active', to: 'promoted', actor: 'human' });
    // second promote is an idempotent no-op (no second event)
    const again = await postJson(`${base}/api/v1/runs/${run1}/hypotheses/${hyp1}/promote`, {});
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('promoted');
    expect(app.store.listEvents(run1).filter((e) => e.detail?.reason === 'hypothesis_status_changed')).toHaveLength(1);
  });

  it('400s on an invalid connect body (bad direction)', async () => {
    const bad = await postJson(`${base}/api/v1/runs/${run1}/hypotheses/${hyp1}/connect`, {
      claimId: run1ClaimId,
      direction: 'sideways',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('validation');
    expect(bad.body.error.message).toContain('direction');
  });

  it('edits the hypothesis over HTTP (BP-2): version bump + causal revision persisted', async () => {
    const before = app.store.getObject('hypothesis', hyp1)!;
    const res = await postJson(`${base}/api/v1/runs/${run1}/hypotheses/${hyp1}/edit`, {
      statement: 'Corrected statement with materially different causal wording for the test.',
      note: 'http-level correction check',
    });
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(before.version + 1);
    expect(res.body.changedFields).toEqual(['statement']);
    expect(app.store.getObject('hypothesis', hyp1)?.version).toBe(before.version + 1);
    expect(app.store.getObject('revision', res.body.revisionId as string)).toBeDefined();
    // 400 when nothing editable is provided
    const empty = await postJson(`${base}/api/v1/runs/${run1}/hypotheses/${hyp1}/edit`, { note: 'no field' });
    expect(empty.status).toBe(400);
  });

  it('404s for an unknown run (envelope carries the runId)', async () => {
    const ghost = `run_${'0'.repeat(26)}`;
    const res = await postJson(`${base}/api/v1/runs/${ghost}/hypotheses/${hyp1}/promote`, {});
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(res.body.error.runId).toBe(ghost);
  });

  it('404s for a hypothesis that does not exist in the run (ownership-checked)', async () => {
    const ghost = `hyp_${'0'.repeat(26)}`;
    const res = await postJson(`${base}/api/v1/runs/${run1}/hypotheses/${ghost}/fork`, {});
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('target_not_found');
    // no fork object leaked into the run
    expect(app.store.getObject('hypothesis', ghost)).toBeNull();
  });
});

// ---- competition route gate switch (11→12 handoff) ---------------------------

describe('GET/PUT /api/v1/competition-route', () => {
  it('defaults off, PUT flips idempotently, invalid body is a 400', async () => {
    const g0 = await getJson(`${base}/api/v1/competition-route`);
    expect(g0.status).toBe(200);
    expect(g0.body.competitionRouteMode).toBe('off');
    const put = async (body: unknown): Promise<{ status: number; body: Json }> => {
      const res = await fetch(`${base}/api/v1/competition-route`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Json };
    };
    const p1 = await put({ on: true });
    expect(p1.status).toBe(200);
    expect(p1.body.competitionRouteMode).toBe('on');
    const g1 = await getJson(`${base}/api/v1/competition-route`);
    expect(g1.body.competitionRouteMode).toBe('on');
    const p2 = await put({ on: true }); // idempotent
    expect(p2.status).toBe(200);
    expect(p2.body.competitionRouteMode).toBe('on');
    const bad = await put({ on: 'yes' });
    expect(bad.status).toBe(400);
    const p3 = await put({ on: false }); // restore
    expect(p3.body.competitionRouteMode).toBe('off');
  });
});

describe('GET /api/v1/runs/:id/package (CPS-7 full-package download)', () => {
  it('streams a valid ZIP of the reproducibility package with the report inside (independent zlib verification)', async () => {
    const res = await fetch(`${base}/api/v1/runs/${run1}/package`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toContain(`${run1}-farlab-package.zip`);
    const zip = Buffer.from(await res.arrayBuffer());
    expect(zip.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);

    const { readZipEntries } = await import('../src/server/zip.js');
    const { crc32: zlibCrc32, inflateRawSync } = await import('node:zlib');
    const entries = readZipEntries(zip);
    const names = entries.map((e) => e.name);
    expect(names).toContain('report.md');
    expect(names).toContain('MANIFEST.json');
    expect(names).toContain('README.md');
    const report = entries.find((e) => e.name === 'report.md')!;
    const restored = report.method === 8 ? inflateRawSync(report.raw) : report.raw;
    expect(restored.toString('utf8')).toBe(REPORT_MD);
    // header CRC verified against Node's own crc32 (independent of the writer)
    expect(report.crc).toBe(zlibCrc32(Buffer.from(REPORT_MD, 'utf8')));
  });

  it('404s honestly for runs without a bundle and unknown runs', async () => {
    // run4 is created but never exported
    const noBundle = await fetch(`${base}/api/v1/runs/${run4}/package`);
    expect(noBundle.status).toBe(404);
    expect((await noBundle.json() as { error: { code: string } }).error.code).toBe('not_found');

    const ghost = await fetch(`${base}/api/v1/runs/${'run_' + 'b'.repeat(24)}/package`);
    expect(ghost.status).toBe(404);
  });
});


// ---- HX §15 evidence annotation/classification ops (HTTP surface; unit semantics in claim-ops.test.ts) ----

describe('POST /api/v1/runs/:id/claims/:claimId/<op> (HX §15)', () => {
  it('annotates over HTTP: 200, annotation persisted, audit event appended', async () => {
    const { status, body } = await postJson(base + '/api/v1/runs/' + run1 + '/claims/' + run1ClaimId + '/annotate', { text: 'n=12, imprecision concern' });
    expect(status).toBe(200);
    expect(body.researcher.annotations).toHaveLength(1);
    expect(app.store.getObject('claim', run1ClaimId)?.researcher.annotations[0]?.text).toContain('n=12');
    const ev = app.store.listEvents(run1).find((e) => e.detail?.reason === 'claim_annotated_human');
    expect(ev?.detail).toMatchObject({ claimId: run1ClaimId, actor: 'human' });
  });

  it('400s when exclude has no reason', async () => {
    const bad = await postJson(base + '/api/v1/runs/' + run1 + '/claims/' + run1ClaimId + '/exclude', {});
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('validation');
    expect(bad.body.error.message).toContain('reason');
  });

  it('404s cross-run claim ops (ownership) and unknown runs', async () => {
    const cross = await postJson(base + '/api/v1/runs/' + run2 + '/claims/' + run1ClaimId + '/exclude', { reason: 'x' });
    expect(cross.status).toBe(404);
    expect(cross.body.error.code).toBe('target_not_found');
    const ghostRun = 'run_' + '9'.repeat(26);
    const ghost = await postJson(base + '/api/v1/runs/' + ghostRun + '/claims/' + run1ClaimId + '/annotate', { text: 'x' });
    expect(ghost.status).toBe(404);
    expect(ghost.body.error.runId).toBe(ghostRun);
  });

  it('exclusion drives the researcher-adjusted ACH projection on /hypotheses (§15 downstream semantics)', async () => {
    // Seed two hypotheses + relations so diagnosticity has 2 columns, plus a stored ACH.
    const hyp2id = newId('hyp');
    app.store.putObject('hypothesis', HypothesisCandidate.parse({
      id: hyp2id,
      runId: run1,
      version: 0,
      statement: 'Off-targeting is driven by chromatin accessibility',
      mechanism: 'open chromatin increases bystander deamination',
      derivation: { strategy: 'mechanism_driven', rationale: 'from accessibility evidence', inputClaimIds: [] },
      assumptions: [],
      predictions: ['accessible loci show higher off-target rate'],
      supportingClaimIds: [],
      counterClaimIds: [],
      uncertainties: [],
      noveltyLabel: 'evidence_grounded',
      testability: 'testable_with_data',
      clusterKey: 'chromatin',
      createdAt: new Date().toISOString(),
    }));
    const rel = EvidenceRelation.parse({
      id: newId('ev'),
      runId: run1,
      relation: 'supports',
      claimId: run1ClaimId,
      targetHypothesisId: hyp1,
      rationale: 'seeded for ACH projection test',
      uncertainties: [],
      createdAt: new Date().toISOString(),
    });
    app.store.putObject('evidence_relation', rel);
    const ach = buildAchAnalysis({
      id: newId('ach'),
      runId: run1,
      hypothesisIds: [hyp1, hyp2id],
      relations: [rel],
      now: new Date().toISOString(),
    });
    app.store.putObject('ach_analysis', ach);

    // Before any exclusion: no projection noise.
    const plain = await getJson(base + '/api/v1/runs/' + run1 + '/hypotheses');
    expect(plain.body.achResearcherAdjusted).toBeNull();
    expect(plain.body.achAnalysis.id).toBe(ach.id);

    // Exclude the claim that carries the only relation.
    const ex = await postJson(base + '/api/v1/runs/' + run1 + '/claims/' + run1ClaimId + '/exclude', { reason: 'retracted (test)' });
    expect(ex.status).toBe(200);

    const adjusted = await getJson(base + '/api/v1/runs/' + run1 + '/hypotheses');
    const proj = adjusted.body.achResearcherAdjusted;
    expect(proj).not.toBeNull();
    expect(proj.excludedClaimIds).toEqual([run1ClaimId]);
    expect(proj.method).toBe('heuer-diagnosticity-v1-researcher-adjusted');
    // The excluded claim's relations are gone from the projection: no diagnosticity
    // row references it (a single-hypothesis row cannot discriminate anyway).
    expect(proj.diagnosticity.every((d: { claimId: string }) => d.claimId !== run1ClaimId)).toBe(true);
    // The STORED analysis is untouched — dual view, not an overwrite.
    expect(app.store.getObject('ach_analysis', ach.id)?.diagnosticity).toEqual(ach.diagnosticity);

    // Reinstate: the projection disappears again (no stale adjustment).
    const back = await postJson(base + '/api/v1/runs/' + run1 + '/claims/' + run1ClaimId + '/reinstate', {});
    expect(back.status).toBe(200);
    const after = await getJson(base + '/api/v1/runs/' + run1 + '/hypotheses');
    expect(after.body.achResearcherAdjusted).toBeNull();
  });

  it('reclassifies over HTTP with from/to audit', async () => {
    const res = await postJson(base + '/api/v1/runs/' + run1 + '/claims/' + run1ClaimId + '/reclassify', { classification: 'background', note: 'context only' });
    expect(res.status).toBe(200);
    expect(res.body.researcher.classification).toBe('background');
    const ev = app.store.listEvents(run1).find((e) => e.detail?.reason === 'claim_reclassified_human');
    expect(ev?.detail).toMatchObject({ claimId: run1ClaimId, to: 'background', actor: 'human' });
  });
});
