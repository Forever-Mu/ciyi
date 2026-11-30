/**
 * qbank.js —— 题库：从 Word / 粘贴文本里识别选择题
 *
 * 与背单词完全解耦：题库有自己的表（quiz_banks / quiz_questions / quiz_records），
 * 不进每日任务，也不参与 SM-2 复习。
 *
 * 支持的排版（真实试卷里都见过）：
 *
 *   1. 中国最长的河流是？          ← 编号可省略
 *   A. 黄河                        ← 选项可换行
 *   B. 长江
 *   答案：B                        ← 答案标记有多种写法
 *
 *   2. 首都是？A.北京 B.上海 C.广州   ← 题干和选项在同一行
 *
 *   3. 首都是？A.北京 B.上海 答案：A  ← 答案也挤在同一行
 *
 *   【答案】B   参考答案：B   正确答案是 B   ( B )
 *
 *   解析：长江全长约6300公里。        ← 解析可选
 *
 * 表格版式（docx 表格，一行一题）：
 *   序号 | 题干 | A选项 | B选项 | C选项 | D选项 | 答案
 */

import { today } from './time.js';

/* ================================================================
 *  文本规范化
 * ================================================================ */

/**
 * 全角字母/数字转半角
 *
 * 只转 A-Z a-z 0-9 —— 中文标点（？：、（））保持原样，
 * 否则题干显示出来会变成"首都是?"这种半角标点，很别扭。
 * 匹配选项/答案时用到的分隔符在正则里已经同时写了全角和半角。
 */
export function toHalfWidth(s) {
  let out = '';
  for (const ch of String(s || '')) {
    const code = ch.codePointAt(0);
    if (code === 0x3000) { out += ' '; continue; }
    const isFullWidthLetter =
      (code >= 0xFF21 && code <= 0xFF3A) ||   // Ａ-Ｚ
      (code >= 0xFF41 && code <= 0xFF5A);     // ａ-ｚ
    const isFullWidthDigit = code >= 0xFF10 && code <= 0xFF19;  // ０-９
    if (isFullWidthLetter || isFullWidthDigit) {
      out += String.fromCodePoint(code - 0xFEE0);
      continue;
    }
    out += ch;
  }
  return out;
}

/** 答案字母归一：只留 A-F，去重排序 */
export function normalizeAnswerLetters(s) {
  const letters = String(s || '')
    .toUpperCase()
    .replace(/[^A-F]/g, '');
  const set = new Set(letters.split(''));
  return [...set].sort().join('');
}

/* ================================================================
 *  单行识别
 * ================================================================ */

/** 选项行：A. xxx / A、xxx / A) xxx / A：xxx */
export function matchOption(line) {
  const m = String(line || '').match(/^\s*([A-F])\s*[.、)．:：]\s*(.+)$/);
  if (!m) return null;
  const text = m[2].trim();
  if (!text) return null;
  return { k: m[1], t: text };
}

/** 题干起始：1. xxx / 1、xxx / (1) xxx / 问：xxx */
export function matchQuestionStart(line) {
  let m = String(line || '').match(/^\s*(?:第\s*)?(\d{1,4})\s*[.、)．]\s*(.+)$/);
  if (m) return { num: Number(m[1]), stem: m[2].trim() };

  m = String(line || '').match(/^\s*[（(]\s*(\d{1,4})\s*[)）]\s*(.+)$/);
  if (m) return { num: Number(m[1]), stem: m[2].trim() };

  m = String(line || '').match(/^\s*(?:问|Q)\s*[:：]\s*(.+)$/i);
  if (m) return { num: 0, stem: m[1].trim() };

  return null;
}

/** 解析行：解析：xxx / 【解析】xxx / 分析：xxx */
export function matchExplanation(line) {
  const m = String(line || '').match(
    /^\s*(?:【\s*(?:解析|分析|解答|说明)\s*】|(?:解析|分析|解答|说明))\s*[:：]?\s*(.*)$/
  );
  if (!m) return null;
  return m[1].trim();
}

