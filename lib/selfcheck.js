const https = require('https');
const crypto = require('crypto');
const { getFile, pushFile, cors } = require('./github');
const ibo = require('./ibo');

/* 身体自检 · on-the-spot self-check and its 跟踪反馈表 (the second health flow; the original
   assessment in submit.js / report.js is separate and unchanged).

   Admin (IBO session, Bearer token from admin-session.js):
     POST { action: 'submit', form }            store a finished self-check and draft the report -> { id, status }
     POST { action: 'generate', id }            draft (again) from the stored form -> { record }
     GET  ?id=<id>                              the whole record: form, draft, edited report, status
     POST { action: 'save', id, report }        keep the IBO's edits (does not send)
     POST { action: 'send', id }                mark sent; returns the customer link token
     POST { action: 'list', ids? }              summaries (all, or just these ids)
   Public:
     GET  ?view=<token>                         the sent report, customer fields only (no IBO note)

   Storage, private repo: selfcheck/<id>.json and selfcheck/index.json.
   Spec and book data, private repo: selfcheck-spec.md, selfcheck-data/symptoms326.json, selfcheck-data/stories.json.
   The spec is the only place the writing rules live; this file only enforces the hard safety rules. */

const MODEL = (process.env.SELFCHECK_MODEL || 'claude-sonnet-5-5').trim();
const FALLBACK_MODEL = 'claude-haiku-4-5-20251001';   // the model the original report already runs on
const ID_RE = /^[a-f0-9]{20}$/;
const VIEW_RE = /^[a-f0-9]{32}$/;

// Symptoms that always get a "see a doctor" line, whatever the draft says.
const RED_FLAGS = {
  125: '痰血', 133: '心绞痛', 139: '胸痛', 236: '黑痣变大', 237: '黑痣变多', 247: '体重突减10%',
  258: '尿血', 271: '便血', 277: '乳头流脓', 278: '乳房肿块', 282: '死胎', 306: '白带血丝'
};
const RED_FLAG_LINE = {
  zh: '你勾选的「{s}」需要先请医生检查，请尽快就医。下面的生活建议不能代替医生的诊断和治疗。',
  en: 'Please see a doctor soon about "{s}". The lifestyle suggestions below do not replace a medical diagnosis or treatment.'
};
// Words that must never reach a customer: stopping or cutting medicine, cure and reversal claims.
// ("医生治不好" is allowed: it is often simply true. Johnny, 2026-11-29.)
const BANNED = [/停药/, /减药/, /不用吃药/, /不要吃药/, /别吃药/, /代替药/, /替代药物/, /治好/, /治愈/, /根治/, /逆转/,
  /stop (taking )?(your )?medic/i, /reduce (your )?medic/i, /instead of (your )?medic/i, /\bcure/i, /revers(e|al)/i];
const MED_NOTE = {
  zh: '正在服用的药物请继续按医嘱服用，任何调整都请先咨询你的医生。',
  en: 'Keep taking any medicine as your doctor prescribed, and ask your doctor before changing anything.'
};

const newId = () => crypto.randomBytes(10).toString('hex');
const newView = () => crypto.randomBytes(16).toString('hex');
const now = () => new Date().toISOString();

async function readJSON(path) { const raw = await getFile(path); return raw ? JSON.parse(raw) : null; }
async function writeJSON(path, obj, msg) {
  const r = await pushFile(path, JSON.stringify(obj, null, 1), msg);
  if (r.status !== 200 && r.status !== 201) throw new Error(`could not save ${path}: GitHub ${r.status}`);
}

async function updateIndex(rec) {
  const idx = (await readJSON('selfcheck/index.json')) || { items: {} };
  idx.items[rec.id] = {
    id: rec.id, name: rec.form.basic.name || '', ibo: rec.form.ibo || '', created: rec.created, updated: rec.updated,
    status: rec.status, sentAt: rec.sentAt || null, count: (rec.form.symptoms || []).length, clientId: rec.form.clientId || null
  };
  await writeJSON('selfcheck/index.json', idx, `selfcheck index ${rec.id}`);
}

