const https = require('https');
const crypto = require('crypto');
const { getFile, pushFile, ghRequest, cors } = require('./github');
const ibo = require('./ibo');
const convert = require('./convert');

/* Comprehensive Health Assessment (身体自检, selfcheck.html) and its follow-up report (跟踪反馈表).

   The two assessments share one set of answers (lib/convert.js). Whichever one a person fills,
   the other is filed too, so both reports exist for everyone:
     - a comprehensive submit also files a Health Assessment through api/submit.js (rec.healthRid),
       whose report writes itself on first view as usual;
     - a Health Assessment submit files a comprehensive record here (createFromHealth).
   Both reports are written right after the form is finished (Johnny, 2026-12-23): the submit starts
   ?warm=<id> and hangs up, the way api/submit.js starts the health report. Nothing reaches the
   customer until an IBO sends it. Signed in, the draft is written inside the submit as before.

   Public:
     POST { action: 'submit', form }            store a finished comprehensive assessment -> { id, status, reportUrl }
                                                (drafted at once only when signed in)
   Admin (IBO session, Bearer token from admin-session.js):
     POST { action: 'generate', id }            draft (again) from the stored form -> { record }
     GET  ?id=<id>                              the whole record: form, draft, edited report, status
     POST { action: 'save', id, report }        keep the IBO's edits (does not send)
     POST { action: 'send', id }                mark sent; returns the customer link token
     POST { action: 'list', ids? }              summaries (all, or just these ids)
   Public:
     GET  ?view=<token>                         the sent report, customer fields only (no IBO note)
     GET  ?warm=<id>                            write a report that is not written yet; returns the status only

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
  258: '尿血', 271: '便血', 277: '乳头流脓', 278: '乳房肿块', 282: '死胎', 306: '白带血丝',
  103: '口歪斜', 104: '舌歪斜', 119: '喘', 134: '心跳快', 135: '心跳慢', 136: '心慌', 137: '心律不齐', 138: '胸闷',
  145: '气短', 146: '气喘', 242: '淋巴肿大', 261: '脓尿', 268: '睾丸肿块', 276: '乳头凹陷'
};
// Of those, the ones where waiting for an appointment can be wrong if they come on strongly.
const URGENT = [103, 104, 119, 133, 134, 135, 136, 137, 138, 139, 145, 146];
const URGENT_LINE = {
  zh: '如果同时有胸痛、昏倒、出冷汗、呼吸困难，或者突然嘴歪、手脚无力、说话不清，请马上打 911。',
  en: 'Call 911 right away if it comes with chest pain, fainting, sweating or trouble breathing, or with sudden face drooping, weakness or slurred speech.'
};
// Worth raising at the next visit. (85 dry mouth only counts next to frequent urination.)
const CHECKUP = [2, 21, 52, 64, 69, 70, 78, 110, 127, 128, 129, 130, 131, 132, 140, 147, 149, 172, 174, 175, 176, 182, 191, 192, 193,
  200, 202, 222, 223, 246, 248, 249, 250, 253, 255, 257, 260, 264, 265, 266, 267, 269, 272, 275, 279, 284, 286, 291, 305, 307, 308, 311,
  315, 316, 317, 319, 320, 321, 322, 323, 324, 325];
// Tests they could ask about. Only a question for the doctor, never a conclusion.
const TESTS = [
  { any: [248, 249, 85, 130, 131], zh: '血糖', en: 'blood sugar' },
  { any: [129, 284, 286, 21], zh: '贫血和铁', en: 'iron and anemia' },
  { any: [21, 134, 135, 136, 174, 175, 176, 182], zh: '甲状腺', en: 'thyroid' },
  { any: [2, 127, 128, 134, 135, 136, 137, 138], zh: '血压和心电图', en: 'blood pressure and a heart tracing (ECG)' }
];
const RED_FLAG_LINE = {
  zh: '你勾选的「{s}」需要先请医生检查，请尽快就医。下面的生活建议不能代替医生的诊断和治疗。',
  en: 'Please see a doctor soon about: {s}. The lifestyle suggestions below do not replace a medical diagnosis or treatment.'
};
// Words that must never reach a customer: stopping or cutting medicine, cure and reversal claims.
// ("医生治不好" is allowed: it is often simply true. Johnny, 2026-11-29.)
const BANNED = [/停药/, /减药/, /不用吃药/, /不要吃药/, /别吃药/, /代替药/, /替代药物/, /治好/, /治愈/, /根治/, /逆转/,
  /stop (taking )?(your )?medic/i, /reduce (your )?medic/i, /instead of (your )?medic/i, /\bcure/i, /revers(e|al)/i,
  // Not true, and it was in a draft (2026-12-23): slow bowels do not turn into belly fat.
  /waste[^.]{0,60}(belly|waist|settle|fat)/i, /废物[^。]{0,20}(肚|腰|堆|积)/];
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

/* Several reports can finish at the same moment (an event), and they share one index file. Write with
   the exact version that was read, and start over if someone else saved in between, so no entry is lost. */