/**
 * 从一行里抽答案
 * @returns {{letters:string, rest:string}|null}
 */
export function extractAnswer(line) {
  const text = String(line || '');

  // 整行就是答案：答案：B / 【答案】B / ( B )
  let m = text.match(
    /^[\s【\[]*(?:参考|正确|标准|本题)?\s*答\s*案[\s】\]]*[:：]?\s*([A-F](?:\s*[、,，和及\/]?\s*[A-F])*)\s*$/i
  );
  if (m) return { letters: normalizeAnswerLetters(m[1]), rest: '' };

  m = text.match(/^\s*[（(]\s*([A-F](?:\s*[、,，和及\/]?\s*[A-F])*)\s*[)）]\s*$/i);
  if (m) return { letters: normalizeAnswerLetters(m[1]), rest: '' };

  // 行内答案：题目... 答案：B
  m = text.match(
    /(?:【\s*(?:参考|正确|标准|本题)?\s*答\s*案\s*】|(?:参考|正确|标准|本题)?\s*答\s*案)\s*[:：]?\s*([A-F](?:\s*[、,，和及\/]?\s*[A-F])*)/i
  );
  if (m) {
    const rest = (text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length)).trim();
    return { letters: normalizeAnswerLetters(m[1]), rest };
  }

  return null;
}

/**
 * 一行里有多个内联选项："首都是？A.北京 B.上海 C.广州"
 * 要求字母必须从 A 开始连续递增，避免把普通句子里的大写字母当成选项
 * @returns {{stem:string, options:Array}|null}
 */
export function splitInlineOptions(line) {
  const text = String(line || '');
  // 选项字母前面可能是空格，也可能是中文标点（"首都是？A.北京"），
  // 所以只要求前面不是字母/数字，避免把 USA. 这种单词当成选项
  const re = /(?:^|[^A-Za-z0-9])([A-F])\s*[.、)．:：]\s*/g;
  const marks = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    const letterPos = m.index + m[0].indexOf(m[1]);
    marks.push({ k: m[1], start: letterPos, end: re.lastIndex });
  }
  if (marks.length < 2) return null;

  for (let i = 0; i < marks.length; i++) {
    if (marks[i].k !== String.fromCharCode(65 + i)) return null;
  }

  // 允许题干为空：整行就是选项的情况很常见
  //   A.源IP 地址    B.目的IP 地址    C.源MAC 地址    D.目的MAC 地址
  const stem = text.slice(0, marks[0].start).trim();

  const options = [];
  for (let i = 0; i < marks.length; i++) {
    const from = marks[i].end;
    const to = i + 1 < marks.length ? marks[i + 1].start : text.length;
    const t = text.slice(from, to).trim();
    if (t) options.push({ k: marks[i].k, t });
  }
  return options.length >= 2 ? { stem, options } : null;
}

/**
 * 表格版式：一行里用制表符分开
 * 序号 | 题干 | A | B | C | D | 答案 | 解析?
 */
export function tryParseTableRow(rawLine) {
  const raw = String(rawLine || '');
  if (!raw.includes('\t')) return null;

  const cells = raw.split('\t').map((c) => c.trim());
  if (cells.length < 4) return null;

  // 表头行：含「题干」「答案」这类列名，直接跳过
  if (cells.some((c) => /^(题干|题目|试题|答案|正确答案|序号|解析)$/.test(c))) {
    return { skip: true };
  }

  const ansIdx = cells.findIndex((c) => /^[A-F]{1,4}$/i.test(c));
  if (ansIdx < 2) return null;

  let stemIdx = 0;
  while (stemIdx < ansIdx && /^\d{1,4}[.、)．]?$/.test(cells[stemIdx])) stemIdx++;
  if (stemIdx >= ansIdx) return null;

  const stem = cells[stemIdx];
  const opts = cells.slice(stemIdx + 1, ansIdx).filter(Boolean);
  if (opts.length < 2) return null;

  return {
    num: 0,
    stem,
    options: opts.map((t, i) => ({ k: String.fromCharCode(65 + i), t })),
    answer: normalizeAnswerLetters(cells[ansIdx]),
    explanation: cells.slice(ansIdx + 1).join(' ').trim(),
  };
}

