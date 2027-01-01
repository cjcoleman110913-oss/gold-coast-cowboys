import { query } from './db.js';

export const ROUNDS = ['prelims', 'semis', 'finals'];
export const MARKS = ['yes', 'alt1', 'alt2', 'no'];

// ---------- Relative Placement (finals) ----------
// marks: Map entryId -> array of placements (one per judge, 1 = best). Returns Map entryId -> place.
// Standard procedure: for place k, an entry needs a majority of judges placing it k or better.
// If several do: most judges wins; then lowest sum of those placements; then head-to-head
// (more judges ranking A above B). If still tied, they share the place.
export function relativePlacement(marks, judgeCount) {
  const majority = Math.floor(judgeCount / 2) + 1;
  const ids = [...marks.keys()];
  const n = ids.length;
  const places = new Map();
  const unplaced = new Set(ids);
  const upto = (id, m) => marks.get(id).filter((p) => p <= m);
  let next = 1;
  while (unplaced.size) {
    let m = next, cands = [];
    for (; m <= n; m++) {
      cands = [...unplaced].filter((id) => upto(id, m).length >= majority);
      if (cands.length) break;
    }
    if (!cands.length) cands = [...unplaced]; // can't happen with complete rankings; safe fallback
    const best = (arr, key, dir) => { const v = arr.map(key); const t = dir === 'max' ? Math.max(...v) : Math.min(...v); return arr.filter((x) => key(x) === t); };
    let tied = best(cands, (id) => upto(id, m).length, 'max');
    if (tied.length > 1) tied = best(tied, (id) => upto(id, m).reduce((a, b) => a + b, 0), 'min');
    if (tied.length > 1) {
      const wins = (a) => tied.filter((b) => b !== a && marks.get(a).filter((p, i) => p < marks.get(b)[i]).length > marks.get(b).filter((p, i) => p < marks.get(a)[i]).length).length;
      tied = best(tied, wins, 'max');
    }
    for (const id of tied) { places.set(id, next); unplaced.delete(id); }
    next += tied.length;
  }
  return places;
}

async function entrantsByRound(competitionId, round) {
  const sql = round === 'prelims'
    ? `SELECT o.id AS order_id, o.buyer_name AS name, pt.id AS pt_id, pt.name AS pt_name, pt.role
         FROM orders o JOIN pass_types pt ON pt.id = o.pass_type_id
        WHERE pt.competition_id = $1 AND o.status = 'paid' ORDER BY pt.id, o.id`
    : `SELECT o.id AS order_id, o.buyer_name AS name, pt.id AS pt_id, pt.name AS pt_name, pt.role
         FROM round_entries re JOIN orders o ON o.id = re.order_id JOIN pass_types pt ON pt.id = o.pass_type_id
        WHERE pt.competition_id = $1 AND re.round = '${round}' AND o.status = 'paid' ORDER BY pt.id, o.id`;
  return (await query(sql, [competitionId])).rows;
}
export { entrantsByRound };

async function assignedJudges(competitionId) {
  return (await query(
    `SELECT a.id, a.name FROM judge_assignments ja JOIN admins a ON a.id = ja.judge_id WHERE ja.competition_id = $1 ORDER BY a.name`, [competitionId])).rows;
}

const groupBy = (rows) => {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.pt_id)) map.set(r.pt_id, { passTypeId: r.pt_id, name: r.pt_name, role: r.role, rows: [] });
    map.get(r.pt_id).rows.push(r);
  }
  return [...map.values()];
};

