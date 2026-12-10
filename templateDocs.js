'use strict';
// Documents made from a template (owner 2026-12-10).
//
// On Site › Documents › + › New from template: the technician picks one of the location's templates, types
// the few things it asks for, reads the document with the job's details filled in, the customer signs when
// the template calls for it, and this module makes the PDF and files it on the job in DryOps (documents)
// and in JobNimbus (the job's files).
//
//   GET  /jobs/:id/document-templates              → { templates: [{ id, name, requires_signature, fields }] }
//   POST /jobs/:id/template-documents              { template_id, values, draft_id? }
//                                                  → { id, name, agreement, missing, preview_url, requires_signature,
//                                                      signer_name, signer_email, can_email }
//   GET  /template-documents/preview/:id.pdf?exp=&sig=   the draft as a PDF, for the app's viewer (no login:
//                                                  the signed link is the key, like the work authorization's)
//   POST /template-documents/:id/file              { signer_name?, signer_email?, signature? }
//                                                  → { ok, id, name, storage_url, jn_filed, emailed_to, email_error }
//   POST /document-templates/preview               { template, location_id? } → application/pdf, a sample for
//                                                  the editor in Settings › Locations › Documents (admins, owners)
//
// Tables (dryops repo supabase/add_document_templates.sql): document_templates, document_template_locations,
// template_documents. The work authorization keeps its own module and tables (workAuth.js); only its pure
// helpers are shared. The text is merged HERE from the server's own read of the job, both for the preview
// and for the filed copy, so what was read is what is filed.
//
// Pure parts (cleanFields, cleanValues, mergeTemplate, missingFor, renderTemplatePdf) are covered by
// test/templateDocs.test.js.

const crypto = require('crypto');
const { uuidRe } = require('./noteReader');
const { cleanSignature, cleanEmail, centralDate, customerName } = require('./workAuth');

const PREVIEW_TTL_SECS = 2 * 60 * 60;
const FIELD_TYPES = ['text', 'long_text', 'money', 'date', 'yes_no'];
const MAX_FIELDS = 20;
const FACT_KEYS = ['CustomerName', 'PropertyAddress', 'InsuranceCompany', 'ClaimNumber', 'DateOfLoss', 'JobNumber',
  'TechnicianName', 'CompanyName', 'CompanyAddress', 'CompanyPhone', 'Date'];
// Facts a document cannot be filed without when its text uses them.
const REQUIRED_FACTS = { CustomerName: 'the customer\'s name', PropertyAddress: 'the property address' };

const squash = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const TOKEN_RE = /\{\{\s*(field:)?\s*([A-Za-z0-9_]+)\s*\}\}/g;

function signPreview(secret, docId, exp) {
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update(`td-preview|${docId}|${exp}`).digest('hex').slice(0, 32);
}
function verifyPreview(secret, docId, exp, sig, nowSecs = Math.floor(Date.now() / 1000)) {
  const e = Number(exp);
  if (!secret || !Number.isFinite(e) || e < nowSecs) return false;
  const want = signPreview(secret, docId, e);
  const got = String(sig || '');
  return !!want && got.length === want.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
}

/** A template's typed fields → a safe list: [{ key, label, type, required }], unique keys, known types. */
function cleanFields(raw) {
  const out = [];
  const seen = new Set();
  for (const f of Array.isArray(raw) ? raw : []) {
    if (!f || typeof f !== 'object') continue;
    const key = String(f.key || '').trim();
    const label = squash(f.label).slice(0, 120);
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key) || !label || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label, type: FIELD_TYPES.includes(f.type) ? f.type : 'text', required: f.required === true });
    if (out.length >= MAX_FIELDS) break;
  }
  return out;
}

/** What the phone typed → one clean value per field ('' = left empty). Unknown keys are dropped. */
function cleanValues(fields, raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const f of fields) {
    const v = src[f.key];
    if (f.type === 'yes_no') { out[f.key] = v === true || v === 'yes' ? 'yes' : v === false || v === 'no' ? 'no' : ''; continue; }
    if (f.type === 'date') { const s = String(v == null ? '' : v).trim(); out[f.key] = /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ''; continue; }
    if (f.type === 'money') {
      const n = typeof v === 'number' ? v : Number(String(v == null ? '' : v).replace(/[$,\s]/g, ''));
      out[f.key] = String(v == null ? '' : v).trim() !== '' && Number.isFinite(n) && n >= 0 && n < 1e9 ? String(Math.round(n * 100) / 100) : '';
      continue;
    }
    const s = f.type === 'long_text' ? String(v == null ? '' : v).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim() : squash(v);
    out[f.key] = s.slice(0, f.type === 'long_text' ? 2000 : 300);
  }
  return out;
}