/* ================================================================
 *  组装与校验
 * ================================================================ */

function newQuestion(stem) {
  return {
    num: 0,
    stem: String(stem || '').trim(),
    options: [],
    answer: '',
    explanation: '',
    raw: [],
  };
}

function isComplete(q) {
  return q && q.options.length >= 2 && !!q.answer;
}

/** 校验并补齐字段 */
export function finalizeQuestion(q) {
  const issues = [];

  q.stem = String(q.stem || '').trim();
  if (!q.stem) issues.push('题干为空');

  // 题干里的（B）在国内试卷里就是答案标记，常见两种写法：
  //   可以根据数据包的（B）进行路由选择
  //   网络层的PDU 是（B）。
  // 只在还没有答案时才取，避免覆盖真正的「答案：X」行。
  if (!q.answer) {
    const paren = q.stem.match(/[（(]\s*([A-F])\s*[)）]/);
    if (paren) {
      q.answer = paren[1];
      // 替换成空括号，题目读起来才自然
      q.stem = q.stem.replace(paren[0], '（  ）');
    }
  }

  // 选项去重（同一字母只留第一个）
  const seen = new Set();
  q.options = (q.options || []).filter((o) => {
    if (!o || !o.k || !String(o.t || '').trim()) return false;
    if (seen.has(o.k)) return false;
    seen.add(o.k);
    o.t = String(o.t).trim();
    return true;
  });

  if (q.options.length < 2) issues.push('选项少于 2 个');

  q.answer = normalizeAnswerLetters(q.answer);
  if (!q.answer) {
    issues.push('没识别到答案');
  } else {
    const keys = new Set(q.options.map((o) => o.k));
    const missing = [...q.answer].filter((c) => !keys.has(c));
    if (missing.length) issues.push(`答案 ${missing.join('')} 不在选项里`);
  }

  q.explanation = String(q.explanation || '').trim();
  q.issues = issues;
  q.valid = issues.length === 0;
  return q;
}

/* ================================================================
 *  主解析
 * ================================================================ */

/**
 * 把若干行文本解析成题目
 * @param {string[]} rawLines
 * @returns {{questions:Array, valid:number, invalid:number}}
 */
