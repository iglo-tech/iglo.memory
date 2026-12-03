// Open questions ask for a description, a procedure or a reason: "jak wygląda
// deploy X", "how do I rotate keys", "why …", "jakie są zasady …". A passage on
// the topic is the answer to them. Every other question is treated as asking
// for one specific value (which release, how much, the password), where an
// on-topic passage can still lack the asked fact. See docs/decisions.md
// ("Open questions: relax the lift rule").
//
// The match is on the opening words only and is deliberately narrow: a
// question it misses keeps the stricter rule, which can only abstain more.
// Diacritics are removed first (ł becomes l), so "jak dlugo" matches as
// "jak długo" does, and every pattern below is written without them.

// JavaScript `\b` is ASCII-only, so word ends are written out.
const END = '(?![\\p{L}\\p{N}_])';
// "jak długo", "how much": quantities are specific values, not open questions.
const PL_QUANTITY =
  '(?:dlugo|czesto|duzo|duz\\p{L}*|wiele|daleko|star(?:y|a|e|ych|szy|sza|sze)|szybko|bardzo|wysok\\p{L}*|drogo|gleboko|malo|mal(?:y|a|e|ych|ym))';
// "jak się nazywa", "jak nazywa się", "jak brzmi hasło", "jak ma na imię":
// a name or a literal value.
const PL_VALUE_FORM = '(?:(?:sie\\s+)?nazyw|brzmi|ma(?:ja)?\\s+na\\s+imie)';
const EN_QUANTITY = '(?:much|many|long|large|big|often|old|fast|far|high|small|soon)';
// "jakie są hasła", "what are the credentials": a plural question for values.
const PL_VALUE_NOUN = `(?:(?:nasze|twoje)\\s+)?(?:(?:hasl|klucz|token|adres|port|wersj|cen|koszt|numer|limit|dat|termin|login)(?:a|e|i|o|u|y|ow|em)?${END}|ip${END}|dane\\s+logowania)`;
// One modifier may come first: "what are our API keys".
const EN_VALUE_NOUN = `(?:(?:the|our|its|their)\\s+)?(?:\\p{L}+\\s+)?(?:credential|password|key|token|ip|address|port|version|price|cost|number|limit|date|deadline)(?:e?s)?${END}`;
const OPEN = [
  // jak wygląda / jak zrobić / jak się dostać.
  `^jak\\s+(?!${PL_QUANTITY}${END}|${PL_VALUE_FORM})\\p{L}`,
  `^(?:czemu|dlaczego|po\\s+co)${END}`,
  `^jakie\\s+(?:sa|mamy|obowiazuja)${END}(?!\\s+${PL_VALUE_NOUN})`,
  `^how\\s+(?!${EN_QUANTITY}${END})(?:do|does|did|can|could|should|would|to|is|are|was|were)${END}`,
  `^why${END}`,
  `^what\\s+(?:are|were)${END}(?!\\s+${EN_VALUE_NOUN})`,
  `^what\\s+(?:does|do|did)${END}.*(?<![\\p{L}\\p{N}_])look\\s+like${END}`,
  `^(?:opisz|wyjasnij|describe|explain)${END}`,
].map((pattern) => new RegExp(pattern, 'u'));

export function isOpenQuestion(query: string): boolean {
  const text = query
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/ł/gu, 'l')
    .replace(/^[\s\p{P}]+/u, '');
  return OPEN.some((pattern) => pattern.test(text));
}
