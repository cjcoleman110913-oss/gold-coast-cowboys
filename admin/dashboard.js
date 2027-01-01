import { api, el, money, setCsrf } from './common.js';

const $ = (id) => document.getElementById(id);
let pages = {};
let events = [];
let me = null;

function toast(msg, bad) {
  const t = $('toast'); t.textContent = msg; t.hidden = false; t.className = 'toast' + (bad ? ' bad' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 4000);
}
const fail = (e) => { if (e.status === 401) location.href = 'login.html'; else toast(e.message, true); };

const toLocalInput = (iso) => { if (!iso) return ''; const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const fmt = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dparts = (d) => { const p = d.split('-'); return { y: +p[0], m: +p[1] - 1, d: +p[2] }; };
function range(a, b) {
  if (!a) return '';
  const s = dparts(a);
  if (!b || b === a) return `${MONTHS[s.m]} ${s.d}, ${s.y}`;
  const e = dparts(b);
  if (s.y === e.y && s.m === e.m) return `${MONTHS[s.m]} ${s.d}–${e.d}, ${s.y}`;
  return `${MONTHS[s.m]} ${s.d}${s.y === e.y ? '' : ', ' + s.y} – ${MONTHS[e.m]} ${e.d}, ${e.y}`;
}

async function init() {
  try { me = await api('me'); } catch { location.href = 'login.html'; return; }
  if (me.admin.role === 'judge') { location.href = 'judge.html'; return; }
  setCsrf(me.csrf); pages = me.events;
  $('who').textContent = me.admin.name;
  $('logout').onclick = async () => { await api('logout', { method: 'POST', body: {} }); location.href = 'login.html'; };
  $('f-event').replaceChildren(el('option', { value: '' }, 'None'), ...Object.entries(pages).map(([k, v]) => el('option', { value: k }, v)));
  document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => showTab(b.dataset.tab));
  await loadEvents();
}

function showTab(name) {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => { t.hidden = t.id !== 'tab-' + name; });
  if (name === 'buyers') loadBuyers();
  if (name === 'bundles') loadBundles();
  if (name === 'redemptions') loadRedemptions();
  if (name === 'subscribers') loadSubscribers();
  if (name === 'listings') loadListings();
  if (name === 'team') loadTeam();
  if (name === 'judging') loadJudging();
}

// ---------- events ----------
async function loadEvents() {
  try { events = (await api('competitions')).competitions; } catch (e) { return fail(e); }
  const list = $('comp-list');
  if (!events.length) { list.replaceChildren(el('p', { class: 'empty' }, 'No competitions yet. Click “New competition” to add the first one.')); return; }
  list.replaceChildren(...events.map(eventCard));
}

function eventCard(c) {
  const rows = c.passes.map((p) => el('tr', {},
    el('td', {}, p.name),
    el('td', {}, money(p.currentPriceCents),
      p.earlyActive ? el('small', {}, ` early-bird until ${fmt(p.earlyUntil)}`) : null,
      p.earlyPriceCents != null && !p.earlyActive ? el('small', {}, ' · early-bird ended') : null),
    el('td', {}, `${p.paid} sold` + (p.sold > p.paid ? ` + ${p.sold - p.paid} in checkout` : '')),
    el('td', {}, p.cap == null ? 'No limit' : `${p.cap} total · ${p.remaining} left`)));
  const meta = [range(c.date, c.endDate), c.location, [c.style, c.level].filter(Boolean).join(' · '),
    c.eventSlug ? 'on the ' + pages[c.eventSlug] + ' page' : ''].filter(Boolean).join(' · ');
  return el('article', { class: 'comp' + (c.active && !c.past ? '' : ' hidden-comp') },
    el('div', { class: 'comp-top' },
      el('div', {}, el('h3', {}, c.title, !c.active ? el('span', { class: 'badge' }, 'Hidden') : null, c.past ? el('span', { class: 'badge' }, 'Past') : null),
        el('p', { class: 'meta' }, meta)),
      el('div', { class: 'comp-actions' },
        el('button', { class: 'btn', onclick: () => openForm(c) }, 'Edit'),
        el('button', { class: 'btn', onclick: () => viewBuyers(c) }, 'Entrants'),
        el('button', { class: 'btn danger', onclick: () => del(c) }, 'Delete'))),
    c.prize ? el('p', { class: 'desc' }, el('strong', {}, 'Prize: '), c.prize) : null,
    c.description ? el('p', { class: 'desc' }, c.description) : null,
    el('table', { class: 'mini' }, el('thead', {}, el('tr', {}, ...['Entry', 'Price', 'Entries', 'Limit'].map((h) => el('th', {}, h)))), el('tbody', {}, rows)));
}