async function changeIndex(change, msg) {
  const path = 'selfcheck/index.json';
  for (let i = 0; i < 6; i++) {
    const head = await ghRequest('GET', path);
    if (head.status !== 200 && head.status !== 404) throw new Error(`could not read ${path}: GitHub ${head.status}`);
    const idx = head.status === 200 ? JSON.parse(Buffer.from(head.data.content, 'base64').toString('utf-8')) : { items: {} };
    if (change(idx) === false) return false;
    const body = { message: msg, content: Buffer.from(JSON.stringify(idx, null, 1)).toString('base64'), branch: 'main' };
    if (head.status === 200) body.sha = head.data.sha;
    const r = await ghRequest('PUT', path, body);
    if (r.status === 200 || r.status === 201) return true;
    if (r.status !== 409 && r.status !== 422) throw new Error(`could not save ${path}: GitHub ${r.status}`);
    await new Promise(ok => setTimeout(ok, 300 + Math.random() * 900));
  }
  throw new Error(`could not save ${path}: too many writers`);
}

/* onlyIfListed: a background draft must not bring back a record that was dropped while it was writing. */
function updateIndex(rec, onlyIfListed) {
  return changeIndex((idx) => {
    if (onlyIfListed && !idx.items[rec.id]) return false;
    idx.items[rec.id] = {
      id: rec.id, name: rec.form.basic.name || '', ibo: rec.form.ibo || '', created: rec.created, updated: rec.updated,
      status: rec.status, sentAt: rec.sentAt || null, count: (rec.form.symptoms || []).length, clientId: rec.form.clientId || null,
      healthRid: rec.healthRid || null, from: rec.from || 'comprehensive'
    };
  }, `selfcheck index ${rec.id}`);
}

/* The shape of a draft (selfcheck-spec.md, "Output"), sent with the request so the reply is valid JSON:
   a stray quote mark inside a sentence used to break the whole report (2026-12-23). The API refuses a
   shape with too many parts, so both languages share one definition, and draftBoth can do without it. */
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const list = (items) => ({ type: 'array', items });
const ref = (name) => ({ $ref: '#/$defs/' + name });
const S = { type: 'string' };
const DRAFT_SCHEMA = {
  ...obj({ zh: ref('report'), en: ref('report') }),
  $defs: {
    named: obj({ name: S, why: S }),
    report: obj({
      opening: S,
      causes: list(obj({ n: { type: 'integer' }, symptom: S, text: S })),
      stories: list(obj({ title: S, titleEn: S, why: S })),
      lifestyle: list(obj({ area: S, now: S, step: S, next: S })),
      environment: S,
      areas: list(obj({ group: S, text: S })),
      community: list(ref('named')),
      nonmedical: list(obj({ title: S, how: S })),
      closing: S,
      ibo: obj({ products: list(ref('named')), talk: list(S), followup: S })
    })
  }
};

