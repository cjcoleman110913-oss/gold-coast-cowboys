import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './harness.js';

let S;
test.before(async () => { S = await startServer(); });
test.after(async () => { await S.close(); });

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
const owner = new Client(), j1 = new Client(), j2 = new Client(), j3 = new Client();
let compId, leadId, followId, orders = [];
const future = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);

async function makeJudge(client, email, name) {
  const inv = await owner.req('POST', '/api/admin/invite-create', { role: 'judge' });
  const token = new URL(inv.json.link).searchParams.get('token');
  assert.equal((await new Client().req('GET', `/api/admin/invite-info?token=${token}`)).json.role, 'judge');
  assert.equal((await client.req('POST', '/api/admin/accept', { token, email, name, password: PW })).status, 200);
}

test('setup: competition with paid entrants and three judges', async () => {
  assert.equal((await owner.req('POST', '/api/admin/setup', { setupKey: 'setup-key-123', email: 'o@x.com', name: 'Owner', password: PW })).status, 200);
  const r = await owner.req('POST', '/api/admin/competition-save', { title: 'Open Jack & Jill', date: future(30), passes: [{ role: 'lead', price: 50 }, { role: 'follow', price: 50 }] });
  compId = r.json.id;
  const pub = await new Client().req('GET', '/api/passes');
  leadId = pub.json.competitions[0].passes.find((p) => p.role === 'lead').id;
  followId = pub.json.competitions[0].passes.find((p) => p.role === 'follow').id;
  for (const [pt, name] of [[leadId, 'Lee Lead'], [leadId, 'Sam Lead'], [leadId, 'Pat Lead'], [followId, 'Fran Follow'], [followId, 'Fay Follow']]) {
    const c = await new Client().req('POST', '/api/checkout', { passTypeId: pt, email: `${name.split(' ')[0].toLowerCase()}@x.com`, name });
    assert.equal(c.status, 200);
  }
  const { rows } = await S.db.query('SELECT id, stripe_session_id sid, buyer_name FROM orders ORDER BY id');
  // Pat Lead never pays -> must not be scoreable or listed
  for (const o of rows.filter((x) => x.buyer_name !== 'Pat Lead')) {
    assert.equal((await fetch(`${S.base}/__dev/pay?session_id=${o.sid}&type=checkout.session.completed`, { method: 'POST' })).status, 200);
  }
  orders = Object.fromEntries(rows.map((o) => [o.buyer_name, o.id]));
  await makeJudge(j1, 'j1@x.com', 'Judge One');
  await makeJudge(j2, 'j2@x.com', 'Judge Two');
  await makeJudge(j3, 'j3@x.com', 'Judge Three');
});

test('judges cannot use any admin action and are not listed as admins', async () => {
  for (const [m, p] of [['GET', '/api/admin/orders'], ['GET', '/api/admin/competitions'], ['GET', '/api/admin/admins'], ['GET', '/api/admin/results?competition=' + compId],
    ['POST', '/api/admin/invite-create'], ['POST', '/api/admin/judge-assign'], ['POST', '/api/admin/results-publish'], ['GET', '/api/admin/orders-csv']]) {
    const r = await j1.req(m, p, m === 'POST' ? {} : undefined);
    assert.equal(r.status, 403, `${m} ${p}`);
  }
  assert.equal((await j1.req('GET', '/api/admin/me')).json.admin.role, 'judge');
  // admins cannot score (keeps results clean)
  assert.equal((await owner.req('GET', '/api/admin/judge-competitions')).status, 403);
});

test('assignment: judge sees only assigned competitions; only judges can be assigned', async () => {
  const { judges } = (await owner.req('GET', '/api/admin/judges')).json;
  assert.equal(judges.length, 3);
  const id = (n) => judges.find((j) => j.name === n).id;
  assert.equal((await j1.req('GET', '/api/admin/judge-competitions')).json.competitions.length, 0);
  assert.equal((await j1.req('GET', `/api/admin/judge-entries?competition=${compId}`)).status, 403, 'unassigned');
  const me = (await owner.req('GET', '/api/admin/me')).json.admin.id;
  assert.equal((await owner.req('POST', '/api/admin/judge-assign', { competitionId: compId, judgeIds: [me] })).status, 400, 'admin is not a judge');
  assert.equal((await owner.req('POST', '/api/admin/judge-assign', { competitionId: 9999, judgeIds: [] })).status, 404);
  assert.equal((await owner.req('POST', '/api/admin/judge-assign', { competitionId: compId, judgeIds: [id('Judge One'), id('Judge Two')] })).status, 200);
  const list = (await j1.req('GET', '/api/admin/judge-competitions')).json.competitions;
  assert.deepEqual(list.map((c) => c.id), [compId]);
  assert.equal((await j3.req('GET', `/api/admin/judge-entries?competition=${compId}`)).status, 403, 'Judge Three not assigned');
  assert.equal((await j3.req('POST', '/api/admin/judge-score', { orderId: orders['Lee Lead'], score: 9 })).status, 403);
});