async function del(c) {
  if (!confirm(`Delete “${c.title}”? This can't be undone.`)) return;
  try { await api('competition-delete', { method: 'POST', body: { id: c.id } }); toast('Deleted.'); loadEvents(); }
  catch (e) { fail(e); }
}

// ---------- event form ----------
function passRow(p = {}) {
  const row = el('div', { class: 'role-row', 'data-id': p.id || '' },
    el('label', { class: 'wide' }, 'Entry name', el('input', { name: 'name', required: true, maxlength: '80', value: p.name || '', placeholder: 'e.g. Jack & Jill Entry' })),
    el('label', {}, 'Role', (() => {
      const s = el('select', { name: 'role' }, el('option', { value: '' }, 'None'), el('option', { value: 'lead' }, 'Lead'), el('option', { value: 'follow' }, 'Follow'));
      s.value = p.role || ''; return s;
    })()),
    el('label', {}, 'Price ($)', el('input', { name: 'price', type: 'number', min: '0.5', step: '0.01', required: true, value: p.priceCents != null ? p.priceCents / 100 : '' })),
    el('label', {}, 'Limit', el('input', { name: 'cap', type: 'number', min: '0', step: '1', placeholder: 'No limit', value: p.cap ?? '' })),
    el('label', {}, 'Early-bird ($)', el('input', { name: 'earlyPrice', type: 'number', min: '0.5', step: '0.01', placeholder: 'None', value: p.earlyPriceCents != null ? p.earlyPriceCents / 100 : '' })),
    el('label', {}, 'Early-bird ends', el('input', { name: 'earlyUntil', type: 'datetime-local', value: toLocalInput(p.earlyUntil) })),
    el('button', { type: 'button', class: 'link-btn danger remove-pass', onclick: (e) => { e.target.closest('.role-row').remove(); } }, 'Remove'));
  return row;
}

const form = $('comp-form');
let editingId = null;
function openForm(c) {
  editingId = c?.id || null;
  $('form-title').textContent = c ? 'Edit competition' : 'New competition';
  form.reset(); $('form-err').hidden = true;
  const f = form.elements;
  f.title.value = c?.title || ''; f.date.value = c?.date || ''; f.endDate.value = c?.endDate || '';
  f.location.value = c?.location || ''; f.prize.value = c?.prize || ''; f.description.value = c?.description || '';
  f.style.value = c?.style || ''; f.level.value = c?.level || ''; f.eventSlug.value = c?.eventSlug || '';
  f.active.checked = c ? c.active : true;
  form.querySelector('details.more').open = !!(c && (c.style || c.level || c.eventSlug));
  $('role-rows').replaceChildren(...(c?.passes || []).map(passRow));
  form.hidden = false; form.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('new-comp').onclick = () => openForm(null);
$('cancel-comp').onclick = () => { form.hidden = true; };
$('add-pass').onclick = () => {
  const row = passRow(); $('role-rows').append(row); row.querySelector('[name=name]').focus();
};
$('add-linedance').onclick = () => {
  const have = [...document.querySelectorAll('.role-row [name=name]')].map((i) => i.value.trim().toLowerCase());
  if (have.includes('line dance')) return toast('There is already a Line Dance entry.', true);
  const row = passRow({ name: 'Line Dance' }); $('role-rows').append(row); row.querySelector('[name=price]').focus();
};
$('add-leadfollow').onclick = () => {
  const have = [...document.querySelectorAll('.role-row [name=role]')].map((s) => s.value);
  if (have.includes('lead') && have.includes('follow')) return toast('Lead and Follow entries are already added.', true);
  if (!have.includes('lead')) $('role-rows').append(passRow({ name: 'Lead', role: 'lead' }));
  if (!have.includes('follow')) $('role-rows').append(passRow({ name: 'Follow', role: 'follow' }));
};
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('form-err'); err.hidden = true;
  const passes = [...document.querySelectorAll('.role-row')].map((row) => {
    const g = (n) => row.querySelector(`[name=${n}]`).value;
    return { id: row.dataset.id || null, name: g('name'), role: g('role'), price: g('price'), cap: g('cap'), earlyPrice: g('earlyPrice'),
      earlyUntil: g('earlyUntil') ? new Date(g('earlyUntil')).toISOString() : '' };
  });
  const f = form.elements;
  if (!passes.length) { err.textContent = 'Add at least one entry using the buttons above.'; err.hidden = false; return; }
  try {
    await api('competition-save', { method: 'POST', body: {
      id: editingId, title: f.title.value, date: f.date.value, endDate: f.endDate.value, location: f.location.value, prize: f.prize.value,
      description: f.description.value, style: f.style.value, level: f.level.value, eventSlug: f.eventSlug.value,
      active: f.active.checked, passes } });
    form.hidden = true; toast('Saved.'); await loadEvents();
  } catch (ex) { err.textContent = ex.message; err.hidden = false; if (ex.status === 401) fail(ex); }
});