function callClaude(system, user, model, shaped, careful) {
  const body = {
    model, max_tokens: 20000,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: user }]
  };

  /* Sonnet 5.5 thinks by default. This is a writing task with the reasoning laid out in the spec, and the
     IBO is waiting in front of the customer, so thinking is turned off ("between_tools" with no tools). */
  if (/sonnet-5-5/.test(model)) {
    if (careful) { body.max_tokens = 32000; body.output_config = { effort: 'medium' }; }   // written in the background: nobody is waiting, so it checks its facts
    else body.thinking = { type: 'between_tools' };
  }
  if (shaped) body.output_config = { ...(body.output_config || {}), format: { type: 'json_schema', schema: DRAFT_SCHEMA } };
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
          if (p.stop_reason === 'max_tokens' || p.stop_reason === 'refusal') return reject(new Error('The draft stopped early: ' + p.stop_reason));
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
  lines.push(`\n# areas 要写的身体部位（每个部位写一条，group 照抄）\n${[...new Set(ticked.map(s => s.group))].join('；') || '无'}`);
  const rest = ticked.filter(s => !top.includes(s));
  if (rest.length && rest.length <= 40) lines.push('\n# 其他勾选症状在书里的原文（供 areas 参考，不要照抄疾病名）\n' + rest.map(s => `${s.n} ${s.name}：${s.text.join(' ')}`).join('\n'));
  lines.push('\n# 最希望改善的症状在《症状解读326项》里的原文');
  for (const s of top) lines.push(`\n## ${s.n} · ${s.name}（书第 ${s.page} 页）\n${s.text.join('\n')}`);
  lines.push('\n# 可选的健康观念故事（《健康观念故事全集》，只能从这里选，写故事名）');
  lines.push(stories.map(s => `- ${s.title}（第 ${s.chapter} 章 ${s.chapterName}，书第 ${s.page} 页）：${s.summary}`).join('\n'));
  lines.push('\n按规范输出 JSON。');
  return lines.join('\n');
}

/* Hard rules applied after the model, so they hold whatever the draft says.
   report = { zh: {...}, en: {...} }, each language also carries a private `ibo` block. */
function doctorNotes(form, lang) {
  const has = new Set(form.symptoms || []), names = (form.labels && form.labels[lang]) || {};
  const say = (ns, fallback) => ns.map(n => names[n] || (fallback && fallback[n])).filter(Boolean).join(lang === 'zh' ? '、' : ', ');
  const soon = [...has].filter(n => RED_FLAGS[n]);
  let doctor = '';
  if (soon.length) {
    doctor = RED_FLAG_LINE[lang].replace('{s}', say(soon, RED_FLAGS));
    if (soon.some(n => URGENT.includes(n))) doctor += (lang === 'zh' ? '' : ' ') + URGENT_LINE[lang];
  }
  const visit = say([...has].filter(n => CHECKUP.includes(n) || (n === 85 && (has.has(248) || has.has(249)))));
  const tests = TESTS.filter(x => x.any.some(n => has.has(n) && (n !== 85 || has.has(248) || has.has(249)))).map(x => x[lang]);
  const age = Number((form.basic || {}).age) || 0, gut = [163, 169, 170, 171, 271].some(n => has.has(n));
  if (gut && age >= 45) tests.push(lang === 'zh' ? '肠癌筛查（45 岁起建议做）' : 'colon cancer screening, which is recommended from age 45');
  const bits = [];
  if (visit) bits.push(lang === 'zh' ? `下次看医生时，请把这些也告诉医生：${visit}。` : `At your next doctor's visit, please also mention: ${visit}.`);
  if (tests.length) bits.push(lang === 'zh' ? `可以问问医生，需不需要检查：${tests.join('、')}。` : `You can ask whether you need these checked: ${tests.join('; ')}.`);
  return { doctor, checkup: bits.join(lang === 'zh' ? '' : ' ') };
}

/* Every symptom and habit they ticked is in the report, by body area. The lists come from the form itself;
   the draft only adds a sentence per area, so nothing can be left out or made up. */
