'use strict';
// Visit change requests (owner 2026-12-08; dryops repo
// supabase/add_visit_change_requests.sql + lib/visitChangeRequests.ts).
//
// A visit scheduled by someone else is changed, rescheduled or cancelled by
// REQUEST: the app writes the request through an RPC, then calls
//   POST /visit-change-requests/:id/notify
// and this module tells the other side:
//   * pending, called by the requester  → push to the scheduler (owner_id)
//   * accepted / denied, called by the one who answered → push to the requester
// Someone with no phone registered gets an email instead. Each side is sent once
// (request_notified_at / decision_notified_at are claimed before sending).

function first(name) { return String(name || '').trim().split(/\s+/)[0] || ''; }

function kindVerb(kind) {
  return kind === 'cancel' ? 'cancel' : kind === 'restore' ? 'restore' : 'change';
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** The scheduler's push: who asks what, the change lines and the reason. */
function requestMessage(r, ctx) {
  const who = first(ctx.requesterName) || 'Someone';
  const what = ctx.jobName || 'a visit';
  const lines = String(r.summary || '').split('\n').filter(Boolean);
  return {
    title: `${who} asks to ${kindVerb(r.kind)} ${what}`,
    body: [...lines, `Reason: ${clip(r.reason, 160)}`].join('\n'),
    data: { kind: 'visit_change_request', url: `/schedule?request=${r.id}`, request_id: r.id },
  };
}

/** The requester's push: accepted or denied, by whom, with the note. */
function decisionMessage(r, ctx) {
  const who = first(ctx.deciderName) || 'They';
  const verb = r.status === 'accepted' ? 'accepted' : 'denied';
  const what = ctx.jobName || 'the visit';
  const lines = String(r.summary || '').split('\n').filter(Boolean);
  const body = [
    r.status === 'accepted' ? (r.kind === 'cancel' ? 'The visit is cancelled.' : 'The visit is updated.') : 'The visit stays as it was.',
    ...lines.slice(0, 2),
    r.decision_note ? `${who}: “${clip(r.decision_note, 160)}”` : '',
  ].filter(Boolean).join('\n');
  return {
    title: `${who} ${verb} your request for ${what}`,
    body,
    data: { kind: 'visit_change_decision', url: `/schedule?request=${r.id}`, request_id: r.id },
  };
}

/** Which side to tell now, or why nothing is sent. Pure. */
function notifyPlan(r, actorId) {
  if (!r) return { send: false, reason: 'not_found' };
  const me = String(actorId || '');
  if (r.status === 'pending') {
    if (String(r.requested_by) !== me) return { send: false, reason: 'not_requester' };
    if (r.request_notified_at) return { send: false, reason: 'already_sent' };
    return { send: true, side: 'request', to: String(r.owner_id), claim: 'request_notified_at' };
  }
  if (r.status === 'accepted' || r.status === 'denied') {
    if (String(r.decided_by || '') !== me) return { send: false, reason: 'not_decider' };
    if (r.decision_notified_at) return { send: false, reason: 'already_sent' };
    if (String(r.requested_by) === me) return { send: false, reason: 'self' };
    return { send: true, side: 'decision', to: String(r.requested_by), claim: 'decision_notified_at' };
  }
  return { send: false, reason: r.status };
}

function emailHtml(msg, link, escapeHtml) {
  const lines = String(msg.body).split('\n').map((l) => `<p style="margin:0 0 8px;font-size:15px;line-height:22px;color:#0F172A">${escapeHtml(l)}</p>`).join('');
  return `<!doctype html><html><body style="margin:0;background:#F1F5F9;font-family:-apple-system,Segoe UI,Roboto,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:12px"><tr><td style="padding:24px">
<p style="margin:0 0 14px;font-size:18px;font-weight:700;color:#0F172A">${escapeHtml(msg.title)}</p>
${lines}
<p style="margin:18px 0 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#1D6FB8;color:#fff;text-decoration:none;font-weight:700;padding:12px 18px;border-radius:10px">Open in DryOps</a></p>
</td></tr></table></td></tr></table></body></html>`;
}

function mount(app, deps) {
  const { requireAuth, sbGet, sbPatch, push, sendEmail, escapeHtml, UUID_RE, WEB_APP_URL, SUPABASE_URL, SUPABASE_SERVICE_KEY, log = console } = deps;
  const enc = encodeURIComponent;

  async function emailOf(profileId) {
    try {
      const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${enc(profileId)}`, {
        headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
      });
      if (!r.ok) return null;
      const u = await r.json().catch(() => null);
      return (u && u.email) || null;
    } catch { return null; }
  }

  async function nameOf(id) {
    if (!id) return '';
    const p = ((await sbGet(`profiles?id=eq.${enc(id)}&select=full_name`)) || [])[0];
    return (p && p.full_name) || '';
  }

  app.post('/visit-change-requests/:id/notify', requireAuth, async (req, res) => {
    const id = String(req.params.id || '');
    if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Bad id' });
    try {
      const r = ((await sbGet(`visit_change_requests?id=eq.${enc(id)}&select=*`)) || [])[0] || null;
      const plan = notifyPlan(r, req.userId);
      if (!plan.send) return res.json({ sent: false, reason: plan.reason });

      // Claim the side first so two taps never send twice.
      const claimed = await sbPatch('visit_change_requests', `id=eq.${enc(id)}&${plan.claim}=is.null`, { [plan.claim]: new Date().toISOString() });
      if (!Array.isArray(claimed) || !claimed.length) return res.json({ sent: false, reason: 'already_sent' });

      const visit = ((await sbGet(`inspections?id=eq.${enc(r.visit_id)}&select=task_label,jobs(name,client_name)`)) || [])[0] || null;
      const jobName = (visit && visit.jobs && (visit.jobs.name || visit.jobs.client_name)) || (visit && visit.task_label) || '';
      const msg = plan.side === 'request'
        ? requestMessage(r, { requesterName: await nameOf(r.requested_by), jobName })
        : decisionMessage(r, { deciderName: await nameOf(r.decided_by), jobName });

      const pushed = await push.toProfiles([plan.to], msg, plan.side === 'request' ? 'visit_change_request' : 'visit_change_decision');
      if (pushed > 0) return res.json({ sent: true, via: 'push' });

      // No phone with the app: the same words by email.
      const to = await emailOf(plan.to);
      if (!to) return res.json({ sent: false, reason: 'no_device_or_email' });
      const link = `${String(WEB_APP_URL || 'https://dryops.app').replace(/\/$/, '')}${msg.data.url}`;
      const mail = await sendEmail(to, msg.title, emailHtml(msg, link, escapeHtml));
      return res.json({ sent: !!mail.ok, via: 'email', error: mail.ok ? undefined : mail.error });
    } catch (e) {
      log.warn('[visit-change] notify', id, e.message);
      return res.status(500).json({ error: e.message });
    }
  });
}

module.exports = mount;
module.exports.requestMessage = requestMessage;
module.exports.decisionMessage = decisionMessage;
module.exports.notifyPlan = notifyPlan;
