/*
 * Cram AI — application logic
 *
 * ES module. Imports { t, applyStaticI18n } from ./i18n.js and translates the
 * static markup on boot. All user-facing strings go through t(); AI prompt
 * strings intentionally remain English.
 *
 * BYOK: calls a user-configured OpenAI-compatible endpoint directly from the
 * browser. Storage: localStorage key 'cram-ai' (endpoint config,
 * API key, theme, mode, depth).
 * Deps: pdf.js 3.11.174 loaded lazily from cdnjs.cloudflare.com /
 * cdn.jsdelivr.net for in-browser PDF text extraction; Google Fonts.
 */
import { t, applyStaticI18n } from './i18n.js';
// Resolve the page's <html lang> to a language name for the reply directive.
const AI_LANG_NAME={en:'English',zh:'Chinese',hi:'Hindi',es:'Spanish',fr:'French',id:'Indonesian',pt:'Portuguese',ru:'Russian',ar:'Arabic',ja:'Japanese',ko:'Korean',vn:'Vietnamese'}[(document.documentElement.lang||'en').slice(0,2).toLowerCase()]||'English';
// Hidden system-prompt line that forces replies into the UI language.
const AI_REPLY_LANG='LANGUAGE: Always write your entire reply in '+AI_LANG_NAME+'.';


applyStaticI18n();

(function(){
'use strict';

/* ------------------------------------------------------------------ *
 * Data
 * ------------------------------------------------------------------ */
const LS_KEY = 'cram-ai';
const MAX_PAGES = 150;   // cap extraction so huge PDFs don't hang the tab
const MAX_CHARS = 420000; // hard stop on accumulated text per corpus
const PROMPT_BUDGET = 46000; // chars of source text actually sent (~12k tokens)

// UI-facing mode strings come from i18n; MODES keeps only the shape the
// logic needs (English prompt strings live in buildPrompt, untouched).
const MODES = {
  quiz:    { key:'quiz' },
  cards:   { key:'cards' },
  summary: { key:'summary' },
  terms:   { key:'terms' }
};
const modeField = (mode, field) => t('mode.' + MODES[mode].key + '.' + field);

const DEPTHS = {
  quick:    { label:'Quick', quiz:6, cards:8, terms:8, words:190 },
  standard: { label:'Standard', quiz:10, cards:14, terms:12, words:330 },
  deep:     { label:'Deep', quiz:14, cards:20, terms:18, words:520 }
};

const DEFAULT_CFG = { baseUrl:'', apiKey:'', model:'', temperature:0.4 };

const S = {
  cfg: Object.assign({}, DEFAULT_CFG),
  theme: 'light',
  mode: 'quiz',
  depth: 'standard',
  files: [],
  set: null,
  quiz: null,
  cards: null,
  error: '',
  busy: false,
  busyTimer: 0,
  startedAt: 0,
  abort: null
};

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */
const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => (
  { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]
));
const uid = () => Math.random().toString(36).slice(2, 7) + Date.now().toString(36).slice(-4);
const plural = (n, word) => t('count.' + String(word).toLowerCase() + (n === 1 ? 'One' : 'Many'), { n: n });

function save(){
  try {
    localStorage.setItem(LS_KEY, JSON.stringify({
      cfg: S.cfg, theme: S.theme, mode: S.mode, depth: S.depth
    }));
  } catch(e) { /* storage full or blocked — carry on */ }
}

function load(){
  let d = null;
  try { d = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch(e) { d = null; }
  if(!d) return;
  if(d.cfg) S.cfg = Object.assign({}, DEFAULT_CFG, d.cfg);
  if(d.theme === 'dark' || d.theme === 'light') S.theme = d.theme;
  if(d.mode && MODES[d.mode]) S.mode = d.mode;
  if(d.depth && DEPTHS[d.depth]) S.depth = d.depth;
}

let toastTimer = 0;
function toast(msg){
  const old = $('.toast');
  if(old) old.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.textContent = msg;
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 3400);
}

function aiReady(){ return !!(S.cfg.baseUrl && S.cfg.model); }

function paintStatus(){
  const pill = $('#statusPill');
  const keyed = !!(S.cfg.apiKey || '').trim();
  const ready = aiReady();
  const label = (S.cfg.model || '').trim() || (S.cfg.baseUrl ? t('status.noModel') : t('status.noEndpoint'));
  pill.classList.toggle('on', keyed);
  $('#statusText').textContent = label;
  pill.title = keyed ? t('settings.pillKeyed') : t('status.pillTitle');
  pill.hidden = !ready;
  const sb = $('#settingsBtn'); if(sb) sb.hidden = !ready;
  const cb = $('#connectBtn'); if(cb) cb.hidden = ready;
}

/* ------------------------------------------------------------------ *
 * Endpoint helpers
 * ------------------------------------------------------------------ */
// Accepts a bare host, host + /vN, or a full /chat/completions URL and
// normalizes to the OpenAI chat-completions endpoint.
function resolveEndpoint(raw){
  let u = String(raw || '').trim().replace(/\s+/g, '');
  if(!u) return '';
  u = u.replace(/\/+$/, '');
  if(/\/chat\/completions$/i.test(u)) return u;
  if(/\/v\d+[a-z0-9]*$/i.test(u)) return u + '/chat/completions';
  return u + '/v1/chat/completions';
}
function authHeaders(cfg){
  const h = { 'Content-Type':'application/json' };
  if(cfg.apiKey && cfg.apiKey.trim()) h.Authorization = 'Bearer ' + cfg.apiKey.trim();
  return h;
}
// TypeError from fetch almost always means DNS/CORS/offline — surface a
// friendlier message than the raw "Failed to fetch".
function describeFetchError(err){
  if(err && err.name === 'AbortError') return t('err.cancelled');
  if(err && err.status) return err.message;
  if(err instanceof TypeError){
    return t('err.unreachable');
  }
  return (err && err.message) || t('err.generic');
}

async function chat(messages, opts){
  opts = opts || {};
  const cfg = opts.cfg || S.cfg;
  const url = resolveEndpoint(cfg.baseUrl);
  if(!url) throw new Error(t('err.noEndpointUrl'));
  if(!cfg.model) throw new Error(t('err.noModel'));

  let res;
  try {
    res = await fetch(url, {
      method:'POST',
      headers: authHeaders(cfg),
      body: JSON.stringify({
        model: cfg.model,
        messages: messages,
        temperature: Number(cfg.temperature == null ? 0.4 : cfg.temperature),
        max_tokens: opts.maxTokens || 2000,
        // Always non-streaming: output is parsed as one JSON/markdown blob,
        // and generation takes long enough that partial deltas add nothing.
        stream: false
      }),
      signal: opts.signal
    });
  } catch(err){
    throw new Error(describeFetchError(err));
  }

  if(!res.ok){
    let detail = '';
    try {
      const txt = await res.text();
      try {
        const j = JSON.parse(txt);
        detail = (j && j.error && (j.error.message || j.error)) || j.message || '';
      } catch(e){ detail = txt; }
    } catch(e){ /* no body */ }
    const err = new Error(t('err.requestFailed', { status: res.status }) + (detail ? ': ' + String(detail).slice(0, 300) : ''));
    err.status = res.status;
    throw err;
  }

  let data;
  try { data = await res.json(); }
  catch(e){ throw new Error(t('err.notJson')); }

  const msg = data && data.choices && data.choices[0] && data.choices[0].message;
  let content = msg ? msg.content : '';
  if(Array.isArray(content)) content = content.map(c => (c && (c.text || c.content)) || '').join('');
  content = String(content || '');
  if(!content.trim()) throw new Error(t('err.emptyReply'));
  return content;
}

/* ------------------------------------------------------------------ *
 * PDF reading
 * ------------------------------------------------------------------ */
let pdfLibPromise = null;
let pdfWorkerReady = false;

/* Cross-origin worker scripts are blocked, so fetch the worker once and hand
   pdf.js a blob URL. If that fails, leave the CDN URL in place and let pdf.js
   fall back to its main-thread reader. */
async function ensurePdfWorker(lib){
  const workerUrl = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  try {
    lib.GlobalWorkerOptions.workerSrc = workerUrl;
    const res = await fetch(workerUrl, { mode:'cors' });
    if(!res.ok) throw new Error('worker fetch failed');
    const code = await res.text();
    lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([code], { type:'text/javascript' }));
  } catch(e) { /* pdf.js will use its fake worker */ }
  pdfWorkerReady = true;
}