const areaName = (g, form, lang) => ((form.basic || {}).gender === 'F' ? g[lang].replace(" and men's health", '').replace(', sweating', ' and sweating').replace('与男性', '').replace('、出汗', '与出汗') : g[lang]);
function fullPicture(r, form, F, lang) {
  // Nothing was asked about work, so nothing is said about it (the page then leaves the section out).
  if (!form.workEnv && !form.occupation && !(form.basic || {}).occupation) r.environment = '';
  const has = new Set(form.symptoms || []), said = {};
  for (const a of r.areas || []) for (const g of F.groups) if (a.group === g.zh || a.group === g.en || a.group === areaName(g, form, lang)) said[g.zh] = a.text;
  r.areas = F.groups.map(g => ({ group: areaName(g, form, lang), items: g.items.filter(n => has.has(n)).map(n => F.symptoms[n][lang]), text: said[g.zh] || '' })).filter(a => a.items.length);
  r.habits = F.lifestyle.map(g => ({ group: g[lang], items: g.items.filter(i => ((form.lifestyle || {})[g.zh] || []).includes(i.zh)).map(i => i[lang] || i.zh) })).filter(a => a.items.length);
}

function enforce(report, form, stories, F) {
  const byTitle = Object.fromEntries(stories.map(s => [s.title, s]));
  for (const lang of ['zh', 'en']) {
    const r = report[lang]; if (!r) continue;
    r.stories = (r.stories || []).filter(s => byTitle[s.title]).slice(0, 2)
      .map(s => ({ ...s, page: byTitle[s.title].page, chapter: byTitle[s.title].chapter }));
    Object.assign(r, doctorNotes(form, lang));
    if (F) fullPicture(r, form, F, lang);
    const h = form.history || {};
    r.medNote = ((h.meds || []).length || h.medsOther) ? MED_NOTE[lang] : '';
  }
  const customer = JSON.stringify(['zh', 'en'].map(l => report[l] && { ...report[l], ibo: undefined }));
  const ibo = JSON.stringify(['zh', 'en'].map(l => report[l] && report[l].ibo));
  return BANNED.filter(re => re.test(customer) || re.test(ibo)).map(String);
}

async function draftBoth(spec, user, careful) {
  const ask = user + '\n\n输出：一个 JSON，{"zh": {...}, "en": {...}}，两种语言选同样的故事、习惯、方法和产品。'
    + '句子里绝不能出现英文直引号（"），中文用「」，英文用单引号。';
  let last;
  // With the fixed shape first, then without it (a cut-off reply or a busy moment usually passes), then the fallback.
  for (const [model, shaped] of [[MODEL, true], [MODEL, false], [MODEL, false], [FALLBACK_MODEL, false]]) {
    try { return { both: extractJSON(await callClaude(spec, ask, model, shaped, careful)), model, shaped }; }
    catch (e) { last = e; console.error('selfcheck draft', model, e.message); }
  }
  throw last;
}

/* One call writes both languages, so Chinese and English pick the same stories, steps and products
   (two separate calls chose different ones). The IBO has it while the customer is still there. */
async function draft(rec, careful) {
  const [spec, symptoms, storiesFull, products, conv] = await Promise.all([
    getFile('selfcheck-spec.md'), readJSON('selfcheck-data/symptoms326.json'), readJSON('selfcheck-data/stories.json'),
    readJSON('selfcheck-data/products.json'), convert.load()]);
  if (!spec || !symptoms || !storiesFull) throw new Error('selfcheck spec or book data missing in the private repo');
  const stories = storiesFull.map(s => ({ title: s.title, page: s.page, chapter: s.chapter, chapterName: s.chapterName, summary: s.summary || '' }));
  let user = buildUserMessage(rec.form, symptoms, stories);
  user += '\n\n# 产品清单（IBO 备注只能从这里选）\n' + (products || []).map(p => `- ${p.name}（${p.nameZh}）：${p.taglineZh || p.tagline || ''}`).join('\n');
  let hits = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const extra = attempt ? `\n\n上一稿出现了禁用说法（${hits.join(', ')}），请重写，绝不能出现这些说法。` : '';
    const { both, model, shaped } = await draftBoth(spec, user + extra, careful);
    if (!both || !both.zh || !both.en) throw new Error('The draft did not have both languages');
    const report = { zh: both.zh, en: both.en };
    hits = enforce(report, rec.form, stories, conv.form);
    if (!hits.length) { console.log('selfcheck drafted', model, shaped ? 'shaped' : 'plain'); return { report, model: model + (shaped ? '' : ' (plain)') }; }
  }
  const e = new Error('Draft kept using banned phrases: ' + hits.join(', ')); e.banned = hits; throw e;
}