// ---------- buyers ----------
function viewBuyers(c) { showTab('buyers'); fillEvents(); $('b-comp').value = String(c.id); loadBuyers(); }
function fillEvents() {
  const cur = $('b-comp').value;
  $('b-comp').replaceChildren(el('option', { value: '' }, 'All competitions'), ...events.map((c) => el('option', { value: c.id }, c.title)));
  $('b-comp').value = cur;
}
$('b-comp').addEventListener('change', loadBuyers);
$('b-status').addEventListener('change', loadBuyers);
function buyerQuery() {
  const q = {};
  if ($('b-comp').value) q.competition = $('b-comp').value;
  if ($('b-status').value) q.status = $('b-status').value;
  return q;
}
async function loadBuyers() {
  fillEvents();
  try {
    const q = buyerQuery();
    const { orders } = await api('orders', { query: q });
    $('csv-link').href = '/api/admin/orders-csv?' + new URLSearchParams(q);
    const paid = orders.filter((o) => o.status === 'paid');
    $('b-summary').textContent = `${orders.length} order${orders.length === 1 ? '' : 's'} shown · ${paid.length} paid · ${money(paid.reduce((s, o) => s + o.amount_cents, 0))} collected`;
    $('b-table').tBodies[0].replaceChildren(...orders.map((o) => el('tr', {},
      el('td', {}, fmt(o.paid_at || o.created_at)), el('td', {}, o.buyer_name), el('td', {}, el('a', { href: 'mailto:' + o.email }, o.email)),
      el('td', {}, o.title), el('td', {}, o.pass_name || ''), el('td', {}, money(o.amount_cents)),
      el('td', {}, el('span', { class: 'status ' + o.status }, o.status)))));
    if (!orders.length) $('b-table').tBodies[0].replaceChildren(el('tr', {}, el('td', { colspan: 7, class: 'empty' }, 'No entrants match yet.')));
  } catch (e) { fail(e); }
}