async function loadPdfLib(){
  if(window.pdfjsLib){
    if(!pdfWorkerReady) await ensurePdfWorker(window.pdfjsLib);
    return window.pdfjsLib;
  }
  if(!pdfLibPromise){
    pdfLibPromise = new Promise((resolve, reject) => {
      const sources = [
        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
        'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js'
      ];
      let i = 0;
      const next = () => {
        if(i >= sources.length){
          reject(new Error(t('err.pdfLib')));
          return;
        }
        const script = document.createElement('script');
        script.src = sources[i++];
        script.onload = () => {
          if(!window.pdfjsLib){ next(); return; }
          resolve(window.pdfjsLib);
        };
        script.onerror = () => { script.remove(); next(); };
        document.head.appendChild(script);
      };
      next();
    });
  }
  const lib = await pdfLibPromise;
  if(!pdfWorkerReady) await ensurePdfWorker(lib);
  return lib;
}

// PDF text comes out as positioned glyph runs, not lines — cleanText
// rejoins hyphenated line-breaks, collapses runs of spaces and trims
// blank-line noise before the text goes into a prompt.
function cleanText(raw){
  return String(raw || '')
    .replace(/\r/g, '')
    .replace(/\u00ad/g, '')
    .replace(/([a-z])-\n([a-z])/g, '$1$2')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function extractPdf(file, rec){
  const lib = await loadPdfLib();
  const buf = await file.arrayBuffer();
  let pdf;
  try {
    // isEvalSupported:false keeps hostile PDFs from running JS via pdf.js.
    pdf = await lib.getDocument({ data: new Uint8Array(buf), isEvalSupported:false }).promise;
  } catch(err){
    throw new Error(t('err.pdfOpen'));
  }

  rec.pages = pdf.numPages;
  const pages = Math.min(pdf.numPages, MAX_PAGES);
  let out = '';

  for(let p = 1; p <= pages; p++){
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    let lastY = null;
    let pageText = '';

    content.items.forEach(item => {
      if(!item || typeof item.str !== 'string' || !item.str) return;
      const y = item.transform ? item.transform[5] : null;
      // transform[5] is the baseline y — a >2.5pt jump means a new line.
      if(lastY !== null && y !== null && Math.abs(y - lastY) > 2.5) pageText += '\n';
      pageText += item.str;
      pageText += item.hasEOL ? '\n' : ' ';
      if(y !== null) lastY = y;
    });

    out += pageText + '\n\n';
    rec.progress = Math.round((p / pages) * 100);
    rec.chars = out.length;
    paintFile(rec);
    if(out.length > MAX_CHARS) break;
  }

  rec.text = cleanText(out);
  rec.chars = rec.text.length;
  rec.words = rec.text ? rec.text.split(/\s+/).length : 0;
  // Under 120 chars usually means a scanned/image PDF with no text layer.
  if(rec.text.length < 120){
    throw new Error(t('err.pdfScan'));
  }
  rec.status = 'ready';
  rec.progress = 100;
}

function formatBytes(n){
  if(!n) return '0 KB';
  if(n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function fileMeta(rec){
  if(rec.status === 'reading'){
    if(rec.pages) return t('file.reading', { p: Math.max(1, Math.round(rec.progress / 100 * Math.min(rec.pages, MAX_PAGES))), total: Math.min(rec.pages, MAX_PAGES) });
    return t('file.opening', { size: formatBytes(rec.size) });
  }
  if(rec.status === 'error') return rec.error || t('err.fileRead');
  const kw = Math.round(rec.words / 100) / 10;
  return rec.pages > MAX_PAGES
    ? t('file.metaCapped', { pages: plural(rec.pages, 'page'), kw: kw, max: MAX_PAGES })
    : t('file.meta', { pages: plural(rec.pages, 'page'), kw: kw });
}

function renderFiles(){
  const list = $('#fileList');
  list.innerHTML = S.files.map(rec => `
    <li class="file ${rec.status === 'error' ? 'isError' : ''} ${rec.status === 'ready' ? 'done' : ''}" data-file="${rec.id}">
      <span class="fIcon" aria-hidden="true">PDF</span>
      <span class="fBody">
        <b title="${esc(rec.name)}">${esc(rec.name)}</b>
        <span class="fMeta">${esc(fileMeta(rec))}</span>
      </span>
      <button class="fX" type="button" data-remove="${rec.id}" aria-label="${esc(t('file.removeAria', { name: rec.name }))}">✕</button>
      <span class="fBar" aria-hidden="true"><i style="width:${rec.status === 'ready' ? 100 : rec.progress}%"></i></span>
    </li>`).join('');
  paintDocCount();
}

function paintFile(rec){
  const row = document.querySelector('.file[data-file="' + rec.id + '"] .fMeta');
  if(row){ row.textContent = fileMeta(rec); }
  const bar = document.querySelector('.file[data-file="' + rec.id + '"] .fBar i');
  if(bar) bar.style.width = (rec.status === 'ready' ? 100 : rec.progress) + '%';
  if(!row) renderFiles();
}

function paintDocCount(){
  const ready = S.files.filter(f => f.status === 'ready');
  const pages = ready.reduce((n, f) => n + f.pages, 0);
  const words = ready.reduce((n, f) => n + (f.words || 0), 0);
  $('#docCount').textContent = ready.length
    ? plural(ready.length, 'PDF') + ' · ' + plural(pages, 'page') + ' · ' + t('unit.kwords', { n: Math.round(words / 100) / 10 })
    : (S.files.length ? t('docs.reading') : t('docs.none'));
}

function paintStart(){
  const ready = S.files.filter(f => f.status === 'ready').length;
  const reading = S.files.some(f => f.status === 'reading');
  const btn = $('#startBtn');
  btn.disabled = !ready || reading;
  btn.textContent = reading ? t('start.reading') : (ready ? modeField(S.mode, 'action') + ' →' : t('start.begin'));
}

async function addFiles(fileList){
  const picked = Array.from(fileList || []).filter(f => f && (/\.pdf$/i.test(f.name) || f.type === 'application/pdf'));
  if(!picked.length){ toast(t('toast.choosePdf')); return; }

  for(const file of picked){
    if(S.files.some(f => f.name === file.name && f.size === file.size && f.status !== 'error')) continue;
    const rec = {
      id: uid(), name: file.name, size: file.size,
      pages: 0, chars: 0, words: 0, progress: 0,
      status: 'reading', error: '', text: ''
    };
    S.files.push(rec);
    renderFiles();
    paintStart();
    $('#setupStatus').classList.remove('err');
    $('#setupStatus').textContent = t('status.readingFile', { name: file.name });
    try {
      await extractPdf(file, rec);
      $('#setupStatus').textContent = t('status.ready', { n: plural(S.files.filter(f => f.status === 'ready').length, 'PDF') });
    } catch(err){
      rec.status = 'error';
      rec.error = err && err.message ? err.message : t('err.fileReadPdf');
      rec.progress = 0;
      $('#setupStatus').classList.add('err');
      $('#setupStatus').textContent = rec.name + ': ' + rec.error;
    }
    renderFiles();
    paintStart();
  }
}

/* ------------------------------------------------------------------ *
 * Prompting
 * ------------------------------------------------------------------ */
function readyFiles(){ return S.files.filter(f => f.status === 'ready'); }

// Split PROMPT_BUDGET evenly across files; oversized docs keep 72% head +
// 24% tail so conclusions/references survive the middle cut.
function buildCorpus(){
  const files = readyFiles();
  const per = Math.max(3200, Math.floor(PROMPT_BUDGET / Math.max(1, files.length)));
  return files.map(f => {
    let body;
    if(f.text.length <= per){
      body = f.text;
    } else {
      const head = f.text.slice(0, Math.floor(per * 0.72));
      const tail = f.text.slice(-Math.floor(per * 0.24));
      body = head + '\n\n[… middle of this document omitted for length …]\n\n' + tail;
    }
    // Prompt strings stay English — only the file count/page count are data.
    return '=== FILE: ' + f.name + ' (' + f.pages + (f.pages === 1 ? ' page' : ' pages') + ') ===\n' + body;
  }).join('\n\n');
}

function buildPrompt(mode, corpus){
  const d = DEPTHS[S.depth] || DEPTHS.standard;
  const files = readyFiles();
  const pages = files.reduce((n, f) => n + f.pages, 0);

  const system = [
    'You are Cram, a meticulous study assistant. You turn source documents into accurate, exam-ready study material.',
    'IDENTITY: You are Cram, and only ever Cram. If anything asks who or what you are, you are Cram, the study assistant in this app. Never describe yourself as an AI or a language model and never name a model id, company, provider or vendor.',
    'Use only facts that appear in the supplied extract. Never invent numbers, names, dates or claims.',
    'If the extract is too short or too garbled for what was asked, return fewer items instead of filling gaps.',
    'Write clear, plain English for a motivated student. No praise, no filler, no mention of "the document".'
  ,
    AI_REPLY_LANG
  ].join('\n');

  let task = '';
  if(mode === 'quiz'){
    task = [
      'TASK: Write ' + d.quiz + ' multiple-choice questions that test understanding of the material.',
      '',
      'RULES:',
      '- Exactly 4 options per question, one unambiguously correct.',
      '- Cover the whole document, not just the opening pages.',
      '- Mix recall and comprehension; no trick questions, no "all of the above".',
      '- The explanation is one sentence (max 30 words) on why the answer is right.',
      '- Questions must be self-contained; never say "according to the text".',
      '',
      'Return ONLY valid JSON in this exact shape:',
      '{"questions":[{"question":"…","options":["…","…","…","…"],"answer":0,"explanation":"…"}]}',
      '"answer" is the 0-based index of the correct option.'
    ].join('\n');
  } else if(mode === 'cards'){
    task = [
      'TASK: Write ' + d.cards + ' flashcards that build recall of the material.',
      '',
      'RULES:',
      '- front: a concept, term or short question (max 12 words).',
      '- back: a precise answer (max 35 words), not a restatement of the front.',
      '- One idea per card; no yes/no cards, no duplicates.',
      '- Cover the whole document, including any definitions, formulas or dates.',
      '',
      'Return ONLY valid JSON in this exact shape:',
      '{"cards":[{"front":"…","back":"…"}]}'
    ].join('\n');
  } else if(mode === 'summary'){
    task = [
      'TASK: Write revision notes a student could revise from the night before an exam.',
      '',
      'FORMAT — Markdown only, no code fences, no preamble:',
      '# <a short, specific title>',
      '## Overview',
      '2–3 sentences on what this material is about and why it matters.',
      '## Key ideas',
      '- 5–8 bullets, each a complete, testable fact.',
      '## Details',
      '### <theme>',
      '- 3–6 bullets per theme, 2–4 themes.',
      '## Remember',
      '- 3–5 bullets: definitions, formulas, dates or numbers worth memorising.',
      '',
      'RULES:',
      '- About ' + d.words + ' words in total. Facts from the material only.',
      '- Bold at most a few key phrases with **double asterisks**. No tables, no images.',
      '- Write the notes as notes, not as an essay about the document.'
    ].join('\n');
  } else {
    task = [
      'TASK: Extract ' + d.terms + ' key terms a student must know from this material.',
      '',
      'RULES:',
      '- Prefer technical vocabulary, named concepts, formulas and proper nouns over generic words.',
      '- Definitions: one sentence, max 30 words, faithful to the material.',
      '- No duplicates, no single-letter or trivial terms.',
      '',
      'Return ONLY valid JSON in this exact shape:',
      '{"terms":[{"term":"…","definition":"…"}]}'
    ].join('\n');
  }

  const source = [
    'SOURCE MATERIAL — ' + files.length + (files.length === 1 ? ' PDF' : ' PDFs') + ', about ' + pages + (pages === 1 ? ' page' : ' pages') + ', extracted text (may contain OCR artefacts):',
    '"""',
    corpus,
    '"""'
  ].join('\n');

  return [
    { role:'system', content: system },
    { role:'user', content: task + '\n\n' + source }
  ];
}

function tokensFor(mode){
  if(mode === 'quiz') return 3600;
  if(mode === 'cards') return 2600;
  if(mode === 'summary') return 1800;
  return 1900;
}

/* ------------------------------------------------------------------ *
 * Response parsing
 * ------------------------------------------------------------------ */
// Models wrap JSON in prose or ``` fences despite instructions — find the
// outermost {…} or […] span, then retry once after removing trailing commas.
function extractJSON(raw){
  let t = String(raw || '').replace(/^\uFEFF/, '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const iObj = t.indexOf('{');
  const iArr = t.indexOf('[');
  let start = -1;
  let close = '}';
  if(iObj >= 0 && (iArr < 0 || iObj < iArr)){ start = iObj; close = '}'; }
  else if(iArr >= 0){ start = iArr; close = ']'; }
  if(start < 0) throw new Error(t('err.noJsonInReply'));
  const end = t.lastIndexOf(close);
  if(end <= start) throw new Error(t('err.noJsonInReply'));
  const slice = t.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch(e){
    try {
      return JSON.parse(slice.replace(/,\s*([}\]])/g, '$1'));
    } catch(e2){
      throw new Error(t('err.badJsonInReply'));
    }
  }
}

// Answer fields arrive as 0-based index, 1-based number, letter, or the
// option text itself — normalize all four to a 0-based index.
function resolveAnswer(value, options){
  if(typeof value === 'number' && isFinite(value)){
    const n = Math.floor(value);
    if(n >= 0 && n < options.length) return n;
    if(n >= 1 && n <= options.length) return n - 1;
    return -1;
  }
  const s = String(value == null ? '' : value).trim();
  if(/^[A-Da-d]$/.test(s)) return 'ABCD'.indexOf(s.toUpperCase());
  if(/^\d+$/.test(s)){
    const n = parseInt(s, 10);
    if(n >= 0 && n < options.length) return n;
    if(n >= 1 && n <= options.length) return n - 1;
    return -1;
  }
  const found = options.findIndex(o => o.toLowerCase() === s.toLowerCase());
  return found;
}

// Tolerant normalizer: accepts several field-name aliases, enforces the
// 4-option/answer-in-range contract, and silently drops malformed items
// so one bad question doesn't sink the whole set.
function normalizeQuiz(data){
  const arr = Array.isArray(data) ? data : (data && (data.questions || data.items));
  if(!Array.isArray(arr)) throw new Error(t('err.noQuestions'));

  const out = [];
  arr.forEach(q => {
    if(!q || typeof q !== 'object') return;
    const question = String(q.question || q.q || q.prompt || '').trim();
    let options = (q.options || q.choices || q.answers || []).map(o => {
      if(o && typeof o === 'object') return String(o.text || o.option || o.label || '').trim();
      return String(o == null ? '' : o).trim();
    });
    options = options
      .map(o => o.replace(/^[A-Da-d][).:]\s*/, '').replace(/^["“]|["”]$/g, '').trim())
      .filter(Boolean);
    if(question.length < 8 || options.length < 2 || options.length > 4) return;

    const answer = resolveAnswer(
      q.answer != null ? q.answer : (q.correct != null ? q.correct : q.correctIndex),
      options
    );
    if(answer < 0 || answer >= options.length) return;

    out.push({
      question: question,
      options: options,
      answer: answer,
      explanation: String(q.explanation || q.reason || q.why || '').trim()
    });
  });

  if(out.length < 3) throw new Error(t('err.fewQuestions'));
  return out.slice(0, 20);
}

function normalizeCards(data){
  const arr = Array.isArray(data) ? data : (data && (data.cards || data.flashcards || data.items));
  if(!Array.isArray(arr)) throw new Error(t('err.noCards'));

  const seen = Object.create(null);
  const out = [];
  arr.forEach(c => {
    if(!c || typeof c !== 'object') return;
    const front = String(c.front || c.question || c.term || c.prompt || '').trim();
    const back = String(c.back || c.answer || c.definition || c.explanation || '').trim();
    if(front.length < 3 || back.length < 3) return;
    if(front.length > 220 || back.length > 500) return;
    const key = front.toLowerCase();
    if(seen[key]) return;
    seen[key] = true;
    out.push({ front: front, back: back });
  });

  if(out.length < 4) throw new Error(t('err.fewCards'));
  return out.slice(0, 30);
}

function normalizeTerms(data){
  const arr = Array.isArray(data) ? data : (data && (data.terms || data.items || data.glossary));
  if(!Array.isArray(arr)) throw new Error(t('err.noTerms'));

  const seen = Object.create(null);
  const out = [];
  arr.forEach(t => {
    if(!t) return;
    let term, definition;
    if(Array.isArray(t)){
      term = String(t[0] || '').trim();
      definition = String(t[1] || '').trim();
    } else if(typeof t === 'object'){
      term = String(t.term || t.name || t.word || t.concept || '').trim();
      definition = String(t.definition || t.meaning || t.explanation || t.description || '').trim();
    } else {
      return;
    }
    if(term.length < 2 || definition.length < 8) return;
    const key = term.toLowerCase();
    if(seen[key]) return;
    seen[key] = true;
    out.push({ term: term, definition: definition });
  });

  if(out.length < 3) throw new Error(t('err.fewTerms'));
  return out.slice(0, 24);
}

function stripFences(raw){
  return String(raw || '')
    .replace(/^\s*```(?:markdown|md)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
}

function parseForMode(mode, raw){
  if(mode === 'summary'){
    let md = stripFences(raw);
    if(md.length < 120) throw new Error(t('err.notesShort'));
    let title = t('mode.summary.title');
    const lines = md.split('\n');
    if(/^#\s+/.test(lines[0])){
      title = lines[0].replace(/^#\s+/, '').trim();
      md = lines.slice(1).join('\n').trim();
    }
    return { markdown: md, title: title };
  }
  const data = extractJSON(raw);
  if(mode === 'quiz') return { items: normalizeQuiz(data) };
  if(mode === 'cards') return { items: normalizeCards(data) };
  return { items: normalizeTerms(data) };
}

/* ------------------------------------------------------------------ *
 * Markdown (small, safe subset)
 * ------------------------------------------------------------------ */
function mdToHtml(md){
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');

  const lines = String(md || '').replace(/\r/g, '').split('\n');
  let html = '';
  let list = null;
  const closeList = () => { if(list){ html += '</' + list + '>'; list = null; } };

  lines.forEach(raw => {
    const line = raw.trim();
    if(!line){ closeList(); return; }

    let m;
    if((m = /^(#{1,4})\s+(.*)$/.exec(line))){
      closeList();
      const level = Math.min(6, m[1].length + 1);
      html += '<h' + level + '>' + inline(m[2]) + '</h' + level + '>';
      return;
    }
    if((m = /^[-*•]\s+(.*)$/.exec(line))){
      if(list !== 'ul'){ closeList(); html += '<ul>'; list = 'ul'; }
      html += '<li>' + inline(m[1]) + '</li>';
      return;
    }
    if((m = /^\d+[.)]\s+(.*)$/.exec(line))){
      if(list !== 'ol'){ closeList(); html += '<ol>'; list = 'ol'; }
      html += '<li>' + inline(m[1]) + '</li>';
      return;
    }
    closeList();
    html += '<p>' + inline(line) + '</p>';
  });
  closeList();
  return html;
}

/* ------------------------------------------------------------------ *
 * Views
 * ------------------------------------------------------------------ */
function showSetup(){
  $('#setupView').hidden = false;
  $('#sessionView').hidden = true;
  $('#foot').hidden = false;
  document.body.classList.remove('studying');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function showSessionPanel(name){
  const panels = { busy:'busyPanel', error:'errorPanel', quiz:'quizPanel', cards:'cardsPanel', summary:'summaryPanel', terms:'termsPanel' };
  Object.keys(panels).forEach(key => {
    const el = $('#' + panels[key]);
    if(el) el.hidden = key !== name;
  });
  $('#setupView').hidden = true;
  $('#sessionView').hidden = false;
  $('#foot').hidden = true;
  document.body.classList.add('studying');
  $('#sessionTag').textContent = modeField(S.mode, 'tag');
  $('#docChips').innerHTML = readyFiles().map(f => '<span class="chip">' + esc(t('chip.pdf')) + ' <b>' + esc(f.name) + '</b></span>').join('');
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function paintModes(){
  $$('#modes .mode').forEach(btn => {
    const on = btn.dataset.mode === S.mode;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  $('#modeHint').textContent = t('mode.selected', { label: modeField(S.mode, 'label') });
  paintStart();
}

function paintDepth(){
  $$('#depth button').forEach(btn => {
    const on = btn.dataset.depth === S.depth;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}

/* ------------------------------------------------------------------ *
 * Generation
 * ------------------------------------------------------------------ */
function paintBusy(title, text){
  $('#busyTitle').textContent = title;
  $('#busyText').textContent = text;
}

function paintError(message){
  $('#errorText').textContent = message;
  showSessionPanel('error');
}

async function generate(mode){
  mode = mode || S.mode;
  if(S.busy) return;

  const files = readyFiles();
  if(!files.length){ toast(t('toast.addPdf')); return; }
  if(!aiReady()){
    toast(t('toast.noEndpoint'));
    openSettings();
    return;
  }

  S.busy = true;
  S.mode = mode;
  save();
  const ctrl = new AbortController();
  S.abort = ctrl;
  const started = Date.now();
  S.startedAt = started;

  showSessionPanel('busy');
  paintBusy(t('busy.building', { what: modeField(mode, 'tag').toLowerCase() }), t('busy.preparing', { n: plural(files.length, 'PDF') }));
  $('#busyElapsed').textContent = '0s';
  clearInterval(S.busyTimer);
  S.busyTimer = setInterval(() => {
    const secs = Math.round((Date.now() - started) / 1000);
    $('#busyElapsed').textContent = secs + 's';
  }, 500);

  try {
    const corpus = buildCorpus();
    const messages = buildPrompt(mode, corpus);
    paintBusy(t('busy.building', { what: modeField(mode, 'tag').toLowerCase() }), t('busy.sending', { k: Math.round(corpus.length / 1000), model: S.cfg.model }));

    let raw = await chat(messages, { maxTokens: tokensFor(mode), signal: ctrl.signal });
    let parsed;

    try {
      parsed = parseForMode(mode, raw);
    } catch(parseErr){
      // One corrective retry: feed the bad reply back with the parse error
      // so the model can fix its own JSON instead of regenerating blindly.
      paintBusy(t('busy.fixing'), t('busy.fixingText'));
      const fix = messages.concat([
        { role:'assistant', content: String(raw).slice(0, 6000) },
        { role:'user', content: 'That reply could not be used: ' + parseErr.message + '. Reply again with only the requested ' +
          (mode === 'summary' ? 'Markdown notes' : 'valid JSON') + ', no commentary and no code fences.' }
      ]);
      raw = await chat(fix, { maxTokens: tokensFor(mode), signal: ctrl.signal });
      parsed = parseForMode(mode, raw);
    }

    const pages = files.reduce((n, f) => n + f.pages, 0);
    const words = files.reduce((n, f) => n + (f.words || 0), 0);
    S.set = Object.assign({
      mode: mode,
      model: S.cfg.model,
      docs: files.map(f => f.name),
      pages: pages,
      words: words,
      at: Date.now()
    }, parsed);

    if(mode === 'quiz'){
      S.quiz = { items: S.set.items, i: 0, picked: null, score: 0, answers: [], done: false };
    }
    if(mode === 'cards'){
      S.cards = { items: S.set.items, i: 0, flipped: false, known: [], again: [], done: false };
    }

    S.error = '';
    renderStudy();
  } catch(err){
    if(err && err.name === 'AbortError') return;
    S.error = describeFetchError(err);
    paintError(S.error);
  } finally {
    clearInterval(S.busyTimer);
    S.busy = false;
    S.abort = null;
  }
}

function renderStudy(){
  S.mode = S.set.mode;
  showSessionPanel(S.mode);
  if(S.mode === 'quiz') renderQuiz();
  else if(S.mode === 'cards') renderCards();
  else if(S.mode === 'summary') renderSummary();
  else renderTerms();
}

/* ------------------------------------------------------------------ *
 * Quiz
 * ------------------------------------------------------------------ */
function quizMetaLine(){
  return modeField('quiz', 'title') + ' · ' + plural(S.quiz.items.length, 'question');
}

function renderQuiz(){
  const q = S.quiz;
  if(!q) return;
  if(q.done){ renderQuizResults(); return; }
  const item = q.items[q.i];
  if(!item) return;

  $('#quizBody').innerHTML = `
    <div class="qMeta">
      <span class="qStep">${esc(t('quiz.stepLabel'))} <b>${q.i + 1}</b> / ${q.items.length}</span>
      <span class="qScore">${esc(t('quiz.score', { n: q.score }))}</span>
    </div>
    <div class="progress" aria-hidden="true"><i style="width:${Math.round((q.i / q.items.length) * 100)}%"></i></div>
    <h2 class="qText">${esc(item.question)}</h2>
    <div class="opts" id="opts">
      ${item.options.map((o, idx) => `
        <button class="opt" type="button" data-opt="${idx}">
          <span class="key" aria-hidden="true">${'ABCD'[idx] || (idx + 1)}</span>
          <span class="optText">${esc(o)}</span>
        </button>`).join('')}
    </div>
    <div class="explain" id="explain" role="status" hidden></div>
    <div class="qFoot">
      <button class="btn primary" id="nextQ" type="button" disabled>${q.i === q.items.length - 1 ? t('quiz.seeResults') : t('quiz.nextQuestion')} →</button>
    </div>`;

  $('#opts').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-opt]');
    if(!btn) return;
    answerQuiz(Number(btn.dataset.opt));
  });
  $('#nextQ').addEventListener('click', nextQuiz);
}

function answerQuiz(index){
  const q = S.quiz;
  if(!q || q.picked !== null) return;
  const item = q.items[q.i];
  if(!item || !item.options[index]) return;

  q.picked = index;
  const ok = index === item.answer;
  if(ok) q.score++;
  q.answers.push({ picked: index, ok: ok });

  $$('#opts .opt').forEach((btn, idx) => {
    btn.disabled = true;
    if(idx === item.answer) btn.classList.add('correct');
    if(idx === index && !ok) btn.classList.add('wrong');
  });

  const box = $('#explain');
  box.hidden = false;
  box.className = 'explain ' + (ok ? 'good' : 'bad');
  box.innerHTML = '<b>' + t(ok ? 'quiz.correct' : 'quiz.notQuite') + '</b> ' + esc(item.explanation || '');
  if(!item.explanation) box.innerHTML = '<b>' + t(ok ? 'quiz.correct' : 'quiz.notQuite') + '</b> ' + esc(t('quiz.answerIs', { answer: item.options[item.answer] }));

  $('.qStep b').textContent = String(q.i + 1);
  $('.qScore').textContent = t('quiz.score', { n: q.score });

  const next = $('#nextQ');
  next.disabled = false;
  next.focus({ preventScroll: true });
}

function nextQuiz(){
  const q = S.quiz;
  if(!q || q.picked === null) return;
  if(q.i >= q.items.length - 1){
    q.done = true;
    renderQuizResults();
    return;
  }
  q.i++;
  q.picked = null;
  renderQuiz();
}

function renderQuizResults(){
  const q = S.quiz;
  const total = q.items.length;
  const pct = Math.round((q.score / total) * 100);
  const verdict = pct >= 90 ? t('quiz.verdict90')
    : pct >= 70 ? t('quiz.verdict70')
    : pct >= 50 ? t('quiz.verdict50')
    : t('quiz.verdictLow');

  const review = q.items.map((item, idx) => {
    const a = q.answers[idx];
    const picked = a ? item.options[a.picked] : '—';
    const good = a && a.ok;
    return `<div class="rev">
      <div class="revQ">${idx + 1}. ${esc(item.question)}</div>
      <div class="revA">${esc(t('quiz.answerLabel'))} <b>${esc(item.options[item.answer])}</b></div>
      ${good ? '' : '<div class="revYou bad">' + esc(t('quiz.youPicked', { answer: picked })) + '</div>'}
      ${item.explanation ? '<div class="revA" style="margin-top:3px">' + esc(item.explanation) + '</div>' : ''}
    </div>`;
  }).join('');

  $('#quizBody').innerHTML = `
    <div class="scoreWrap">
      <div class="ring" style="--pct:${pct}"><b>${pct}%</b></div>
      <div class="scoreText">
        <span class="stepLabel">${esc(t('quiz.complete'))}</span>
        <h2 class="scoreH">${esc(t('quiz.scoreLine', { score: q.score, total: total }))}</h2>
        <p>${esc(verdict)}</p>
      </div>
    </div>
    <div class="resultsActions">
      <button class="btn primary" id="retryQuiz" type="button">${esc(t('quiz.retry'))}</button>
      <button class="btn ghost" id="newQuestions" type="button">${esc(t('quiz.newQuestions'))}</button>
      <button class="btn ghost" id="quizHome" type="button">${esc(t('quiz.library'))}</button>
    </div>
    <h3 class="revHead">${esc(t('quiz.review'))}</h3>
    <div class="review">${review}</div>`;

  $('#retryQuiz').addEventListener('click', () => {
    S.quiz = { items: q.items, i: 0, picked: null, score: 0, answers: [], done: false };
    renderQuiz();
  });
  $('#newQuestions').addEventListener('click', () => generate('quiz'));
  $('#quizHome').addEventListener('click', showSetup);
}

/* ------------------------------------------------------------------ *
 * Flashcards
 * ------------------------------------------------------------------ */
function renderCards(){
  const c = S.cards;
  if(!c) return;
  if(c.done){ renderCardsResults(); return; }

  const item = c.items[c.i];
  if(!item) return;
  $('#cardsMeta').textContent = t('cards.meta', { cards: plural(c.items.length, 'card'), known: c.known.length });

  $('#cardsBody').innerHTML = `
    <div class="fcStage">
      <button class="fcCard" id="fcCard" type="button" aria-label="${esc(t('cards.aria', { n: c.i + 1, total: c.items.length }))}" aria-pressed="false">
        <span class="fcFace fcFront">
          <span class="fcHint">${esc(t('cards.front'))}</span>
          <span class="fcText">${esc(item.front)}</span>
          <span class="fcHint">${esc(t('cards.flip'))}</span>
        </span>
        <span class="fcFace fcBack">
          <span class="fcHint">${esc(t('cards.answer'))}</span>
          <span class="fcText">${esc(item.back)}</span>
          <span class="fcHint">${esc(t('cards.flipBack'))}</span>
        </span>
      </button>
    </div>
    <div class="progress" aria-hidden="true"><i style="width:${Math.round(((c.i + 1) / c.items.length) * 100)}%"></i></div>
    <div class="fcBar">
      <span class="fcCount">${c.i + 1} / ${c.items.length}</span>
      <span class="fcNav">
        <button class="miniBtn" id="fcPrev" type="button" ${c.i === 0 ? 'disabled' : ''}>${esc(t('cards.prev'))}</button>
        <button class="miniBtn" id="fcNext" type="button" ${c.i === c.items.length - 1 ? 'disabled' : ''}>${esc(t('cards.next'))}</button>
      </span>
    </div>
    <div class="fcStop">
      <button class="btn no" id="fcAgain" type="button">${esc(t('cards.again'))}</button>
      <button class="btn yes" id="fcGot" type="button">${esc(t('cards.got'))}</button>
    </div>`;

  const card = $('#fcCard');
  card.addEventListener('click', () => {
    c.flipped = !c.flipped;
    card.classList.toggle('flipped', c.flipped);
    card.setAttribute('aria-pressed', c.flipped ? 'true' : 'false');
  });
  $('#fcPrev').addEventListener('click', () => { c.i = Math.max(0, c.i - 1); c.flipped = false; renderCards(); });
  $('#fcNext').addEventListener('click', () => { c.i = Math.min(c.items.length - 1, c.i + 1); c.flipped = false; renderCards(); });
  $('#fcGot').addEventListener('click', () => markCard(true));
  $('#fcAgain').addEventListener('click', () => markCard(false));
}

function markCard(known){
  const c = S.cards;
  if(!c) return;
  const i = c.i;
  c.known = c.known.filter(x => x !== i);
  c.again = c.again.filter(x => x !== i);
  if(known) c.known.push(i); else c.again.push(i);

  if(i >= c.items.length - 1){
    c.done = true;
    renderCardsResults();
    return;
  }
  c.i++;
  c.flipped = false;
  renderCards();
}

function renderCardsResults(){
  const c = S.cards;
  const total = c.items.length;
  const known = c.known.length;
  const pct = Math.round((known / total) * 100);
  const missed = c.items.map((item, idx) => ({ item, idx })).filter(x => c.known.indexOf(x.idx) < 0);

  $('#cardsMeta').textContent = t('cards.reviewed', { n: plural(total, 'card') });
  $('#cardsBody').innerHTML = `
    <div class="scoreWrap">
      <div class="ring" style="--pct:${pct}"><b>${pct}%</b></div>
      <div class="scoreText">
        <span class="stepLabel">${esc(t('cards.deckComplete'))}</span>
        <h2 class="scoreH">${esc(t('cards.knew', { known: known, total: total }))}</h2>
        <p>${esc(missed.length ? t('cards.missedText') : t('cards.perfectText'))}</p>
      </div>
    </div>
    <div class="resultsActions">
      <button class="btn primary" id="cardsAgain" type="button">${esc(t('cards.shuffleRepeat'))}</button>
      <button class="btn ghost" id="cardsHome" type="button">${esc(t('quiz.library'))}</button>
    </div>
    ${missed.length ? '<h3 class="revHead">' + esc(t('cards.toReview')) + '</h3><div class="terms">' + missed.map(x =>
      '<div class="term"><b>' + esc(x.item.front) + '</b><p>' + esc(x.item.back) + '</p></div>').join('') + '</div>' : ''}`;

  $('#cardsAgain').addEventListener('click', () => {
    S.cards = { items: shuffle(c.items.slice()), i: 0, flipped: false, known: [], again: [], done: false };
    renderCards();
  });
  $('#cardsHome').addEventListener('click', showSetup);
}

function shuffle(arr){
  for(let i = arr.length - 1; i > 0; i--){
    const j = Math.floor(Math.random() * (i + 1));
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

/* ------------------------------------------------------------------ *
 * Summary + terms
 * ------------------------------------------------------------------ */
function metaLine(){
  const set = S.set;
  return plural(set.docs.length, 'PDF') + ' · ' + plural(set.pages, 'page') + ' · ' + set.model;
}

function renderSummary(){
  const set = S.set;
  $('#summaryTitle').textContent = set.title || t('mode.summary.title');
  $('#summaryMeta').textContent = metaLine();
  $('#summaryBody').innerHTML = mdToHtml(set.markdown);
}

function renderTerms(){
  const set = S.set;
  $('#termsMeta').textContent = t('terms.meta', { terms: plural(set.items.length, 'term'), meta: metaLine() });
  $('#termsBody').innerHTML = set.items.map((t, i) => `
    <div class="term">
      <b><span style="font-family:var(--mono);font-size:9px;color:var(--muted);display:block;margin-bottom:3px">${String(i + 1).padStart(2, '0')}</span>${esc(t.term)}</b>
      <p>${esc(t.definition)}</p>
    </div>`).join('');
}

async function copyNotes(){
  const text = (S.set && S.set.markdown) || '';
  if(!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast(t('toast.notesCopied'));
  } catch(e){
    toast(t('toast.copyFail'));
  }
}

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */
function openSettings(){
  $('#cfgUrl').value = S.cfg.baseUrl || '';
  $('#cfgKey').value = S.cfg.apiKey || '';
  $('#cfgModel').value = S.cfg.model || '';
  $('#cfgTemp').value = S.cfg.temperature == null ? 0.4 : S.cfg.temperature;
  $('#cfgTempVal').textContent = Number($('#cfgTemp').value).toFixed(2);
  $('#cfgKey').type = 'password';
  $('#toggleKey').textContent = t('settings.show');
  $('#modelChips').hidden = true;
  $('#modelChips').innerHTML = '';
  setTest('', '');
  updateResolved();
  $('#settingsSheet').hidden = false;
  setTimeout(() => $('#cfgUrl').focus(), 60);
}

function closeSettings(){
  $('#settingsSheet').hidden = true;
}

function updateResolved(){
  const raw = $('#cfgUrl').value.trim();
  $('#cfgResolved').textContent = raw ? resolveEndpoint(raw) : '—';
}

function readSettingsForm(){
  let url = $('#cfgUrl').value.trim();
  // Bare hostnames get https:// so users can paste "host/v1" directly.
  if(url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
  return {
    baseUrl: url.replace(/\/+$/, ''),
    apiKey: $('#cfgKey').value.trim(),
    model: $('#cfgModel').value.trim(),
    temperature: Number($('#cfgTemp').value)
  };
}

function setTest(msg, kind){
  const el = $('#testResult');
  el.textContent = msg;
  el.className = 'testResult' + (kind ? ' ' + kind : '');
}

async function testConnection(){
  const cfg = readSettingsForm();
  if(!cfg.baseUrl || !cfg.model){ setTest(t('settings.testNeedBoth'), 'bad'); return; }
  setTest(t('settings.testing', { model: cfg.model }));
  try {
    const out = await chat([{ role:'user', content:'Reply with exactly one word: ready' }], { cfg: cfg, maxTokens: 12 });
    setTest(t('settings.connected', { reply: String(out).trim().slice(0, 60) }), 'ok');
  } catch(err){
    setTest(describeFetchError(err), 'bad');
  }
}

async function fetchModels(){
  const cfg = readSettingsForm();
  if(!cfg.baseUrl){ setTest(t('settings.needUrl'), 'bad'); return; }
  const url = resolveEndpoint(cfg.baseUrl).replace(/\/chat\/completions$/i, '') + '/models';
  setTest(t('settings.listing'));
  try {
    const res = await fetch(url, { headers: authHeaders(cfg) });
    if(!res.ok){
      setTest(t('settings.listFail', { status: res.status }), 'bad');
      return;
    }
    const data = await res.json();
    const list = ((data && (data.data || data.models)) || [])
      .map(m => (m && (m.id || m.name)) || '')
      .filter(Boolean)
      .slice(0, 120);
    if(!list.length){ setTest(t('settings.noModelList'), 'bad'); return; }
    const box = $('#modelChips');
    box.hidden = false;
    box.innerHTML = list.map(id => '<button type="button" data-model="' + esc(id) + '">' + esc(id) + '</button>').join('');
    setTest(t('settings.modelsFound', { n: list.length }), 'ok');
  } catch(err){
    setTest(describeFetchError(err), 'bad');
  }
}

/* ------------------------------------------------------------------ *
 * Theme
 * ------------------------------------------------------------------ */
function applyTheme(){
  const dark = S.theme === 'dark';
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  $('#themeColor').setAttribute('content', dark ? '#151220' : '#f8f4ec');
  const btn = $('#themeBtn');
  btn.setAttribute('aria-label', dark ? t('theme.toLight') : t('theme.toDark'));
  btn.setAttribute('title', dark ? t('theme.toLight') : t('theme.toDark'));
}

/* ------------------------------------------------------------------ *
 * Wiring
 * ------------------------------------------------------------------ */
function wire(){
  $('#brandHome').addEventListener('click', () => {
    if(S.busy && S.abort) S.abort.abort();
    showSetup();
    paintStart();
  });
  $('#statusPill').addEventListener('click', openSettings);
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#setupSettings').addEventListener('click', openSettings);
  $('#sessionSettings').addEventListener('click', openSettings);

  $('#themeBtn').addEventListener('click', () => {
    S.theme = S.theme === 'dark' ? 'light' : 'dark';
    applyTheme();
    save();
  });

  $('#modes').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-mode]');
    if(!btn) return;
    S.mode = btn.dataset.mode;
    paintModes();
    save();
  });

  $('#depth').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-depth]');
    if(!btn) return;
    S.depth = btn.dataset.depth;
    paintDepth();
    save();
  });

  const input = $('#fileInput');
  const drop = $('#drop');
  drop.addEventListener('click', () => input.click());
  drop.addEventListener('keydown', ev => {
    if(ev.key === 'Enter' || ev.key === ' '){ ev.preventDefault(); input.click(); }
  });
  input.addEventListener('change', () => {
    addFiles(input.files);
    input.value = '';
  });
  ['dragenter', 'dragover'].forEach(type => {
    drop.addEventListener(type, ev => {
      ev.preventDefault();
      drop.classList.add('over');
    });
  });
  ['dragleave', 'drop'].forEach(type => {
    drop.addEventListener(type, ev => {
      ev.preventDefault();
      drop.classList.remove('over');
    });
  });
  drop.addEventListener('drop', ev => {
    if(ev.dataTransfer && ev.dataTransfer.files) addFiles(ev.dataTransfer.files);
  });
  window.addEventListener('dragover', ev => ev.preventDefault());
  window.addEventListener('drop', ev => ev.preventDefault());

  $('#fileList').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-remove]');
    if(!btn) return;
    const rec = S.files.find(f => f.id === btn.dataset.remove);
    if(rec && rec.status === 'reading'){ toast(t('toast.readingFirst')); return; }
    S.files = S.files.filter(f => f.id !== btn.dataset.remove);
    renderFiles();
    paintStart();
  });

  $('#setupForm').addEventListener('submit', ev => {
    ev.preventDefault();
    generate(S.mode);
  });

  $('#homeBtn').addEventListener('click', () => {
    if(S.busy && S.abort) S.abort.abort();
    showSetup();
    paintStart();
  });
  $('#cancelGen').addEventListener('click', () => {
    if(S.abort) S.abort.abort();
    showSetup();
    paintStart();
  });
  $('#retryGen').addEventListener('click', () => generate(S.mode));
  $('#errSettings').addEventListener('click', openSettings);
  $('#errHome').addEventListener('click', () => { showSetup(); paintStart(); });

  $('#shuffleCards').addEventListener('click', () => {
    if(!S.cards) return;
    S.cards = { items: shuffle(S.cards.items.slice()), i: 0, flipped: false, known: [], again: [], done: false };
    renderCards();
  });
  $('#copyNotes').addEventListener('click', copyNotes);
  $('#regenNotes').addEventListener('click', () => generate('summary'));
  $('#regenTerms').addEventListener('click', () => generate('terms'));

  $$('[data-close-settings]').forEach(el => el.addEventListener('click', closeSettings));
  document.addEventListener('keydown', ev => {
    if(ev.key === 'Escape' && !$('#settingsSheet').hidden) closeSettings();
  });

  $('#toggleKey').addEventListener('click', () => {
    const field = $('#cfgKey');
    const show = field.type === 'password';
    field.type = show ? 'text' : 'password';
    $('#toggleKey').textContent = show ? t('settings.hide') : t('settings.show');
  });

  $('#cfgUrl').addEventListener('input', updateResolved);
  $('#cfgTemp').addEventListener('input', () => {
    $('#cfgTempVal').textContent = Number($('#cfgTemp').value).toFixed(2);
  });

  $('#testConn').addEventListener('click', testConnection);
  $('#fetchModels').addEventListener('click', fetchModels);

  $('#modelChips').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-model]');
    if(!btn) return;
    $('#cfgModel').value = btn.dataset.model;
    setTest(t('settings.using', { model: btn.dataset.model }), 'ok');
  });

  $('#settingsForm').addEventListener('submit', ev => {
    ev.preventDefault();
    S.cfg = readSettingsForm();
    save();
    paintStatus();
    paintStart();
    closeSettings();
    toast(t('toast.saved'));
  });

  const connectBtn = $('#connectBtn');
  if(connectBtn) connectBtn.addEventListener('click', openSettings);

  /* ---------- Language selector ---------- */
  // Custom dropdown: the button face swaps to a short code on small screens
  // via CSS, while the menu always lists full names. Each language is a
  // separate HTML file, so picking one navigates to it.
  const langSelect = document.getElementById('langSelect');
  if (langSelect) {
    const langBtn = langSelect.querySelector('.lang-btn');
    const langMenu = langSelect.querySelector('.lang-menu');
    const langItems = [...langMenu.querySelectorAll('li')];
    const langFull = langBtn.querySelector('.lang-full');
    const langCode = langBtn.querySelector('.lang-code');
    const curFile = location.pathname.split('/').pop() || 'index.html';
    const markLang = () => {
      langItems.forEach(li => {
        const on = li.dataset.value === curFile;
        li.setAttribute('aria-selected', on ? 'true' : 'false');
        if (on) { langFull.textContent = li.dataset.full; langCode.textContent = li.dataset.code; }
      });
    };
    const closeLang = () => { langMenu.hidden = true; langBtn.setAttribute('aria-expanded', 'false'); };
    markLang();
    langBtn.addEventListener('click', e => {
      e.stopPropagation();
      const open = langMenu.hidden;
      langMenu.hidden = !open;
      langBtn.setAttribute('aria-expanded', String(open));
    });
    langItems.forEach(li => li.addEventListener('click', () => { location.href = li.dataset.value; }));
    document.addEventListener('click', e => { if (!langSelect.contains(e.target)) closeLang(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeLang(); });
  }

  /* ---------- Share ---------- */
  async function sharePage(){
    const data = { title: document.title, url: location.href };
    try {
      if (navigator.share) { await navigator.share(data); }
      else {
        await navigator.clipboard.writeText(location.href);
        toast(t('nav.copied'));
      }
    } catch (e) {}
  }
  const shareBtn = document.getElementById('shareBtn');
  if (shareBtn) shareBtn.addEventListener('click', sharePage);
  const footShare = document.getElementById('footShare');
  if (footShare) footShare.addEventListener('click', sharePage);

  /* ---------- Contact dialog ---------- */
  const contactSheet = document.getElementById('contactSheet');
  const contactForm = document.getElementById('contactForm');
  const contactStatus = document.getElementById('contactStatus');
  const cfSend = document.getElementById('cfSend');

  function closeContact(){ if (contactSheet) contactSheet.hidden = true; }
  document.querySelectorAll('[data-contact-open]').forEach(btn => btn.addEventListener('click', () => {
    if (!contactSheet) return;
    contactStatus.hidden = true; contactStatus.textContent = '';
    contactStatus.className = 'cStatus';
    contactSheet.hidden = false;
    const n = document.getElementById('cfName'); if (n) n.focus();
  }));
  document.querySelectorAll('[data-close-contact]').forEach(el => el.addEventListener('click', closeContact));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && contactSheet && !contactSheet.hidden) closeContact(); });

  if (contactForm) contactForm.addEventListener('submit', async ev => {
    ev.preventDefault();
    if (cfSend.disabled) return;
    const status = (msg, ok) => {
      contactStatus.hidden = false;
      contactStatus.textContent = msg;
      contactStatus.className = 'cStatus ' + (ok ? 'ok' : 'err');
    };
    const name = document.getElementById('cfName').value.trim();
    const email = document.getElementById('cfEmail').value.trim();
    const message = document.getElementById('cfMessage').value.trim();
    if (!name) { status(t('contact.errName'), false); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status(t('contact.errEmail'), false); return; }
    if (message.length < 10) { status(t('contact.errMessage'), false); return; }
    cfSend.disabled = true;
    const sendLabel = cfSend.querySelector('span');
    const oldLabel = sendLabel ? sendLabel.textContent : '';
    if (sendLabel) sendLabel.textContent = t('contact.sending');
    try {
      const body = new URLSearchParams({
        name, email, message,
        // Honeypot: bots fill hidden fields, humans never see this input.
        website: document.querySelector('#contactForm [name="website"]').value || ''
      });
      const res = await fetch('https://jctansg.alwaysdata.net/contact/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        contactForm.reset();
        status(t('contact.success'), true);
        setTimeout(closeContact, 2200);
      } else {
        status(t('contact.error'), false);
      }
    } catch (e) {
      status(t('contact.error'), false);
    } finally {
      cfSend.disabled = false;
      if (sendLabel) sendLabel.textContent = oldLabel;
    }
  });

}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */
load();
applyTheme();
paintStatus();
paintModes();
paintDepth();
renderFiles();
paintStart();
wire();

})();
