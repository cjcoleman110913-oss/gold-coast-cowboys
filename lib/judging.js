import { query } from './db.js';

// Rank entries within each entry type (e.g. Leads and Follows are ranked separately).
// Score = average of the judges who scored that entry. Ties share a rank (1, 1, 3).
export async function computeResults(competitionId) {
  const { rows: types } = await query(
    'SELECT id, name, role FROM pass_types WHERE competition_id = $1 ORDER BY id', [competitionId]);
  const { rows: judges } = await query(
    `SELECT a.id, a.name FROM judge_assignments ja JOIN admins a ON a.id = ja.judge_id
      WHERE ja.competition_id = $1 ORDER BY a.name`, [competitionId]);
  const { rows: entries } = await query(
    `SELECT o.id AS order_id, o.buyer_name AS name, o.pass_type_id,
            avg(s.score)::float AS avg, count(s.score)::int AS scored, count(*) FILTER (WHERE s.callback)::int AS callbacks
       FROM orders o JOIN pass_types pt ON pt.id = o.pass_type_id
       LEFT JOIN scores s ON s.order_id = o.id AND s.judge_id IN (SELECT judge_id FROM judge_assignments WHERE competition_id = $1)
      WHERE pt.competition_id = $1 AND o.status = 'paid'
      GROUP BY o.id, o.buyer_name, o.pass_type_id ORDER BY o.id`, [competitionId]);
  const { rows: detail } = await query(
    `SELECT s.order_id, s.judge_id, s.score::float AS score, s.callback, s.comment
       FROM scores s JOIN orders o ON o.id = s.order_id JOIN pass_types pt ON pt.id = o.pass_type_id
      WHERE pt.competition_id = $1 AND s.judge_id IN (SELECT judge_id FROM judge_assignments WHERE competition_id = $1)`, [competitionId]);
  const groups = types.map((t) => {
    const list = entries.filter((e) => e.pass_type_id === t.id).map((e) => ({
      orderId: e.order_id, name: e.name, avg: e.avg == null ? null : Math.round(e.avg * 100) / 100,
      judgesScored: e.scored, callbacks: e.callbacks,
      byJudge: detail.filter((d) => d.order_id === e.order_id).map((d) => ({ judgeId: d.judge_id, score: d.score, callback: d.callback, comment: d.comment }))
    }));
    const ranked = list.filter((e) => e.avg != null).sort((a, b) => b.avg - a.avg || a.name.localeCompare(b.name));
    ranked.forEach((e, i) => { e.rank = i > 0 && ranked[i - 1].avg === e.avg ? ranked[i - 1].rank : i + 1; });
    const unranked = list.filter((e) => e.avg == null);
    return { passTypeId: t.id, name: t.name, role: t.role, entries: [...ranked, ...unranked] };
  });
  return { judges, groups };
}

// What dancers see once results are published: top 3 placements per entry type, names only.
export async function publicResults(competitionId) {
  const { groups } = await computeResults(competitionId);
  return groups
    .map((g) => ({ name: g.name, placements: g.entries.filter((e) => e.rank && e.rank <= 3).map((e) => ({ place: e.rank, name: e.name })) }))
    .filter((g) => g.placements.length);
}