/* Start writing a report in the background: make the request, wait until it is on the wire, hang up.
   The server keeps working after the caller leaves (checked on production for the health report). */
function warm(id) {
  return new Promise((resolve) => {
    try {
      const base = process.env.API_BASE || 'https://health-intake-api.vercel.app';
      const r = https.get(`${base}/api/selfcheck?warm=${id}`, { headers: { 'User-Agent': 'selfcheck-warmup' } }, (resp) => resp.resume());
      r.on('error', () => resolve());
      setTimeout(() => { try { r.destroy(); } catch (e) { /* closed */ } resolve(); }, 2500);
    } catch (e) { resolve(); }
  });
}

/* Write a report that is not written yet. Open to anyone who has the id, so it is limited: it never
   rewrites a finished report, one runs at a time, at most three tries, and it returns no content. */
const DRAFTING_MS = 290000;   // the function itself is stopped at 300 s
async function warmDraft(id) {
  const path = `selfcheck/${id}.json`;
  const rec = await readJSON(path);
  if (!rec) return null;
  const running = rec.status === 'drafting' && Date.now() - Date.parse(rec.updated) < DRAFTING_MS;
  if (running || rec.report || !['pending', 'error', 'drafting'].includes(rec.status) || (rec.tries || 0) >= 3) return rec.status;
  const mine = now();
  Object.assign(rec, { status: 'drafting', error: null, updated: mine, tries: (rec.tries || 0) + 1 });
  await writeJSON(path, rec, `selfcheck ${id}: drafting`);
  if (!(await updateIndex(rec, true))) return 'gone';
  let result;
  try { const { report, model } = await draft(rec, true); result = { draft: report, report, model, status: 'drafted', error: null }; }
  catch (e) { result = { status: 'error', error: e.message }; }
  const fresh = await readJSON(path);                 // an IBO may have pressed the button meanwhile
  if (!fresh || fresh.status !== 'drafting' || fresh.updated !== mine) return fresh && fresh.status;
  Object.assign(fresh, result, { updated: now() });
  await writeJSON(path, fresh, `selfcheck ${id}: ${fresh.status}`);
  await updateIndex(fresh, true);
  return fresh.status;
}

async function submitForm(body, signedIn, res) {
  if (!body.form || !body.form.basic || !String(body.form.basic.name || '').trim()) return res.status(400).json({ error: 'Name is required' });
  if (!Array.isArray(body.form.symptoms)) return res.status(400).json({ error: 'Symptoms missing' });
  const form = clean(body.form);
  // The phone keeps a client id so a retried submit (venue wifi) never makes a second record.
  const idx = (await readJSON('selfcheck/index.json')) || { items: {} };
  const dupe = form.clientId && Object.values(idx.items).find(i => i.clientId === form.clientId);
  if (dupe) return res.status(200).json({ id: dupe.id, status: dupe.status, duplicate: true, healthRid: dupe.healthRid || null });
  const rec = { id: newId(), created: now(), updated: now(), status: signedIn ? 'drafting' : 'pending', from: 'comprehensive', form, draft: null, report: null };
  await writeJSON(`selfcheck/${rec.id}.json`, rec, `selfcheck ${rec.id}: form`);
  await updateIndex(rec);
  // The Health Assessment twin. Best effort: the comprehensive record already exists.
  let reportUrl = null;
  try { const t = await fileHealthTwin(rec); if (t) { rec.healthRid = t.rid; reportUrl = t.reportUrl; } }
  catch (e) { console.error('health twin failed', rec.id, e.message); rec.twinError = e.message; }
  if (signedIn) {
    try {
      const { report, model } = await draft(rec);
      Object.assign(rec, { draft: report, report, model, status: 'drafted' });
    } catch (e) { Object.assign(rec, { status: 'error', error: e.message }); }
  }
  rec.updated = now();
  await writeJSON(`selfcheck/${rec.id}.json`, rec, `selfcheck ${rec.id}: ${rec.status}`);
  await updateIndex(rec);
  if (!signedIn) await warm(rec.id);
  return res.status(200).json({ id: rec.id, status: rec.status, error: rec.error || null, healthRid: rec.healthRid || null, reportUrl });
}