// ---------- bundles ----------
$('bn-bundle').addEventListener('change', loadBundles);
$('bn-status').addEventListener('change', loadBundles);
async function loadBundles() {
  try {
    const q = {};
    if ($('bn-bundle').value) q.bundle = $('bn-bundle').value;
    if ($('bn-status').value) q.status = $('bn-status').value;
    const { bundles, orders } = await api('bundles', { query: q });
    $('bn-csv').href = '/api/admin/bundles-csv?' + new URLSearchParams(q);
    $('bn-cards').replaceChildren(...bundles.map((b) => el('div', { class: 'bundle-card' },
      el('strong', {}, b.name), el('span', {}, money(b.priceCents)),
      el('span', {}, b.cap == null ? 'No limit' : `${b.cap - b.remaining} of ${b.cap} taken`))));
    const paid = orders.filter((o) => o.status === 'paid');
    $('bn-summary').textContent = `${orders.length} order${orders.length === 1 ? '' : 's'} shown · ${paid.length} paid · ${money(paid.reduce((s, o) => s + (o.plan === 'monthly' ? o.plan_paid_cents : o.amount_cents), 0))} collected so far`;
    const PLAN_LABEL = { active: 'On track', past_due: 'Past due', canceled: 'Canceled', completed: 'Paid off' };
    $('bn-table').tBodies[0].replaceChildren(...orders.map((o) => {
      const monthly = o.plan === 'monthly';
      const paidSoFar = monthly ? o.plan_paid_cents : o.amount_cents;
      const daysLate = o.plan_past_due_since ? Math.floor((Date.now() - new Date(o.plan_past_due_since)) / 86400000) : 0;
      const onHold = monthly && o.plan_status === 'past_due' && daysLate >= 14;
      const planCell = monthly ? `Monthly: ${o.monthly_paid} of ${o.plan_months} paid` + (o.plan_status ? ` · ${onHold ? 'BENEFITS ON HOLD' : PLAN_LABEL[o.plan_status] || o.plan_status}` : '') + (o.plan_status === 'past_due' ? ` (${daysLate} day${daysLate === 1 ? '' : 's'} late)` : '') : 'Paid in full';
      const cancel = monthly && (o.plan_status === 'active' || o.plan_status === 'past_due')
        ? el('button', { class: 'btn', onclick: async () => { if (!confirm('Cancel future payments for ' + o.buyer_name + '? They will owe nothing more and forfeit remaining benefits. This emails them a confirmation.')) return; try { await api('bundle-cancel-plan', { method: 'POST', body: { id: o.id } }); loadBundles(); } catch (e) { fail(e); } } }, 'Cancel plan') : '';
      const release = monthly && o.plan_status === 'canceled' && o.status === 'paid'
        ? el('button', { class: 'btn', onclick: async () => { if (!confirm('Release this spot? They will no longer count toward the limit.')) return; try { await api('bundle-release', { method: 'POST', body: { id: o.id } }); loadBundles(); } catch (e) { fail(e); } } }, 'Release spot') : '';
      return el('tr', {},
        el('td', {}, fmt(o.paid_at || o.created_at)), el('td', {}, o.buyer_name), el('td', {}, el('a', { href: 'mailto:' + o.email }, o.email)),
        el('td', {}, o.bundle_name), el('td', {}, planCell), el('td', {}, money(paidSoFar) + (monthly ? ' of ' + money(o.plan_total_cents) : '')),
        el('td', {}, el('span', { class: 'status ' + (o.plan_status === 'past_due' || o.plan_status === 'canceled' ? 'pending' : o.status) }, o.status)), el('td', {}, cancel, release));
    }));
    if (!orders.length) $('bn-table').tBodies[0].replaceChildren(el('tr', {}, el('td', { colspan: 8, class: 'empty' }, 'No bundle purchases yet.')));
  } catch (e) { fail(e); }
}

// ---------- newsletter ----------
async function loadSubscribers() {
  try {
    const { subscribers } = await api('subscribers');
    $('sub-summary').textContent = `${subscribers.length} subscribers`;
    const rows = subscribers.map((r) => el('tr', {}, el('td', {}, fmt(r.created_at)), el('td', {}, r.name || ''), el('td', {}, el('a', { href: 'mailto:' + r.email }, r.email)), el('td', {}, r.source || ''), el('td', {}, r.mc_status === 'ok' ? 'Synced' : (r.mc_status || 'Not synced'))));
    $('sub-table').tBodies[0].replaceChildren(...(rows.length ? rows : [el('tr', {}, el('td', { colspan: 5, class: 'empty' }, 'No signups yet.'))]));
  } catch (e) { fail(e); }
}

