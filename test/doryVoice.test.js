// Dory: speaking and listening (dory/speech.js). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { makeTranscriber, makeSpeaker, cleanMime, sttCost, ttsCost, wavSeconds, spokenVersion, plainForSpeech, vocabularyFor } = require('../dory/speech');

function fakeAi(reply) {
  const seen = [];
  return { seen, interactions: { create: async (body) => { seen.push(body); return typeof reply === 'function' ? reply(body) : reply; } } };
}

test('recording types from browsers and phones map to what the model lists', () => {
  assert.strictEqual(cleanMime('audio/webm;codecs=opus'), 'audio/webm');
  assert.strictEqual(cleanMime('audio/mp4'), 'audio/m4a');
  assert.strictEqual(cleanMime('audio/x-m4a'), 'audio/m4a');
  assert.strictEqual(cleanMime('AUDIO/WAV'), 'audio/wav');
  assert.strictEqual(cleanMime('video/mp4'), null);
  assert.strictEqual(cleanMime(''), null);
});

test('transcribe: inline audio, the vocabulary list, nothing stored on Google\'s side', async () => {
  const ai = fakeAi({ output_text: '  How many jobs does   A1 Tulsa have in progress? ', usage: { total_output_tokens: 12, input_tokens_by_modality: [{ modality: 'audio', tokens: 375 }] } });
  const t = makeTranscriber('gemini:gemini-3.5-transcribe', { client: ai });
  const out = await t.transcribe({ audio: Buffer.from('abc'), mime: 'audio/mp4', seconds: 15, vocabulary: ['A1 Tulsa', 'A1 Tulsa', 'x', 'Tarik Sabbah'] });
  assert.strictEqual(out.text, 'How many jobs does A1 Tulsa have in progress?');
  const body = ai.seen[0];
  assert.strictEqual(body.model, 'gemini-3.5-transcribe');
  assert.deepStrictEqual(body.input, [{ type: 'audio', data: Buffer.from('abc').toString('base64'), mime_type: 'audio/m4a' }]);
  assert.deepStrictEqual(body.generation_config.transcription_config.custom_vocabulary, ['A1 Tulsa', 'Tarik Sabbah']);
  assert.strictEqual(body.store, false);
  assert.ok(Math.abs(out.cost - (375 * 2 + 12 * 12) / 1e6) < 1e-12);
  await assert.rejects(() => t.transcribe({ audio: Buffer.from('abc'), mime: 'video/mp4' }), /unsupported audio/);
});

test('speak: one voice, audio out, a WAV back with its length and cost', async () => {
  const wav = Buffer.alloc(44 + 24000 * 2 * 3); // 3 seconds
  const ai = fakeAi({ output_audio: { data: wav.toString('base64'), mime_type: 'audio/wav' }, usage: { total_input_tokens: 40, output_tokens_by_modality: [{ modality: 'audio', tokens: 75 }] } });
  const s = makeSpeaker('gemini:gemini-3.8-flash-lite-tts:Schedar', { client: ai });
  const out = await s.speak({ text: 'You have seven jobs in progress.' });
  assert.strictEqual(out.audio.length, wav.length);
  assert.strictEqual(out.mime, 'audio/wav');
  assert.strictEqual(Math.round(out.seconds), 3);
  const body = ai.seen[0];
  assert.deepStrictEqual(body.input, [{ type: 'user_input', content: [{ type: 'text', text: 'You have seven jobs in progress.' }] }]);
  assert.deepStrictEqual(body.response_format, { type: 'audio' });
  assert.deepStrictEqual(body.generation_config.speech_config, [{ voice: 'Schedar' }]);
  assert.strictEqual(body.store, false);
  assert.ok(Math.abs(out.cost - (40 * 1 + 75 * 12) / 1e6) < 1e-12);
  await assert.rejects(() => makeSpeaker('gemini:gemini-3.8-flash-lite-tts', { client: fakeAi({}) }).speak({ text: 'x' }), /no audio/);
});

test('cost falls back to the clip length when the reply carries no usage', () => {
  assert.ok(Math.abs(sttCost('gemini-3.5-transcribe', null, 15) - (15 * 25 * 2) / 1e6) < 1e-12);
  assert.ok(Math.abs(ttsCost('gemini-3.8-flash-lite-tts', null, 10) - (10 * 25 * 12) / 1e6) < 1e-12);
  assert.strictEqual(wavSeconds(Buffer.alloc(10)), 0);
});

test('a speech spec must name a known provider', () => {
  assert.throws(() => makeTranscriber('acme:model'), /DORY_STT/);
  assert.throws(() => makeSpeaker('acme:model:voice'), /DORY_TTS/);
});

