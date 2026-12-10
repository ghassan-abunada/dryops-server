'use strict';
// Documents made from a template (templateDocs.js). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const PDFDocument = require('pdfkit');
const { cleanFields, cleanValues, mergeTemplate, missingFor, renderTemplatePdf, showValue, plainDate, signPreview, verifyPreview } = require('../templateDocs');

const template = {
  name: 'Certificate of completion',
  title: 'CERTIFICATE OF COMPLETION',
  intro: 'I, {{CustomerName}}, own the property at {{PropertyAddress}}. {{CompanyName}} worked under claim {{ClaimNumber}} with {{InsuranceCompany}}.',
  clauses: [
    { heading: '1. WORK COMPLETED.', text: 'The work was completed on {{field:completed_on}} by {{TechnicianName}}.' },
    { heading: '2. EXTRA.', text: 'Extra work approved: {{field:amount}}, {{Unknown}}, as agreed.' },
    { heading: '', text: '' },
  ],
  fields: [
    { key: 'completed_on', label: 'Date the work was completed', type: 'date', required: true },
    { key: 'amount', label: 'Amount', type: 'money', required: false },
    { key: 'notes', label: 'Notes', type: 'long_text', required: false },
    { key: 'clean', label: 'Left clean', type: 'yes_no', required: true },
  ],
  requires_signature: true,
};
const facts = {
  CustomerName: 'Testy McWorkflow', PropertyAddress: '1 Truffula Way, Thneedville, TX 75001', InsuranceCompany: '', ClaimNumber: 'CLM-9',
  DateOfLoss: 'Dec 1, 2026', JobNumber: '1042', TechnicianName: 'Ali Tech', CompanyName: 'Thneedville Restoration',
  CompanyAddress: '5 Lorax Ln, Thneedville, TX 75001', CompanyPhone: '(214) 555-0100', Date: 'Dec 10, 2026',
};

test('cleanFields keeps known kinds, unique keys and a label', () => {
  const out = cleanFields([
    { key: 'a', label: ' One ', type: 'text', required: true },
    { key: 'a', label: 'Again', type: 'text' },
    { key: 'Bad Key', label: 'x', type: 'text' },
    { key: 'b', label: '', type: 'text' },
    { key: 'c', label: 'Three', type: 'colour' },
    null,
  ]);
  assert.deepStrictEqual(out, [
    { key: 'a', label: 'One', type: 'text', required: true },
    { key: 'c', label: 'Three', type: 'text', required: false },
  ]);
  assert.deepStrictEqual(cleanFields('nope'), []);
});

test('cleanValues shapes each kind and drops unknown keys', () => {
  const fields = cleanFields(template.fields);
  assert.deepStrictEqual(cleanValues(fields, { completed_on: '2026-12-09', amount: '$1,250.5', notes: ' a  b \n\n c ', clean: true, other: 'x' }),
    { completed_on: '2026-12-09', amount: '1250.5', notes: 'a b\nc', clean: 'yes' });
  assert.deepStrictEqual(cleanValues(fields, { completed_on: '12/9/26', amount: 'lots', clean: 'maybe' }),
    { completed_on: '', amount: '', notes: '', clean: '' });
  assert.deepStrictEqual(cleanValues(fields, null), { completed_on: '', amount: '', notes: '', clean: '' });
  assert.strictEqual(cleanValues(fields, { amount: 0 }).amount, '0');
  assert.strictEqual(cleanValues(fields, { amount: -4 }).amount, '');
});

test('showValue and plainDate print the way a person reads them', () => {
  assert.strictEqual(plainDate('2026-12-09'), 'Dec 9, 2026');
  assert.strictEqual(plainDate(''), '');
  assert.strictEqual(showValue({ type: 'money' }, '1250.5'), '$1,250.50');
  assert.strictEqual(showValue({ type: 'yes_no' }, 'no'), 'No');
  assert.strictEqual(showValue({ type: 'date' }, '2026-01-02'), 'Jan 2, 2026');
  assert.strictEqual(showValue({ type: 'text' }, ''), '');
});