/** "2026-12-10" → "Dec 10, 2026" without a time zone shift. */
function plainDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' })
    .format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
}

/** A typed value as it prints. */
function showValue(field, value) {
  if (value === '' || value == null) return '';
  if (field.type === 'yes_no') return value === 'yes' ? 'Yes' : 'No';
  if (field.type === 'date') return plainDate(value);
  if (field.type === 'money') return `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return String(value);
}

/**
 * The template with its fill-ins replaced.
 *   {{CustomerName}} and the other job facts come from `facts`; {{field:key}} from what was typed.
 *   A fill-in with no value leaves no gap and no stray comma. Typed fields the text never places are
 *   returned as `details` and print as a labelled block under the text.
 */
function mergeTemplate(template, facts, values) {
  const fields = cleanFields(template.fields);
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const vals = values || {};
  const placed = new Set();
  const fill = (text) => squash(String(text || '').replace(TOKEN_RE, (_m, isField, k) => {
    if (isField) {
      const f = byKey.get(k);
      if (!f) return '';
      placed.add(k);
      return squash(showValue(f, vals[k]));
    }
    return FACT_KEYS.includes(k) ? squash(facts[k]) : '';
  })).replace(/\s+([,.;:])/g, '$1').replace(/,(\s*,)+/g, ',');
  const clauses = Array.isArray(template.clauses) ? template.clauses : [];
  const intro = fill(template.intro);
  const merged = clauses.map((c) => ({ heading: squash(c && c.heading), text: fill(c && c.text) })).filter((c) => c.heading || c.text);
  return {
    title: squash(template.title) || squash(template.name).toUpperCase(),
    company: { name: squash(facts.CompanyName), address: squash(facts.CompanyAddress) || null, phone: squash(facts.CompanyPhone) || null },
    intro,
    clauses: merged,
    details: fields.filter((f) => !placed.has(f.key) && showValue(f, vals[f.key]) !== '').map((f) => ({ label: f.label, value: showValue(f, vals[f.key]) })),
  };
}

/** What still has to be filled before this document can be filed: required facts its text uses, required fields. */
function missingFor(template, facts, values) {
  const out = [];
  const text = [template.intro, ...(Array.isArray(template.clauses) ? template.clauses.map((c) => `${(c && c.heading) || ''} ${(c && c.text) || ''}`) : [])].join(' ');
  const used = new Set();
  String(text).replace(TOKEN_RE, (_m, isField, k) => { if (!isField) used.add(k); return ''; });
  for (const [k, label] of Object.entries(REQUIRED_FACTS)) if (used.has(k) && !squash(facts[k])) out.push(label);
  const vals = values || {};
  for (const f of cleanFields(template.fields)) if (f.required && (vals[f.key] === '' || vals[f.key] == null)) out.push(f.label);
  return out;
}

/**
 * The document as a PDF (Letter). `PDFDocument` is pdfkit.
 *   doc = mergeTemplate(...)
 *   opts.signs      the template is signed by the customer (a signature block is printed)
 *   opts.filed      null for the draft read before filing; else
 *                   { recordId, at: Date, by, signerName?, signature? }
 */
function renderTemplatePdf(PDFDocument, doc0, opts) {
  const { signs, filed } = opts || {};
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margins: { top: 54, bottom: 60, left: 54, right: 54 }, bufferPages: true });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const W = doc.page.width - 108;

    doc.font('Times-Roman').fontSize(10).fillColor('#000');
    const addr = doc0.company.address ? String(doc0.company.address).split(/\n|,\s*(?=[A-Za-z ]+,\s*[A-Z]{2}\b)/) : [];
    for (const line of [doc0.company.name, ...addr, doc0.company.phone].filter(Boolean)) {
      doc.text(String(line).trim(), 54, doc.y, { width: W, align: 'right' });
    }
    doc.moveDown(1.6);
    doc.font('Times-Bold').fontSize(12).text(doc0.title, 54, doc.y, { width: W, align: 'center', underline: true });
    doc.moveDown(0.9);
    if (doc0.intro) doc.font('Times-Roman').fontSize(10).text(doc0.intro, 54, doc.y, { width: W, align: 'left', lineGap: 1 });
    for (const c of doc0.clauses) {
      doc.moveDown(0.7);
      if (c.heading) {
        doc.font('Times-Bold').fontSize(10).text(`${c.heading} `, 54, doc.y, { width: W, continued: !!c.text, lineGap: 1 });
      }
      if (c.text) doc.font('Times-Roman').fontSize(10).text(c.text, { width: W, lineGap: 1 });
    }
    for (const d of doc0.details || []) {
      doc.moveDown(0.7);
      doc.font('Times-Bold').fontSize(10).text(`${d.label}: `, 54, doc.y, { width: W, continued: true, lineGap: 1 });
      doc.font('Times-Roman').text(d.value, { width: W, lineGap: 1 });
    }

    // Closing block, kept together on one page.
    const BLOCK = signs ? 175 : 70;
    if (doc.y + BLOCK > doc.page.height - doc.page.margins.bottom) doc.addPage();
    doc.moveDown(2.2);
    const x0 = 54;
    if (signs) {
      const boxW = 260;
      const boxH = 64;
      const y0 = doc.y;
      const lineY = y0 + boxH + 4;
      const sig = filed && filed.signature;
      if (sig) {
        const scale = Math.min(boxW / sig.width, boxH / sig.height);
        const ox = x0 + (boxW - sig.width * scale) / 2;
        const oy = y0 + (boxH - sig.height * scale) / 2;
        doc.save().lineWidth(1.3).lineCap('round').lineJoin('round').strokeColor('#111');
        for (const s of sig.strokes) {
          if (s.length === 1) { doc.circle(ox + s[0].x * scale, oy + s[0].y * scale, 0.7).fillColor('#111').fill(); continue; }
          doc.moveTo(ox + s[0].x * scale, oy + s[0].y * scale);
          for (let i = 1; i < s.length; i += 1) doc.lineTo(ox + s[i].x * scale, oy + s[i].y * scale);
          doc.stroke();
        }
        doc.restore();
      }
      doc.moveTo(x0, lineY).lineTo(x0 + boxW, lineY).lineWidth(0.6).strokeColor('#666').stroke();
      if (sig) {
        doc.fillColor('#000').font('Helvetica').fontSize(9).text(filed.signerName, x0, lineY + 5, { width: boxW });
        doc.fontSize(7.5).fillColor('#444').text(
          `Signed ${centralDate(filed.at, true)} · on site, on the technician's phone · DryOps record ${String(filed.recordId || '').slice(0, 8)}`,
          x0, doc.y + 2, { width: W },
        );
      } else {
        doc.fillColor('#444').font('Helvetica').fontSize(9).text('Customer signature', x0, lineY + 5, { width: boxW });
      }
      doc.moveDown(2);
      doc.fillColor('#000').font('Times-Roman').fontSize(10).text(`Company Representative: ${(filed && filed.by) || '______________________________'}`, x0, doc.y, { width: W });
    } else {
      const who = filed && filed.by ? filed.by : '______________________________';
      doc.fillColor('#000').font('Times-Roman').fontSize(10).text(`Prepared by: ${who}${filed ? `, ${centralDate(filed.at, false)}` : ''}`, x0, doc.y, { width: W });
    }

    // Footer on every page. Below the bottom margin: without this pdfkit starts a new page for every footer line.
    const left = !filed ? (signs ? 'Not signed yet' : 'Draft, not filed yet')
      : `${signs ? 'Signed electronically in DryOps.' : 'Made in DryOps.'} Record ${filed.recordId || ''}`;
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i += 1) {
      doc.switchToPage(range.start + i);
      doc.page.margins.bottom = 0;
      const y = doc.page.height - 40;
      doc.font('Helvetica').fontSize(8).fillColor('#777');
      doc.text(left, 54, y, { width: W - 80, lineBreak: false });
      doc.text(`Page ${i + 1} of ${range.count}`, 54, y, { width: W, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}

const safeFile = (s) => squash(s).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);

/** Sample facts for the editor's preview. */
const SAMPLE_FACTS = {
  CustomerName: 'Jordan Sample', PropertyAddress: '123 Example St, Dallas, TX 75201', InsuranceCompany: 'Sample Insurance',
  ClaimNumber: 'CLM-000123', DateOfLoss: 'Dec 1, 2026', JobNumber: '1234', TechnicianName: 'Alex Technician',
};

module.exports = function mountTemplateDocs(app, deps) {
  const {
    requireAuth, loadActor, sbGet, sbInsert, sbPatch, jnUploadFile, PDFDocument,
    SUPABASE_URL, SUPABASE_SERVICE_KEY, fetchFn = (...a) => fetch(...a), now = () => new Date(),
    FILE_LINK_SECRET = '', RESEND_API_KEY = '', EMAIL_FROM = '', jnGetContact = null,
  } = deps;
  const secret = String(FILE_LINK_SECRET || '').trim();
  const enc = encodeURIComponent;
  const log = (...a) => console.log('[template-docs]', ...a);
  const sbHeaders = { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` };
  const encPath = (p) => p.split('/').map(enc).join('/');
  const JOB_COLS = 'id,jn_id,jn_contact_id,name,number,client_name,address,insurer,claim_number,date_loss,location_id';
  const TEMPLATE_COLS = 'id,name,title,intro,clauses,fields,requires_signature,version,is_active';
  const NOT_SET_UP = 'Document templates are not set up yet (supabase/add_document_templates.sql).';

  async function loadJob(id) {
    const rows = await sbGet(`jobs?id=eq.${enc(id)}&select=${JOB_COLS}`);
    return (rows && rows[0]) || null;
  }
  async function loadLocation(locationId) {
    if (!locationId || !uuidRe.test(String(locationId))) return null;
    const rows = await sbGet(`locations?id=eq.${enc(String(locationId))}&select=id,name,office_address,office_phone`);
    return (rows && rows[0]) || null;
  }
  /** The active templates a location may use; null when the tables are missing. */
  async function templatesFor(locationId) {
    if (!locationId || !uuidRe.test(String(locationId))) return [];
    const links = await sbGet(`document_template_locations?location_id=eq.${enc(String(locationId))}&select=template_id`);
    if (links === null) return null;
    const ids = [...new Set((links || []).map((l) => l.template_id).filter((x) => uuidRe.test(String(x))))];
    if (!ids.length) return [];
    return (await sbGet(`document_templates?id=in.(${ids.join(',')})&is_active=eq.true&select=${TEMPLATE_COLS}&order=name.asc`)) || [];
  }
  const factsOf = (job, loc, techName) => ({
    CustomerName: customerName(job.client_name || job.name),
    PropertyAddress: job.address,
    InsuranceCompany: job.insurer,
    ClaimNumber: job.claim_number,
    DateOfLoss: plainDate(job.date_loss),
    JobNumber: job.number,
    TechnicianName: techName,
    CompanyName: loc && loc.name,
    CompanyAddress: loc && loc.office_address,
    CompanyPhone: loc && loc.office_phone,
    Date: centralDate(now(), false),
  });

  // Who may make one: anyone signed in who works at the job's location (admins and owners: any job).
  // Referral partners and executives do not make documents on a job.
  async function jobContext(req, res, jobId) {
    if (!uuidRe.test(jobId)) { res.status(400).json({ error: 'Bad job id' }); return null; }
    const actor = await loadActor(req);
    if (!actor) { res.status(403).json({ error: 'Profile not found' }); return null; }
    if (['lead_source', 'executive'].includes(actor.role)) { res.status(403).json({ error: 'Not allowed to make documents on a job' }); return null; }
    const job = await loadJob(jobId);
    if (!job) { res.status(404).json({ error: 'Job not found' }); return null; }
    if (!['admin', 'owner'].includes(actor.role) && !actor.locs.includes(String(job.location_id))) { res.status(403).json({ error: 'Not your location' }); return null; }
    return { actor, job };
  }

  app.get('/jobs/:id/document-templates', requireAuth, async (req, res) => {
    try {
      const c = await jobContext(req, res, String(req.params.id || ''));
      if (!c) return;
      const list = await templatesFor(c.job.location_id);
      if (list === null) return res.json({ templates: [], reason: NOT_SET_UP });
      res.json({ templates: list.map((t) => ({ id: t.id, name: t.name, requires_signature: t.requires_signature !== false, fields: cleanFields(t.fields) })) });
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });

  // Start a document, or change what was typed on one not filed yet. Returns the text to read and the PDF link.
  app.post('/jobs/:id/template-documents', requireAuth, async (req, res) => {
    try {
      const c = await jobContext(req, res, String(req.params.id || ''));
      if (!c) return;
      const body = req.body || {};
      const templateId = String(body.template_id || '');
      if (!uuidRe.test(templateId)) return res.status(400).json({ error: 'Pick a template.' });
      const list = await templatesFor(c.job.location_id);
      if (list === null) return res.status(409).json({ error: NOT_SET_UP });
      const template = list.find((t) => t.id === templateId);
      if (!template) return res.status(404).json({ error: 'That template is not available for this job\'s location.' });

      const fields = cleanFields(template.fields);
      const values = cleanValues(fields, body.values);
      const loc = await loadLocation(c.job.location_id);
      const facts = factsOf(c.job, loc, c.actor.name);
      const stamp = now().toISOString();
      const patch = { template_id: template.id, template_version: template.version || 1, template_name: template.name, field_values: values, updated_at: stamp };

      let id = null;
      const draftId = String(body.draft_id || '');
      if (uuidRe.test(draftId)) {
        const mine = await sbGet(`template_documents?id=eq.${enc(draftId)}&job_id=eq.${enc(c.job.id)}&created_by=eq.${enc(c.actor.id)}&status=eq.draft&select=id`);
        if (mine && mine[0]) { await sbPatch('template_documents', `id=eq.${enc(draftId)}`, patch); id = draftId; }
      }
      if (!id) {
        id = crypto.randomUUID();
        await sbInsert('template_documents', { id, job_id: c.job.id, status: 'draft', created_by: c.actor.id, created_by_name: c.actor.name, ...patch });
      }

      const exp = Math.floor(now().getTime() / 1000) + PREVIEW_TTL_SECS;
      const sig = signPreview(secret, id, exp);
      let email = '';
      if (template.requires_signature !== false && jnGetContact && c.job.jn_contact_id) {
        try { email = cleanEmail(((await jnGetContact(c.job.jn_contact_id)) || {}).email) || ''; } catch { email = ''; }
      }
      res.json({
        id, name: template.name, requires_signature: template.requires_signature !== false,
        agreement: mergeTemplate(template, facts, values), missing: missingFor(template, facts, values),
        preview_url: sig ? `/template-documents/preview/${id}.pdf?exp=${exp}&sig=${sig}` : null,
        signer_name: facts.CustomerName, signer_email: email, can_email: !!(RESEND_API_KEY && EMAIL_FROM),
      });
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });

  /** A draft with everything needed to print it, or null. */
  async function loadDraft(docId) {
    const rows = await sbGet(`template_documents?id=eq.${enc(docId)}&select=*`);
    const row = rows && rows[0];
    if (!row || !row.template_id) return null;
    const job = await loadJob(row.job_id);
    const tRows = await sbGet(`document_templates?id=eq.${enc(row.template_id)}&select=${TEMPLATE_COLS}`);
    const template = tRows && tRows[0];
    if (!job || !template) return null;
    const loc = await loadLocation(job.location_id);
    return { row, job, template, loc };
  }

  // The draft as a PDF, for the app's viewer. No login: the signed link is the key.
  app.get('/template-documents/preview/:file', async (req, res) => {
    try {
      const id = String(req.params.file || '').replace(/\.pdf$/i, '');
      if (!uuidRe.test(id) || !verifyPreview(secret, id, req.query.exp, req.query.sig)) return res.status(403).json({ error: 'Link expired or invalid' });
      const d = await loadDraft(id);
      if (!d || d.row.status !== 'draft') return res.status(404).json({ error: 'No draft document here' });
      const merged = mergeTemplate(d.template, factsOf(d.job, d.loc, d.row.created_by_name), d.row.field_values);
      const pdf = await renderTemplatePdf(PDFDocument, merged, { signs: d.template.requires_signature !== false, filed: null });
      res.set('Content-Type', 'application/pdf').set('Content-Disposition', `inline; filename="${safeFile(d.template.name)}.pdf"`).set('Cache-Control', 'private, no-store').send(pdf);
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });

  /** The filed copy by email (Resend). Resolves to { ok } or { ok: false, error }; never throws. */
  async function emailCopy(to, merged, docName, signerName, filename, pdf) {
    if (!RESEND_API_KEY || !EMAIL_FROM) return { ok: false, error: 'Email is not set up on the server' };
    const esc = (v) => String(v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const html = `<p>Hello ${esc(signerName)},</p><p>Attached is your signed copy of the ${esc(docName)} with ${esc(merged.company.name)}.</p>`
      + `<p>Please keep it for your records.${merged.company.phone ? ` If you have any questions, call us at ${esc(merged.company.phone)}.` : ''}</p><p>${esc(merged.company.name)}</p>`;
    try {
      const r = await fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject: `Your signed ${docName} - ${merged.company.name}`, html, attachments: [{ filename, content: pdf.toString('base64') }] }),
      });
      if (r.ok) return { ok: true };
      const j = await r.json().catch(() => null);
      return { ok: false, error: (j && j.message) || `Email service answered ${r.status}` };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  app.post('/template-documents/:id/file', requireAuth, async (req, res) => {
    try {
      const docId = String(req.params.id || '');
      if (!uuidRe.test(docId)) return res.status(400).json({ error: 'Bad document id' });
      const d = await loadDraft(docId);
      if (!d) return res.status(404).json({ error: 'Document not found' });
      const c = await jobContext(req, res, String(d.job.id));
      if (!c) return;
      if (d.row.status !== 'draft') return res.status(409).json({ error: 'This document was already filed.' });
      if (d.template.is_active === false) return res.status(409).json({ error: 'This template was taken out of use. Start again from the list.' });

      const signs = d.template.requires_signature !== false;
      const body = req.body || {};
      let signerName = '';
      let signerEmail = '';
      let signature = null;
      if (signs) {
        signerName = squash(body.signer_name).slice(0, 120);
        if (signerName.length < 2) return res.status(400).json({ error: 'Type the name of the person signing.' });
        signerEmail = cleanEmail(body.signer_email);
        if (signerEmail === null) return res.status(400).json({ error: 'That email address does not look right. Fix it, or leave it empty.' });
        const cleaned = cleanSignature(body.signature);
        if (cleaned.error) return res.status(400).json({ error: cleaned.error });
        signature = cleaned.signature;
      }

      // Printed with the name of whoever is filing it (a teammate may finish a draft's signing).
      const facts = factsOf(c.job, d.loc, c.actor.name);
      const values = cleanValues(cleanFields(d.template.fields), d.row.field_values);
      const missing = missingFor(d.template, facts, values);
      if (missing.length) return res.status(409).json({ error: `Still needed: ${missing.join(', ')}.` });

      const merged = mergeTemplate(d.template, facts, values);
      const at = now();
      const pdf = await renderTemplatePdf(PDFDocument, merged, { signs, filed: { recordId: docId, at, by: c.actor.name, signerName, signature } });
      const day = at.toISOString().slice(0, 10);
      const filename = `${safeFile(d.template.name)} - ${safeFile(facts.CustomerName) || 'job'} - ${signs ? 'signed ' : ''}${day}.pdf`;

      // DryOps storage first: the copy must exist before anything says "filed".
      const path = `${c.job.id}/${at.getTime()}-${filename}`;
      const up = await fetchFn(`${SUPABASE_URL}/storage/v1/object/documents/${encPath(path)}`, { method: 'POST', headers: { ...sbHeaders, 'Content-Type': 'application/pdf', 'x-upsert': 'false' }, body: pdf });
      if (!up.ok) throw Object.assign(new Error(`The document could not be stored (${up.status}). Nothing was filed; try again.`), { status: 502 });
      const storageUrl = `${SUPABASE_URL}/storage/v1/object/public/documents/${encPath(path)}`;

      // JobNimbus: best effort. A failure is reported, never undoes the filing.
      let jnFileId = null;
      if (c.job.jn_id && jnUploadFile) {
        const desc = signs ? `${d.template.name} signed in DryOps by ${signerName} · collected by ${c.actor.name}` : `${d.template.name} made in DryOps by ${c.actor.name}`;
        try { jnFileId = await jnUploadFile(c.job.jn_id, filename, pdf, desc); }
        catch (e) { console.warn('[template-docs] JobNimbus upload failed', c.job.id, e.message); }
      }

      let documentId = null;
      try {
        const made = await sbInsert('documents', { job_id: c.job.id, name: filename, storage_url: storageUrl, jn_file_id: jnFileId, type: 'template_document', size: pdf.length });
        documentId = (made && made.id) || null;
      } catch (e) { console.warn('[template-docs] documents insert failed', c.job.id, e.message); }

      const mail = signs && signerEmail ? await emailCopy(signerEmail, merged, d.template.name, signerName, filename, pdf) : null;

      await sbPatch('template_documents', `id=eq.${enc(docId)}`, {
        status: 'filed', body: merged, field_values: values, template_version: d.template.version || 1, template_name: d.template.name,
        signer_name: signs ? signerName : null, signer_email: signs ? (signerEmail || null) : null, signature,
        signed_at: signs ? at.toISOString() : null, filed_at: at.toISOString(), emailed_at: mail && mail.ok ? now().toISOString() : null,
        storage_url: storageUrl, document_id: documentId, jn_file_id: jnFileId ? String(jnFileId) : null, updated_at: at.toISOString(),
      });
      log(c.job.id, `${d.template.name} ${signs ? `signed by ${signerName}` : 'filed'}, by ${c.actor.name}, ${pdf.length}B`, jnFileId ? `jn:${jnFileId}` : 'not in JobNimbus');
      res.json({
        ok: true, id: docId, name: filename, storage_url: storageUrl, signed: signs, jn_filed: !!jnFileId, in_jobnimbus: !!c.job.jn_id,
        emailed_to: mail && mail.ok ? signerEmail : null, email_error: mail && !mail.ok ? mail.error : null,
      });
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });

  // A sample PDF of a template being written in Settings, with made-up job details. Nothing is saved.
  app.post('/document-templates/preview', requireAuth, async (req, res) => {
    try {
      const actor = await loadActor(req);
      if (!actor || !['admin', 'owner'].includes(actor.role)) return res.status(403).json({ error: 'Not allowed to edit document templates' });
      const t = (req.body && req.body.template) || {};
      const template = {
        name: squash(t.name).slice(0, 120), title: squash(t.title).slice(0, 160), intro: String(t.intro || '').slice(0, 8000),
        clauses: (Array.isArray(t.clauses) ? t.clauses : []).slice(0, 60).map((c) => ({ heading: String((c && c.heading) || '').slice(0, 300), text: String((c && c.text) || '').slice(0, 8000) })),
        fields: t.fields, requires_signature: t.requires_signature !== false,
      };
      const locId = String((req.body && req.body.location_id) || '');
      const loc = (actor.role === 'admin' || actor.locs.includes(locId)) ? await loadLocation(locId) : null;
      const facts = {
        ...SAMPLE_FACTS, Date: centralDate(now(), false),
        CompanyName: (loc && loc.name) || 'Your Company', CompanyAddress: (loc && loc.office_address) || '', CompanyPhone: (loc && loc.office_phone) || '',
      };
      const fields = cleanFields(template.fields);
      const sample = {};
      for (const f of fields) sample[f.key] = f.type === 'yes_no' ? 'yes' : f.type === 'date' ? '2026-12-10' : f.type === 'money' ? '250' : `(${f.label})`;
      const pdf = await renderTemplatePdf(PDFDocument, mergeTemplate(template, facts, sample), { signs: template.requires_signature, filed: null });
      res.set('Content-Type', 'application/pdf').set('Content-Disposition', 'inline; filename="Template preview.pdf"').set('Cache-Control', 'private, no-store').send(pdf);
    } catch (err) { res.status(err.status || 502).json({ error: err.message }); }
  });
};

module.exports.cleanFields = cleanFields;
module.exports.cleanValues = cleanValues;
module.exports.mergeTemplate = mergeTemplate;
module.exports.missingFor = missingFor;
module.exports.renderTemplatePdf = renderTemplatePdf;
module.exports.showValue = showValue;
module.exports.plainDate = plainDate;
module.exports.signPreview = signPreview;
module.exports.verifyPreview = verifyPreview;
module.exports.FACT_KEYS = FACT_KEYS;
module.exports.FIELD_TYPES = FIELD_TYPES;