function customerView(rec) {
  const pick = (r) => r && { stories: r.stories, lifestyle: r.lifestyle, environment: r.environment, community: r.community,
    nonmedical: r.nonmedical, opening: r.opening, closing: r.closing, doctor: r.doctor, checkup: r.checkup, medNote: r.medNote, causes: r.causes, areas: r.areas, habits: r.habits };
  const b = rec.form.basic || {};
  return { date: rec.sentAt, name: b.name, gender: b.gender, age: b.age, count: (rec.form.symptoms || []).length,
    top: rec.form.top, zh: pick(rec.report.zh), en: pick(rec.report.en) };
}

/* Keep a customer submission to the shape and size of the real form. */
function clean(form) {
  const str = (v, n) => String(v == null ? '' : v).slice(0, n);
  const b = form.basic || {};
  const out = {
    clientId: /^c[a-z0-9]{6,30}$/.test(form.clientId || '') ? form.clientId : null, ibo: str(form.ibo, 80), lang: form.lang === 'en' ? 'en' : 'zh',
    created: str(form.created, 40) || now(),
    basic: Object.fromEntries(['name', 'phone', 'email', 'gender', 'age', 'height', 'weight', 'bp', 'glucose', 'location', 'occupation'].map(k => [k, str(b[k], 120)])),
    symptoms: [...new Set((form.symptoms || []).map(Number).filter(n => n >= 1 && n <= 326))].sort((x, y) => x - y),
    lifestyle: {}, history: {}, workEnv: str(form.workEnv, 500), selfReport: str(form.selfReport, 3000), occupation: str(form.occupation || b.occupation, 120),
    top: (form.top || []).slice(0, 3).map(t => ({ n: Number(t.n), name: str(t.name, 40), howLong: str(t.howLong, 40), cause: str(t.cause, 300), remedy: str(t.remedy, 300) })),
    labels: { zh: {}, en: {} }, event: /^[a-z0-9-]{3,40}$/.test(String(form.event || '')) ? form.event : null
  };
  for (const [g, items] of Object.entries(form.lifestyle || {}).slice(0, 12)) out.lifestyle[str(g, 10)] = (items || []).slice(0, 40).map(x => str(x, 60));
  const h = form.history || {};
  out.history = { drugAllergy: !!h.drugAllergy, foodAllergy: !!h.foodAllergy, allergyText: str(h.allergyText, 300), surgery: !!h.surgery, surgeryText: str(h.surgeryText, 300),
    illness: (h.illness || []).slice(0, 10).map(x => str(x, 40)), illnessOther: str(h.illnessOther, 300), meds: (h.meds || []).slice(0, 10).map(x => str(x, 40)), medsOther: str(h.medsOther, 300) };
  for (const l of ['zh', 'en']) for (const n of out.symptoms) { const v = form.labels && form.labels[l] && form.labels[l][n]; if (v) out.labels[l][n] = str(v, 60); }
  return out;
}

/* File the same answers as a Health Assessment, through the same code the Health Assessment form
   uses (api/submit.js, called in-process, so it behaves exactly like a real submission). */