$('sub-sync')?.addEventListener('click', async () => {
  const b = $('sub-sync'); b.disabled = true; toast('Syncing with Mailchimp…');
  try {
    const d = await api('subscribers-sync', { method: 'POST', body: {} });
    toast(d.tried === 0 ? 'Everyone is already synced.' : `Synced ${d.ok} of ${d.tried}.` + (d.lastError ? ' Mailchimp said: ' + d.lastError : ''), d.ok < d.tried);
    loadSubscribers();
  } catch (e) { fail(e); } finally { b.disabled = false; }
});

// ---------- redemptions ----------
const TICKETS = { full_weekend: 'Full weekend', day_pass: 'Day pass', competition_pass: 'Competition pass' };
$('r-status').addEventListener('change', loadRedemptions);
async function loadRedemptions() {
  try {
    const q = { status: $('r-status').value };
    const { redemptions } = await api('redemptions', { query: q });
    $('r-csv').href = '/api/admin/redemptions-csv?' + new URLSearchParams(q);
    $('r-summary').textContent = `${redemptions.length} shown`;
    const rows = redemptions.map((r) => el('tr', {},
      el('td', {}, fmt(r.created_at)), el('td', {}, r.name), el('td', {}, el('a', { href: 'mailto:' + r.email }, r.email)),
      el('td', {}, pages[r.event_slug] || r.event_slug), el('td', {}, TICKETS[r.ticket_type] || r.ticket_type),
      el('td', {}, r.competition || ''), el('td', {}, r.won_at),
      el('td', {}, el('button', { class: 'link-btn', onclick: async () => {
        try { await api('redemption-update', { method: 'POST', body: { id: r.id, status: r.status === 'done' ? 'new' : 'done' } }); loadRedemptions(); } catch (e) { fail(e); }
      } }, r.status === 'done' ? 'Mark new' : 'Mark handled'))));
    $('r-table').tBodies[0].replaceChildren(...(rows.length ? rows : [el('tr', {}, el('td', { colspan: 8, class: 'empty' }, 'Nothing here yet.'))]));
  } catch (e) { fail(e); }
}

// ---------- roommate / partner listings ----------
$('l-status').addEventListener('change', loadListings);
async function loadListings() {
  try {
    const { listings } = await api('listings', { query: { status: $('l-status').value } });
    $('l-summary').textContent = `${listings.length} shown`;
    const rows = listings.map((l) => el('tr', {},
      el('td', {}, fmt(l.created_at)), el('td', {}, l.kind), el('td', {}, pages[l.event_slug] || l.event_slug), el('td', {}, l.name),
      el('td', {}, el('a', { href: 'mailto:' + l.email }, l.email)),
      el('td', {}, [l.nights, l.gender_pref, l.competition, l.level, l.role_needed, l.notes].filter(Boolean).join(' · ')),
      el('td', {}, String(l.requests)), el('td', {}, el('span', { class: 'status ' + (l.status === 'open' ? 'paid' : l.status) }, l.status)),
      el('td', {}, l.status === 'open' ? el('button', { class: 'link-btn danger', onclick: async () => {
        if (!confirm(`Remove ${l.name}'s listing from the site?`)) return;
        try { await api('listing-remove', { method: 'POST', body: { id: l.id } }); loadListings(); } catch (e) { fail(e); }
      } }, 'Remove') : '')));
    $('l-table').tBodies[0].replaceChildren(...(rows.length ? rows : [el('tr', {}, el('td', { colspan: 9, class: 'empty' }, 'Nothing here yet.'))]));
  } catch (e) { fail(e); }
}

