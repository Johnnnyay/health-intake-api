/* Translate answers between the two health assessments, so whichever one a person fills,
   both reports can be written from the same answers.

     Health Assessment          intake.html  -> api/submit.js   -> the health report (report.js)
     Comprehensive Assessment   selfcheck.html -> lib/selfcheck.js -> the follow-up report (跟踪反馈表)

   The table lives in the public site repo (data/assessment-map.json, no client data) next to the
   326-item list (data/selfcheck/form.json). This file only applies it. Nothing is dropped: an answer
   with no counterpart travels as text (notes / selfReport), so the other report still reads it.

   Pure functions (toComprehensive, toHealth) take the table and the 326 list as arguments, so they
   can be tested anywhere; load() fetches both, cached for 5 minutes. */

const https = require('https');
const SITE = 'https://raw.githubusercontent.com/Johnnnyay/product-marketing/main';
let cache = null, cachedAt = 0;

function getJSON(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'health-intake-api' } }, (res) => {
      let d = ''; res.setEncoding('utf8');
      res.on('data', c => d += c);
      res.on('end', () => { if (res.statusCode !== 200) return reject(new Error(`${url}: ${res.statusCode}`)); try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}
async function load() {
  if (cache && Date.now() - cachedAt < 5 * 60 * 1000) return cache;
  const [map, form] = await Promise.all([getJSON(SITE + '/data/assessment-map.json'), getJSON(SITE + '/data/selfcheck/form.json')]);
  cache = { map, form }; cachedAt = Date.now();
  return cache;
}

const sortNum = (a) => [...new Set(a)].sort((x, y) => x - y);
const item = (key) => String(key).split('__')[1] || String(key);
const getPath = (o, p) => p.split('.').reduce((v, k) => (v == null ? v : v[k]), o);

function ageFrom(dob, on) {
  const d = new Date(dob), t = on ? new Date(on) : new Date();
  if (isNaN(d)) return '';
  let a = t.getFullYear() - d.getFullYear();
  if (t.getMonth() < d.getMonth() || (t.getMonth() === d.getMonth() && t.getDate() < d.getDate())) a--;
  return a > 0 && a < 120 ? String(a) : '';
}

/* ── Health Assessment answers -> Comprehensive form ── */
function toComprehensive(h, map, F) {
  const symptoms = [], habits = new Set(), textOnly = [];
  const freq = h.symptoms || {};
  for (const [key, val] of Object.entries(freq)) {
    if (!val || /^(barely|n\/a|never)$/i.test(val)) continue;
    // Only the first number is ticked; the others only exist so answers can translate back.
    const nums = (map.sym[key] || []).slice(0, 1), hab = map.hab[key] || [];
    symptoms.push(...nums); hab.forEach(x => habits.add(x));
    if (!nums.length && !hab.length) textOnly.push(`${item(key)} (${val})`);
  }
  for (const a of map.answers) {
    const v = getPath(h, a.field);
    if (v == null || !a.values.includes(v)) continue;
    if (a.hab) habits.add(a.hab);
    if (a.sym) symptoms.push(...a.sym);
  }
  /* They told us their bedtime: that answer beats the general "often stay up late" tick. */
  if (h.bedtime) for (const a of map.answers) if (a.field === 'bedtime' && a.hab && !a.values.includes(h.bedtime)) habits.delete(a.hab);
  if (String(h.waking13 || '').includes('1 and 3')) symptoms.push(6);
  const lifestyle = {};
  for (const x of habits) { const [g, it] = x.split('|'); (lifestyle[g] = lifestyle[g] || []).push(it); }

  /* The 2-3 to improve: each ranked priority becomes the first symptom in that area's list
     (data/assessment-map.json, areas) that they reported. */
  const nums = sortNum(symptoms), top = [];
  const ranked = (h.priorities || []).slice().sort((a, b) => (a.rank || 9) - (b.rank || 9));
  for (const p of ranked) {
    if (top.length >= 3) break;
    for (const k of map.areas[p.id] || []) {
      const v = freq[k], n = (map.sym[k] || [])[0];
      if (!v || /^(barely|n\/a|never)$/i.test(v) || n == null || top.some(t => t.n === n)) continue;
      top.push({ n, name: F.symptoms[n].zh, howLong: '', cause: '', remedy: '' });
      break;
    }
  }

  /* What "better" means in their own words comes first when it names something they ticked. */
  const goal = String((ranked[0] && ranked[0].words) || '').toLowerCase();
  const wanted = goal && nums.find(n => goal.includes(F.symptoms[n].en.toLowerCase()) || goal.includes(F.symptoms[n].zh));
  if (wanted) {
    const at = top.findIndex(t => t.n === wanted);
    const [t0] = at >= 0 ? top.splice(at, 1) : [{ n: wanted, name: F.symptoms[wanted].zh, howLong: '', cause: '', remedy: '' }];
    top.unshift(t0); top.splice(3);
  }

  const history = { drugAllergy: false, foodAllergy: false, allergyText: '', surgery: false, surgeryText: '', illness: [], illnessOther: '', meds: [], medsOther: '' };
  const other = [];
  for (const d of [].concat(h.diagnosed || [])) { if (map.diagnoses[d]) history.illness.push(map.diagnoses[d]); else other.push(d); }
  if (h.diagnosedNote) other.push(h.diagnosedNote);
  history.illnessOther = other.join(', ');
  if (h.medication) history.medsOther = String(h.medication);

  const said = [];
  const prios = ranked.map(p => p.id === 'other' ? (p.other || 'other') : p.id);
  if (prios.length) said.push('Most wants to improve: ' + prios.join(', ') + '.');
  if (ranked[0] && ranked[0].words) said.push(`Better would look like: "${ranked[0].words}".`);
  if (textOnly.length) said.push('Also said: ' + textOnly.join('; ') + '.');
  if (h.mapOther) said.push('In their words: ' + h.mapOther + '.');
  if (h.diet) said.push('What they eat in a day: ' + h.diet);
  if (h.supplements) said.push('Supplements: ' + h.supplements + (h.supplementFreq ? ` (${h.supplementFreq})` : '') + '.');
  for (const [f, label] of [['water', 'Water a day'], ['bedtime', 'Bedtime'], ['bowelFreq', 'Bowel movements'], ['cycleRegular', 'Cycle'], ['menstrualPain', 'Period pain']])
    if (h[f]) said.push(`${label}: ${h[f]}.`);
  if (h.notes) said.push(h.notes);

  const g = /^m/i.test(h.gender || '') ? 'M' : /^f/i.test(h.gender || '') ? 'F' : '';
  const labels = { zh: {}, en: {} };
  nums.forEach(n => { labels.zh[n] = F.symptoms[n].zh; labels.en[n] = F.symptoms[n].en; });
  return {
    clientId: null, ibo: '', lang: /^zh/.test(h.formLang || '') ? 'zh' : 'en', created: new Date().toISOString(),
    basic: { name: h.name || '', phone: '', email: h.email || '', gender: g, age: ageFrom(h.dob), dob: h.dob || '',
      height: h.height || '', weight: h.weight ? h.weight + ' lb' : '', bp: '', glucose: '', location: '', occupation: '' },
    symptoms: nums, lifestyle, history, workEnv: '', selfReport: said.join(' '), occupation: '', top, labels
  };
}

/* ── Comprehensive form -> Health Assessment answers ── */
function toHealth(c, map, F) {
  const b = c.basic || {};
  const topNums = new Set((c.top || []).map(t => t.n));
  const owner = {};                                  // 326 number -> the old key it goes back to
  for (const [k, ns] of Object.entries(map.sym)) for (const n of ns) if (!(n in owner)) owner[n] = k;
  Object.assign(owner, map.back);
  const symptoms = {}, extra = [];
  for (const n of c.symptoms || []) {
    const v = topNums.has(n) ? 'Often' : 'Occasionally';
    const k = owner[n];
    if (k) { if (symptoms[k] !== 'Often') symptoms[k] = v; }
    else symptoms[`Also ticked (326 list)__${F.symptoms[n] ? F.symptoms[n].en : n}`] = v;
  }
  const ticked = new Set(Object.entries(c.lifestyle || {}).flatMap(([g, items]) => items.map(i => `${g}|${i}`)));
  for (const [k, hs] of Object.entries(map.hab)) if (hs.some(x => ticked.has(x)) && !symptoms[k]) symptoms[k] = 'Often';

  const out = { formVersion: 'comprehensive', symptomMode: 'comprehensive', formLang: c.lang === 'zh' ? 'zh' : 'en' };
  for (const a of map.answers) {
    const hit = (a.hab && ticked.has(a.hab)) || (a.sym && a.sym.every(n => (c.symptoms || []).includes(n)));
    if (!hit) continue;
    const [f, sub] = a.field.split('.');
    if (sub) (out[f] = out[f] || {})[sub] = a.backValue; else out[f] = a.backValue;
  }

  // The ranked priorities: the area of each symptom they most want to improve.
  const areaOf = (key) => Object.keys(map.areas).find(a => map.areas[a].includes(key));
  const priorities = [];
  for (const t of c.top || []) {
    const a = owner[t.n] && areaOf(owner[t.n]);
    if (a && !priorities.some(p => p.id === a)) priorities.push({ id: a, rank: priorities.length + 1 });
  }

  const H = c.history || {};
  const dx = Object.fromEntries(Object.entries(map.diagnoses).map(([en, zh]) => [zh, en]));
  const diagnosed = (H.illness || []).map(x => dx[x] || x);
  const meds = (H.meds || []).map(x => map.meds[x] || x).concat(H.medsOther ? [H.medsOther] : []);

  const habitsEn = [];
  for (const g of F.lifestyle) for (const it of g.items) if (ticked.has(`${g.zh}|${it.zh}`)) habitsEn.push(it.en || it.zh);
  const notes = [];
  if (c.top && c.top.length) notes.push('Most wants to improve: ' + c.top.map(t => (F.symptoms[t.n] ? F.symptoms[t.n].en : t.name) +
    [t.howLong && `for ${t.howLong}`, t.cause && `they think it comes from ${t.cause}`, t.remedy && `doing now: ${t.remedy}`].filter(Boolean).map(s => ' (' + s + ')').join('')).join('; ') + '.');
  if (habitsEn.length) notes.push('Habits: ' + habitsEn.join('; ') + '.');
  if (H.drugAllergy || H.foodAllergy) notes.push('Allergies: ' + ([H.drugAllergy && 'drug', H.foodAllergy && 'food'].filter(Boolean).join(' and ')) + (H.allergyText ? ` (${H.allergyText})` : '') + '.');
  if (H.surgery) notes.push('Past surgery' + (H.surgeryText ? ': ' + H.surgeryText : '') + '.');
  if (b.bp) notes.push('Blood pressure: ' + b.bp + '.');
  if (b.glucose) notes.push('Blood sugar: ' + b.glucose + '.');
  if (b.occupation || c.occupation) notes.push('Job: ' + (b.occupation || c.occupation) + '.');
  if (c.workEnv) notes.push('Work environment: ' + c.workEnv + '.');
  if (c.selfReport) notes.push('In their words: ' + c.selfReport);

  // Weight: the Health Assessment stores pounds.
  let weight = null, weightKg = null;
  const w = String(b.weight || '').trim(), wn = parseFloat(w);
  if (!isNaN(wn)) { if (/kg|公斤|千克/i.test(w)) { weightKg = String(wn); weight = String(Math.round(wn * 2.20462 * 10) / 10); } else if (/斤/.test(w)) { weightKg = String(wn / 2); weight = String(Math.round(wn / 2 * 2.20462 * 10) / 10); } else weight = String(wn); }
  const hn = parseFloat(b.height);
  // The comprehensive form asks for age, not a birthday: the year is approximate and says so.
  const dob = b.dob || (b.age && +b.age > 0 ? `${new Date().getFullYear() - +b.age}-01-01` : '');

  if (c.event) out.event = c.event;   // so an event page lists this guest too
  return Object.assign(out, {
    name: b.name || '', email: b.email || '', dob, dobApprox: !b.dob && !!dob, gender: b.gender === 'M' ? 'Male' : b.gender === 'F' ? 'Female' : '',
    height: !isNaN(hn) ? `${hn} cm` : null, weight, weightKg,
    symptoms, priorities, diagnosed, medication: meds.join('; ') || null, notes: notes.join(' ') || null
  });
}

module.exports = { load, toComprehensive, toHealth, ageFrom };
