// Open questions ask for a description, a procedure or a reason: "jak wygląda
// deploy X", "how do I rotate keys", "why …", "jakie są zasady …". A passage on
// the topic is the answer to them. Permission questions ask whether something
// is allowed or expected: "czy wolno mi X", "czy mogę X", "can I X", "should
// I X". The rule or policy on X answers them, though it seldom says "yes" or
// "no" in the asked words. Every other question is treated as asking for one
// specific value (which release, how much, the password), where an on-topic
// passage can still lack the asked fact. See docs/decisions.md ("Open
// questions: relax the lift rule" and "Permission questions").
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
const PL_VALUE_NOUN = `(?:(?:nasze|twoje)\\s+)?(?:(?:hasl|klucz|token|adres|port|wersj|cen|koszt|numer|limit|dat|termin|login|pin)(?:a|e|i|o|u|y|ow|em)?${END}|ip${END}|dane\\s+logowania)`;
// One modifier may come first: "what are our API keys".
const EN_VALUE_NOUN = `(?:(?:the|our|its|their)\\s+)?(?:\\p{L}+\\s+)?(?:credential|password|key|token|ip|address|port|version|price|cost|number|limit|date|deadline|pin)(?:e?s)?${END}`;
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

// A permission question is a modal and then a verb: "czy wolno mi X-ować",
// "czy mogę X-ować", "czy można", "czy powinienem", "czy trzeba", "czy muszę",
// "czy mam X-ować"; "can I X", "should we X", "am I allowed to X", "is it ok
// to X", "do I need to X". Polish needs an infinitive (it ends in -ć) after at
// most two short words ("mi", "sam", "się"). Not permission questions:
// - a modal with a noun: "czy mam hasło", "czy mamy klucz", "do I need the key";
// - a verb with a value noun: "czy trzeba podać PIN", "can I get the password",
//   "should I use port 5432" (the same value nouns as above);
// - third person: "czy może to być DNS";
// - a yes/no question about a fact: "czy lumo.notes ma telemetrię".
const PL_MODAL =
  '(?:wolno|mozna|moge|mozemy|mam|mamy|musze|musimy|trzeba|nalezy|powinien\\p{L}*|powinn\\p{L}*)';
const PL_FILLER = '(?:mi|nam|sie|sam|sama|sami|samemu|tez|juz|jeszcze|teraz)';
const PL_PERMISSION = `^czy\\s+${PL_MODAL}(?:\\s+${PL_FILLER}){0,2}\\s+\\p{L}+c${END}(?!\\s+(?:\\p{L}+\\s+)?${PL_VALUE_NOUN})`;
const EN_PERMISSION = `^(?:(?:can|may|must|should|shall)\\s+(?:i|we)|(?:am\\s+i|are\\s+we)\\s+(?:allowed|permitted|supposed)\\s+to|is\\s+it\\s+(?:ok|okay|fine|allowed|safe)\\s+to|do\\s+(?:i|we)\\s+(?:need|have)\\s+to)\\s+\\p{L}+${END}(?!\\s+${EN_VALUE_NOUN})`;
const PERMISSION = [PL_PERMISSION, EN_PERMISSION].map((pattern) => new RegExp(pattern, 'u'));

export type QuestionKind = 'open' | 'permission' | 'specific';

export function questionKind(query: string): QuestionKind {
  const text = query
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/ł/gu, 'l')
    .replace(/^[\s\p{P}]+/u, '');
  if (OPEN.some((pattern) => pattern.test(text))) return 'open';
  if (PERMISSION.some((pattern) => pattern.test(text))) return 'permission';
  return 'specific';
}

export function isOpenQuestion(query: string): boolean {
  return questionKind(query) === 'open';
}
