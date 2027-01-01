import { api, el, setCsrf } from './common.js';

const $ = (id) => document.getElementById(id);
function toast(msg, bad) {
  const t = $('toast'); t.textContent = msg; t.hidden = false; t.className = 'toast' + (bad ? ' bad' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 4000);
}
const fail = (e) => { if (e.status === 401) location.href = 'login.html'; else toast(e.message, true); };

async function init() {
  let me;
  try { me = await api('me'); } catch { location.href = 'login.html'; return; }
  if (me.admin.role !== 'judge') { location.href = 'index.html'; return; }
  setCsrf(me.csrf);
  $('who').textContent = me.admin.name;
  $('logout').onclick = async () => { await api('logout', { method: 'POST', body: {} }); location.href = 'login.html'; };
  $('back').onclick = () => { $('score').hidden = true; $('pick').hidden = false; };
  try {
    const { competitions } = await api('judge-competitions');
    $('comp-list').replaceChildren(...(competitions.length ? competitions.map((c) => el('div', { class: 'panel' },
      el('h2', {}, c.title), el('p', { class: 'hint' }, [c.event_date ? String(c.event_date).slice(0, 10) : '', c.location].filter(Boolean).join(' · ')),
      el('div', {}, el('button', { class: 'btn solid', type: 'button', onclick: () => open(c.id) }, 'Start scoring'))))
      : [el('p', { class: 'empty' }, 'You haven’t been assigned a competition yet. Ask the organizers.')]));
  } catch (e) { fail(e); }
}

async function open(id) {
  try {
    const { competition, entries } = await api('judge-entries', { query: { competition: id } });
    $('c-title').textContent = competition.title;
    $('pick').hidden = true; $('score').hidden = false;
    $('entries').replaceChildren(...(entries.length ? entries.map(entryCard) : [el('p', { class: 'empty' }, 'No paid entrants yet.')]));
  } catch (e) { fail(e); }
}

function entryCard(e) {
  const saved = el('span', { class: 'j-saved' });
  const score = el('input', { type: 'number', min: '0', max: '10', step: '0.1', inputmode: 'decimal', 'aria-label': 'Score', value: e.score == null ? '' : e.score });
  const cb = el('input', { type: 'checkbox', checked: !!e.callback });
  const note = el('input', { type: 'text', maxlength: '1000', placeholder: 'Comment (optional)', value: e.comment || '' });
  let timer;
  const save = async () => {
    saved.textContent = 'Saving…';
    try {
      await api('judge-score', { method: 'POST', body: { orderId: e.order_id, score: score.value, callback: cb.checked, comment: note.value } });
      saved.textContent = 'Saved ✓';
    } catch (ex) { saved.textContent = ''; fail(ex); }
  };
  const later = () => { clearTimeout(timer); saved.textContent = ''; timer = setTimeout(save, 600); };
  score.addEventListener('input', later); note.addEventListener('input', later);
  score.addEventListener('change', save); cb.addEventListener('change', save); note.addEventListener('change', save);
  return el('div', { class: 'j-entry' },
    el('h3', {}, e.name, ' ', el('small', {}, e.entry)),
    el('div', { class: 'j-row' }, score, el('label', { class: 'radio' }, cb, ' Callback'), saved),
    note);
}
init();
