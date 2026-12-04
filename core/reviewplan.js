/**
 * reviewplan.js —— 手动复习计划
 *
 * 和 SM-2 自动复习是两套东西：
 *   · 自动复习：按 due_at 到期排，间隔由算法决定，写 review_schedule
 *   · 手动复习（这里）：自己定每天多少词、复习多少天、复习哪些词库，
 *     单词从选中词库里**随机抽**，不碰 review_schedule，不影响间隔重复。
 *
 * 抽取规则：
 *   · 只从选中的词库里抽（多选则取并集）
 *   · 只抽有中文释义的词（没释义的出不了题）
 *   · 优先抽本计划**还没抽过**的词，保证 D 天内能把选中的词覆盖一遍
 *   · 同一天内不重复
 *   · 剩余不足当天配额时，有多少抽多少，计划提前走完
 */

import { today, addDays, diffDays } from './time.js';

/* ================================================================
 *  计划
 * ================================================================ */

export function getActiveReviewPlan(db) {
  return db.get(
    `SELECT * FROM review_plan WHERE status='active' ORDER BY id DESC LIMIT 1`
  ) || null;
}

export function parseListIds(plan) {
  try {
    const v = JSON.parse(plan.list_ids || '[]');
    return Array.isArray(v) ? v.map(Number).filter((n) => n > 0) : [];
  } catch (e) {
    return [];
  }
}

/**
 * 选中词库里、可出题的词数
 * @param {number[]} listIds 空数组 = 全部词库
 */
export function countCandidateWords(db, listIds) {
  const withTrans =
    `TRIM(COALESCE(
       NULLIF(w.confirmed_translation,''),
       NULLIF(w.original_translation,''),
       NULLIF(w.suggested_translation,''), '')) <> ''`;

  if (!Array.isArray(listIds) || !listIds.length) {
    return db.get(`SELECT COUNT(*) AS c FROM words w WHERE ${withTrans}`).c;
  }
  const ph = listIds.map(() => '?').join(',');
  return db.get(
    `SELECT COUNT(DISTINCT w.id) AS c
       FROM words w
       JOIN word_list_items i ON i.word_id = w.id
      WHERE i.list_id IN (${ph}) AND ${withTrans}`,
    listIds
  ).c;
}

/**
 * 创建复习计划（旧的 active 计划会被置为 cancelled）
 * @param {{days:number, wordsPerDay:number, listIds:number[], date?:string}} opts
 */
export function createReviewPlan(db, opts = {}) {
  const date = opts.date || today();
  const days = Math.max(1, Math.min(365, Math.floor(Number(opts.days) || 7)));
  const perDay = Math.max(1, Math.min(500, Math.floor(Number(opts.wordsPerDay) || 50)));
  const listIds = Array.isArray(opts.listIds) ? opts.listIds.map(Number).filter((n) => n > 0) : [];
  const candidates = countCandidateWords(db, listIds);

  return db.transaction(() => {
    db.run(`UPDATE review_plan SET status='cancelled', finished_at=? WHERE status='active'`, [date]);
    const res = db.run(
      `INSERT INTO review_plan(started_at, days, words_per_day, list_ids, status, created_at)
       VALUES(?,?,?,?, 'active', ?)`,
      [date, days, perDay, JSON.stringify(listIds), date]
    );
    return {
      ok: true,
      planId: res.lastId,
      days,
      wordsPerDay: perDay,
      candidates,
      // 实际能排的天数（受候选词数限制）
      effectiveDays: candidates > 0 ? Math.min(days, Math.ceil(candidates / perDay)) : 0,
    };
  });
}

export function cancelReviewPlan(db, date = today()) {
  return db.transaction(() => {
    // 当天还没做的任务清掉，已做过的保留记录
    db.run(`DELETE FROM review_plan_tasks WHERE status='pending'`);
    const r = db.run(
      `UPDATE review_plan SET status='cancelled', finished_at=? WHERE status='active'`,
      [date]
    );
    return { ok: true, cancelled: r.changes };
  });
}

export function deleteReviewPlan(db, planId) {
  return db.transaction(() => {
    const r = db.run('DELETE FROM review_plan WHERE id=?', [planId]);
    return { ok: true, removed: r.changes };
  });
}

