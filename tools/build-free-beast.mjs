// Builds the OPEN version of MIRAS Beast (beast.html) from the full Beast source file.
//
//   node tools/build-free-beast.mjs <full MIRAS Beast .html> [beast.html]
//
// The open version only has the basic, SPIKE-like blocks plus one exclusive block
// (🧭 turn to heading). Locked blocks are not hidden but cut out of the file: their
// block definitions, toolbox entries, "Приёмы" templates, Python / simulator / text
// generator branches and the Python library functions only they use. So the open page
// cannot be "unlocked" from the browser's developer tools. The full Beast stays in
// team.html, encrypted (AES-256-GCM, tools/lock-tool.html); the "🔓 Полный доступ"
// button checks the code and opens team.html with a one-time key for this tab.
//
// Never commit the full (unencrypted) Beast file: the repository is public.
import { readFileSync, writeFileSync } from 'node:fs';
import * as acorn from './vendor/acorn.mjs';

/* ---------------------------------------------------------------- settings */
// Blocks that need the full-access code. Everything else stays open.
export const LOCKED = new Set([
  // Движение: дуги, «пока не», «до упора», блоки «со своей скоростью»
  's_arc', 's_arc_len', 's_arc_to', 's_until', 's_bump',
  'r_straight', 'r_straight_time', 'r_turn', 'r_turn_to', 'r_arc', 'r_arc_len', 'r_arc_to', 'r_until', 'r_steer', 'r_start', 'r_bump',
  // Курс: выравнивание о бортик
  'r_wall',
  // Линия: весь раздел
  'r_to_line', 'r_follow', 'r_follow_until', 'r_line_square',
  // Моторы: «до упора» и «со своей скоростью»
  's_mstall', 'r_motor_deg', 'r_motor_time', 'r_motor_pos', 'r_motor_start', 'r_motor_stall',
  // Управление: ⚡ одновременно
  'r_together',
]);
const LOCKED_CATEGORIES = new Set(['line']);
const PY_LIBS = ['PY_LIB3', 'PY_LIB_LEGACY', 'PY_LIB_PYB'];
const STORAGE_KEYS = {               // the open version keeps its own projects
  "'miras.gyro.project.v3'": "'miras.free.project.v3'",
  "'miras28.gyro.project.v1'": "'miras.free.legacy.v1'",
  "'miras.beast.versions.v1'": "'miras.free.versions.v1'",
};
const LOCK_BUTTON = "{ kind: 'button', text: '🔓 Ещё блоки — полный доступ', callbackKey: 'mbFullAccess' }";

/* ---------------------------------------------------------------- helpers */
function fail(msg) { console.error('build-free-beast: ' + msg); process.exit(1); }
function parse(code) { return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }); }
function walk(node, fn, parent = null) {
  if (!node || typeof node.type !== 'string') return;
  if (fn(node, parent) === false) return;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && walk(c, fn, node));
    else if (v && typeof v.type === 'string' && k !== 'loc') walk(v, fn, node);
  }
}
const isStr = (n) => n && n.type === 'Literal' && typeof n.value === 'string';
/** Block type an array element describes: stmt('t',…), rep('t',…), B('t',…), S('t',…) or { type: 't', … }. */
function elementType(el) {
  if (!el) return null;
  if (el.type === 'CallExpression' && el.callee.type === 'Identifier' && ['stmt', 'rep', 'B', 'S'].includes(el.callee.name) && isStr(el.arguments[0])) return el.arguments[0].value;
  if (el.type === 'ObjectExpression') {
    const p = el.properties.find((q) => q.type === 'Property' && !q.computed && (q.key.name === 'type' || q.key.value === 'type'));
    if (p && isStr(p.value)) return p.value.value;
  }
  return null;
}
const isLabel = (el) => el && el.type === 'CallExpression' && el.callee.type === 'Identifier' && el.callee.name === 'L';
/** Does the node contain a string literal naming a locked block? */
function mentionsLocked(node) { let hit = false; walk(node, (n) => { if (isStr(n) && LOCKED.has(n.value)) hit = true; return !hit; }); return hit; }

/** Text edits on one script; applied from the end so offsets stay valid. */
class Edits {
  constructor(code) { this.code = code; this.list = []; }
  replace(start, end, text) { this.list.push({ start, end, text }); }
  apply() {
    const l = [...this.list].sort((a, b) => b.start - a.start);
    for (let i = 1; i < l.length; i++) if (l[i].end > l[i - 1].start) fail('overlapping edits at ' + l[i].start);
    let out = this.code;
    for (const e of l) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    return out;
  }
  removed(pos) { return this.list.some((e) => e.text === '' && pos >= e.start && pos < e.end); }
}

