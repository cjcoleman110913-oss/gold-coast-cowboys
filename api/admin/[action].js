import { addToMailchimp } from '../../lib/mailchimp.js';
import { wrap, send, readJson, HttpError, EMAIL_RE, EVENT_SLUGS, TICKET_TYPES, origin } from '../../lib/http.js';
import { query, tx } from '../../lib/db.js';
import {
  hashPassword, verifyPassword, checkPasswordStrength, sha256, newToken,
  startSession, endSession, requireAdmin, assertNotLocked, recordFailure, clearFailures
} from '../../lib/auth.js';
import { listCompetitions, ROLES } from '../../lib/passes.js';
import { computeResults, entrantsByRound, MARKS } from '../../lib/judging.js';
import { listBundles } from '../../lib/bundles.js';
import { getStripe } from '../../lib/stripe.js';
import { sendEmail } from '../../lib/notify.js';
import { renderEmail } from '../../lib/email.js';
import crypto from 'node:crypto';

const need = (req, method) => { if (req.method !== method) throw new HttpError(405, 'Method not allowed'); };
const url = (req) => new URL(req.url, 'http://x');
const dollarsToCents = (v) => Math.round(Number(v) * 100);

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

const actions = {
  // ---------- auth ----------
  async status(req, res) {
    need(req, 'GET');
    const { rows: [{ n }] } = await query('SELECT count(*)::int AS n FROM admins');
    send(res, 200, { needsSetup: n === 0 });
  },

  // The very first admin. Only works while there are no admins, and needs ADMIN_SETUP_KEY.
  async setup(req, res) {
    need(req, 'POST');
    const b = await readJson(req);
    if (!process.env.ADMIN_SETUP_KEY) throw new HttpError(503, 'ADMIN_SETUP_KEY is not configured on the server.');
    if (!safeEqual(b.setupKey || '', process.env.ADMIN_SETUP_KEY)) throw new HttpError(403, 'Wrong setup key.');
    const email = String(b.email || '').trim().toLowerCase();
    const name = String(b.name || '').trim().slice(0, 100);
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email.');
    if (!name) throw new HttpError(400, 'Enter your name.');
    checkPasswordStrength(b.password);
    const id = await tx(async (db) => {
      await db.query('LOCK TABLE admins IN EXCLUSIVE MODE');
      const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM admins');
      if (n > 0) throw new HttpError(409, 'Setup is already done. Ask an existing admin for an invite.');
      const { rows } = await db.query('INSERT INTO admins (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id',
        [email, name, hashPassword(b.password)]);
      return rows[0].id;
    });
    const csrf = startSession(res, id);
    send(res, 200, { ok: true, csrf });
  },

  async login(req, res) {
    need(req, 'POST');
    const b = await readJson(req);
    const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || '');
    await assertNotLocked(email);
    const { rows } = await query('SELECT id, password_hash FROM admins WHERE email = $1', [email]);
    // Always run a hash comparison so timing doesn't reveal whether the email exists.
    const ok = rows[0]
      ? verifyPassword(password, rows[0].password_hash)
      : (verifyPassword(password, 'scrypt$00000000000000000000000000000000$' + '00'.repeat(64)), false);
    if (!ok) {
      await recordFailure(email);
      throw new HttpError(401, 'Wrong email or password.');
    }
    await clearFailures(email);
    const csrf = startSession(res, rows[0].id);
    send(res, 200, { ok: true, csrf });
  },

  async logout(req, res) {
    need(req, 'POST');
    endSession(res);
    send(res, 200, { ok: true });
  },

  async me(req, res) {
    need(req, 'GET');
    const { admin, csrf } = await requireAdmin(req, { allowJudge: true });
    send(res, 200, { admin, csrf, events: EVENT_SLUGS });
  },

  // ---------- invites / admins ----------
  async 'invite-create'(req, res) {
    need(req, 'POST');
    const { admin } = await requireAdmin(req);
    const b = await readJson(req);
    const email = String(b.email || '').trim().toLowerCase() || null;
    if (email && !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email or leave it blank.');
    const role = b.role === 'judge' ? 'judge' : 'admin';
    const token = newToken();
    await query(`INSERT INTO invites (token_hash, email, role, created_by, expires_at) VALUES ($1,$2,$3,$4, now() + interval '7 days')`,
      [sha256(token), email, role, admin.id]);
    send(res, 200, { link: `${origin(req)}/admin/accept.html?token=${token}`, expiresInDays: 7 });
  },

  async invites(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const { rows } = await query(
      `SELECT i.id, i.email, i.role, i.expires_at, a.name AS invited_by FROM invites i LEFT JOIN admins a ON a.id = i.created_by
        WHERE i.used_at IS NULL AND i.expires_at > now() ORDER BY i.created_at DESC`);
    send(res, 200, { invites: rows });
  },

  async 'invite-revoke'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const b = await readJson(req);
    await query('DELETE FROM invites WHERE id = $1 AND used_at IS NULL', [Number(b.id)]);
    send(res, 200, { ok: true });
  },

  async 'invite-info'(req, res) {
    need(req, 'GET');
    const token = url(req).searchParams.get('token') || '';
    const { rows } = await query(
      'SELECT email, role FROM invites WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()', [sha256(token)]);
    if (!rows[0]) throw new HttpError(404, 'This invite link is invalid or has expired.');
    send(res, 200, { email: rows[0].email, role: rows[0].role });
  },

  async accept(req, res) {
    need(req, 'POST');
    const b = await readJson(req);
    const email = String(b.email || '').trim().toLowerCase();
    const name = String(b.name || '').trim().slice(0, 100);
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email.');
    if (!name) throw new HttpError(400, 'Enter your name.');
    checkPasswordStrength(b.password);
    const id = await tx(async (db) => {
      // Single-use: claim the invite atomically.
      const { rows } = await db.query(
        `UPDATE invites SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING email, role`,
        [sha256(String(b.token || ''))]);
      if (!rows[0]) throw new HttpError(404, 'This invite link is invalid or has expired.');
      if (rows[0].email && rows[0].email !== email) throw new HttpError(400, `This invite is for ${rows[0].email}.`);
      const { rows: dupe } = await db.query('SELECT 1 FROM admins WHERE email = $1', [email]);
      if (dupe[0]) throw new HttpError(409, 'An admin with that email already exists.');
      const r = await db.query('INSERT INTO admins (email, name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING id',
        [email, name, hashPassword(b.password), rows[0].role]);
      return r.rows[0].id;
    });
    const csrf = startSession(res, id);
    send(res, 200, { ok: true, csrf });
  },

  async admins(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const { rows } = await query('SELECT id, name, email, role, created_at FROM admins ORDER BY id');
    send(res, 200, { admins: rows });
  },

  async 'admin-remove'(req, res) {
    need(req, 'POST');
    const { admin } = await requireAdmin(req);
    const b = await readJson(req);
    const id = Number(b.id);
    if (id === admin.id) throw new HttpError(400, "You can't remove yourself.");
    await query('DELETE FROM admins WHERE id = $1', [id]);
    send(res, 200, { ok: true });
  },

  // ---------- competitions ----------
  async competitions(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    send(res, 200, { competitions: await listCompetitions({ includeInactive: true }) });
  },

  async 'competition-save'(req, res) {
    need(req, 'POST');
    const { admin } = await requireAdmin(req);
    const b = await readJson(req);
    const id = b.id ? Number(b.id) : null;
    const eventSlug = String(b.eventSlug || '') || null; // optional: show on one of the three GCC event pages
    if (eventSlug && !EVENT_SLUGS[eventSlug]) throw new HttpError(400, 'Unknown event page.');
    const title = String(b.title || '').trim().slice(0, 120);
    const style = String(b.style || '').trim().slice(0, 60) || null;
    const level = String(b.level || '').trim().slice(0, 60) || null;
    const location = String(b.location || '').trim().slice(0, 200) || null;
    const description = String(b.description || '').trim().slice(0, 2000) || null;
    const prize = String(b.prize || '').trim().slice(0, 300) || null;
    if (!title) throw new HttpError(400, 'Add a title.');
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(v + 'T00:00:00Z').getTime());
    const eventDate = String(b.date || '');
    if (!isDate(eventDate)) throw new HttpError(400, 'Choose the competition date.');
    const endDate = String(b.endDate || '') || null;
    if (endDate && (!isDate(endDate) || endDate < eventDate)) throw new HttpError(400, 'The end date must be on or after the start date.');
    if (!Array.isArray(b.passes) || !b.passes.length) throw new HttpError(400, 'Add at least one entry option.');
    if (b.passes.length > 30) throw new HttpError(400, 'That is too many entry options.');

    const passes = [];
    const names = new Set();
    for (const p of b.passes) {
      const role = p.role ? String(p.role) : null;
      if (role && !ROLES.includes(role)) throw new HttpError(400, 'Bad role.');
      const name = String(p.name || '').trim().slice(0, 80) || (role === 'lead' ? 'Lead' : role === 'follow' ? 'Follow' : '');
      if (!name) throw new HttpError(400, 'Give every entry option a name.');
      if (names.has(name.toLowerCase())) throw new HttpError(400, `Two entry options are named “${name}”. Names must be different.`);
      names.add(name.toLowerCase());
      const price = dollarsToCents(p.price);
      if (!Number.isFinite(price) || price < 50) throw new HttpError(400, `${name}: price must be at least $0.50.`);
      let cap = null;
      if (p.cap !== '' && p.cap != null) {
        cap = Number.parseInt(p.cap, 10);
        if (!Number.isInteger(cap) || cap < 0) throw new HttpError(400, `${name}: the limit must be a whole number (or blank for no limit).`);
      }
      let early = null, until = null;
      if (p.earlyPrice !== '' && p.earlyPrice != null) {
        early = dollarsToCents(p.earlyPrice);
        if (!Number.isFinite(early) || early < 50) throw new HttpError(400, `${name}: early-bird price must be at least $0.50.`);
        if (early >= price) throw new HttpError(400, `${name}: the early-bird price must be lower than the regular price.`);
        until = p.earlyUntil ? new Date(p.earlyUntil) : null;
        if (!until || Number.isNaN(until.getTime())) throw new HttpError(400, `${name}: set the early-bird deadline.`);
      }
      passes.push({ id: p.id ? Number(p.id) : null, name, role, price, cap, early, until: until ? until.toISOString() : null });
    }

    const outId = await tx(async (db) => {
      let cid = id;
      if (cid) {
        const r = await db.query(
          `UPDATE competitions SET event_slug=$2, title=$3, style=$4, level=$5, description=$6, active=$7,
                  event_date=$8, end_date=$9, location=$10, prize=$11 WHERE id=$1 RETURNING id`,
          [cid, eventSlug, title, style, level, description, b.active !== false, eventDate, endDate, location, prize]);
        if (!r.rows[0]) throw new HttpError(404, 'Competition not found.');
      } else {
        const r = await db.query(
          `INSERT INTO competitions (event_slug,title,style,level,description,active,event_date,end_date,location,created_by,prize)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [eventSlug, title, style, level, description, b.active !== false, eventDate, endDate, location, admin.id, prize]);
        cid = r.rows[0].id;
      }
      const { rows: existing } = await db.query(
        `SELECT pt.id, pt.name, (SELECT count(*)::int FROM orders o WHERE o.pass_type_id = pt.id AND (o.status = 'paid' OR (o.status = 'pending' AND o.expires_at > now()))) AS used
           FROM pass_types pt WHERE competition_id = $1 FOR UPDATE`, [cid]);
      for (const p of passes) {
        if (p.id && !existing.find((e) => e.id === p.id)) throw new HttpError(400, 'An entry option on this form no longer exists. Reload and try again.');
      }
      for (const old of existing) {
        if (!passes.find((p) => p.id === old.id)) {
          const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM orders WHERE pass_type_id = $1', [old.id]);
          if (n > 0) throw new HttpError(409, `“${old.name}” already has orders and can't be removed. Set its limit instead.`);
          await db.query('DELETE FROM pass_types WHERE id = $1', [old.id]);
        }
      }
      for (const p of passes) {
        const old = p.id ? existing.find((e) => e.id === p.id) : null;
        if (old) {
          if (p.cap != null && p.cap < old.used) throw new HttpError(409, `“${p.name}” limit can't be lower than the ${old.used} already sold or held.`);
          await db.query(`UPDATE pass_types SET name=$2, role=$3, cap=$4, price_cents=$5, early_price_cents=$6, early_until=$7 WHERE id=$1`,
            [old.id, p.name, p.role, p.cap, p.price, p.early, p.until]);
        } else {
          await db.query(`INSERT INTO pass_types (competition_id, name, role, cap, price_cents, early_price_cents, early_until) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [cid, p.name, p.role, p.cap, p.price, p.early, p.until]);
        }
      }
      return cid;
    });
    send(res, 200, { ok: true, id: outId });
  },

  async 'competition-delete'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const b = await readJson(req);
    const id = Number(b.id);
    const { rows: [{ n }] } = await query(
      `SELECT count(*)::int AS n FROM orders o JOIN pass_types pt ON pt.id = o.pass_type_id WHERE pt.competition_id = $1`, [id]);
    if (n > 0) throw new HttpError(409, 'This competition has entries, so it can’t be deleted. Hide it instead.');
    await query('DELETE FROM competitions WHERE id = $1', [id]);
    send(res, 200, { ok: true });
  },

  // ---------- judging ----------
  // Judges are admin-table accounts with role 'judge'. They can only reach the judge-* actions below.
  async judges(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const { rows } = await query(
      `SELECT a.id, a.name, a.email, COALESCE(array_agg(ja.competition_id) FILTER (WHERE ja.competition_id IS NOT NULL), '{}') AS competition_ids
         FROM admins a LEFT JOIN judge_assignments ja ON ja.judge_id = a.id WHERE a.role = 'judge' GROUP BY a.id ORDER BY a.name`);
    send(res, 200, { judges: rows });
  },

  async 'judge-assign'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const b = await readJson(req);
    const cid = Number.parseInt(b.competitionId, 10);
    const ids = [...new Set((Array.isArray(b.judgeIds) ? b.judgeIds : []).map((x) => Number.parseInt(x, 10)))];
    if (!Number.isInteger(cid) || ids.some((x) => !Number.isInteger(x))) throw new HttpError(400, 'Invalid request.');
    await tx(async (db) => {
      const { rows: c } = await db.query('SELECT 1 FROM competitions WHERE id = $1', [cid]);
      if (!c[0]) throw new HttpError(404, 'Competition not found.');
      if (ids.length) {
        const { rows: ok } = await db.query(`SELECT id FROM admins WHERE role = 'judge' AND id = ANY($1::int[])`, [ids]);
        if (ok.length !== ids.length) throw new HttpError(400, 'Only judges can be assigned.');
      }
      await db.query('DELETE FROM judge_assignments WHERE competition_id = $1', [cid]);
      for (const id of ids) await db.query('INSERT INTO judge_assignments (competition_id, judge_id) VALUES ($1,$2)', [cid, id]);
    });
    send(res, 200, { ok: true });
  },

  async results(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const cid = Number.parseInt(url(req).searchParams.get('competition'), 10);
    const { rows: [c] } = await query('SELECT id, title, results_published FROM competitions WHERE id = $1', [cid]);
    if (!c) throw new HttpError(404, 'Competition not found.');
    send(res, 200, { competition: { id: c.id, title: c.title, resultsPublished: c.results_published }, ...(await computeResults(cid)) });
  },

  async 'results-publish'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const b = await readJson(req);
    const r = await query('UPDATE competitions SET results_published = $2 WHERE id = $1 RETURNING id', [Number.parseInt(b.competitionId, 10), b.published === true]);
    if (!r.rows[0]) throw new HttpError(404, 'Competition not found.');
    send(res, 200, { ok: true });
  },

  // Move a competition to its next round, choosing who goes through. Judges only ever see the current round.
  async 'round-advance'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const b = await readJson(req);
    const cid = Number.parseInt(b.competitionId, 10);
    const to = String(b.toRound || '');
    if (!['semis', 'finals'].includes(to)) throw new HttpError(400, 'Choose semis or finals.');
    const ids = [...new Set((Array.isArray(b.orderIds) ? b.orderIds : []).map((x) => Number.parseInt(x, 10)))];
    if (!Number.isInteger(cid) || ids.some((x) => !Number.isInteger(x))) throw new HttpError(400, 'Invalid request.');
    if (!ids.length) throw new HttpError(400, 'Pick at least one dancer to advance.');
    await tx(async (db) => {
      const { rows: [c] } = await db.query('SELECT current_round FROM competitions WHERE id = $1 FOR UPDATE', [cid]);
      if (!c) throw new HttpError(404, 'Competition not found.');
      const from = c.current_round;
      if (from === 'finals' || (from === 'semis' && to !== 'finals') || from === to) throw new HttpError(409, `You can't move from ${from} to ${to}.`);
      const src = from === 'prelims'
        ? `SELECT o.id FROM orders o JOIN pass_types pt ON pt.id = o.pass_type_id WHERE pt.competition_id = $1 AND o.status = 'paid'`
        : `SELECT o.id FROM round_entries re JOIN orders o ON o.id = re.order_id JOIN pass_types pt ON pt.id = o.pass_type_id WHERE pt.competition_id = $1 AND re.round = '${from}' AND o.status = 'paid'`;
      const { rows: ok } = await db.query(`SELECT id FROM (${src}) x WHERE id = ANY($2::int[])`, [cid, ids]);
      if (ok.length !== ids.length) throw new HttpError(400, `Everyone advancing must be in ${from}.`);
      await db.query(`DELETE FROM round_entries WHERE round = $2 AND order_id IN (SELECT o.id FROM orders o JOIN pass_types pt ON pt.id = o.pass_type_id WHERE pt.competition_id = $1)`, [cid, to]);
      for (const id of ids) await db.query('INSERT INTO round_entries (order_id, round) VALUES ($1,$2)', [id, to]);
      await db.query('UPDATE competitions SET current_round = $2 WHERE id = $1', [cid, to]);
    });
    send(res, 200, { ok: true });
  },

  // Go back a round (e.g. a mistake). Keeps all marks and placements.
  async 'round-back'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const cid = Number.parseInt((await readJson(req)).competitionId, 10);
    const r = await query(`UPDATE competitions SET current_round = CASE current_round WHEN 'finals' THEN
        (CASE WHEN EXISTS (SELECT 1 FROM round_entries re JOIN orders o ON o.id = re.order_id JOIN pass_types pt ON pt.id = o.pass_type_id WHERE pt.competition_id = $1 AND re.round = 'semis') THEN 'semis' ELSE 'prelims' END)
        ELSE 'prelims' END WHERE id = $1 RETURNING current_round`, [cid]);
    if (!r.rows[0]) throw new HttpError(404, 'Competition not found.');
    send(res, 200, { ok: true, currentRound: r.rows[0].current_round });
  },

  // --- what a judge sees: only their assigned competitions, only the current round, only their own marks ---
  async 'judge-competitions'(req, res) {
    need(req, 'GET');
    const { admin } = await requireAdmin(req, { allowJudge: true });
    if (admin.role !== 'judge') throw new HttpError(403, 'This page is for judges.');
    const { rows } = await query(
      `SELECT c.id, c.title, c.event_date, c.location, c.current_round FROM judge_assignments ja JOIN competitions c ON c.id = ja.competition_id
        WHERE ja.judge_id = $1 ORDER BY c.event_date NULLS LAST, c.title`, [admin.id]);
    send(res, 200, { competitions: rows, judge: { name: admin.name } });
  },

  async 'judge-entries'(req, res) {
    need(req, 'GET');
    const { admin } = await requireAdmin(req, { allowJudge: true });
    if (admin.role !== 'judge') throw new HttpError(403, 'This page is for judges.');
    const cid = Number.parseInt(url(req).searchParams.get('competition'), 10);
    const { rows: [c] } = await query(
      `SELECT c.id, c.title, c.current_round FROM judge_assignments ja JOIN competitions c ON c.id = ja.competition_id WHERE ja.judge_id = $1 AND c.id = $2`, [admin.id, cid]);
    if (!c) throw new HttpError(403, 'You are not assigned to this competition.');
    const entrants = await entrantsByRound(cid, c.current_round);
    const { rows: mine } = c.current_round === 'finals'
      ? await query(`SELECT order_id, place FROM placements WHERE judge_id = $1 AND order_id = ANY($2::int[])`, [admin.id, entrants.map((e) => e.order_id)])
      : await query(`SELECT order_id, mark FROM marks WHERE judge_id = $1 AND round = $2 AND order_id = ANY($3::int[])`, [admin.id, c.current_round, entrants.map((e) => e.order_id)]);
    const groups = [];
    for (const e of entrants) {
      let g = groups.find((x) => x.passTypeId === e.pt_id);
      if (!g) groups.push(g = { passTypeId: e.pt_id, name: e.pt_name, entries: [] });
      const m = mine.find((x) => x.order_id === e.order_id);
      g.entries.push({ orderId: e.order_id, name: e.name, mark: m?.mark ?? null, place: m?.place ?? null });
    }
    if (c.current_round === 'finals') for (const g of groups) g.entries.sort((a, b) => (a.place ?? 1e9) - (b.place ?? 1e9) || a.orderId - b.orderId);
    send(res, 200, { competition: { id: c.id, title: c.title }, round: c.current_round, groups });
  },

  // Prelims / semis: Yes, Alt 1, Alt 2 or No for one dancer.
  async 'judge-mark'(req, res) {
    need(req, 'POST');
    const { admin } = await requireAdmin(req, { allowJudge: true });
    if (admin.role !== 'judge') throw new HttpError(403, 'This page is for judges.');
    const b = await readJson(req);
    const orderId = Number.parseInt(b.orderId, 10);
    if (!Number.isInteger(orderId)) throw new HttpError(400, 'Invalid request.');
    const mark = b.mark == null || b.mark === '' ? null : String(b.mark);
    if (mark && !MARKS.includes(mark)) throw new HttpError(400, 'Mark must be Yes, Alt 1, Alt 2 or No.');
    const { rows: [o] } = await query(
      `SELECT o.id, c.current_round FROM orders o JOIN pass_types pt ON pt.id = o.pass_type_id JOIN competitions c ON c.id = pt.competition_id
         JOIN judge_assignments ja ON ja.competition_id = c.id AND ja.judge_id = $2 WHERE o.id = $1 AND o.status = 'paid'`, [orderId, admin.id]);
    if (!o) throw new HttpError(403, 'You are not assigned to mark this dancer.');
    if (o.current_round === 'finals') throw new HttpError(409, 'The finals are ranked, not marked.');
    const { rows: inRound } = await query(
      o.current_round === 'prelims' ? 'SELECT 1' : `SELECT 1 FROM round_entries WHERE order_id = $1 AND round = 'semis'`, o.current_round === 'prelims' ? [] : [orderId]);
    if (!inRound[0]) throw new HttpError(409, 'That dancer is not in this round.');
    if (!mark) await query('DELETE FROM marks WHERE order_id = $1 AND judge_id = $2 AND round = $3', [orderId, admin.id, o.current_round]);
    else await query(
      `INSERT INTO marks (order_id, judge_id, round, mark) VALUES ($1,$2,$3,$4)
       ON CONFLICT (order_id, judge_id, round) DO UPDATE SET mark = $4, updated_at = now()`, [orderId, admin.id, o.current_round, mark]);
    send(res, 200, { ok: true });
  },

  // Finals: the judge's full ranking of one entry type, best first. Replaces any earlier ranking.
  async 'judge-rank'(req, res) {
    need(req, 'POST');
    const { admin } = await requireAdmin(req, { allowJudge: true });
    if (admin.role !== 'judge') throw new HttpError(403, 'This page is for judges.');
    const b = await readJson(req);
    const cid = Number.parseInt(b.competitionId, 10), ptId = Number.parseInt(b.passTypeId, 10);
    const order = (Array.isArray(b.orderIds) ? b.orderIds : []).map((x) => Number.parseInt(x, 10));
    if (!Number.isInteger(cid) || !Number.isInteger(ptId) || order.some((x) => !Number.isInteger(x))) throw new HttpError(400, 'Invalid request.');
    await tx(async (db) => {
      const { rows: [c] } = await db.query(
        `SELECT c.current_round FROM judge_assignments ja JOIN competitions c ON c.id = ja.competition_id WHERE ja.judge_id = $1 AND c.id = $2`, [admin.id, cid]);
      if (!c) throw new HttpError(403, 'You are not assigned to this competition.');
      if (c.current_round !== 'finals') throw new HttpError(409, 'The competition is not in the finals.');
      const { rows: fin } = await db.query(
        `SELECT o.id FROM round_entries re JOIN orders o ON o.id = re.order_id JOIN pass_types pt ON pt.id = o.pass_type_id
          WHERE pt.competition_id = $1 AND pt.id = $2 AND re.round = 'finals' AND o.status = 'paid'`, [cid, ptId]);
      const want = fin.map((r) => r.id).sort((x, y) => x - y), got = [...order].sort((x, y) => x - y);
      if (!want.length || want.length !== got.length || want.some((v, i) => v !== got[i])) throw new HttpError(400, 'Rank every finalist in this group exactly once.');
      await db.query('DELETE FROM placements WHERE judge_id = $1 AND order_id = ANY($2::int[])', [admin.id, want]);
      for (let i = 0; i < order.length; i++) await db.query('INSERT INTO placements (order_id, judge_id, place) VALUES ($1,$2,$3)', [order[i], admin.id, i + 1]);
    });
    send(res, 200, { ok: true });
  },

  // ---------- buyers ----------
  async orders(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    send(res, 200, { orders: await fetchOrders(url(req).searchParams) });
  },

  // ---------- season-pass bundles ----------
  async bundles(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    send(res, 200, { bundles: await listBundles(), orders: await fetchBundleOrders(url(req).searchParams) });
  },

  // Customer asked to cancel by email: stop future charges (the terms say GCC handles this, not the buyer).
  async 'bundle-cancel-plan'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const id = Number.parseInt((await readJson(req)).id, 10);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid request.');
    const { rows: [o] } = await query(`SELECT * FROM bundle_orders WHERE id = $1 AND plan = 'monthly' AND plan_status IN ('active','past_due')`, [id]);
    if (!o) throw new HttpError(409, 'That plan can’t be canceled (already canceled, paid off, or not a monthly plan).');
    if (o.stripe_subscription_id) {
      try { await getStripe().subscriptions.cancel(o.stripe_subscription_id); }
      catch (e) { console.error('cancel failed', e); throw new HttpError(502, 'Stripe would not cancel it. Check the subscription in Stripe.'); }
    }
    await query(`UPDATE bundle_orders SET plan_status = 'canceled' WHERE id = $1`, [id]);
    const { rows: [{ name }] } = await query('SELECT name FROM bundles WHERE slug = $1', [o.bundle_slug]);
    await sendEmail({ to: o.email, subject: 'Your GCC All Access Pass cancellation is confirmed',
      ...renderEmail({ preheader: 'Future payments have been stopped.', eyebrow: 'Season pass', heading: 'Your plan has been canceled',
        intro: [`Hi ${String(o.buyer_name).split(' ')[0]}, we’ve processed your cancellation for the ${name} pass.`],
        details: [['Future payments', 'Stopped'], ['Remaining balance owed', 'None'], ['Remaining pass benefits', 'Forfeited'], ['Amounts already paid', 'Non-refundable, except where required by law']],
        outro: ['As described in the Terms & Conditions you accepted. You’re welcome to buy a new pass in the future, subject to availability. Questions? Just reply to this email.'] }) });
    send(res, 200, { ok: true });
  },

  // Free up a spot held by a canceled / abandoned payment plan.
  async 'bundle-release'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const id = Number.parseInt((await readJson(req)).id, 10);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid request.');
    const { rows } = await query(
      `UPDATE bundle_orders SET status = 'refunded' WHERE id = $1 AND plan = 'monthly' AND plan_status = 'canceled' AND status = 'paid' RETURNING id`, [id]);
    if (!rows.length) throw new HttpError(409, 'Only a canceled payment plan can be released.');
    send(res, 200, { ok: true });
  },

  async 'bundles-csv'(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const rows = await fetchBundleOrders(url(req).searchParams);
    const esc = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [['Order', 'Status', 'Name', 'Email', 'Bundle', 'Plan', 'Monthly payments made', 'Plan status', 'Past due since', 'Terms accepted', 'Paid so far (USD)', 'Plan total (USD)', 'Paid at'].join(',')].concat(rows.map((o) => [
      o.id, o.status, o.buyer_name, o.email, o.bundle_name, o.plan === 'monthly' ? 'Monthly' : 'Full',
      o.plan === 'monthly' ? `${o.monthly_paid} of ${o.plan_months}` : '', o.plan_status || '',
      o.plan_past_due_since ? new Date(o.plan_past_due_since).toISOString() : '', o.terms_accepted_at ? `${new Date(o.terms_accepted_at).toISOString()} (v${o.terms_version})` : '',
      ((o.plan === 'monthly' ? o.plan_paid_cents : o.amount_cents) / 100).toFixed(2),
      o.plan === 'monthly' ? (o.plan_total_cents / 100).toFixed(2) : (o.amount_cents / 100).toFixed(2),
      o.paid_at ? new Date(o.paid_at).toISOString() : ''
    ].map(esc).join(',')));
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="gcc-bundles.csv"');
    res.end(lines.join('\n'));
  },

  // ---------- pass / voucher redemptions ----------
  async redemptions(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    send(res, 200, { redemptions: await fetchRedemptions(url(req).searchParams) });
  },

  async 'redemption-update'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const b = await readJson(req);
    const id = Number(b.id);
    if (!Number.isInteger(id) || !['new', 'done'].includes(b.status)) throw new HttpError(400, 'Invalid request.');
    const { rows } = await query('UPDATE redemptions SET status = $1 WHERE id = $2 RETURNING id', [b.status, id]);
    if (!rows.length) throw new HttpError(404, 'Not found');
    send(res, 200, { ok: true });
  },

  async 'redemptions-csv'(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const rows = await fetchRedemptions(url(req).searchParams);
    const esc = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const head = ['ID', 'Submitted', 'Status', 'Name', 'Email', 'Event', 'Ticket', 'Competition', 'Won at'];
    const lines = [head.join(',')].concat(rows.map((r) => [
      r.id, new Date(r.created_at).toISOString(), r.status, r.name, r.email, EVENT_SLUGS[r.event_slug] || r.event_slug,
      TICKET_TYPES[r.ticket_type] || r.ticket_type, r.competition || '', r.won_at
    ].map(esc).join(',')));
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="gcc-redemptions.csv"');
    res.end(lines.join('\n'));
  },

  // ---------- newsletter subscribers ----------
  async subscribers(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const { rows } = await query('SELECT name, email, source, created_at, mc_status FROM subscribers ORDER BY created_at DESC LIMIT 5000');
    send(res, 200, { subscribers: rows });
  },
  async 'subscribers-sync'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const { rows } = await query(`SELECT email, source, name FROM subscribers WHERE mc_status IS DISTINCT FROM 'ok' ORDER BY id LIMIT 500`);
    let ok = 0; let last = '';
    for (const r of rows) {
      const st = await addToMailchimp(r.email, r.source, r.name);
      await query('UPDATE subscribers SET mc_status = $1 WHERE email = $2', [st, r.email]);
      if (st === 'ok') ok++; else last = st;
    }
    send(res, 200, { tried: rows.length, ok, lastError: last });
  },
  async 'subscribers-csv'(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const { rows } = await query('SELECT name, email, source, created_at FROM subscribers ORDER BY created_at DESC');
    const esc = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = ['Name,Email,Source,Signed up'].concat(rows.map((r) => [r.name || '', r.email, r.source || '', new Date(r.created_at).toISOString()].map(esc).join(',')));
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="gcc-newsletter.csv"');
    res.end(lines.join('\n'));
  },

  // ---------- roommate / partner listings ----------
  async listings(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const all = url(req).searchParams.get('status') === 'all';
    const { rows } = await query(
      `SELECT l.*, (SELECT count(*)::int FROM listing_requests r WHERE r.listing_id = l.id) AS requests
         FROM listings l ${all ? '' : `WHERE l.status = 'open' AND l.expires_at > now()`} ORDER BY l.created_at DESC LIMIT 1000`);
    send(res, 200, { listings: rows });
  },

  async 'listing-remove'(req, res) {
    need(req, 'POST');
    await requireAdmin(req);
    const id = Number((await readJson(req)).id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid request.');
    const { rows } = await query(`UPDATE listings SET status = 'removed', closed_at = now() WHERE id = $1 RETURNING id`, [id]);
    if (!rows.length) throw new HttpError(404, 'Not found');
    send(res, 200, { ok: true });
  },

  async 'orders-csv'(req, res) {
    need(req, 'GET');
    await requireAdmin(req);
    const rows = await fetchOrders(url(req).searchParams);
    const esc = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralize spreadsheet formula injection
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const head = ['Order', 'Status', 'Name', 'Email', 'Event', 'Event date', 'Location', 'Entry', 'Amount (USD)', 'Paid at'];
    const lines = [head.join(',')].concat(rows.map((o) => [
      o.id, o.status, o.buyer_name, o.email, o.title, o.event_date ? new Date(o.event_date).toISOString().slice(0, 10) : '', o.location || '',
      o.pass_name || '', (o.amount_cents / 100).toFixed(2), o.paid_at ? new Date(o.paid_at).toISOString() : ''
    ].map(esc).join(',')));
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="gcc-buyers.csv"');
    res.end(lines.join('\n'));
  }
};