// ---------- team ----------
async function loadTeam() {
  try {
    const [{ admins }, { invites }] = await Promise.all([api('admins'), api('invites')]);
    $('admin-list').replaceChildren(...admins.filter((a) => a.role === 'admin').map((a) => el('li', {}, el('span', {}, `${a.name} · ${a.email}`),
      a.id === me.admin.id ? el('small', {}, ' (you)') : el('button', { class: 'link-btn danger', onclick: async () => {
        if (!confirm(`Remove ${a.name} as an admin?`)) return;
        try { await api('admin-remove', { method: 'POST', body: { id: a.id } }); loadTeam(); } catch (e) { fail(e); }
      } }, 'Remove'))));
    $('judge-list').replaceChildren(...(admins.filter((a) => a.role === 'judge').map((a) => el('li', {}, el('span', {}, `${a.name} · ${a.email}`),
      el('button', { class: 'link-btn danger', onclick: async () => {
        if (!confirm(`Remove ${a.name} as a judge? Their scores will be deleted.`)) return;
        try { await api('admin-remove', { method: 'POST', body: { id: a.id } }); loadTeam(); } catch (e) { fail(e); }
      } }, 'Remove'))).concat(admins.some((a) => a.role === 'judge') ? [] : [el('li', { class: 'empty' }, 'None yet')])));
    $('invite-list').replaceChildren(...(invites.length ? invites.map((i) => el('li', {},
      el('span', {}, `${i.role === 'judge' ? 'Judge · ' : ''}${i.email || 'Anyone with the link'} · expires ${fmt(i.expires_at)}`),
      el('button', { class: 'link-btn danger', onclick: async () => { await api('invite-revoke', { method: 'POST', body: { id: i.id } }); loadTeam(); } }, 'Revoke')))
      : [el('li', { class: 'empty' }, 'None')]));
  } catch (e) { fail(e); }
}
$('invite-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const { link } = await api('invite-create', { method: 'POST', body: { email: e.target.elements.email.value, role: e.target.elements.role.value } });
    $('invite-link').value = link; $('invite-out').hidden = false; e.target.reset(); loadTeam();
  } catch (ex) { fail(ex); }
});
$('copy-invite').onclick = async () => { $('invite-link').select(); try { await navigator.clipboard.writeText($('invite-link').value); toast('Copied.'); } catch { document.execCommand('copy'); } };

