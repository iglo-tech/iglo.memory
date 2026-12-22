/**
 * One self-contained HTML page for labelling answers. It works from a file,
 * sends nothing, keeps progress in the browser and saves the labels as JSON.
 * It never receives an arm, a slice or a scorer verdict.
 */
import { GUIDELINES, isNotInNotes, type Verdict } from '@/scripts/retrieval-eval/answer-scoring';

export type PageItem = {
  id: string;
  question: string;
  reference: string;
  answer: string;
  /** Only on the page where A and B settle their disagreements. */
  earlier?: { A: Verdict; B: Verdict };
};

const script = `
const data = JSON.parse(document.getElementById('data').textContent);
const $ = (id) => document.getElementById(id);
const consensus = data.items.some((item) => item.earlier);
let who = consensus ? 'consensus' : null;
let labels = {};
let at = 0;
const storageKey = () => 'answer-labels/' + data.calibration + '/' + who + (consensus ? '/' + data.settles : '');
const read = () => { try { return JSON.parse(localStorage.getItem(storageKey())) || {}; } catch { return {}; } };
const keep = () => { try { localStorage.setItem(storageKey(), JSON.stringify(labels)); } catch { $('warning').hidden = false; } };
const done = () => data.items.filter((item) => labels[item.id]).length;
function show() {
  const item = data.items[at];
  const label = labels[item.id];
  $('question').textContent = item.question;
  $('reference').textContent = item.reference;
  $('answer').textContent = item.answer;
  $('earlier').hidden = !item.earlier;
  if (item.earlier) $('earlier').textContent = 'A said ' + item.earlier.A + ', B said ' + item.earlier.B + '.';
  $('position').textContent = item.id + ' · ' + (at + 1) + ' of ' + data.items.length + ' · ' + done() + ' labelled';
  for (const button of document.querySelectorAll('[data-verdict]')) {
    button.disabled = button.dataset.verdict === 'correct' && item.unanswerable;
    button.setAttribute('aria-pressed', String(label?.verdict === button.dataset.verdict));
  }
  $('doubt').checked = Boolean(label?.referenceDoubtful);
  $('doubt').disabled = !label;
  $('previous').disabled = at === 0;
  $('next').disabled = at === data.items.length - 1;
  $('save').disabled = done() < data.items.length;
}
function choose(verdict) {
  const item = data.items[at];
  if (verdict === 'correct' && item.unanswerable) return;
  labels[item.id] = { verdict, referenceDoubtful: labels[item.id]?.referenceDoubtful ?? false };
  keep();
  if (at < data.items.length - 1) at++;
  show();
}
function move(step) {
  at = Math.min(data.items.length - 1, Math.max(0, at + step));
  show();
}
function start(name) {
  who = name;
  labels = read();
  const open = data.items.findIndex((item) => !labels[item.id]);
  at = open < 0 ? 0 : open;
  $('start').hidden = true;
  $('work').hidden = false;
  show();
}
for (const button of document.querySelectorAll('[data-who]')) button.onclick = () => start(button.dataset.who);
for (const button of document.querySelectorAll('[data-verdict]')) button.onclick = () => choose(button.dataset.verdict);
$('previous').onclick = () => move(-1);
$('next').onclick = () => move(1);
$('doubt').onchange = () => {
  labels[data.items[at].id].referenceDoubtful = $('doubt').checked;
  keep();
};
$('save').onclick = () => {
  const file = { version: 1, kind: 'human-labels', calibration: data.calibration, labeller: who, settles: data.settles, labels };
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2) + '\\n'], { type: 'application/json' }));
  link.download = 'labels-' + who + '.json';
  link.click();
};
document.onkeydown = (event) => {
  if ($('work').hidden || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
  const verdict = { 1: 'correct', 2: 'incorrect', 3: 'abstained' }[event.key];
  if (verdict) choose(verdict);
  else if (event.key === 'ArrowLeft') move(-1);
  else if (event.key === 'ArrowRight') move(1);
};
if (consensus) start('consensus');
`;
const style = `
:root { color-scheme: light dark; }
body { font: 17px/1.5 system-ui, sans-serif; max-width: 46rem; margin: 0 auto; padding: 1rem; }
h1 { font-size: 1.3rem; }
h2 { font-size: .85rem; margin: 1.2rem 0 .2rem; opacity: .7; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
.box { border: 1px solid #8886; border-radius: 8px; padding: .7rem .9rem; }
.row { display: flex; flex-wrap: wrap; gap: .5rem; margin: 1.2rem 0; }
button { font: inherit; padding: .5rem .9rem; border-radius: 8px; border: 1px solid #888; cursor: pointer; }
button:disabled { opacity: .4; cursor: default; }
button[aria-pressed=true] { background: #1a5fb4; color: #fff; }
li { margin: .3rem 0; }
`;
const escape = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** `calibration`: `calibrationId`, which ties the labels to the set and the rules. `settles`: the fingerprint of the two label files whose disagreements the page is for. */
export function labelPage(calibration: string, items: PageItem[], settles?: string) {
  // `<` is the only character that could end the script element early.
  const data = JSON.stringify({
    calibration,
    settles,
    items: items.map(({ id, question, reference, answer, earlier }) => ({
      id,
      question,
      reference,
      answer,
      earlier,
      unanswerable: isNotInNotes(reference),
    })),
  }).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Answer labelling</title>
<style>${style}</style>
<h1>Answer labelling</h1>
<details open>
<summary>How to label</summary>
<ul>
${GUIDELINES.map((line) => `<li>${escape(line)}</li>`).join('\n')}
${
  items.some((item) => item.earlier)
    ? '<li>A and B labelled these items differently. Settle each one together, without asking an AI model.</li>'
    : '<li>The questions and answers are in Polish and English, so you need to read both.</li>\n<li>Work alone: do not discuss an item, look up who wrote an answer or ask an AI model.</li>'
}
<li>If you think the reference is wrong, label against it anyway and tick the box.</li>
</ul>
</details>
<div id="start">
<p>Which labeller are you?</p>
<div class="row"><button data-who="A">Labeller A</button><button data-who="B">Labeller B</button></div>
</div>
<main id="work" hidden>
<p id="position"></p>
<h2>Question</h2><p id="question" class="text"></p>
<h2>Reference</h2><p id="reference" class="text box"></p>
<h2>Answer to label</h2><p id="answer" class="text box"></p>
<p id="earlier" hidden></p>
<div class="row">
<button data-verdict="correct">1 Correct</button>
<button data-verdict="incorrect">2 Incorrect</button>
<button data-verdict="abstained">3 Abstained</button>
</div>
<label><input type="checkbox" id="doubt"> The reference looks wrong</label>
<div class="row">
<button id="previous">← Previous</button><button id="next">Next →</button>
<button id="save">Save labels</button>
</div>
<p id="warning" hidden>This browser does not keep your progress. Label everything in one go, then save.</p>
</main>
<script type="application/json" id="data">${data}</script>
<script>${script}</script>
</html>
`;
}
