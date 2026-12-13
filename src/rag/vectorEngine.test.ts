import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KilnovaRagEngine,
  chunkText,
  cosineSimilarity,
  lexicalScore,
} from './vectorEngine';

test('chunkText splits long documents with overlap and preserves non-empty chunks', () => {
  const longText = Array.from({ length: 40 }, (_, i) => `Sentence ${i + 1} regarding SCAEK kiln burning zone and 370 C limit.`).join(' ');
  const chunks = chunkText(longText, 300, 60);
  assert.ok(chunks.length >= 3, `Expected >= 3 chunks, got ${chunks.length}`);
  for (const ch of chunks) {
    assert.ok(ch.length > 0);
  }
});

test('cosineSimilarity handles identical, orthogonal, and mismatched vectors', () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-6);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1]) - 0) < 1e-6);
  assert.equal(cosineSimilarity([1, 2], [1]), 0);
});

test('lexicalScore ranks exact domain matches higher than unrelated text', () => {
  const high = lexicalScore(
    'Ring B-04 shell temperature 412 C exceeds 370 C threshold CAS-2026-081',
    'CAS-2026-081 Ring B-04 shell temperature reached 412 C above 370 C limit'
  );
  const low = lexicalScore(
    'Ring B-04 shell temperature 412 C exceeds 370 C threshold',
    'Grate cooler fan speed optimization in steady state'
  );
  assert.ok(high > low, `Expected high (${high}) > low (${low})`);
});

test('KilnovaRagEngine retrieves CAS-2026-081 as DEMONSTRATION DATA and respects collection filters', () => {
  const engine = new KilnovaRagEngine(undefined); // Offline retrieval test without API calls
  assert.ok(engine.getDocuments().length >= 5);
  assert.equal(engine.getIncidents().length, 3);
  assert.ok(engine.getParameters().length >= 15);

  const incidentHits = engine.retrieveTopChunks(
    'Shell temperature hotspot 412 C CAS-2026-081 cooling fans',
    { collectionFilter: 'demo_incidents', topK: 3 }
  );
  assert.ok(incidentHits.length > 0);
  assert.equal(incidentHits[0].chunk.metadata.case_id, 'CAS-2026-081');
  assert.equal(incidentHits[0].chunk.verificationStatus, 'DEMONSTRATION DATA');
});

test('KilnovaRagEngine retrieves PENDING PLANT VALIDATION equipment parameters', () => {
  const engine = new KilnovaRagEngine(undefined);
  const paramHits = engine.retrieveTopChunks(
    'raw meal feed rate 230 260 t/h kiln diameter 4.6 m length 74 m',
    { collectionFilter: 'equipment_registry', topK: 4 }
  );
  assert.ok(paramHits.length > 0);
  assert.ok(
    paramHits.some((h) => h.chunk.verificationStatus === 'PENDING PLANT VALIDATION'),
    'Expected PENDING PLANT VALIDATION status on preliminary engineering notes'
  );
});

test('KilnovaRagEngine dynamically indexes newly added technical documents and incidents', async () => {
  const engine = new KilnovaRagEngine(undefined);
  const beforeChunks = engine.getChunkCount();

  await engine.addDocument({
    title: 'Custom Cyclone C3 Pressure Drop SOP',
    section: 'SOP-C3',
    source: 'Shift Engineer Note',
    collection: 'procedures',
    verificationStatus: 'PENDING PLANT VALIDATION',
    content:
      'When Cyclone C3 differential pressure exceeds 18 mbar due to alkali buildup, inspect air blasters and verify precalciner draft immediately.',
  });

  await engine.addIncident({
    case_id: 'CAS-2026-199',
    date: '2026-11-22',
    severity: 'CRITICAL',
    problem: 'Cyclone C3 Plugging Warning',
    context: 'Differential pressure rose to 21 mbar during high alkali raw meal feed.',
    action_taken: 'Triggered air cannon sequence and reduced raw feed by 10 t/h.',
    result_30_min: 'Differential pressure dropped to 15 mbar.',
    result_60_min: 'Normal cyclone flow restored.',
    tags: ['Cyclone C3', 'Alkali', 'Plugging'],
    dataOrigin: 'USER SUBMITTED LOG',
  });

  assert.ok(engine.getChunkCount() > beforeChunks);

  const hits = engine.retrieveTopChunks('Cyclone C3 alkali buildup CAS-2026-199', {
    collectionFilter: 'all',
    topK: 4,
  });
  assert.ok(
    hits.some((h) => h.chunk.metadata.case_id === 'CAS-2026-199' || h.chunk.title.includes('Cyclone C3')),
    'Expected newly ingested doc/incident to be immediately retrievable'
  );
});

test('callOpenRouterFallback posts meta/muse-ember-1.1 chat completion and parses assistant reply', async () => {
  const { callOpenRouterFallback, OPENROUTER_CHAT_COMPLETIONS_URL, OPENROUTER_FALLBACK_MODEL } =
    await import('./openRouterFallback');

  let capturedUrl = '';
  let capturedAuth = '';
  let capturedBody: Record<string, unknown> = {};

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedUrl = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    capturedAuth = headers.Authorization;
    capturedBody = JSON.parse(String(init?.body ?? '{}'));
    return new Response(
      JSON.stringify({
        id: 'gen-test-123',
        choices: [{ message: { role: 'assistant', content: 'Configured shell limit is 370 °C.' } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const result = await callOpenRouterFallback({
    apiKey: 'sk-or-test-key',
    systemInstruction: 'System rule: 370 °C limit',
    userPrompt: 'What is the limit?',
    fetchImpl: mockFetch,
  });

  assert.equal(capturedUrl, OPENROUTER_CHAT_COMPLETIONS_URL);
  assert.equal(capturedAuth, 'Bearer sk-or-test-key');
  assert.equal(capturedBody.model, OPENROUTER_FALLBACK_MODEL);
  assert.equal(result.model, 'meta/muse-ember-1.1');
  assert.equal(result.answer, 'Configured shell limit is 370 °C.');
});

test('callOpenRouterFallback surfaces OpenRouter API error status cleanly', async () => {
  const { callOpenRouterFallback } = await import('./openRouterFallback');
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({ error: { code: 429, message: 'Rate limited upstream' } }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  await assert.rejects(
    () =>
      callOpenRouterFallback({
        apiKey: 'sk-or-test-key',
        systemInstruction: 'sys',
        userPrompt: 'usr',
        fetchImpl: mockFetch,
      }),
    /HTTP 429: Rate limited upstream/
  );
});

test('KilnovaRagEngine routes to OpenRouter meta/muse-ember-1.1 when Gemini is unavailable or fails', async () => {
  const engine = new KilnovaRagEngine('', {
    openRouterApiKey: 'sk-or-test-key',
    openRouterCaller: async (req) => {
      assert.ok(req.userPrompt.includes('370'));
      return {
        answer: 'Advisor summary: Shell Ring B-04 threshold is 370 °C (CAS-2026-081).',
        model: 'meta/muse-ember-1.1',
      };
    },
  });

  const res = await engine.query({
    question: 'What is the 370 C limit on Ring B-04?',
    collectionFilter: 'all',
  });

  assert.equal(res.model, 'meta/muse-ember-1.1');
  assert.ok(res.answer.includes('370 °C'));
  assert.ok(res.citations.length > 0);
});

