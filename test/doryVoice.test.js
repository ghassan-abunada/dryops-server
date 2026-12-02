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