function callClaude(system, user, model) {
  const body = {
    model, max_tokens: 20000,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: user }]
  };
  /* Sonnet 5.5 thinks by default. This is a writing task with the reasoning laid out in the spec, and the
     IBO is waiting in front of the customer, so thinking is turned off ("between_tools" with no tools). */
  if (/sonnet-5-5/.test(model)) body.thinking = { type: 'between_tools' };
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
      headers: { 'x-api-key': (process.env.ANTHROPIC_API_KEY || '').trim(), 'anthropic-version': '2023-06-01',
                 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
    }, (res) => {
      let d = ''; res.setEncoding('utf8');
      res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const p = JSON.parse(d);
          if (p.error) return reject(new Error(p.error.message || 'Anthropic error'));
          resolve(p.content.filter(c => c.type === 'text').map(c => c.text).join(''));
        } catch (e) { reject(new Error('Failed to parse Claude response')); }
      });
    });
    req.on('error', reject); req.write(payload); req.end();
  });
}

function extractJSON(text) {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e < s) throw new Error('No JSON in the draft');
  return JSON.parse(text.slice(s, e + 1));
}

/* What the model sees: the form, plus the book entries for the symptoms that matter most and the
   list of stories it may choose from. Only the top symptoms carry their full book text. */
function buildUserMessage(form, symptoms, stories) {
  const byN = Object.fromEntries(symptoms.map(s => [s.n, s]));
  const top = (form.top || []).map(t => byN[t.n]).filter(Boolean);
  const ticked = (form.symptoms || []).map(n => byN[n]).filter(Boolean);
  const lines = [];
  lines.push('# 身体自检记录');
  lines.push('```json'); lines.push(JSON.stringify({ basic: form.basic, history: form.history, top: form.top,
    lifestyle: form.lifestyle, selfReport: form.selfReport, occupation: form.occupation, workEnv: form.workEnv }, null, 1)); lines.push('```');
  lines.push(`\n# 勾选的症状（共 ${ticked.length} 项）`);
  lines.push(ticked.map(s => `${s.n} ${s.name}（${s.group}）`).join('；') || '无');
  lines.push('\n# 最希望改善的症状在《症状解读326项》里的原文');
  for (const s of top) lines.push(`\n## ${s.n} · ${s.name}（书第 ${s.page} 页）\n${s.text.join('\n')}`);
  lines.push('\n# 可选的健康观念故事（《健康观念故事全集》，只能从这里选，写故事名）');
  lines.push(stories.map(s => `- ${s.title}（第 ${s.chapter} 章 ${s.chapterName}，书第 ${s.page} 页）：${s.summary}`).join('\n'));
  lines.push('\n按规范输出 JSON。');
  return lines.join('\n');
}

/* Hard rules applied after the model, so they hold whatever the draft says.
   report = { zh: {...}, en: {...} }, each language also carries a private `ibo` block. */
function enforce(report, form, stories) {
  const byTitle = Object.fromEntries(stories.map(s => [s.title, s]));
  for (const lang of ['zh', 'en']) {
    const r = report[lang]; if (!r) continue;
    r.stories = (r.stories || []).filter(s => byTitle[s.title]).slice(0, 2)
      .map(s => ({ ...s, page: byTitle[s.title].page, chapter: byTitle[s.title].chapter }));
    const names = (form.labels && form.labels[lang]) || {};
    const flags = (form.symptoms || []).filter(n => RED_FLAGS[n]).map(n => names[n] || RED_FLAGS[n]);
    r.doctor = flags.length ? RED_FLAG_LINE[lang].replace('{s}', flags.join(lang === 'zh' ? '、' : '", "')) : '';
    const h = form.history || {};
    r.medNote = ((h.meds || []).length || h.medsOther) ? MED_NOTE[lang] : '';
  }
  const customer = JSON.stringify(['zh', 'en'].map(l => report[l] && { ...report[l], ibo: undefined }));
  const ibo = JSON.stringify(['zh', 'en'].map(l => report[l] && report[l].ibo));
  return BANNED.filter(re => re.test(customer) || re.test(ibo)).map(String);
}

