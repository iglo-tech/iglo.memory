// Open questions ask for a description, a procedure or a reason: "jak wygląda
// deploy X", "how do I rotate keys", "why …", "jakie są zasady …". A passage on
// the topic is the answer to them. Every other question is treated as asking
// for one specific value (which release, how much, the password), where an
// on-topic passage can still lack the asked fact. See docs/decisions.md
// ("Open questions: relax the lift rule").
//
// The match is on the opening words only and is deliberately narrow: a
// question it misses keeps the stricter rule, which can only abstain more.

// JavaScript `\b` is ASCII-only, so word ends are written out for Polish.
const END = '(?![\\p{L}\\p{N}_])';
// "jak długo", "how much": quantities are specific values, not open questions.
const PL_QUANTITY =
  '(?:długo|często|dużo|duż\\p{L}*|wiele|daleko|star\\p{L}*|szybko|bardzo|wysok\\p{L}*|drogo|głęboko|mał\\p{L}*)';
const EN_QUANTITY = '(?:much|many|long|large|big|often|old|fast|far|high|small|soon)';
const OPEN = [
  // jak wygląda / jak zrobić / jak się dostać; not "jak się nazywa" (a name).
  `^jak\\s+(?!${PL_QUANTITY}${END}|się\\s+nazyw)\\p{L}`,
  `^(?:czemu|dlaczego|po\\s+co)${END}`,
  `^jakie\\s+(?:są|mamy|ma|obowiązują)${END}`,
  `^how\\s+(?!${EN_QUANTITY}${END})(?:do|does|did|can|could|should|would|to|is|are|was|were)${END}`,
  `^why${END}`,
  `^what\\s+(?:are|were)${END}`,
  `^what\\s+(?:does|do|did)${END}.*(?<![\\p{L}\\p{N}_])look\\s+like${END}`,
  `^(?:opisz|wyjaśnij|describe|explain)${END}`,
].map((pattern) => new RegExp(pattern, 'u'));

export function isOpenQuestion(query: string): boolean {
  const text = query
    .normalize('NFC')
    .toLowerCase()
    .replace(/^[\s\p{P}]+/u, '');
  return OPEN.some((pattern) => pattern.test(text));
}