/** Rewrites an array literal with only the kept elements (labels left without blocks are dropped too). */
function filterArray(ed, arr, keep, extra) {
  const els = arr.elements.filter(Boolean);
  let kept = els.filter(keep);
  // labels must introduce at least one block
  kept = kept.filter((el, i) => !isLabel(el) || (kept[i + 1] && !isLabel(kept[i + 1])));
  if (kept.length === els.length) return 0;
  const parts = kept.map((el) => ed.code.slice(el.start, el.end));
  if (extra) parts.push(extra);
  ed.replace(arr.start, arr.end, '[\n          ' + parts.join(',\n          ') + ',\n        ]');
  return els.length - kept.length;
}

/* ---------------------------------------------------------------- Python library pruning */
/** Top-level chunks of a Python module: { name|null, text }. Comments above a def belong to it. */
function pyChunks(src) {
  const lines = src.split('\n'); const chunks = []; let cur = null; let pending = [];
  const cont = /^(except\b|else\b|elif\b|finally\b)/;
  for (const line of lines) {
    const top = line.length && !/^[ \t]/.test(line);
    if (top && line.startsWith('#')) { pending.push(line); continue; }
    if (top && !cont.test(line)) {
      const m = line.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)/) || line.match(/^class\s+([A-Za-z_]\w*)/);
      cur = { name: m ? m[1] : null, lines: [...pending, line] }; pending = []; chunks.push(cur);
    } else if (cur) { cur.lines.push(...pending, line); pending = []; } else { pending.push(line); }
  }
  if (pending.length) chunks.push({ name: null, lines: pending });
  return chunks.map((c) => ({ name: c.name, text: c.lines.join('\n') }));
}
/** Identifiers used in Python code, without comments and string contents. */
function pyNames(text) {
  const clean = text.replace(/("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g, '""').replace(/#.*$/gm, '');
  return new Set(clean.match(/[A-Za-z_]\w*/g) || []);
}
function prunePython(lib, roots) {
  const chunks = pyChunks(lib);
  const defs = new Map(chunks.filter((c) => c.name).map((c) => [c.name, c]));
  // a name defined twice (e.g. two versions under try/except) is always kept
  const keep = new Set();
  const queue = [];
  const use = (name) => { if (defs.has(name) && !keep.has(name)) { keep.add(name); queue.push(name); } };
  chunks.filter((c) => !c.name).forEach((c) => pyNames(c.text).forEach(use));
  roots.forEach(use);
  while (queue.length) pyNames(defs.get(queue.shift()).text).forEach(use);
  const dropped = chunks.filter((c) => c.name && !keep.has(c.name)).map((c) => c.name);
  const text = chunks.filter((c) => !c.name || keep.has(c.name)).map((c) => c.text).join('\n');
  return { text, dropped };
}
/** Names the JavaScript emits into Python programs: inside string and template literals only. */
function pythonRoots(ast, ed, libNodes) {
  const roots = new Set();
  walk(ast, (n) => {
    if (libNodes.includes(n)) return false;
    if (ed.removed(n.start)) return false;
    let s = null;
    if (isStr(n)) s = n.value; else if (n.type === 'TemplateElement') s = n.value.cooked ?? n.value.raw;
    if (s == null) return;
    for (const m of s.matchAll(/(?<![\w.])([A-Za-z_]\w*)\s*\(/g)) roots.add(m[1]);
  });
  return roots;
}

/* ---------------------------------------------------------------- engine script */
function buildEngine(code) {
  const ast = parse(code); const ed = new Edits(code); const report = {};
  let defs = null, toolbox = null, templates = null; const libNodes = []; const libDecls = [];
  walk(ast, (n) => {
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier') {
      if (n.id.name === 'BLOCK_DEFS' && n.init?.type === 'ArrayExpression') defs = n.init;
      if (PY_LIBS.includes(n.id.name) && isStr(n.init)) { libNodes.push(n.init); libDecls.push(n); }
    }
    if (n.type === 'FunctionDeclaration' && n.id?.name === 'toolbox') toolbox = n;
    if (n.type === 'FunctionDeclaration' && n.id?.name === 'templates') templates = n;
  });
  if (!defs || !toolbox || !templates || libNodes.length !== PY_LIBS.length) fail('engine layout changed (BLOCK_DEFS / toolbox / templates / PY_LIB*)');

  // 1. block definitions
  report.defs = filterArray(ed, defs, (el) => !LOCKED.has(elementType(el)));
  // 2. toolbox: drop locked categories and blocks, add a hint where blocks went away
  walk(toolbox, (n) => {
    if (n.type !== 'ArrayExpression') return;
    const catCall = (el) => el && el.type === 'CallExpression' && el.callee.name === 'cat' && isStr(el.arguments[0]);
    if (n.elements.some(catCall)) {
      const before = n.elements.length;
      const keepCat = (el) => !(catCall(el) && LOCKED_CATEGORIES.has(el.arguments[0].value));
      if (n.elements.some((el) => !keepCat(el))) {
        // categories are rewritten one by one below; here only whole categories are removed
        n.elements.filter((el) => !keepCat(el)).forEach((el) => {
          const i = n.elements.indexOf(el); const next = n.elements[i + 1];
          ed.replace(el.start, next ? next.start : el.end, '');
        });
        report.categories = before - n.elements.filter(keepCat).length;
      }
      n.elements.filter((el) => catCall(el) && keepCat(el) && el.arguments[1]?.type === 'ArrayExpression').forEach((el) => {
        report.toolbox = (report.toolbox || 0) + filterArray(ed, el.arguments[1], (b) => !LOCKED.has(elementType(b)) && !(b.type === 'ObjectExpression' && mentionsLocked(b)), LOCK_BUTTON);
      });
      return false;
    }
  });
  // 3. «Приёмы»: templates that use a locked block
  walk(templates, (n) => {
    if (n.type === 'ReturnStatement' && n.argument?.type === 'ArrayExpression') {
      report.templates = filterArray(ed, n.argument, (el) => isLabel(el) || !mentionsLocked(el));
      return false;
    }
  });
  // 4. switch branches for locked blocks (Python, simulator, text, checks)
  report.cases = removeLockedCases(ast, ed);
  // 5. 2.x projects are converted to blocks: keep only known (open) blocks there as well
  const conv = 'ws: r.ws ? sanitizeWorkspace(r.ws, isKnown) : stepsToWorkspace(r.steps),';
  const at = code.indexOf(conv);
  if (at < 0 || code.indexOf(conv, at + 1) >= 0) fail('normalizeProject layout changed');
  ed.replace(at, at + conv.length, 'ws: r.ws ? sanitizeWorkspace(r.ws, isKnown) : sanitizeWorkspace(stepsToWorkspace(r.steps), isKnown),');
  // 6. Python libraries: only what the open blocks use
  const roots = pythonRoots(ast, ed, libNodes);
  report.python = {};
  libDecls.forEach((d) => {
    const { text, dropped } = prunePython(d.init.value, roots);
    report.python[d.id.name] = dropped;
    ed.replace(d.init.start, d.init.end, JSON.stringify(text));
  });
  return { code: ed.apply(), report };
}

function removeLockedCases(ast, ed) {
  let count = 0;
  walk(ast, (n) => {
    if (n.type !== 'SwitchStatement') return;
    // groups of labels that share one body
    const groups = []; let g = [];
    n.cases.forEach((c) => { g.push(c); if (c.consequent.length) { groups.push(g); g = []; } });
    if (g.length) groups.push(g);
    for (const grp of groups) {
      const locked = grp.filter((c) => isStr(c.test) && LOCKED.has(c.test.value));
      if (!locked.length) continue;
      if (locked.length === grp.length) { ed.replace(grp[0].start, grp[grp.length - 1].end, ''); count += grp.length; continue; }
      for (const c of locked) {               // shared body stays with the open labels
        const colon = ed.code.indexOf(':', c.test.end);
        ed.replace(c.start, colon + 1, ''); count++;
      }
    }
  });
  return count;
}

/* ---------------------------------------------------------------- app script */
function buildApp(code) {
  const ast = parse(code); const ed = new Edits(code);
  const cases = removeLockedCases(ast, ed);
  for (const [from, to] of Object.entries(STORAGE_KEYS)) {
    const i = code.indexOf(from);
    if (i < 0 || code.indexOf(from, i + 1) >= 0) fail('storage key not found once: ' + from);
    ed.replace(i, i + from.length, to);
  }
  const dropTxt = 'Пропущено неизвестных или повреждённых блоков: ${p.dropped}';
  const j = code.indexOf(dropTxt);
  if (j >= 0) ed.replace(j, j + dropTxt.length, 'Пропущено блоков: ${p.dropped}. 🔒 Дуги, линия, «одновременно» и другие закрытые блоки работают в полном доступе');
  return { code: ed.apply(), cases };
}

/* ---------------------------------------------------------------- page */
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' data: blob:; connect-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'";

export function buildFree(html, extras) {
  const engineMark = '/* MIRAS 2.8 Beast — ядро';
  const appMark = '/* ===================== MIRAS 2.8 Beast — приложение (DOM)';
  const scriptRange = (mark) => {
    const i = html.indexOf(mark); if (i < 0) fail('script not found: ' + mark);
    const start = html.lastIndexOf('<script>', i) + '<script>'.length; const end = html.indexOf('</script>', i);
    return [start, end];
  };
  const [es, ee] = scriptRange(engineMark); const [as, ae] = scriptRange(appMark);
  if (!(es < ee && ee < as && as < ae)) fail('unexpected script order');
  const engine = buildEngine(html.slice(es, ee));
  const app = buildApp(html.slice(as, ae));
  let out = html.slice(0, es) + engine.code + html.slice(ee, as) + app.code + html.slice(ae);

  // head: security policy, title, no indexing of the tool itself
  const sub = (from, to) => { const k = out.indexOf(from); if (k < 0) fail('not found: ' + from.slice(0, 40)); out = out.slice(0, k) + to + out.slice(k + from.length); };
  sub('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${CSP}">\n<meta name="referrer" content="no-referrer">`);
  out = out.replace(/<title>[^<]*<\/title>/, '<title>MIRAS 2.8 Beast — открытая версия</title>');
  // header button, intro window and full-access dialog
  sub('<button class="btn sm go" id="wsRun"', extras.button + '\n      <button class="btn sm go" id="wsRun"');
  sub('</style>', extras.css + '\n</style>');
  const bodyEnd = out.lastIndexOf('</body>');
  out = out.slice(0, bodyEnd) + extras.html + '\n' + out.slice(bodyEnd);
  return { html: out, report: { ...engine.report, appCases: app.cases } };
}

/* ---------------------------------------------------------------- free-mode UI */
export function freeExtras(logoDataUrl) {
  const button = '<button class="btn sm full-btn" id="fullBtn" type="button" title="Открыть все блоки по коду команды"><span aria-hidden="true">🔓</span><span id="fullBtnText">Полный доступ</span></button>';
  const css = `
/* ---------- открытая версия: кнопка, окно приветствия, полный доступ ---------- */
.full-btn{ display:inline-flex; align-items:center; gap:6px; background:linear-gradient(180deg,#FFD84F,#FFC61A)!important; color:#0A2A66!important; border-color:#E0A800!important; font-weight:700!important; box-shadow:0 2px 0 #B98F00; }
.full-btn:hover{ filter:brightness(1.05); }
.full-btn:active{ transform:translateY(1px); box-shadow:none; }
.tool .search{ min-width:90px; }   /* room for «🔓 Полный доступ» in the toolbar */
@media (max-width:1300px){ #fullBtnText{ display:none; } .full-btn{ padding-inline:10px; } }
.mbw{ position:fixed; inset:0; z-index:100000; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:14px; padding:24px; text-align:center; color:#EEF3FF; font-family:system-ui,-apple-system,"Segoe UI",sans-serif;
  background:radial-gradient(60% 55% at 50% 42%,rgba(30,91,198,.38),transparent 70%),radial-gradient(40% 40% at 50% 100%,rgba(77,255,195,.12),transparent 70%),#040B1F; overflow:hidden; }
.mbw.out{ animation:mbwOut .55s ease forwards; }
@keyframes mbwOut{ to{ opacity:0; transform:scale(1.04); visibility:hidden; } }
.mbw-stage{ position:relative; width:min(170px,42vw); aspect-ratio:1; margin-bottom:16px; animation:mbwPop 1.1s cubic-bezier(.2,1.25,.3,1) both; }
@keyframes mbwPop{ from{ transform:scale(.55) rotate(-8deg); opacity:0; } }
.mbw-halo{ position:absolute; inset:-40%; border-radius:50%; background:radial-gradient(circle,rgba(255,198,26,.34),rgba(77,255,195,.14) 40%,transparent 68%); animation:mbwPulse 2.4s ease-in-out infinite; }
@keyframes mbwPulse{ 50%{ transform:scale(1.08); opacity:.75; } }
.mbw-ring{ position:absolute; inset:-7%; border-radius:50%; background:conic-gradient(#FFC61A,#4DFFC3 30%,#3D7BEA 55%,transparent 72%,#FFC61A);
  -webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 5px),#000 calc(100% - 4px)); mask:radial-gradient(farthest-side,transparent calc(100% - 5px),#000 calc(100% - 4px)); animation:mbwSpin 2.2s linear infinite; }
.mbw-logo{ position:absolute; inset:0; width:100%; height:100%; border-radius:50%; object-fit:cover; box-shadow:0 0 0 5px #040B1F,0 24px 60px -12px #000,0 0 60px rgba(30,91,198,.6); }
@keyframes mbwSpin{ to{ transform:rotate(360deg); } }
.mbw h2{ margin:0; font:800 clamp(22px,4.6vw,34px)/1.2 system-ui,sans-serif; letter-spacing:-.015em; animation:mbwUp .9s cubic-bezier(.2,.8,.2,1) .4s both; }
.mbw p{ margin:0; font-size:clamp(15px,2.6vw,18px); font-weight:600; color:#C9FFEC; animation:mbwUp .9s cubic-bezier(.2,.8,.2,1) .7s both; }
.mbw small{ font-size:13px; color:#7C90BD; animation:mbwUp .8s ease 1s both; }
.mbw-bar{ width:min(250px,62vw); height:4px; margin-top:6px; border-radius:99px; background:rgba(255,255,255,.1); overflow:hidden; }
.mbw-bar i{ display:block; height:100%; transform-origin:left; background:linear-gradient(90deg,#FFC61A,#4DFFC3); box-shadow:0 0 10px #4DFFC3; animation:mbwFill 2.2s cubic-bezier(.4,0,.2,1) .3s both; }
@keyframes mbwFill{ from{ transform:scaleX(0); } }
@keyframes mbwUp{ from{ opacity:0; transform:translateY(16px); filter:blur(5px); } }
.mbf{ position:fixed; inset:0; z-index:99999; display:grid; place-items:center; padding:16px; background:rgba(4,11,31,.72); backdrop-filter:blur(6px); font-family:system-ui,-apple-system,"Segoe UI",sans-serif; }
.mbf[hidden]{ display:none; }
.mbf-card{ position:relative; width:min(100%,400px); padding:28px 26px 22px; border-radius:22px; color:#EEF3FF; text-align:center; background:linear-gradient(165deg,rgba(28,58,128,.97),rgba(8,20,54,.98) 62%); border:1px solid rgba(150,180,255,.22); box-shadow:0 40px 80px -30px #000; }
.mbf-card h3{ margin:6px 0 6px; font:800 22px/1.25 system-ui,sans-serif; }
.mbf-card p{ margin:0 0 14px; color:#A9BBDD; font-size:14px; line-height:1.5; }
.mbf-card ul{ margin:0 0 16px; padding:0; list-style:none; display:flex; flex-wrap:wrap; gap:6px; justify-content:center; }
.mbf-card li{ padding:3px 9px; border-radius:99px; background:rgba(255,198,26,.1); border:1px solid rgba(255,198,26,.35); color:#FFE07A; font-size:12.5px; font-weight:600; }
.mbf-card form{ display:grid; gap:10px; text-align:left; }
.mbf-card label{ font-weight:600; font-size:13px; color:#D7E1F7; }
.mbf-card input{ width:100%; box-sizing:border-box; font:500 16px system-ui,sans-serif; color:#EEF3FF; background:rgba(3,10,30,.7); border:1px solid rgba(150,180,255,.22); border-radius:12px; padding:12px 14px; outline:none; }
.mbf-card input:focus{ border-color:#4DFFC3; box-shadow:0 0 0 4px rgba(77,255,195,.15); }
.mbf-go{ margin-top:4px; font:700 15px system-ui,sans-serif; color:#0A2A66; background:linear-gradient(180deg,#FFD84F,#FFC61A); border:0; border-radius:12px; padding:12px; cursor:pointer; box-shadow:0 4px 0 #B98F00; }
.mbf-go:disabled{ opacity:.6; cursor:default; }
.mbf-card .mbf-msg{ min-height:1.3em; margin:2px 0 0; font-size:13px; font-weight:600; text-align:center; color:#FF8A96; }
.mbf-card .mbf-msg.warn{ color:#FFD27A; }
.mbf-x{ position:absolute; right:10px; top:10px; width:34px; height:34px; border:0; border-radius:10px; background:none; color:#A9BBDD; font-size:22px; cursor:pointer; }
.mbf-x:hover{ background:rgba(255,255,255,.08); color:#fff; }
.mbf-note{ margin:12px 0 0!important; font-size:12px!important; color:#7C90BD!important; }
.mbf-card.shake{ animation:mbfShake .4s; }
@keyframes mbfShake{ 25%{ transform:translateX(-8px); } 50%{ transform:translateX(8px); } 75%{ transform:translateX(-4px); } }
@media (prefers-reduced-motion:reduce){ .mbw,.mbw *,.mbf-card{ animation:none!important; } }`;
  const html = `
<div class="mbw" id="mbWelcome" role="status" aria-live="polite">
 <div class="mbw-stage" aria-hidden="true"><i class="mbw-halo"></i><i class="mbw-ring"></i><img class="mbw-logo" alt="" src="${logoDataUrl}"></div>
 <h2 id="mbW1">Добро пожаловать в MIRAS Beast!</h2>
 <p id="mbW2">Открытая версия: базовые блоки и симулятор FLL</p>
 <div class="mbw-bar" aria-hidden="true"><i></i></div>
 <small id="mbW3">Загружаем блоки и симулятор…</small>
</div>
<div class="mbf" id="mbFull" hidden role="dialog" aria-modal="true" aria-labelledby="mbfTitle">
 <div class="mbf-card" id="mbfCard">
  <button class="mbf-x" id="mbfClose" type="button" aria-label="Закрыть">×</button>
  <div style="font-size:34px" aria-hidden="true">🔓</div>
  <h3 id="mbfTitle">Полный доступ</h3>
  <p id="mbfSub">Введите код команды, чтобы открыть все блоки MIRAS Beast:</p>
  <ul id="mbfList"><li>◠ дуги</li><li>〰 линия</li><li>⚡ одновременно</li><li>🧱 бортик</li><li>блоки со своей скоростью</li><li>мотор до упора</li></ul>
  <form id="mbfForm" novalidate autocomplete="off">
   <input class="vh" type="text" name="username" value="miras28-team" autocomplete="username" tabindex="-1" aria-hidden="true" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none">
   <label for="mbfCode" id="mbfLabel">Код полного доступа</label>
   <input id="mbfCode" type="password" autocomplete="current-password" spellcheck="false" autocapitalize="off" required>
   <button class="mbf-go" id="mbfGo" type="submit">Открыть полный доступ</button>
   <p class="mbf-msg" id="mbfMsg" role="alert"></p>
  </form>
  <p class="mbf-note" id="mbfNote">Полная версия зашифрована (AES-256). Код проверяется только в вашем браузере и нигде не сохраняется. Доступ действует, пока открыта вкладка. Проекты открытой и полной версии хранятся отдельно.</p>
 </div>
</div>
<script>
/* MIRAS Beast, открытая версия: окно приветствия и «🔓 Полный доступ».
   The code unlocks team.html (full Beast, AES-256-GCM). After the code is checked here,
   the derived key is handed to team.html for this tab only (sessionStorage, removed on read). */
(function(){
  "use strict";
  var $=function(i){return document.getElementById(i)};
  var T={
    ru:{w1:"Добро пожаловать в MIRAS Beast!",w2:"Открытая версия: базовые блоки и симулятор FLL",w3:"Загружаем блоки и симулятор…",btn:"Полный доступ",title:"Полный доступ",sub:"Введите код команды, чтобы открыть все блоки MIRAS Beast:",label:"Код полного доступа",go:"Открыть полный доступ",checking:"Проверяем…",opening:"Открываем…",wrong:"Неверный код",locked:"Слишком много попыток. Попробуйте через {s} с.",old:"Браузер слишком старый для полного доступа. Обновите Chrome, Edge, Safari или Firefox.",net:"Не удалось загрузить полную версию. Проверьте интернет.",note:"Полная версия зашифрована (AES-256). Код проверяется только в вашем браузере и нигде не сохраняется. Доступ действует, пока открыта вкладка. Проекты открытой и полной версии хранятся отдельно.",close:"Закрыть"},
    en:{w1:"Welcome to MIRAS Beast!",w2:"Open version: basic blocks and the FLL simulator",w3:"Loading blocks and the simulator…",btn:"Full access",title:"Full access",sub:"Enter the team code to unlock every MIRAS Beast block:",label:"Full-access code",go:"Unlock full access",checking:"Checking…",opening:"Opening…",wrong:"Wrong code",locked:"Too many attempts. Try again in {s} s.",old:"This browser is too old for full access. Please update Chrome, Edge, Safari or Firefox.",net:"Could not load the full version. Check your connection.",note:"The full version is encrypted (AES-256). The code is checked only in your browser and is never stored. Access lasts while this tab is open. Open and full versions keep separate projects.",close:"Close"},
    kz:{w1:"MIRAS Beast-ке қош келдіңіз!",w2:"Ашық нұсқа: негізгі блоктар және FLL симуляторы",w3:"Блоктар мен симулятор жүктелуде…",btn:"Толық қолжетімділік",title:"Толық қолжетімділік",sub:"MIRAS Beast-тің барлық блоктарын ашу үшін команда кодын енгізіңіз:",label:"Толық қолжетімділік коды",go:"Толық қолжетімділікті ашу",checking:"Тексерілуде…",opening:"Ашылуда…",wrong:"Код қате",locked:"Әрекет тым көп. {s} секундтан кейін қайталаңыз.",old:"Толық қолжетімділік үшін браузер тым ескі. Chrome, Edge, Safari немесе Firefox жаңартыңыз.",net:"Толық нұсқа жүктелмеді. Интернетті тексеріңіз.",note:"Толық нұсқа шифрланған (AES-256). Код тек сіздің браузеріңізде тексеріледі және еш жерде сақталмайды. Қолжетімділік қойынды ашық тұрғанша жұмыс істейді. Ашық және толық нұсқалардың жобалары бөлек сақталады.",close:"Жабу"}
  };
  var lang="ru";try{var sl=JSON.parse(localStorage.getItem("m28lang"));if(T[sl])lang=sl}catch(e){}
  var t=T[lang];
  $("mbW1").textContent=t.w1;$("mbW2").textContent=t.w2;$("mbW3").textContent=t.w3;$("fullBtnText").textContent=t.btn;
  $("mbfTitle").textContent=t.title;$("mbfSub").textContent=t.sub;$("mbfLabel").textContent=t.label;$("mbfGo").textContent=t.go;$("mbfNote").textContent=t.note;$("mbfClose").setAttribute("aria-label",t.close);

  /* welcome window: 2.5 s, then the open version */
  var w=$("mbWelcome"),reduce=window.matchMedia&&matchMedia("(prefers-reduced-motion: reduce)").matches;
  setTimeout(function(){w.classList.add("out");setTimeout(function(){w.remove()},600)},reduce?600:2500);

  /* full access */
  var TEAM="team.html",HK="m28beastKey",LK="m28gate";
  try{sessionStorage.removeItem(HK)}catch(e){}   /* never leave a key from an unfinished hand-over */
  function st(){try{return JSON.parse(localStorage.getItem(LK))||{n:0,u:0}}catch(e){return{n:0,u:0}}}
  function save(s){try{localStorage.setItem(LK,JSON.stringify(s))}catch(e){}}
  function wait(){return Math.max(0,Math.ceil((st().u-Date.now())/1000))}
  function msg(s,cls){var m=$("mbfMsg");m.textContent=s||"";m.className="mbf-msg"+(cls?" "+cls:"")}
  function b64d(s){var b=atob(s),u=new Uint8Array(b.length);for(var i=0;i<b.length;i++)u[i]=b.charCodeAt(i);return u}
  function b64e(buf){var u=new Uint8Array(buf),s="";for(var i=0;i<u.length;i++)s+=String.fromCharCode(u[i]);return btoa(s)}
  var tm=null,busy=false;
  function tick(){clearTimeout(tm);var s=wait();if(s>0){msg(t.locked.replace("{s}",s),"warn");$("mbfGo").disabled=true;tm=setTimeout(tick,1000)}else if(!busy){$("mbfGo").disabled=false;if($("mbfMsg").className.indexOf("warn")>=0)msg("")}}
  var lastFocus=null;
  function open(){lastFocus=document.activeElement;$("mbFull").hidden=false;msg("");tick();setTimeout(function(){$("mbfCode").focus()},30)}
  function close(){if(busy)return;$("mbFull").hidden=true;$("mbfCode").value="";if(lastFocus&&lastFocus.focus)lastFocus.focus()}
  $("fullBtn").addEventListener("click",open);
  (function reg(n){var ws=window.Blockly&&Blockly.getMainWorkspace&&Blockly.getMainWorkspace();
    if(ws&&ws.registerButtonCallback){ws.registerButtonCallback("mbFullAccess",open);return}
    if(n<200)setTimeout(function(){reg(n+1)},100)})(0);
  $("mbfClose").addEventListener("click",close);
  $("mbFull").addEventListener("click",function(e){if(e.target===$("mbFull"))close()});
  document.addEventListener("keydown",function(e){if(e.key==="Escape"&&!$("mbFull").hidden){e.stopPropagation();close()}},true);
  var supported=!!(window.crypto&&crypto.subtle&&window.TextEncoder&&window.fetch&&window.sessionStorage);
  $("mbfForm").addEventListener("submit",function(e){
    e.preventDefault();e.stopPropagation();
    if(!supported){msg(t.old);return}
    if(busy||wait()>0)return;
    var code=$("mbfCode").value;if(!code){$("mbfCode").focus();return}
    busy=true;var go=$("mbfGo");go.disabled=true;go.textContent=t.checking;msg("");
    var P=null,key=null;
    fetch(TEAM,{cache:"no-store",credentials:"same-origin"}).then(function(r){if(!r.ok)throw new Error("net");return r.text()},function(){throw new Error("net")})
    .then(function(html){
      var m=html.match(/<script type="application\\/json" id="payload">([\\s\\S]*?)<\\/script>/);if(!m)throw new Error("net");
      P=JSON.parse(m[1]);
      return crypto.subtle.importKey("raw",new TextEncoder().encode(code.normalize("NFC")),"PBKDF2",false,["deriveKey"]);
    })
    .then(function(base){return crypto.subtle.deriveKey({name:"PBKDF2",salt:b64d(P.salt),iterations:P.it,hash:"SHA-256"},base,{name:"AES-GCM",length:256},true,["decrypt"])})
    .then(function(k){key=k;return crypto.subtle.decrypt({name:"AES-GCM",iv:b64d(P.iv)},k,b64d(P.ct))})
    .then(function(){return crypto.subtle.exportKey("raw",key)})
    .then(function(raw){
      save({n:0,u:0});go.textContent=t.opening;
      sessionStorage.setItem(HK,JSON.stringify({k:b64e(raw),salt:P.salt,iv:P.iv,t:Date.now()}));
      location.href=TEAM;
    },function(err){
      busy=false;go.textContent=t.go;go.disabled=false;
      if(err&&err.message==="net"){msg(t.net);return}
      var s=st();s.n++;if(s.n>=5)s.u=Date.now()+Math.min(300,30*Math.pow(2,s.n-5))*1000;save(s);
      $("mbfCode").value="";$("mbfCode").focus();msg(t.wrong);
      var c=$("mbfCard");c.classList.remove("shake");void c.offsetWidth;c.classList.add("shake");tick();
    });
  });
})();
</script>`;
  return { button, css, html };
}

/* ---------------------------------------------------------------- CLI */
if (import.meta.url === `file://${process.argv[1]}`) {
  const [src, dest = 'beast.html'] = process.argv.slice(2);
  if (!src) fail('usage: node tools/build-free-beast.mjs <full MIRAS Beast .html> [beast.html]');
  const full = readFileSync(src, 'utf8');
  if (full.includes('id="payload"') && full.includes('PBKDF2')) fail('this is the encrypted team.html: give the original (unencrypted) Beast file');
  // the team logo for the welcome window comes from the site's own index.html
  const site = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const logo = (site.match(/id="logoimg" src="(data:image\/[a-z]+;base64,[^"]+)"/) || [])[1];
  if (!logo) fail('team logo not found in index.html');
  const { html, report } = buildFree(full, freeExtras(logo));
  writeFileSync(dest, html);
  console.log(`beast.html: ${(html.length / 1048576).toFixed(2)} MB`);
  console.log(`  removed: ${report.defs} block definitions, ${report.toolbox} toolbox entries, ${report.categories || 0} category, ${report.templates} templates, ${report.cases + report.appCases} generator branches`);
  for (const [k, v] of Object.entries(report.python)) console.log(`  ${k}: removed ${v.length} Python functions (${v.join(', ')})`);
}
