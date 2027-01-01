import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './harness.js';
import { relativePlacement } from '../lib/judging.js';

let S;
test.before(async () => { S = await startServer(); });
test.after(async () => { await S.close(); });

test('relative placement: majority, sums, head-to-head and shared places', () => {
  const rp = (o, j) => Object.fromEntries([...relativePlacement(new Map(Object.entries(o)), j)]);
  // clear winners
  assert.deepEqual(rp({ A: [1, 1, 2], B: [2, 3, 1], C: [3, 2, 3] }, 3), { A: 1, B: 2, C: 3 });
  assert.deepEqual(rp({ A: [1, 2, 1], B: [2, 1, 2], C: [3, 3, 3], D: [4, 4, 4] }, 3), { A: 1, B: 2, C: 3, D: 4 });
  // no majority for 1st at level 1: decided at level 2 by count then sum
  assert.deepEqual(rp({ A: [1, 2, 3], B: [2, 1, 3], C: [3, 3, 1] }, 3), { A: 1, B: 1, C: 3 }, 'dead tie shares the place');
  // same count at a level -> lowest sum wins
  assert.deepEqual(rp({ A: [1, 1, 5, 5, 5], B: [2, 2, 1, 1, 5], C: [3, 3, 2, 2, 1], D: [4, 4, 3, 3, 2], E: [5, 5, 4, 4, 3] }, 5).B, 1, 'B has the majority of 1sts-or-2nds with the lowest sum');
  // head-to-head breaks an equal count and sum
  const h = rp({ A: [1, 3, 2], B: [2, 1, 3], C: [3, 2, 1] }, 3);
  assert.deepEqual(Object.values(h).sort(), [1, 1, 1], 'three-way dead tie');
  // even number of judges needs more than half
  assert.equal(rp({ A: [1, 1, 2, 2], B: [2, 2, 1, 1] }, 4).A, 1, 'tie on count/sum/head-to-head is shared');
});

class Client {
  constructor() { this.cookie = ''; this.csrf = ''; }
  async req(method, path, body) {
    const h = {};
    if (body !== undefined) h['content-type'] = 'application/json';
    if (this.cookie) h.cookie = this.cookie;
    if (this.csrf && method !== 'GET') h['x-csrf-token'] = this.csrf;
    const r = await fetch(S.base + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) this.cookie = sc.split(';')[0];
    let json; try { json = JSON.parse(await r.text()); } catch {}
    if (json?.csrf) this.csrf = json.csrf;
    return { status: r.status, json };
  }
}
const PW = 'correct-horse-battery';
const owner = new Client(), J = [new Client(), new Client(), new Client()], outsider = new Client();
let compId, leadId, followId, O = {}, judgeIds = [];
const future = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
const mark = (c, name, m) => c.req('POST', '/api/admin/judge-mark', { orderId: O[name], mark: m });
const entries = async (c) => (await c.req('GET', `/api/admin/judge-entries?competition=${compId}`)).json;
const results = async () => (await owner.req('GET', `/api/admin/results?competition=${compId}`)).json;
const flat = (groups) => Object.fromEntries(groups.flatMap((g) => g.entries.map((e) => [e.name, e])));

test('setup: competition, paid entrants, three judges', async () => {
  assert.equal((await owner.req('POST', '/api/admin/setup', { setupKey: 'setup-key-123', email: 'o@x.com', name: 'Owner', password: PW })).status, 200);
  compId = (await owner.req('POST', '/api/admin/competition-save', { title: 'Open Jack & Jill', date: future(30), passes: [{ role: 'lead', price: 50 }, { role: 'follow', price: 50 }] })).json.id;
  const pub = (await new Client().req('GET', '/api/passes')).json.competitions[0];
  leadId = pub.passes.find((p) => p.role === 'lead').id; followId = pub.passes.find((p) => p.role === 'follow').id;
  for (const [pt, name] of [[leadId, 'Lee Lead'], [leadId, 'Sam Lead'], [leadId, 'Pat Lead'], [leadId, 'Quinn Lead'], [followId, 'Fran Follow'], [followId, 'Fay Follow']]) {
    assert.equal((await new Client().req('POST', '/api/checkout', { passTypeId: pt, email: `${name.split(' ')[0].toLowerCase()}@x.com`, name })).status, 200);
  }
  const { rows } = await S.db.query('SELECT id, stripe_session_id sid, buyer_name FROM orders ORDER BY id');
  for (const o of rows.filter((x) => x.buyer_name !== 'Pat Lead')) await fetch(`${S.base}/__dev/pay?session_id=${o.sid}&type=checkout.session.completed`, { method: 'POST' });
  O = Object.fromEntries(rows.map((o) => [o.buyer_name, o.id]));
  for (let i = 0; i < 3; i++) {
    const inv = await owner.req('POST', '/api/admin/invite-create', { role: 'judge' });
    const token = new URL(inv.json.link).searchParams.get('token');
    assert.equal((await J[i].req('POST', '/api/admin/accept', { token, email: `j${i + 1}@x.com`, name: `Judge ${i + 1}`, password: PW })).status, 200);
  }
  await makeOutsider();
  judgeIds = (await owner.req('GET', '/api/admin/judges')).json.judges.sort((a, b) => a.name.localeCompare(b.name)).map((j) => j.id);
  assert.equal(judgeIds.length, 4);
});
async function makeOutsider() {
  const inv = await owner.req('POST', '/api/admin/invite-create', { role: 'judge' });
  await outsider.req('POST', '/api/admin/accept', { token: new URL(inv.json.link).searchParams.get('token'), email: 'out@x.com', name: 'Zed Outsider', password: PW });
}

