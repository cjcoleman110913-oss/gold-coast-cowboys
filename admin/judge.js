import { api, el, setCsrf } from './common.js';

const $ = (id) => document.getElementById(id);
function toast(msg, bad) {
  const t = $('toast'); t.textContent = msg; t.hidden = false; t.className = 'toast' + (bad ? ' bad' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 4000);
}
const fail = (e) => { if (e.status === 401) location.href = 'login.html'; else toast(e.message, true); };
const ROUND_NAME = { prelims: 'Prelims', semis: 'Semi-finals', finals: 'Finals' };
const MARKS = [['yes', 'Yes'], ['alt1', 'Alt 1'], ['alt2', 'Alt 2'], ['no', 'No']];
let current = null;

async function init() {
  let me;
  try { me = await api('me'); } catch { location.href = 'login.html'; return; }
  if (me.admin.role !== 'judge') { location.href = 'index.html'; return; }
  setCsrf(me.csrf);
  $('who').textContent = me.admin.name;
  $('logout').onclick = async () => { await api('logout', { method: 'POST', body: {} }); location.href = 'login.html'; };
  $('back').onclick = () => { $('score').hidden = true; $('pick').hidden = false; load(); };
  $('reload').onclick = () => open(current);
  load();
}

async function load() {
  try {
    const { competitions } = await api('judge-competitions');
    $('comp-list').replaceChildren(...(competitions.length ? competitions.map((c) => el('div', { class: 'panel' },
      el('h2', {}, c.title), el('p', { class: 'hint' }, [ROUND_NAME[c.current_round], c.event_date ? String(c.event_date).slice(0, 10) : '', c.location].filter(Boolean).join(' · ')),
      el('div', {}, el('button', { class: 'btn solid', type: 'button', onclick: () => open(c.id) }, 'Start judging'))))
      : [el('p', { class: 'empty' }, 'You haven’t been assigned a competition yet. Ask the organizers.')]));
  } catch (e) { fail(e); }
}

async function open(id) {
  current = id;
  try {
    const d = await api('judge-entries', { query: { competition: id } });
    $('c-title').textContent = d.competition.title;
    $('round').textContent = ROUND_NAME[d.round];
    $('how').textContent = d.round === 'finals'
      ? 'Rank every finalist in each group, best first. Use ▲ ▼ to move a dancer, then press Save ranking. Only you and the organizers see your rankings.'
      : 'Mark every dancer Yes, Alt 1, Alt 2 or No. Alternates are your first and second backups. Marks save as you tap. Only you and the organizers see your marks.';
    $('pick').hidden = true; $('score').hidden = false;
    const groups = d.groups.filter((g) => g.entries.length);
    $('entries').replaceChildren(...(groups.length
      ? groups.map((g) => el('div', {}, el('h2', {}, g.name), ...(d.round === 'finals' ? [rankGroup(d.competition.id, g)] : g.entries.map(markCard))))
      : [el('p', { class: 'empty' }, 'No dancers in this round yet.')]));
  } catch (e) { fail(e); }
}

function markCard(e) {
  const saved = el('span', { class: 'j-saved' });
  const btns = MARKS.map(([k, label]) => el('button', { type: 'button', 'aria-pressed': String(e.mark === k), 'data-k': k, onclick: async () => {
    const next = btns.find((b) => b.getAttribute('aria-pressed') === 'true')?.dataset.k === k ? null : k; // tap again to clear
    btns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.k === next)));
    saved.textContent = 'Saving…';
    try { await api('judge-mark', { method: 'POST', body: { orderId: e.orderId, mark: next } }); saved.textContent = next ? 'Saved ✓' : 'Cleared'; }
    catch (ex) { saved.textContent = ''; fail(ex); open(current); }
  } }, label));
  return el('div', { class: 'j-entry' }, el('h3', {}, e.name), el('div', { class: 'j-marks' }, ...btns), saved);
}

function rankGroup(competitionId, g) {
  const order = g.entries.map((e) => ({ ...e }));
  const list = el('div');
  const saved = el('p', { class: 'j-saved' }, order.every((e) => e.place) ? 'Your ranking is saved ✓' : 'Not saved yet');
  const draw = () => list.replaceChildren(...order.map((e, i) => el('div', { class: 'j-rank' },
    el('span', { class: 'pos' }, i + 1), el('span', { class: 'nm' }, e.name),
    el('button', { class: 'btn', type: 'button', 'aria-label': 'Move up', disabled: i === 0, onclick: () => move(i, -1) }, '▲'),
    el('button', { class: 'btn', type: 'button', 'aria-label': 'Move down', disabled: i === order.length - 1, onclick: () => move(i, 1) }, '▼'))));
  const move = (i, d) => { [order[i], order[i + d]] = [order[i + d], order[i]]; saved.textContent = 'Not saved yet'; draw(); };
  draw();
  const save = el('button', { class: 'btn solid', type: 'button', onclick: async () => {
    saved.textContent = 'Saving…';
    try { await api('judge-rank', { method: 'POST', body: { competitionId, passTypeId: g.passTypeId, orderIds: order.map((e) => e.orderId) } }); saved.textContent = 'Your ranking is saved ✓'; }
    catch (ex) { saved.textContent = 'Not saved yet'; fail(ex); }
  } }, 'Save ranking');
  return el('div', {}, list, save, saved);
}
init();