async function draftBoth(spec, user) {
  const ask = user + '\n\n输出：一个 JSON，{"zh": {...}, "en": {...}}，两种语言选同样的故事、习惯、方法和产品。';
  try { return extractJSON(await callClaude(spec, ask, MODEL)); }
  catch (e) {
    if (/model|thinking/i.test(e.message)) return extractJSON(await callClaude(spec, ask, FALLBACK_MODEL));
    throw e;
  }
}

/* One call writes both languages, so Chinese and English pick the same stories, steps and products
   (two separate calls chose different ones). The IBO has it while the customer is still there. */
async function draft(rec) {
  const [spec, symptoms, storiesFull, products] = await Promise.all([
    getFile('selfcheck-spec.md'), readJSON('selfcheck-data/symptoms326.json'), readJSON('selfcheck-data/stories.json'),
    readJSON('selfcheck-data/products.json')]);
  if (!spec || !symptoms || !storiesFull) throw new Error('selfcheck spec or book data missing in the private repo');
  const stories = storiesFull.map(s => ({ title: s.title, page: s.page, chapter: s.chapter, chapterName: s.chapterName, summary: s.summary || '' }));
  let user = buildUserMessage(rec.form, symptoms, stories);
  user += '\n\n# 产品清单（IBO 备注只能从这里选）\n' + (products || []).map(p => `- ${p.name}（${p.nameZh}）：${p.taglineZh || p.tagline || ''}`).join('\n');
  let hits = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const extra = attempt ? `\n\n上一稿出现了禁用说法（${hits.join(', ')}），请重写，绝不能出现这些说法。` : '';
    const both = await draftBoth(spec, user + extra);
    if (!both || !both.zh || !both.en) throw new Error('The draft did not have both languages');
    const report = { zh: both.zh, en: both.en };
    hits = enforce(report, rec.form, stories);
    if (!hits.length) return { report, model: MODEL };
  }
  const e = new Error('Draft kept using banned phrases: ' + hits.join(', ')); e.banned = hits; throw e;
}

function customerView(rec) {
  const pick = (r) => r && { stories: r.stories, lifestyle: r.lifestyle, environment: r.environment, community: r.community,
    nonmedical: r.nonmedical, opening: r.opening, closing: r.closing, doctor: r.doctor, medNote: r.medNote, causes: r.causes };
  const b = rec.form.basic || {};
  return { date: rec.sentAt, name: b.name, gender: b.gender, age: b.age, count: (rec.form.symptoms || []).length,
    top: rec.form.top, zh: pick(rec.report.zh), en: pick(rec.report.en) };
}