test('mergeTemplate fills facts and placed fields, leaves no gap, lists the rest as details', () => {
  const values = cleanValues(cleanFields(template.fields), { completed_on: '2026-12-09', notes: 'Gate code 1234', clean: true });
  const m = mergeTemplate(template, facts, values);
  assert.strictEqual(m.title, 'CERTIFICATE OF COMPLETION');
  assert.deepStrictEqual(m.company, { name: 'Thneedville Restoration', address: '5 Lorax Ln, Thneedville, TX 75001', phone: '(214) 555-0100' });
  assert.strictEqual(m.intro, 'I, Testy McWorkflow, own the property at 1 Truffula Way, Thneedville, TX 75001. Thneedville Restoration worked under claim CLM-9 with.');
  assert.strictEqual(m.clauses.length, 2);
  assert.strictEqual(m.clauses[0].text, 'The work was completed on Dec 9, 2026 by Ali Tech.');
  // an empty amount and an unknown fill-in leave no gap and no doubled comma
  assert.strictEqual(m.clauses[1].text, 'Extra work approved:, as agreed.');
  // amount is placed in the text (even when empty); notes and clean are not, so they print as details
  assert.deepStrictEqual(m.details, [{ label: 'Notes', value: 'Gate code 1234' }, { label: 'Left clean', value: 'Yes' }]);
});

test('mergeTemplate falls back to the name for a missing title and tolerates an empty template', () => {
  const m = mergeTemplate({ name: 'Receipt', intro: '' }, {}, {});
  assert.strictEqual(m.title, 'RECEIPT');
  assert.deepStrictEqual(m.clauses, []);
  assert.deepStrictEqual(m.details, []);
  assert.deepStrictEqual(m.company, { name: '', address: null, phone: null });
});

test('missingFor lists required facts the text uses and required fields left empty', () => {
  const fields = cleanFields(template.fields);
  assert.deepStrictEqual(missingFor(template, facts, cleanValues(fields, {})), ['Date the work was completed', 'Left clean']);
  assert.deepStrictEqual(missingFor(template, { ...facts, CustomerName: ' ', PropertyAddress: '' }, cleanValues(fields, { completed_on: '2026-12-09', clean: false })),
    ['the customer\'s name', 'the property address']);
  // a template that never mentions the address does not need it
  assert.deepStrictEqual(missingFor({ intro: 'Hello {{CustomerName}}', clauses: [], fields: [] }, { CustomerName: 'A' }, {}), []);
});

test('renderTemplatePdf makes a PDF for a draft, a signed copy and an unsigned filing', async () => {
  const values = cleanValues(cleanFields(template.fields), { completed_on: '2026-12-09', notes: 'Gate code 1234', clean: true });
  const merged = mergeTemplate(template, facts, values);
  const draft = await renderTemplatePdf(PDFDocument, merged, { signs: true, filed: null });
  assert.strictEqual(draft.subarray(0, 5).toString(), '%PDF-');
  const signed = await renderTemplatePdf(PDFDocument, merged, {
    signs: true,
    filed: { recordId: '11111111-2222-3333-4444-555555555555', at: new Date('2026-12-10T18:00:00Z'), by: 'Ali Tech', signerName: 'Testy McWorkflow',
      signature: { width: 300, height: 120, strokes: [[{ x: 10, y: 10 }, { x: 100, y: 60 }, { x: 200, y: 20 }], [{ x: 50, y: 50 }]] } },
  });
  assert.strictEqual(signed.subarray(0, 5).toString(), '%PDF-');
  assert.ok(signed.length > draft.length - 2000);
  const plain = await renderTemplatePdf(PDFDocument, merged, { signs: false, filed: { recordId: 'abc', at: new Date('2026-12-10T18:00:00Z'), by: 'Ali Tech' } });
  assert.strictEqual(plain.subarray(0, 5).toString(), '%PDF-');
  // one page for a short document: the footer must not add pages
  assert.strictEqual((signed.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 1);
});

test('preview links are tied to the document and expire', () => {
  const now = 1_800_000_000;
  const sig = signPreview('s3cret', 'doc-1', now + 60);
  assert.strictEqual(sig.length, 32);
  assert.ok(verifyPreview('s3cret', 'doc-1', now + 60, sig, now));
  assert.ok(!verifyPreview('s3cret', 'doc-2', now + 60, sig, now));
  assert.ok(!verifyPreview('s3cret', 'doc-1', now - 1, signPreview('s3cret', 'doc-1', now - 1), now));
  assert.ok(!verifyPreview('', 'doc-1', now + 60, sig, now));
  assert.strictEqual(signPreview('', 'doc-1', now), null);
});