test('scoring: validation, only paid entries, upsert, clear, private per judge', async () => {
  const entries = (await j1.req('GET', `/api/admin/judge-entries?competition=${compId}`)).json.entries;
  assert.deepEqual(entries.map((e) => e.name).sort(), ['Fay Follow', 'Fran Follow', 'Lee Lead', 'Sam Lead'], 'unpaid entrant hidden');
  assert.equal((await j1.req('POST', '/api/admin/judge-score', { orderId: orders['Pat Lead'], score: 5 })).status, 403, 'unpaid not scoreable');
  assert.equal((await j1.req('POST', '/api/admin/judge-score', { orderId: orders['Lee Lead'], score: 11 })).status, 400);
  assert.equal((await j1.req('POST', '/api/admin/judge-score', { orderId: orders['Lee Lead'], score: -1 })).status, 400);
  assert.equal((await j1.req('POST', '/api/admin/judge-score', { orderId: orders['Lee Lead'], score: 'abc' })).status, 400);
  const sc = (c, name, score, extra = {}) => c.req('POST', '/api/admin/judge-score', { orderId: orders[name], score, ...extra });
  // Judge One
  await sc(j1, 'Lee Lead', 8, { callback: true, comment: 'great frame' }); await sc(j1, 'Sam Lead', 9); await sc(j1, 'Fran Follow', 7.5); await sc(j1, 'Fay Follow', 7.5);
  // Judge Two
  await sc(j2, 'Lee Lead', 9); await sc(j2, 'Sam Lead', 9); await sc(j2, 'Fran Follow', 6); await sc(j2, 'Fay Follow', 9);
  // upsert
  await sc(j1, 'Sam Lead', 7);
  const mine = (await j1.req('GET', `/api/admin/judge-entries?competition=${compId}`)).json.entries;
  assert.equal(mine.find((e) => e.name === 'Sam Lead').score, 7);
  assert.equal(mine.find((e) => e.name === 'Lee Lead').comment, 'great frame');
  const theirs = (await j2.req('GET', `/api/admin/judge-entries?competition=${compId}`)).json.entries;
  assert.equal(theirs.find((e) => e.name === 'Lee Lead').score, 9, 'Judge Two sees only their own score');
  assert.equal(theirs.find((e) => e.name === 'Lee Lead').comment, null);
  // clear
  await sc(j2, 'Fay Follow', '', {});
  assert.equal((await j2.req('GET', `/api/admin/judge-entries?competition=${compId}`)).json.entries.find((e) => e.name === 'Fay Follow').score, null);
  await sc(j2, 'Fay Follow', 9);
});

test('results: averages, ranking per entry type, ties share a rank, unassigned judge ignored', async () => {
  // Judge Three isn't assigned, but even if a stray score existed it must not count
  await S.db.query(`INSERT INTO scores (order_id, judge_id, score) SELECT $1, id, 0 FROM admins WHERE email = 'j3@x.com'`, [orders['Lee Lead']]);
  const r = (await owner.req('GET', `/api/admin/results?competition=${compId}`)).json;
  assert.equal(r.judges.length, 2);
  const lead = r.groups.find((g) => g.role === 'lead').entries;
  assert.deepEqual(lead.map((e) => [e.name, e.avg, e.rank]), [['Lee Lead', 8.5, 1], ['Sam Lead', 8, 2]]);
  assert.equal(lead[0].callbacks, 1);
  const follow = r.groups.find((g) => g.role === 'follow').entries;
  assert.deepEqual(follow.map((e) => [e.name, e.avg, e.rank]), [['Fay Follow', 8.25, 1], ['Fran Follow', 6.75, 2]]);
  // tie
  await S.db.query(`UPDATE scores SET score = 8 WHERE order_id = $1`, [orders['Lee Lead']]);
  const t = (await owner.req('GET', `/api/admin/results?competition=${compId}`)).json.groups.find((g) => g.role === 'lead').entries;
  assert.deepEqual(t.map((e) => e.rank), [1, 1]);
});

test('publishing: hidden until published; then top placements show, even after the date', async () => {
  const anon = new Client();
  let c = (await anon.req('GET', '/api/passes')).json.competitions[0];
  assert.equal(c.results, undefined);
  assert.equal((await j1.req('POST', '/api/admin/results-publish', { competitionId: compId, published: true })).status, 403);
  assert.equal((await owner.req('POST', '/api/admin/results-publish', { competitionId: compId, published: true })).status, 200);
  c = (await anon.req('GET', '/api/passes')).json.competitions[0];
  assert.equal(c.results.length, 2);
  assert.deepEqual(Object.keys(c.results[0].placements[0]).sort(), ['name', 'place'], 'names and places only');
  // once the competition is over it stays listed only while results are published
  await S.db.query(`UPDATE competitions SET event_date = CURRENT_DATE - 10, end_date = NULL WHERE id = $1`, [compId]);
  c = (await anon.req('GET', '/api/passes')).json.competitions[0];
  assert.equal(c.past, true); assert.ok(c.results.length);
  assert.equal((await new Client().req('POST', '/api/checkout', { passTypeId: leadId, email: 'late@x.com', name: 'Late' })).status >= 400, true, 'cannot enter a finished competition');
  await owner.req('POST', '/api/admin/results-publish', { competitionId: compId, published: false });
  assert.equal((await anon.req('GET', '/api/passes')).json.competitions.length, 0);
});

test('removing a judge deletes their scores and access', async () => {
  const id = (await owner.req('GET', '/api/admin/judges')).json.judges.find((j) => j.name === 'Judge Two').id;
  assert.equal((await owner.req('POST', '/api/admin/admin-remove', { id })).status, 200);
  assert.equal((await j2.req('GET', '/api/admin/judge-competitions')).status, 401);
  assert.equal((await S.db.query('SELECT count(*)::int n FROM scores WHERE judge_id = $1', [id])).rows[0].n, 0);
});