test('judges are locked out of every admin action', async () => {
  for (const [m, p] of [['GET', '/api/admin/orders'], ['GET', '/api/admin/competitions'], ['GET', '/api/admin/admins'], ['GET', `/api/admin/results?competition=${compId}`],
    ['POST', '/api/admin/invite-create'], ['POST', '/api/admin/judge-assign'], ['POST', '/api/admin/round-advance'], ['POST', '/api/admin/round-back'], ['POST', '/api/admin/results-publish'], ['GET', '/api/admin/orders-csv']]) {
    assert.equal((await J[0].req(m, p, m === 'POST' ? {} : undefined)).status, 403, `${m} ${p}`);
  }
  assert.equal((await owner.req('GET', '/api/admin/judge-competitions')).status, 403, 'admins do not judge');
});

test('assignment rules', async () => {
  const me = (await owner.req('GET', '/api/admin/me')).json.admin.id;
  assert.equal((await owner.req('POST', '/api/admin/judge-assign', { competitionId: compId, judgeIds: [me] })).status, 400, 'an admin is not a judge');
  assert.equal((await owner.req('POST', '/api/admin/judge-assign', { competitionId: 9999, judgeIds: [] })).status, 404);
  assert.equal((await J[0].req('GET', `/api/admin/judge-entries?competition=${compId}`)).status, 403, 'unassigned');
  const byName = Object.fromEntries((await owner.req('GET', '/api/admin/judges')).json.judges.map((j) => [j.name, j.id]));
  assert.equal((await owner.req('POST', '/api/admin/judge-assign', { competitionId: compId, judgeIds: [byName['Judge 1'], byName['Judge 2'], byName['Judge 3']] })).status, 200);
  assert.equal((await J[0].req('GET', '/api/admin/judge-competitions')).json.competitions[0].current_round, 'prelims');
  assert.equal((await outsider.req('GET', `/api/admin/judge-entries?competition=${compId}`)).status, 403);
});

