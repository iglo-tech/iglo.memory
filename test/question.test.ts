import { expect, test } from 'bun:test';
import { isOpenQuestion } from '@/src/question';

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
  ])
    expect({ query, open: isOpenQuestion(query) }).toEqual({ query, open: true });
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
    '',
  ])
    expect({ query, open: isOpenQuestion(query) }).toEqual({ query, open: false });
});