/* ================================================================
 *  每日抽取
 * ================================================================ */

/**
 * 保证某天的任务已生成（幂等：同一天只生成一次）
 * @returns {{date:string, dayIndex:number, total:number, pending:number, done:number, finished:boolean}}
 */
export function ensureReviewDay(db, date = today()) {
  const plan = getActiveReviewPlan(db);
  if (!plan) return { date, hasPlan: false, total: 0, pending: 0, done: 0 };

  const dayIndex = diffDays(plan.started_at, date) + 1;   // 1-based
  const existing = db.get(
    `SELECT COUNT(*) AS c FROM review_plan_tasks WHERE plan_id=? AND local_date=?`,
    [plan.id, date]
  ).c;

  // 超出计划天数 或 今天已经生成过 就不再生成
  if (dayIndex < 1 || dayIndex > plan.days || existing > 0) {
    return summarizeReviewDay(db, plan, date, dayIndex);
  }

  const listIds = parseListIds(plan);
  const withTrans =
    `TRIM(COALESCE(
       NULLIF(w.confirmed_translation,''),
       NULLIF(w.original_translation,''),
       NULLIF(w.suggested_translation,''), '')) <> ''`;

  return db.transaction(() => {
    // 本计划已经排过的词，排除掉，保证不重复覆盖
    const assigned = new Set(
      db.all('SELECT word_id FROM review_plan_tasks WHERE plan_id=?', [plan.id])
        .map((r) => r.word_id)
    );

    let rows;
    if (listIds.length) {
      const ph = listIds.map(() => '?').join(',');
      rows = db.all(
        `SELECT DISTINCT w.id
           FROM words w
           JOIN word_list_items i ON i.word_id = w.id
          WHERE i.list_id IN (${ph}) AND ${withTrans}
          ORDER BY RANDOM()`,
        listIds
      );
    } else {
      rows = db.all(`SELECT w.id FROM words w WHERE ${withTrans} ORDER BY RANDOM()`);
    }

    const picked = [];
    for (const r of rows) {
      if (assigned.has(r.id)) continue;
      picked.push(r.id);
      if (picked.length >= plan.words_per_day) break;
    }

    picked.forEach((wordId, idx) => {
      db.run(
        `INSERT INTO review_plan_tasks(plan_id, local_date, word_id, position, status, created_at)
         VALUES(?,?,?,?, 'pending', ?)`,
        [plan.id, date, wordId, idx, date]
      );
    });

    // 全部覆盖完了就把计划收尾
    const remaining = db.get(
      `SELECT COUNT(*) AS c FROM review_plan_tasks WHERE plan_id=?`, [plan.id]
    ).c - picked.length;

    const sum = summarizeReviewDay(db, plan, date, dayIndex);
    if (picked.length === 0 && sum.pending === 0) {
      db.run(`UPDATE review_plan SET status='finished', finished_at=? WHERE id=?`, [date, plan.id]);
      sum.finished = true;
    }
    return sum;
  });
}