async function fetchBundleOrders(sp) {
  const params = [];
  const where = [];
  const status = sp.get('status');
  if (status && status !== 'all') { params.push(status); where.push(`o.status = $${params.length}`); }
  else if (!status) where.push(`o.status IN ('paid','refunded')`);
  const slug = sp.get('bundle');
  if (slug) { params.push(slug); where.push(`o.bundle_slug = $${params.length}`); }
  const { rows } = await query(
    `SELECT o.id, o.status, o.buyer_name, o.email, o.amount_cents, o.paid_at, o.created_at, o.bundle_slug, b.name AS bundle_name,
            o.plan, o.plan_months, o.plan_monthly_cents, o.plan_total_cents, o.plan_status, o.plan_past_due_since, o.terms_version, o.terms_accepted_at,
            (SELECT count(*)::int FROM bundle_payments p WHERE p.order_id = o.id AND p.kind = 'monthly') AS monthly_paid,
            (SELECT COALESCE(sum(p.amount_cents),0)::int FROM bundle_payments p WHERE p.order_id = o.id) AS plan_paid_cents
       FROM bundle_orders o JOIN bundles b ON b.slug = o.bundle_slug
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY COALESCE(o.paid_at, o.created_at) DESC LIMIT 5000`, params);
  return rows;
}