async function fileHealthTwin(rec) {
  const { map, form: F } = await convert.load();
  const health = convert.toHealth(rec.form, map, F);
  if (!health.name || !health.dob || !health.gender) return null;     // nothing to file without these
  health.linkSelfcheck = rec.id;
  const submit = require('../api/submit');
  let code = 200, body = null;
  const res = { setHeader() {}, status(c) { code = c; return this; }, json(o) { body = o; return this; }, end() { return this; } };
  await submit({ method: 'POST', headers: {}, body: health }, res);
  if (code !== 200 || !body || !body.rid) throw new Error('health twin: ' + ((body && (body.details || body.error)) || code));
  return { rid: body.rid, reportUrl: body.reportUrl };
}

/* Called by api/submit.js for every Health Assessment: the comprehensive twin. submit.js then calls warm(). */
async function createFromHealth(intake, rid) {
  const { map, form: F } = await convert.load();
  const form = convert.toComprehensive(intake, map, F);
  form.ibo = '';
  const rec = { id: newId(), created: now(), updated: now(), status: 'pending', from: 'health', healthRid: rid, form, draft: null, report: null };
  await writeJSON(`selfcheck/${rec.id}.json`, rec, `selfcheck ${rec.id}: from health assessment ${rid}`);
  await updateIndex(rec);
  return rec.id;
}

/* An edited Health Assessment replaces its report; its comprehensive twin goes too, unless an IBO
   already edited or sent it. (An automatic draft nobody touched is not a reason to keep it.) */
async function dropTwinOf(rid) {
  const auto = ['pending', 'drafting', 'drafted', 'error'];
  await changeIndex((idx) => {
    const gone = Object.values(idx.items).filter(i => i.healthRid === rid && i.from === 'health' && auto.includes(i.status));
    if (!gone.length) return false;
    gone.forEach(i => { delete idx.items[i.id]; });
  }, `selfcheck index: drop twins of replaced ${rid}`);
}

const handler = async (req, res) => {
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

    if (req.method === 'GET' && req.query.warm) {
      const id = String(req.query.warm);
      if (!ID_RE.test(id)) return res.status(400).json({ error: 'Bad id' });
      const status = await warmDraft(id);
      return status ? res.status(200).json({ status }) : res.status(404).json({ error: 'Not found' });
    }

    const signedIn = ibo.fromRequest(req);
    let pre = null;
    if (req.method === 'POST') {
      pre = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      if (pre.action === 'submit') return submitForm(pre, signedIn, res);
    }
    if (!signedIn) return res.status(401).json({ error: 'Sign in first' });

    if (req.method === 'GET') {
      const id = String(req.query.id || '');
      if (!ID_RE.test(id)) return res.status(400).json({ error: 'Bad id' });
      const rec = await readJSON(`selfcheck/${id}.json`);
      return rec ? res.status(200).json(rec) : res.status(404).json({ error: 'Not found' });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const body = pre || {};

    const id = String(body.id || '');
    if (['generate', 'save', 'send'].includes(body.action)) {
      if (!ID_RE.test(id)) return res.status(400).json({ error: 'Bad id' });
      const rec = await readJSON(`selfcheck/${id}.json`);
      if (!rec) return res.status(404).json({ error: 'Not found' });

      if (body.action === 'generate') {
        if (rec.status === 'sent') return res.status(409).json({ error: 'Already sent' });
        try {
          const { report, model } = await draft(rec);
          Object.assign(rec, { draft: report, report, model, status: 'drafted', error: null, updated: now() });
        } catch (e) { Object.assign(rec, { status: 'error', error: e.message, updated: now() }); }
      }
      if (body.action === 'save') {
        if (!body.report || !body.report.zh) return res.status(400).json({ error: 'Report missing' });
        const stories = ((await readJSON('selfcheck-data/stories.json')) || []).map(s => ({ title: s.title, page: s.page, chapter: s.chapter }));
        const report = JSON.parse(JSON.stringify(body.report));
        const hits = enforce(report, rec.form, stories, (await convert.load()).form);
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
module.exports = handler;
module.exports.createFromHealth = createFromHealth;
module.exports.dropTwinOf = dropTwinOf;
module.exports.warm = warm;
