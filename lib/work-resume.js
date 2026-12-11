/* Irene's job board (HQ /work/): tailor her one resume for one role, the moment she taps
   "Update my resume". HQ's Worker calls this through save-functions?doc=resume with the resume text,
   the role (title, posting text, the suggested changes already on her card) and her comment. It
   returns the edited resume as JSON; the Worker turns it into the PDF. Nothing is stored here.

   The model may only reorder and reword what is already in the resume. It has no other record of
   her work, so a request for a fact that is not there is reported back in `left_out`, not invented. */
const https = require('https');

const MODEL = (process.env.WORK_RESUME_MODEL || 'claude-sonnet-5-5').trim();
const FALLBACK_MODEL = 'claude-haiku-4-5-20251001';

const SYSTEM = `You edit one person's resume for one job posting. You are given her resume as JSON, the posting, a list of suggested changes she has already seen, and her own comment.

Rules, in order of weight:
1. Her comment wins. Do what it asks if the resume's own facts allow it. If it asks to add a fact, number, employer, title, date, tool, degree or skill that is not already in the resume JSON or in her comment itself, do not invent it: leave it out and say so in "left_out". A fact she states in her comment about herself may be used as she states it.
2. This resume is her own, written by her. It is the base for every version, so this is a light edit, not a rewrite. Keep her wording, her order of jobs and her voice. You may: reword the summary line and its points, reorder bullets inside a job, reorder the skills list, and change a few words in a bullet so it uses the posting's own term for the same thing. You may not: change any number, date, company, job title or product fact, add a bullet about work that is not in the resume, drop a job, or claim experience the resume does not show.
3. Put the edits where they count: the summary, its points, and her current job. Leave every earlier job exactly as it is unless her comment asks for a change there. Never drop bullets from the current job; the resume already fits two pages, so keep the total length about the same and never make it longer.
4. Many bullets open with a short label and a colon, such as "Platform Operations: ...". Keep that form. You may reword a label to match the posting.
5. Apply the suggested changes unless her comment says otherwise or they break a rule above. A suggestion that says "add" something may only be applied if the fact is already somewhere in the resume.
6. Keep every bracketed placeholder such as [email] exactly as it is.
7. Plain words. Never the word "assisted". Do not add dashes she did not write.
8. Keep the same JSON shape and keys as the resume you were given: summary, summary_points, highlights (leave it empty if it is empty), skills, jobs (each with line and groups of {head, bullets}, in the same order), tools.

Reply with JSON only:
{"resume": { ...the edited resume... }, "changed": "one or two plain sentences to her saying what you changed, under 60 words", "left_out": "what the posting asks for that her resume does not show, and anything she asked for that you did not do, in one or two plain sentences under 60 words, or an empty string"}`;

function callClaude(system, user, model) {
  const body = { model, max_tokens: 8000, system, messages: [{ role: 'user', content: user }] };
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
          if (p.stop_reason === 'refusal') return reject(new Error('The model declined this request'));
          if (p.stop_reason === 'max_tokens') return reject(new Error('The draft was cut off'));
          resolve(p.content.filter(c => c.type === 'text').map(c => c.text).join(''));
        } catch (e) { reject(new Error('Failed to parse Claude response')); }
      });
    });
    req.setTimeout(100000, () => req.destroy(new Error('Claude took too long')));
    req.on('error', reject); req.write(payload); req.end();
  });
}

function extractJSON(text) {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e < s) throw new Error('No JSON in the draft');
  return JSON.parse(text.slice(s, e + 1));
}

const clean = (x, n) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, n);
const list = (a, n, len) => (Array.isArray(a) ? a : []).map(x => clean(x, len)).filter(Boolean).slice(0, n);

/* Whatever the model returns, the facts that identify her and her employer come from the original. */
function enforce(out, orig) {
  const r = out && out.resume;
  if (!r || typeof r !== 'object' || !Array.isArray(r.jobs) || !r.jobs.length) throw new Error('The draft had no resume in it');
  const res = {
    name: orig.name, contact: orig.contact,
    summary: clean(r.summary, 900) || orig.summary,
    summary_points: list(r.summary_points, 6, 420),
    highlights: (orig.highlights || []).length ? list(r.highlights, 4, 420) : [],
    skills_title: orig.skills_title, education_title: orig.education_title,
    skills: list(r.skills, 24, 80),
    jobs: (orig.jobs || []).map((oj, i) => {
      const j = r.jobs[i] || {};
      const groups = (Array.isArray(j.groups) ? j.groups : []).map(g => ({ head: clean(g && g.head, 80), bullets: list(g && g.bullets, 12, 520) }))
        .filter(g => g.bullets.length).slice(0, 6);
      const count = gs => (gs || []).reduce((n, g) => n + ((g.bullets || []).length), 0);
      // an earlier job comes back as she wrote it unless every bullet is still there
      const keep = groups.length && (i === 0 || count(groups) === count(oj.groups));
      return { company: oj.company, place: oj.place, dates: oj.dates, title: oj.title, line: oj.line ? (clean(j.line, 400) || oj.line) : '',
               groups: keep ? groups : oj.groups };
    }),
    education: orig.education, tools: list(r.tools, 12, 40)
  };
  if (!res.highlights.length && (orig.highlights || []).length) res.highlights = orig.highlights;
  if (!res.summary_points.length || !(orig.summary_points || []).length) res.summary_points = orig.summary_points || [];
  if (!res.skills.length) res.skills = orig.skills;
  if (!res.tools.length) res.tools = orig.tools;
  return { resume: res, changed: clean(out.changed, 700), left_out: clean(out.left_out, 700) };
}

async function tailor(body) {
  const orig = body && body.resume;
  if (!orig || !orig.name || !Array.isArray(orig.jobs)) throw new Error('no resume sent');
  const role = (body && body.role) || {};
  const user = [
    'RESUME (JSON):', JSON.stringify(orig),
    '', role.title ? `POSTING: ${clean(role.company, 120)}, ${clean(role.title, 200)}` : 'POSTING: none. This is a change to the resume itself, not for one role.',
    role.jd ? String(role.jd).slice(0, 14000) : '',
    '', 'SUGGESTED CHANGES SHE HAS SEEN:', JSON.stringify((role.changes || []).slice(0, 6)),
    '', 'HER COMMENT:', String(body.comment || '(none)').slice(0, 2000)
  ].join('\n');
  let out;
  try { out = extractJSON(await callClaude(SYSTEM, user, MODEL)); }
  catch (e) {
    if (!/model|thinking/i.test(e.message)) throw e;
    out = extractJSON(await callClaude(SYSTEM, user, FALLBACK_MODEL));
  }
  return enforce(out, orig);
}

module.exports = { tailor, enforce };