// Yes / Alt 1 / Alt 2 / No tallies for prelims or semis.
async function tallyRound(competitionId, round, judges, nextEntries) {
  const rows = await entrantsByRound(competitionId, round);
  const { rows: marks } = await query(
    `SELECT m.order_id, m.judge_id, m.mark FROM marks m JOIN orders o ON o.id = m.order_id JOIN pass_types pt ON pt.id = o.pass_type_id
      WHERE pt.competition_id = $1 AND m.round = $2 AND m.judge_id IN (SELECT judge_id FROM judge_assignments WHERE competition_id = $1)`, [competitionId, round]);
  const majority = Math.floor(judges.length / 2) + 1;
  return groupBy(rows).map((g) => {
    const entries = g.rows.map((r) => {
      const mine = marks.filter((m) => m.order_id === r.order_id);
      const c = (k) => mine.filter((m) => m.mark === k).length;
      return { orderId: r.order_id, name: r.name, yes: c('yes'), alt1: c('alt1'), alt2: c('alt2'), no: c('no'), judgesMarked: mine.length,
        suggested: judges.length > 0 && c('yes') >= majority, advanced: nextEntries.has(r.order_id) };
    }).sort((a, b) => b.yes - a.yes || b.alt1 - a.alt1 || b.alt2 - a.alt2 || a.name.localeCompare(b.name));
    return { passTypeId: g.passTypeId, name: g.name, role: g.role, entries };
  });
}

async function finalsResults(competitionId, judges) {
  const rows = await entrantsByRound(competitionId, 'finals');
  const { rows: pl } = await query(
    `SELECT p.order_id, p.judge_id, p.place FROM placements p JOIN orders o ON o.id = p.order_id JOIN pass_types pt ON pt.id = o.pass_type_id
      WHERE pt.competition_id = $1 AND p.judge_id IN (SELECT judge_id FROM judge_assignments WHERE competition_id = $1)`, [competitionId]);
  return groupBy(rows).map((g) => {
    const ids = g.rows.map((r) => r.order_id);
    // only judges who ranked every finalist in this group count
    const done = judges.filter((j) => ids.every((id) => pl.some((p) => p.order_id === id && p.judge_id === j.id)));
    let places = new Map();
    if (done.length && ids.length) {
      const marks = new Map(ids.map((id) => [id, done.map((j) => pl.find((p) => p.order_id === id && p.judge_id === j.id).place)]));
      places = relativePlacement(marks, done.length);
    }
    const entries = g.rows.map((r) => ({ orderId: r.order_id, name: r.name, place: places.get(r.order_id) ?? null,
      byJudge: judges.map((j) => ({ judgeId: j.id, place: pl.find((p) => p.order_id === r.order_id && p.judge_id === j.id)?.place ?? null })) }))
      .sort((a, b) => (a.place ?? 1e9) - (b.place ?? 1e9) || a.name.localeCompare(b.name));
    return { passTypeId: g.passTypeId, name: g.name, role: g.role, judgesDone: done.length, entries };
  });
}

export async function computeResults(competitionId) {
  const { rows: [c] } = await query('SELECT current_round, results_published FROM competitions WHERE id = $1', [competitionId]);
  const judges = await assignedJudges(competitionId);
  const { rows: re } = await query(
    `SELECT re.order_id, re.round FROM round_entries re JOIN orders o ON o.id = re.order_id JOIN pass_types pt ON pt.id = o.pass_type_id WHERE pt.competition_id = $1`, [competitionId]);
  const inRound = (r) => new Set(re.filter((x) => x.round === r).map((x) => x.order_id));
  const semis = inRound('semis'), finals = inRound('finals');
  // "advanced" = made it to the next round that actually has entrants (semis if it exists, else finals)
  const afterPrelims = semis.size ? semis : finals;
  return {
    currentRound: c.current_round, resultsPublished: c.results_published, judges,
    prelims: await tallyRound(competitionId, 'prelims', judges, afterPrelims),
    semis: await tallyRound(competitionId, 'semis', judges, finals),
    finals: await finalsResults(competitionId, judges)
  };
}

// What dancers see once published: the top 3 in each entry type from the finals, names only.
export async function publicResults(competitionId) {
  const judges = await assignedJudges(competitionId);
  return (await finalsResults(competitionId, judges))
    .map((g) => ({ name: g.name, placements: g.entries.filter((e) => e.place && e.place <= 3).map((e) => ({ place: e.place, name: e.name })) }))
    .filter((g) => g.placements.length);
}