async function fetchRedemptions(sp) {
  const status = sp.get('status');
  const where = status === 'all' ? '' : `WHERE status = '${status === 'done' ? 'done' : 'new'}'`;
  const { rows } = await query(`SELECT * FROM redemptions ${where} ORDER BY created_at DESC LIMIT 5000`);
  return rows;
}

async function fetchOrders(sp) {
  const params = [];
  const where = [];
  const status = sp.get('status');
  if (status && status !== 'all') { params.push(status); where.push(`o.status = $${params.length}`); }
  else if (!status) where.push(`o.status IN ('paid','refunded')`);
  const comp = Number.parseInt(sp.get('competition'), 10);
  if (Number.isInteger(comp)) { params.push(comp); where.push(`c.id = $${params.length}`); }
  const ev = sp.get('event');
  if (ev === 'none') where.push('c.event_slug IS NULL');
  else if (ev) { params.push(ev); where.push(`c.event_slug = $${params.length}`); }
  const { rows } = await query(
    `SELECT o.id, o.status, o.buyer_name, o.email, o.amount_cents, o.paid_at, o.created_at,
            pt.name AS pass_name, pt.role, c.id AS competition_id, c.title, c.style, c.level, c.event_slug, c.event_date, c.location
       FROM orders o JOIN pass_types pt ON pt.id = o.pass_type_id JOIN competitions c ON c.id = pt.competition_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY COALESCE(o.paid_at, o.created_at) DESC LIMIT 5000`, params);
  return rows;
}

export default wrap(async (req, res) => {
  const action = req.query?.action || url(req).pathname.split('/').pop();
  const fn = Object.hasOwn(actions, action) ? actions[action] : null;
  if (!fn) throw new HttpError(404, 'Not found');
  await fn(req, res);
});