export function parseQuestionLines(rawLines) {
  const questions = [];
  let cur = null;

  const flush = () => {
    if (cur) {
      questions.push(finalizeQuestion(cur));
      cur = null;
    }
  };

  for (const rawLine of rawLines) {
    // 表格行先单独处理
    const row = tryParseTableRow(rawLine);
    if (row) {
      if (row.skip) continue;          // 表头
      flush();
      questions.push(finalizeQuestion(row));
      continue;
    }

    let line = toHalfWidth(String(rawLine || '')).replace(/\t+/g, ' ').trim();
    if (!line) continue;

    // 一行最多重处理 3 次（答案后面可能还跟着正文）
    for (let pass = 0; pass < 3; pass++) {
      // 整行就是选项的情况（A.x B.y C.z D.w），不要先去抽答案，
      // 否则选项文字里出现「答案」两个字会被误当成答案行
      const startsWithOption = /^[A-F]\s*[.、)．:：]/.test(line);

      // 1) 答案（题目 + 同行答案，如 "... D.深圳 答案：A"）
      if (!startsWithOption) {
        const ans = extractAnswer(line);
        if (ans) {
          if (!cur) cur = newQuestion('');
          if (!cur.answer) cur.answer = ans.letters;
          cur.raw.push(line);
          if (!ans.rest) { break; }
          line = ans.rest;          // 答案后面还有内容，继续处理
          continue;
        }
      }

      // 2) 解析
      const exp = matchExplanation(line);
      if (exp !== null) {
        if (!cur) cur = newQuestion('');
        cur.explanation = (cur.explanation ? cur.explanation + ' ' : '') + exp;
        cur.raw.push(line);
        break;
      }

      // 3) 一行里多个内联选项
      //    必须排在单选项判断之前，否则 "A.源IP B.目的IP C.x D.y"
      //    会被整行吞成一个选项 A
      const inline = splitInlineOptions(line);
      if (inline) {
        if (inline.stem) {
          const qsInline = matchQuestionStart(inline.stem);
          const stemText = qsInline ? qsInline.stem : inline.stem;
          const stemNum = qsInline ? qsInline.num : 0;

          if (!cur || isComplete(cur)) {
            flush();
            cur = newQuestion(stemText);
            cur.num = stemNum;
          } else if (!cur.stem) {
            cur.stem = stemText;
            if (stemNum) cur.num = stemNum;
          } else {
            cur.stem += ' ' + inline.stem;
          }
        } else if (!cur) {
          cur = newQuestion('');
        }
        for (const o of inline.options) cur.options.push(o);
        cur.raw.push(line);
        break;
      }

      // 4) 单个选项行
      const opt = matchOption(line);
      if (opt) {
        if (!cur) cur = newQuestion('');
        cur.options.push(opt);
        cur.raw.push(line);
        break;
      }

      // 5) 题干起始
      const qs = matchQuestionStart(line);
      if (qs) {
        flush();
        cur = newQuestion(qs.stem);
        cur.num = qs.num;
        cur.raw.push(line);
        break;
      }

      // 6) 续行
      if (!cur) {
        cur = newQuestion(line);
        cur.raw.push(line);
      } else if (isComplete(cur)) {
        // 上一题已经完整，这行开始新的一题
        flush();
        cur = newQuestion(line);
        cur.raw.push(line);
      } else if (cur.options.length) {
        cur.options[cur.options.length - 1].t += ' ' + line;
        cur.raw.push(line);
      } else {
        cur.stem = cur.stem ? cur.stem + ' ' + line : line;
        cur.raw.push(line);
      }
      break;
    }
  }

  flush();

  // 只保留"像题目"的条目：
  // 完全没有选项也没有答案的，多半是「一、单项选择题」这类章节标题，直接丢掉，
  // 免得在预览里显示成一条"无效题目"。
  const cleaned = questions.filter(
    (q) => q.options.length > 0 || q.answer
  );
  const valid = cleaned.filter((q) => q.valid).length;
  return { questions: cleaned, valid, invalid: cleaned.length - valid };
}

/** 从整段文本解析 */
export function parseQuestionText(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  return parseQuestionLines(lines);
}

/* ================================================================
 *  数据库操作
 * ================================================================ */

export function createBank(db, { name, sourceType = 'paste', sourceName = '' }) {
  const res = db.run(
    `INSERT INTO quiz_banks(name, source_type, source_name, question_count, created_at)
     VALUES(?,?,?,?,?)`,
    [name || ('题库 ' + today()), sourceType, sourceName, 0, today()]
  );
  return res.lastId;
}

/**
 * 批量写入题目（事务）
 * @returns {{inserted:number, skipped:number}}
 */
export function addQuestions(db, bankId, questions) {
  return db.transaction(() => {
    let inserted = 0;
    let skipped = 0;
    let pos = 0;

    for (const q of questions) {
      if (!q.valid) { skipped++; continue; }
      db.run(
        `INSERT INTO quiz_questions(bank_id, position, stem, options, answer, explanation, raw, created_at)
         VALUES(?,?,?,?,?,?,?,?)`,
        [bankId, pos++, q.stem, JSON.stringify(q.options), q.answer,
          q.explanation || '', (q.raw || []).join('\n').slice(0, 2000), today()]
      );
      inserted++;
    }

    db.run('UPDATE quiz_banks SET question_count=? WHERE id=?', [inserted, bankId]);
    return { inserted, skipped };
  });
}