test('prelims: Yes / Alt 1 / Alt 2 / No, only paid dancers, private to each judge', async () => {
  const e = await entries(J[0]);
  assert.equal(e.round, 'prelims');
  assert.deepEqual(e.groups.flatMap((g) => g.entries.map((x) => x.name)).sort(), ['Fay Follow', 'Fran Follow', 'Lee Lead', 'Quinn Lead', 'Sam Lead'], 'unpaid dancer hidden');
  assert.equal((await mark(J[0], 'Pat Lead', 'yes')).status, 403, 'unpaid');
  assert.equal((await mark(J[0], 'Lee Lead', 'maybe')).status, 400);
  assert.equal((await mark(outsider, 'Lee Lead', 'yes')).status, 403, 'unassigned judge');
  // Lee: yes x3; Sam: yes, yes, alt1; Quinn: alt1, no, alt2; Fran: yes x2 + no; Fay: yes x3
  for (const [n, ms] of Object.entries({ 'Lee Lead': ['yes', 'yes', 'yes'], 'Sam Lead': ['yes', 'yes', 'alt1'], 'Quinn Lead': ['alt1', 'no', 'alt2'], 'Fran Follow': ['yes', 'yes', 'no'], 'Fay Follow': ['yes', 'yes', 'yes'] })) {
    for (let i = 0; i < 3; i++) assert.equal((await mark(J[i], n, ms[i])).status, 200);
  }
  assert.equal((await mark(J[1], 'Quinn Lead', 'alt1')).status, 200, 'change a mark');
  assert.equal((await mark(J[1], 'Quinn Lead', null)).status, 200, 'clear a mark');
  assert.equal((await mark(J[1], 'Quinn Lead', 'no')).status, 200);
  assert.equal(flat((await entries(J[1])).groups)['Quinn Lead'].mark, 'no');
  assert.equal(flat((await entries(J[0])).groups)['Quinn Lead'].mark, 'alt1', 'each judge sees only their own marks');
  assert.equal((await J[0].req('POST', '/api/admin/judge-rank', { competitionId: compId, passTypeId: leadId, orderIds: [O['Lee Lead']] })).status, 409, 'not finals yet');
  const r = await results();
  const t = flat(r.prelims);
  assert.deepEqual([t['Lee Lead'].yes, t['Sam Lead'].yes, t['Sam Lead'].alt1, t['Quinn Lead'].no, t['Quinn Lead'].alt2], [3, 2, 1, 1, 1]);
  assert.deepEqual(r.prelims.find((g) => g.role === 'lead').entries.map((x) => x.name), ['Lee Lead', 'Sam Lead', 'Quinn Lead'], 'sorted by yes, then alts');
  assert.equal(t['Fran Follow'].suggested, true); assert.equal(t['Quinn Lead'].suggested, false);
});

test('advancing: validation, judges then only see who advanced', async () => {
  const adv = (toRound, names) => owner.req('POST', '/api/admin/round-advance', { competitionId: compId, toRound, orderIds: names.map((n) => O[n]) });
  assert.equal((await adv('quarterfinals', ['Lee Lead'])).status, 400);
  assert.equal((await adv('semis', [])).status, 400);
  assert.equal((await adv('semis', ['Pat Lead'])).status, 400, 'unpaid dancer cannot advance');
  assert.equal((await adv('semis', ['Lee Lead', 'Sam Lead', 'Fran Follow', 'Fay Follow'])).status, 200);
  assert.equal((await J[0].req('GET', '/api/admin/judge-competitions')).json.competitions[0].current_round, 'semis');
  const e = await entries(J[0]);
  assert.equal(e.round, 'semis');
  assert.deepEqual(Object.keys(flat(e.groups)).sort(), ['Fay Follow', 'Fran Follow', 'Lee Lead', 'Sam Lead']);
  assert.equal(flat(e.groups)['Lee Lead'].mark, null, 'semis marks start fresh');
  assert.equal((await mark(J[0], 'Quinn Lead', 'yes')).status, 409, 'cut dancers cannot be marked');
  assert.equal((await adv('semis', ['Lee Lead'])).status, 409, 'cannot advance to the round you are in');
  for (const n of ['Lee Lead', 'Sam Lead', 'Fran Follow', 'Fay Follow']) for (let i = 0; i < 3; i++) await mark(J[i], n, 'yes');
  const r = await results();
  assert.equal(flat(r.semis)['Lee Lead'].yes, 3);
  assert.equal(flat(r.prelims)['Lee Lead'].advanced, true); assert.equal(flat(r.prelims)['Quinn Lead'].advanced, false);
  assert.equal((await adv('finals', ['Quinn Lead'])).status, 400, 'finalists must come from the semis');
  assert.equal((await adv('finals', ['Lee Lead', 'Sam Lead', 'Fran Follow', 'Fay Follow'])).status, 200);
});