// ---------- judging ----------
let judgeData = [];
async function loadJudging() {
  try {
    const [{ competitions }, { judges }] = await Promise.all([api('competitions'), api('judges')]);
    judgeData = judges;
    const sel = $('j-comp'), keep = sel.value;
    sel.replaceChildren(...competitions.map((c) => el('option', { value: c.id }, `${c.title} · ${range(c.date, c.endDate)}`)));
    if (keep && competitions.some((c) => String(c.id) === keep)) sel.value = keep;
    if (!competitions.length) { $('j-results').replaceChildren(el('p', { class: 'empty' }, 'Create a competition first.')); return; }
    await loadJudgingFor();
  } catch (e) { fail(e); }
}
const RN = { prelims: 'Prelims', semis: 'Semi-finals', finals: 'Finals' };
let lastCid = null;
async function loadJudgingFor() {
  const cid = Number($('j-comp').value);
  if (!cid) return;
  try {
    const r = await api('results', { query: { competition: cid } });
    if (lastCid !== cid) { $('j-view').value = r.currentRound; lastCid = cid; }
    $('j-judges').replaceChildren(...(judgeData.length ? judgeData.map((j) => el('label', { class: 'radio' },
      el('input', { type: 'checkbox', value: j.id, checked: j.competition_ids.includes(cid) }), ` ${j.name} (${j.email})`))
      : [el('p', { class: 'empty' }, 'No judges yet. Invite one from the Team tab.')]));
    $('j-round-line').firstChild.textContent = `Judges are currently scoring: ${RN[r.currentRound]}`;
    const view = $('j-view').value, nJ = r.judges.length, isCurrent = view === r.currentRound;
    const groups = r[view].filter((g) => g.entries.length);
    const boxes = [];
    const table = (head, rows) => el('div', { class: 'table-wrap' }, el('table', {},
      el('thead', {}, el('tr', {}, ...head.map((h) => el('th', {}, h)))), el('tbody', {}, ...rows)));
    let blocks;
    if (view === 'finals') {
      blocks = groups.map((g) => {
        const rows = g.entries.map((e) => el('tr', {}, el('td', {}, e.place || '—'), el('td', {}, e.name), ...e.byJudge.map((b) => el('td', {}, b.place || '—'))));
        const note = `${g.judgesDone} of ${nJ} judges have ranked this group${g.judgesDone < nJ ? '. Placements use only the judges who finished.' : '.'}`;
        return el('div', {}, el('h3', {}, g.name), el('p', { class: 'hint' }, note), table(['Place', 'Finalist', ...r.judges.map((j) => j.name)], rows));
      });
      if (!blocks.length) blocks = [el('p', { class: 'empty' }, 'Nobody is in the finals yet. Advance dancers from the semi-finals or prelims.')];
    } else {
      blocks = groups.map((g) => {
        const rows = g.entries.map((e) => {
          const cb = el('input', { type: 'checkbox', value: e.orderId, checked: isCurrent ? (e.advanced || e.suggested) : e.advanced, disabled: !isCurrent });
          boxes.push(cb);
          return el('tr', {}, el('td', {}, cb), el('td', {}, e.name), el('td', {}, e.yes), el('td', {}, e.alt1), el('td', {}, e.alt2), el('td', {}, e.no), el('td', {}, `${e.judgesMarked} of ${nJ}`));
        });
        return el('div', {}, el('h3', {}, g.name), table([isCurrent ? 'Advance' : 'Advanced', 'Dancer', 'Yes', 'Alt 1', 'Alt 2', 'No', 'Judges marked'], rows));
      });
      if (!blocks.length) blocks = [el('p', { class: 'empty' }, view === 'prelims' ? 'No paid entrants yet.' : 'Nobody is in this round yet.')];
    }
    $('j-results').replaceChildren(...blocks);
    const acts = [];
    const advance = (to) => el('button', { class: 'btn solid', type: 'button', onclick: async () => {
      const ids = boxes.filter((b) => b.checked).map((b) => Number(b.value));
      if (!ids.length) return toast('Tick the dancers who advance.', true);
      if (!confirm(`Move ${ids.length} dancer${ids.length === 1 ? '' : 's'} to the ${RN[to].toLowerCase()}? Judges will then see that round.`)) return;
      try { await api('round-advance', { method: 'POST', body: { competitionId: cid, toRound: to, orderIds: ids } }); $('j-view').value = to; toast(`Now in the ${RN[to].toLowerCase()}.`); loadJudgingFor(); } catch (e) { fail(e); }
    } }, `Advance ticked to ${RN[to]}`);
    if (isCurrent && view === 'prelims') acts.push(advance('semis'), advance('finals'));
    if (isCurrent && view === 'semis') acts.push(advance('finals'));
    if (r.currentRound !== 'prelims') acts.push(el('button', { class: 'btn', type: 'button', onclick: async () => {
      if (!confirm('Send judges back to the previous round? Nothing is deleted.')) return;
      try { const b = await api('round-back', { method: 'POST', body: { competitionId: cid } }); $('j-view').value = b.currentRound; loadJudgingFor(); } catch (e) { fail(e); }
    } }, 'Go back a round'));
    acts.push(el('button', { class: 'btn', type: 'button', onclick: loadJudgingFor }, 'Refresh'));
    acts.push(el('button', { class: 'btn' + (r.resultsPublished ? '' : ' solid'), type: 'button', onclick: async () => {
      const publish = !r.resultsPublished;
      if (publish && !confirm('Publish the top 3 from the finals in each group on the public competition page?')) return;
      try { await api('results-publish', { method: 'POST', body: { competitionId: cid, published: publish } }); toast(publish ? 'Results are live.' : 'Results hidden.'); loadJudgingFor(); } catch (e) { fail(e); }
    } }, r.resultsPublished ? 'Unpublish finals results' : 'Publish finals results'));
    $('j-actions').replaceChildren(...acts);
  } catch (e) { fail(e); }
}
$('j-comp').addEventListener('change', loadJudgingFor);
$('j-view').addEventListener('change', loadJudgingFor);
$('j-save').onclick = async () => {
  const ids = [...document.querySelectorAll('#j-judges input:checked')].map((i) => Number(i.value));
  try { await api('judge-assign', { method: 'POST', body: { competitionId: Number($('j-comp').value), judgeIds: ids } }); toast('Judges saved.'); await loadJudging(); } catch (e) { fail(e); }
};
init();