export function listBanks(db) {
  return db.all(
    `SELECT b.*,
            (SELECT COUNT(*) FROM quiz_questions q WHERE q.bank_id = b.id) AS actual_count,
            (SELECT COUNT(*) FROM quiz_records r WHERE r.bank_id = b.id) AS answer_count
       FROM quiz_banks b
      ORDER BY b.id DESC`
  );
}

export function getBank(db, bankId) {
  return db.get('SELECT * FROM quiz_banks WHERE id=?', [bankId]) || null;
}

export function deleteBank(db, bankId) {
  return db.transaction(() => {
    const r = db.run('DELETE FROM quiz_banks WHERE id=?', [bankId]);
    return { ok: true, removed: r.changes };
  });
}

/** 题库里的题目（解析 options JSON） */
export function getBankQuestions(db, bankId, opts = {}) {
  const rows = db.all(
    `SELECT * FROM quiz_questions WHERE bank_id=? ORDER BY position ASC, id ASC`,
    [bankId]
  );
  const mapped = rows.map((r) => {
    let options = [];
    try { options = JSON.parse(r.options); } catch (e) { options = []; }
    return { ...r, options };
  });
  if (opts.onlyWrong) {
    const wrongIds = new Set(
      db.all(
        `SELECT DISTINCT question_id FROM quiz_records WHERE bank_id=? AND is_correct=0`,
        [bankId]
      ).map((r) => r.question_id)
    );
    return mapped.filter((q) => wrongIds.has(q.id));
  }
  return mapped;
}

/** 记录一次作答 */
export function recordQuizAnswer(db, { questionId, bankId, chosen, isCorrect, date }) {
  const d = date || today();
  db.run(
    `INSERT INTO quiz_records(question_id, bank_id, chosen, is_correct, local_date, created_at)
     VALUES(?,?,?,?,?,?)`,
    [questionId, bankId, String(chosen || ''), isCorrect ? 1 : 0, d, d]
  );
  return { ok: true };
}

/** 题库统计 */
export function bankStats(db, bankId) {
  const total = db.get('SELECT COUNT(*) AS c FROM quiz_questions WHERE bank_id=?', [bankId]).c;
  const answered = db.get(
    'SELECT COUNT(DISTINCT question_id) AS c FROM quiz_records WHERE bank_id=?', [bankId]
  ).c;
  const rec = db.get(
    `SELECT COUNT(*) AS n, SUM(is_correct) AS ok FROM quiz_records WHERE bank_id=?`, [bankId]
  );
  const wrongQuestions = db.get(
    `SELECT COUNT(DISTINCT question_id) AS c FROM quiz_records WHERE bank_id=? AND is_correct=0`,
    [bankId]
  ).c;

  return {
    total,
    answered,
    untouched: total - answered,
    attempts: rec.n || 0,
    correct: rec.ok || 0,
    accuracy: rec.n ? Math.round((rec.ok / rec.n) * 1000) / 10 : 0,
    wrongQuestions,
  };
}

/** 单题的作答情况 */
export function questionStats(db, questionId) {
  const rec = db.get(
    `SELECT COUNT(*) AS n, SUM(is_correct) AS ok FROM quiz_records WHERE question_id=?`,
    [questionId]
  );
  return { attempts: rec.n || 0, correct: rec.ok || 0 };
}

export function resetBankProgress(db, bankId) {
  return db.transaction(() => {
    const r = db.run('DELETE FROM quiz_records WHERE bank_id=?', [bankId]);
    return { ok: true, removed: r.runs || r.changes };
  });
}