test('the spoken version: the model\'s rewrite when it is short, the plain fallback otherwise', async () => {
  const answer = 'A1 Tulsa converted 27.4% of leads.\n- Oct: 29.1% (23 of 79)\n- Nov: 28.2% (24 of 85)';
  const good = await spokenVersion({ chat: async () => ({ text: 'A1 Tulsa converted about twenty-seven percent of leads.', usage: { input: 5, output: 9 } }) }, answer);
  assert.strictEqual(good.text, 'A1 Tulsa converted about twenty-seven percent of leads.');
  const tooLong = await spokenVersion({ chat: async () => ({ text: 'x'.repeat(600) }) }, answer);
  assert.strictEqual(tooLong.text, plainForSpeech(answer));
  const broken = await spokenVersion({ chat: async () => { throw new Error('down'); } }, answer);
  assert.strictEqual(broken.text, 'A1 Tulsa converted 27.4% of leads. Oct: 29.1% (23 of 79). Nov: 28.2% (24 of 85)');
  assert.ok(!/[*#`-]\s/.test(plainForSpeech('**Total**\n- one\n- two')));
  const long = plainForSpeech(Array.from({ length: 30 }, (_, i) => `Location number ${i} landed four jobs.`).join(' '));
  assert.ok(long.length <= 345 && long.endsWith('The rest is on screen.'));
});

test('the vocabulary carries the person\'s locations and teammates, capped at 100', () => {
  const v = vocabularyFor({ locations: ['A1 Restoration of Tulsa', ''], people: ['Tarik Sabbah'] });
  assert.ok(v.includes('A1 Restoration of Tulsa') && v.includes('Tarik Sabbah') && v.includes('Wash Your Hands'));
  assert.strictEqual(vocabularyFor({ locations: Array.from({ length: 300 }, (_, i) => `Loc ${i}`) }).length, 100);
});

test('a library voice is looked up by name, tried by id then by name, and falls back so an answer is never silent', async () => {
  const wav = Buffer.alloc(44 + 24000 * 2);
  const ok = { output_audio: { data: wav.toString('base64'), mime_type: 'audio/wav' } };
  const lib = (accept, rows) => {
    const seen = [], lookups = [];
    return {
      seen, lookups,
      voices: { list: async (q) => { lookups.push(q); if (rows === 'throw') throw new Error('no such endpoint'); return { voices: rows }; } },
      interactions: { create: async (body) => { const v = body.generation_config.speech_config[0].voice; seen.push(v); if (!accept.includes(v)) { const e = new Error('unknown voice'); e.status = 400; throw e; } return ok; } },
    };
  };
  // The id works: one lookup, then the same id every time.
  const a = lib(['voice_abc'], [{ id: 'voice_zzz', display_name: 'Folami' }, { id: 'voice_abc', display_name: 'Fola' }]);
  const sa = makeSpeaker(undefined, { client: a });
  await sa.speak({ text: 'one' }); await sa.speak({ text: 'two' });
  assert.deepStrictEqual(a.seen, ['voice_abc', 'voice_abc']);
  assert.strictEqual(a.lookups.length, 1);
  assert.strictEqual(a.lookups[0].search, 'Fola');
  assert.strictEqual(sa.name, 'gemini:gemini-3.8-flash-lite-tts:Fola=voice_abc');
  // The id is refused but the name works.
  const b = lib(['Fola'], [{ id: 'voice_abc', display_name: 'Fola' }]);
  const sb = makeSpeaker(undefined, { client: b });
  await sb.speak({ text: 'one' });
  assert.deepStrictEqual(b.seen, ['voice_abc', 'Fola']);
  assert.strictEqual(sb.name, 'gemini:gemini-3.8-flash-lite-tts:Fola');
  // Nothing by that name: the fallback voice speaks, and the log name says so.
  const c = lib(['Sulafat'], 'throw');
  const sc = makeSpeaker(undefined, { client: c });
  const out = await sc.speak({ text: 'one' });
  assert.ok(out.audio.length > 0);
  assert.deepStrictEqual(c.seen, ['Fola', 'Sulafat']);
  assert.strictEqual(sc.name, 'gemini:gemini-3.8-flash-lite-tts:Fola=Sulafat');
  // A studio voice is never looked up.
  const d = lib(['Kore'], []);
  await makeSpeaker('gemini:gemini-3.8-flash-lite-tts:Kore', { client: d }).speak({ text: 'one' });
  assert.strictEqual(d.lookups.length, 0);
});