module.exports = async (req, res) => {
  cors(req, res);
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  if (req.method === 'OPTIONS') return res.status(200).end();
  try {
    if (req.method === 'GET' && req.query.view) {
      const v = String(req.query.view);
      if (!VIEW_RE.test(v)) return res.status(400).json({ error: 'Bad link' });
      const map = (await readJSON('selfcheck/views.json')) || {};
      const id = map[v]; if (!id) return res.status(404).json({ error: 'Not found' });
      const rec = await readJSON(`selfcheck/${id}.json`);
      if (!rec || rec.status !== 'sent' || rec.view !== v) return res.status(404).json({ error: 'Not found' });
      return res.status(200).json(customerView(rec));
    }

    if (!ibo.fromRequest(req)) return res.status(401).json({ error: 'Sign in first' });

    if (req.method === 'GET') {
      const id = String(req.query.id || '');
      if (!ID_RE.test(id)) return res.status(400).json({ error: 'Bad id' });
      const rec = await readJSON(`selfcheck/${id}.json`);
      return rec ? res.status(200).json(rec) : res.status(404).json({ error: 'Not found' });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

    if (body.action === 'submit') {
      const form = body.form || {};
      if (!form.basic || !form.basic.name) return res.status(400).json({ error: 'Name is required' });
      if (!Array.isArray(form.symptoms)) return res.status(400).json({ error: 'Symptoms missing' });
      // The phone keeps a client id so a retried submit (venue wifi) never makes a second record.
      const idx = (await readJSON('selfcheck/index.json')) || { items: {} };
      const dupe = form.clientId && Object.values(idx.items).find(i => i.clientId === form.clientId);
      if (dupe) return res.status(200).json({ id: dupe.id, status: dupe.status, duplicate: true });
      const rec = { id: newId(), created: now(), updated: now(), status: 'drafting', form, draft: null, report: null };
      await writeJSON(`selfcheck/${rec.id}.json`, rec, `selfcheck ${rec.id}: form`);
      await updateIndex(rec);
      try {
        const { report, model } = await draft(rec);
        Object.assign(rec, { draft: report, report, model, status: 'drafted', updated: now() });
      } catch (e) {
        Object.assign(rec, { status: 'error', error: e.message, updated: now() });
      }
      await writeJSON(`selfcheck/${rec.id}.json`, rec, `selfcheck ${rec.id}: ${rec.status}`);
      await updateIndex(rec);
      return res.status(200).json({ id: rec.id, status: rec.status, error: rec.error || null });
    }

    const id = String(body.id || '');
    if (['generate', 'save', 'send'].includes(body.action)) {
      if (!ID_RE.test(id)) return res.status(400).json({ error: 'Bad id' });
      const rec = await readJSON(`selfcheck/${id}.json`);
      if (!rec) return res.status(404).json({ error: 'Not found' });

      if (body.action === 'generate') {
        try {
          const { report, model } = await draft(rec);
          Object.assign(rec, { draft: report, report, model, status: 'drafted', error: null, updated: now() });
        } catch (e) { Object.assign(rec, { status: 'error', error: e.message, updated: now() }); }
      }
      if (body.action === 'save') {
        if (!body.report || !body.report.zh) return res.status(400).json({ error: 'Report missing' });
        const stories = ((await readJSON('selfcheck-data/stories.json')) || []).map(s => ({ title: s.title, page: s.page, chapter: s.chapter }));
        const report = JSON.parse(JSON.stringify(body.report));
        const hits = enforce(report, rec.form, stories);
        if (hits.length) return res.status(422).json({ error: 'banned', hits });
        Object.assign(rec, { report, status: rec.status === 'sent' ? 'sent' : 'edited', updated: now() });
      }
      if (body.action === 'send') {
        if (!rec.report) return res.status(400).json({ error: 'Nothing to send yet' });
        rec.view = rec.view || newView();
        Object.assign(rec, { status: 'sent', sentAt: rec.sentAt || now(), updated: now() });
        const map = (await readJSON('selfcheck/views.json')) || {};
        map[rec.view] = rec.id;
        await writeJSON('selfcheck/views.json', map, `selfcheck view ${rec.id}`);
      }
      await writeJSON(`selfcheck/${rec.id}.json`, rec, `selfcheck ${rec.id}: ${body.action}`);
      await updateIndex(rec);
      return res.status(200).json(rec);
    }

    if (body.action === 'list') {
      const idx = (await readJSON('selfcheck/index.json')) || { items: {} };
      let items = Object.values(idx.items);
      if (Array.isArray(body.ids)) items = items.filter(i => body.ids.includes(i.id));
      items.sort((a, b) => String(b.created).localeCompare(String(a.created)));
      return res.status(200).json({ items });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    return res.status(e.storeUnreachable ? 503 : 500).json({ error: e.message });
  }
};
