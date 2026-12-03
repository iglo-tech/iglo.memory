import { expect, test } from 'bun:test';
import { isOpenQuestion, questionKind } from '@/src/question';

test('open questions ask for a description, a procedure or a reason', () => {
  for (const query of [
    'jak wygląda deploy lumo.dev',
    'Jak się dostać do panelu?',
    'jak zrobić rollback',
    'czemu nie robimy cache',
    'dlaczego wybraliśmy SQLite',
    'po co jest kolejka',
    'jakie są zasady pisania changelogów',
    '  „jakie mamy reguły review',
    'How do I rotate the token?',
    'how does the importer handle duplicates',
    'Why is the cache per worktree?',
    'What are the release steps?',
    'What does the onboarding flow look like?',
    'opisz proces wydania',
    'Explain the sync model',
    'jak malować ściany',
    'jak startować usługę',
    'jak wyglada deploy bez polskich znakow',
    'jakie obowiązują zasady review',
    'jakie są kluczowe decyzje',
    'How could I speed up imports?',
    'how should we name branches',
    'How would the cache behave offline?',
    'How is the snapshot published?',
    'how are worktrees isolated',
    'How was the index rebuilt?',
    'How were the limits chosen?',
  ])
    expect({ query, kind: questionKind(query) }).toEqual({ query, kind: 'open' });
});

test('questions for one specific value keep the strict rule', () => {
  for (const query of [
    'jak długo trzymamy logi',
    'jak często leci backup',
    'jak dużo kosztuje hosting',
    'jak się nazywa serwer bazy',
    'jaki jest port panelu',
    'jakie jest hasło do bazy',
    'ile kosztuje plan Pro',
    'kiedy wygasa certyfikat',
    'który model używamy do embeddingów',
    'co Ola mówiła o licencjach',
    'How much memory does the worker need?',
    'How long do sessions stay valid?',
    'Which release added the flag?',
    'What is the default timeout?',
    'What does the flag change?',
    'jakość deployu',
    'jakiego portu używa',
    'whyever not',
    'jak dlugo trzymamy logi',
    'jak czesto leci backup',
    'jak duzo kosztuje hosting',
    'jak malo miejsca zostalo',
    'jak sie nazywa serwer bazy',
    'jak nazywa się serwer',
    'jak brzmi hasło do bazy',
    'jak ma na imię nowy klient',
    'jakie ma IP serwer',
    'jakie ma add-ony panel',
    'jakie są hasła do stagingu',
    'jakie sa porty uslug',
    'jakie mamy klucze API',
    'What are the credentials for staging?',
    'what are our API keys',
    'What were the release dates?',
    '',
    // Yes/no questions about a fact, not about what is allowed.
    'czy lumo.notes ma telemetrię',
    'czy backup działa',
    'czy Ola może pracować w weekendy',
    'czymś innym',
    'Is the panel public?',
    'Does the CLI need a key?',
    'Can the worker run offline?',
    'canIdeploy',
    // A modal with a noun, a verb with a value noun, or third person.
    'czy mam hasło do X',
    'czy mam dostęp do bazy',
    'czy mamy klucz API do Stripe',
    'czy trzeba podać PIN',
    'czy może to być DNS',
    'czy agent może tagować wydania',
    'czy mogę zmienić hasło do panelu',
    'czy potrzebuję klucza',
    'can I get the password',
    'do I need the API key',
    'should I use port 5432',
    'can we see our API keys',
  ])
    expect({ query, kind: questionKind(query) }).toEqual({ query, kind: 'specific' });
});

test('permission questions ask whether something is allowed or expected', () => {
  for (const query of [
    'czy wolno mi deployować lumo.dev',
    'Czy mogę sam zrobić release?',
    'czy moge dodac uzytkownika do bazy',
    'czy można pushować w piątek',
    'czy powinienem squashować commity',
    'czy powinnam pytać przed publikacją',
    'czy trzeba aktualizować changelog',
    'czy muszę podpisywać CLA',
    'czy mam pisać testy do skryptów',
    'czy należy archiwizować notatki',
    'czy możemy zmienić nazwę projektu',
    'czy wolno nam teraz restartować serwer',
    'Can I run the migration myself?',
    'may we publish the post',
    'Should I rebase before merging?',
    'must we sign the CLA',
    'Am I allowed to rename the repo?',
    'are we supposed to ask first',
    'Is it ok to skip the changelog?',
    'is it okay to restart the container',
    'Do I need to update the docs?',
    'do we have to run migrations by hand',
  ])
    expect({ query, kind: questionKind(query) }).toEqual({ query, kind: 'permission' });
  // isOpenQuestion keeps its meaning: open questions only.
  expect(isOpenQuestion('czy wolno mi deployować lumo.dev')).toBe(false);
  expect(isOpenQuestion('jak wygląda deploy')).toBe(true);
});