test('finals: each judge ranks every finalist once; results by relative placement', async () => {
  assert.equal((await mark(J[0], 'Lee Lead', 'yes')).status, 409, 'finals are ranked, not marked');
  const rank = (c, pt, names) => c.req('POST', '/api/admin/judge-rank', { competitionId: compId, passTypeId: pt, orderIds: names.map((n) => O[n]) });
  assert.equal((await rank(J[0], leadId, ['Lee Lead'])).status, 400, 'must rank everyone');
  assert.equal((await rank(J[0], leadId, ['Lee Lead', 'Lee Lead'])).status, 400, 'no duplicates');
  assert.equal((await rank(J[0], leadId, ['Lee Lead', 'Quinn Lead'])).status, 400, 'Quinn is not a finalist');
  assert.equal((await rank(J[0], leadId, ['Lee Lead', 'Fran Follow'])).status, 400, 'wrong group');
  assert.equal((await rank(outsider, leadId, ['Lee Lead', 'Sam Lead'])).status, 403);
  assert.equal((await rank(J[0], leadId, ['Lee Lead', 'Sam Lead'])).status, 200);
  assert.equal((await rank(J[1], leadId, ['Sam Lead', 'Lee Lead'])).status, 200);
  let r = (await results()).finals.find((g) => g.role === 'lead');
  assert.equal(r.judgesDone, 2); // two judges so far: 1-1 dead tie shares the place
  assert.deepEqual(r.entries.map((e) => e.place), [1, 1]);
  assert.equal((await rank(J[2], leadId, ['Lee Lead', 'Sam Lead'])).status, 200);
  for (const j of J) assert.equal((await rank(j, followId, ['Fay Follow', 'Fran Follow'])).status, 200);
  assert.equal((await rank(J[1], leadId, ['Lee Lead', 'Sam Lead'])).status, 200, 'a judge can re-rank');
  const fin = (await results()).finals;
  assert.deepEqual(fin.find((g) => g.role === 'lead').entries.map((e) => [e.name, e.place]), [['Lee Lead', 1], ['Sam Lead', 2]]);
  assert.deepEqual(fin.find((g) => g.role === 'follow').entries.map((e) => [e.name, e.place]), [['Fay Follow', 1], ['Fran Follow', 2]]);
  const mine = (await entries(J[1])).groups.find((g) => g.name === 'Lead').entries;
  assert.deepEqual(mine.map((e) => [e.name, e.place]), [['Lee Lead', 1], ['Sam Lead', 2]], 'judge sees their own ranking');
  assert.equal((await owner.req('POST', '/api/admin/round-advance', { competitionId: compId, toRound: 'finals', orderIds: [O['Lee Lead']] })).status, 409, 'finals is the last round');
});

test('publishing shows the finals top 3 only after the organizer publishes', async () => {
  const anon = new Client();
  assert.equal((await anon.req('GET', '/api/passes')).json.competitions[0].results, undefined);
  assert.equal((await J[0].req('POST', '/api/admin/results-publish', { competitionId: compId, published: true })).status, 403);
  assert.equal((await owner.req('POST', '/api/admin/results-publish', { competitionId: compId, published: true })).status, 200);
  const c = (await anon.req('GET', '/api/passes')).json.competitions[0];
  assert.deepEqual(c.results.map((g) => [g.name, g.placements.map((p) => `${p.place} ${p.name}`)]), [['Lead', ['1 Lee Lead', '2 Sam Lead']], ['Follow', ['1 Fay Follow', '2 Fran Follow']]]);
  assert.deepEqual(Object.keys(c.results[0].placements[0]).sort(), ['name', 'place']);
  await S.db.query(`UPDATE competitions SET event_date = CURRENT_DATE - 10, end_date = NULL WHERE id = $1`, [compId]);
  const done = (await anon.req('GET', '/api/passes')).json.competitions[0];
  assert.equal(done.past, true); assert.ok(done.results.length, 'finished competitions stay up while results are published');
  assert.ok((await new Client().req('POST', '/api/checkout', { passTypeId: leadId, email: 'late@x.com', name: 'Late' })).status >= 400);
  await owner.req('POST', '/api/admin/results-publish', { competitionId: compId, published: false });
  assert.equal((await anon.req('GET', '/api/passes')).json.competitions.length, 0);
});

test('go back a round keeps everything; removing a judge removes their marks and rankings', async () => {
  assert.equal((await owner.req('POST', '/api/admin/round-back', { competitionId: compId })).json.currentRound, 'semis');
  assert.equal((await owner.req('POST', '/api/admin/round-back', { competitionId: compId })).json.currentRound, 'prelims');
  assert.equal(flat((await results()).semis)['Lee Lead'].yes, 3);
  const id = (await owner.req('GET', '/api/admin/judges')).json.judges.find((j) => j.name === 'Judge 2').id;
  assert.equal((await owner.req('POST', '/api/admin/admin-remove', { id })).status, 200);
  assert.equal((await J[1].req('GET', '/api/admin/judge-competitions')).status, 401);
  const n = async (t) => (await S.db.query(`SELECT count(*)::int n FROM ${t} WHERE judge_id = $1`, [id])).rows[0].n;
  assert.equal(await n('marks') + await n('placements'), 0);
});