function summarizeReviewDay(db, plan, date, dayIndex) {
  const agg = db.get(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done,
            SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending
       FROM review_plan_tasks WHERE plan_id=? AND local_date=?`,
    [plan.id, date]
  ) || { total: 0, done: 0, pending: 0 };

  const answered = db.get(
    `SELECT COUNT(*) AS n, SUM(is_correct) AS ok
       FROM review_plan_records WHERE plan_id=? AND local_date=?`,
    [plan.id, date]
  ) || { n: 0, ok: 0 };

  return {
    date,
    hasPlan: true,
    planId: plan.id,
    dayIndex: Math.min(dayIndex, plan.days),
    days: plan.days,
    wordsPerDay: plan.words_per_day,
    total: agg.total || 0,
    done: agg.done || 0,
    pending: agg.pending || 0,
    answeredToday: answered.n || 0,
    correctToday: answered.ok || 0,
    finished: plan.status !== 'active',
  };
}

/** 当天待复习的词（带单词信息） */
export function getReviewQueue(db, date = today()) {
  const plan = getActiveReviewPlan(db);
  if (!plan) return [];
  return db.all(
    `SELECT t.id AS task_id, t.position, t.word_id,
            w.word, w.display_word, w.original_translation, w.confirmed_translation,
            w.suggested_translation, w.part_of_speech, w.uk_ipa, w.us_ipa,
            w.english_example, w.example_translation
       FROM review_plan_tasks t
       JOIN words w ON w.id = t.word_id
      WHERE t.plan_id=? AND t.local_date=? AND t.status='pending'
      ORDER BY t.position ASC`,
    [plan.id, date]
  );
}

/** 记一次作答 */
export function recordReviewAnswer(db, { taskId, wordId, planId, isCorrect, date }) {
  const d = date || today();
  return db.transaction(() => {
    db.run(
      `INSERT INTO review_plan_records(plan_id, word_id, is_correct, local_date, created_at)
       VALUES(?,?,?,?,?)`,
      [planId, wordId, isCorrect ? 1 : 0, d, d]
    );
    if (taskId) {
      db.run(`UPDATE review_plan_tasks SET status='done' WHERE id=?`, [taskId]);
    }
    return { ok: true };
  });
}

/** 计划总览 */
export function reviewPlanStats(db, planId) {
  const plan = db.get('SELECT * FROM review_plan WHERE id=?', [planId]);
  if (!plan) return null;

  const tasks = db.get(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done
       FROM review_plan_tasks WHERE plan_id=?`,
    [planId]
  ) || { total: 0, done: 0 };

  const rec = db.get(
    `SELECT COUNT(*) AS n, SUM(is_correct) AS ok FROM review_plan_records WHERE plan_id=?`,
    [planId]
  ) || { n: 0, ok: 0 };

  const dayRow = db.get(
    `SELECT MIN(local_date) AS first_day, MAX(local_date) AS last_day
       FROM review_plan_tasks WHERE plan_id=? AND status='done'`,
    [planId]
  ) || {};

  const candidates = countCandidateWords(db, parseListIds(plan));

  return {
    plan,
    candidates,
    total: tasks.total || 0,
    done: tasks.done || 0,
    remaining: candidates - (tasks.done || 0),
    attempts: rec.n || 0,
    correct: rec.ok || 0,
    accuracy: rec.n ? Math.round((rec.ok / rec.n) * 1000) / 10 : 0,
    firstDay: dayRow.first_day || null,
    lastDay: dayRow.last_day || null,
    progress: tasks.total ? Math.round(((tasks.done || 0) / Math.max(candidates, 1)) * 100) : 0,
  };
}

/** 估算：按每天 N 词、每天 D 天，能覆盖多少词 */
export function estimateReviewPlan(db, { days, wordsPerDay, listIds }) {
  const candidates = countCandidateWords(db, listIds);
  const per = Math.max(1, Math.floor(Number(wordsPerDay) || 1));
  const d = Math.max(1, Math.floor(Number(days) || 1));
  const capacity = per * d;
  return {
    candidates,
    perDay: per,
    days: d,
    capacity,
    covered: Math.min(candidates, capacity),
    // 如果词不够，实际需要几天
    effectiveDays: candidates > 0 ? Math.ceil(Math.min(candidates, capacity) / per) : 0,
    shortage: Math.max(0, capacity - candidates),
  };
}

/** 计划完成后自动收尾 */
export function closeReviewPlanIfDone(db, date = today()) {
  const plan = getActiveReviewPlan(db);
  if (!plan) return false;
  const st = reviewPlanStats(db, plan.id);
  const dayIndex = diffDays(plan.started_at, date) + 1;
  const noMoreWords = st && st.remaining <= 0 && (st.total === 0 || st.done >= st.total);
  if (dayIndex > plan.days || noMoreWords) {
    const pending = db.get(
      `SELECT COUNT(*) AS c FROM review_plan_tasks WHERE plan_id=? AND status='pending'`, [plan.id]
    ).c;
    if (pending === 0) {
      db.run(`UPDATE review_plan SET status='finished', finished_at=? WHERE id=?`, [date, plan.id]);
      return true;
    }
  }
  return false;
}
