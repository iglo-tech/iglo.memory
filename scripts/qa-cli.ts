// Controlled transport fixture through the real CLI entry point. Never installed
// in the product launcher; the production endpoint remains fixed to OpenRouter.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { sha256 } from '@/src/chunks';
// Physical path: macOS /tmp is a symlink, and credential storage rejects symlinked ancestors.
const temp = mkdtempSync(join(realpathSync('/tmp'), 'iglo-cli-qa-'));
try {
  const root = join(temp, 'repo');
  const home = join(temp, 'home');
  mkdirSync(home);
  mkdirSync(join(root, '.git/objects'), { recursive: true });
  mkdirSync(join(root, '.git/refs'));
  await Bun.write(join(root, '.git/HEAD'), 'ref: refs/heads/main\n');
  const log = join(temp, 'requests.jsonl');
  const preload = join(temp, 'transport.ts');
  const config = join(temp, 'trusted.toml');
  await Bun.write(config, '');
  await Bun.write(log, '');
  await Bun.write(
    preload,
    `const log=Bun.file(${JSON.stringify(log)});
  globalThis.fetch=Object.assign(async(url,init)=>{
    if(String(url)==='https://openrouter.ai/api/v1/rerank') {
      const body=JSON.parse(init.body);
      if(body.query.includes('FAIL_RERANK'))return new Response('DUMMY_PROVIDER_SECRET',{status:503});
      if(body.query.includes('REJECT_RERANK'))return new Response('DUMMY_PROVIDER_SECRET',{status:400});
      if(body.top_n!==body.documents.length)throw new Error('incomplete rerank');
      return Response.json({model:'rerank-2.5',results:body.documents.map((text,index)=>({index,relevance_score:body.query==='unknown answer'?0:text.includes('rotation')?1:0.1,document:{text}})).reverse()});
    }
    // Query expansion is off (EXPANSION_ENABLED): any expansion request fails the search.
    if(String(url)==='https://openrouter.ai/api/v1/chat/completions')return new Response('DUMMY_PROVIDER_SECRET',{status:400});
    if(String(url)!=='https://openrouter.ai/api/v1/embeddings')throw new Error('unexpected endpoint');
    const body=JSON.parse(init.body);await Bun.write(log,(await log.text())+JSON.stringify({model:body.model,inputs:body.input.length,kind:body.input[0].startsWith('Context: ')?'documents':'query'})+'\\n');
    if(body.input.some(text=>text.includes('FAIL_PROVIDER')))return new Response('DUMMY_PROVIDER_SECRET',{status:400});
    return Response.json({data:body.input.map((text,index)=>({index,embedding:Array.from({length:4096},(_,i)=>i===(text.toLowerCase().includes('token')?0:1)?1:0)})).reverse()});
  },{preconnect:()=>{}});`,
  );
  // get must make no network call at all: this transport records and rejects every fetch.
  const fetchLog = join(temp, 'get-fetches.log');
  const offline = join(temp, 'offline.ts');
  await Bun.write(fetchLog, '');
  await Bun.write(
    offline,
    `const log=Bun.file(${JSON.stringify(fetchLog)});
  globalThis.fetch=Object.assign(async(url)=>{
    await Bun.write(log,(await log.text())+String(url)+'\\n');
    throw new Error('unexpected fetch');
  },{preconnect:()=>{}});`,
  );
  const cli = resolve('src/cli.ts');
  async function run(args: string[], success = true, transport = preload) {
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '--no-install',
        `--config=${config}`,
        '--preload',
        transport,
        cli,
        ...args,
      ],
      {
        cwd: root,
        // The paid-call cache stays inside the fixture: the transport is a stub.
        env: {
          ...process.env,
          HOME: home,
          IGLO_MEMORY_CACHE_DIR: join(home, 'paid-cache'),
          OPENROUTER_API_KEY: 'dummy-key',
          PATH: '/nonexistent',
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (
      (exit === 0) !== success ||
      (stdout + stderr).includes('DUMMY_PROVIDER_SECRET') ||
      (stdout + stderr).includes('dummy-key')
    )
      throw new Error('CLI result mismatch ' + JSON.stringify({ args, exit, stdout, stderr }));
    return JSON.parse(stdout);
  }
  const store = join(root, '.agent/memory-vectors');
  const vectorFiles = () =>
    (readdirSync(store, { recursive: true }) as string[]).filter((name) => name.endsWith('.f32'));
  // The committed store's paths and bytes.
  const storeState = () =>
    sha256(
      (readdirSync(store, { recursive: true }) as string[])
        .sort()
        .map((name) => {
          const path = join(store, name);
          return statSync(path).isFile() ? name + ':' + sha256(readFileSync(path)) : name;
        })
        .join('\n'),
    );
  await run(['init']);
  const file = join(root, '.agent/knowledge/auth.md');
  await Bun.write(file, '# Authentication\nRefresh token rotation.\n\n# Delivery\nDeploy via CI.');
  const sourceHash = sha256(await Bun.file(file).bytes());
  const first = await run(['prepare']);
  if (first.embeddedVectors !== 2) throw new Error('initial batch');
  const repeat = await run(['prepare']);
  if (repeat.embeddedVectors !== 0) throw new Error('unexpected document request');
  const query = await run(['search', 'token renewal']);
  if (query.results[0]?.heading !== 'Authentication') throw new Error('ranking');
  // Expansion is off: no expansion request is sent (the stub would fail it).
  if (query.expansion?.status !== 'off') throw new Error('expansion off');
  if (sha256(await Bun.file(file).bytes()) !== sourceHash) throw new Error('source mutation');
  // --path scopes the search to a repository-relative prefix; -n cuts the list.
  const scoped = await run(['search', '--path', '.agent/knowledge/', '-n', '1', 'token renewal']);
  if (
    scoped.results?.length !== 1 ||
    scoped.results[0].heading !== 'Authentication' ||
    scoped.paths?.join() !== '.agent/knowledge'
  )
    throw new Error('scoped search');
  if ('paths' in query) throw new Error('unscoped search names a scope');
  const unmatched = await run(['search', '--path', '.agent/decisions', 'token renewal'], false);
  if (unmatched.error?.code !== 'PATH_NOT_FOUND') throw new Error('unmatched scope');
  const typo = await run(
    ['search', '--path', '.agent/knowledge', '--path', '.agent/Knowledge', 'token renewal'],
    false,
  );
  if (typo.error?.code !== 'PATH_NOT_FOUND' || typo.error.paths?.join() !== '.agent/Knowledge')
    throw new Error('one unmatched prefix among several');
  const outside = await run(['search', '--path', '../outside', 'token renewal'], false);
  if (outside.error?.code !== 'ARGUMENT_INVALID') throw new Error('scope outside the repository');
  await run(['search', 'token version 1.2.3 value -1 timeout:5']);
  if ((await run(['search', 'unknown answer'])).results.length !== 0) throw new Error('abstention');
  // A transient rerank failure degrades the search: unreranked results, marked.
  const rerankFailure = await run(['search', 'FAIL_RERANK token']);
  if (
    rerankFailure.degraded?.[0]?.code !== 'PROVIDER_UNAVAILABLE' ||
    rerankFailure.degraded[0].effect !== 'unreranked' ||
    rerankFailure.confidence !== 'unrated' ||
    !rerankFailure.results?.length
  )
    throw new Error('rerank failure');
  // One a retry cannot fix still fails it.
  const rerankRejected = await run(['search', 'REJECT_RERANK token'], false);
  if (rerankRejected.error?.code !== 'RERANK_FAILED' || rerankRejected.results !== undefined)
    throw new Error('rerank rejection');
  // Only prepare writes the committed store: a failed search or prepare leaves it as it was.
  const prior = storeState();
  const failure = await run(['search', 'FAIL_PROVIDER token'], false);
  if (failure.error?.code !== 'EMBEDDING_FAILED' || failure.results !== undefined)
    throw new Error('search failure contract');
  if (storeState() !== prior) throw new Error('search mutation');
  await Bun.write(file, '# Authentication\nFAIL_PROVIDER token');
  await run(['prepare'], false);
  if (storeState() !== prior) throw new Error('failed prepare wrote the store');
  await Bun.write(file, '# Authentication\nRefresh token rotation.\n\n# Delivery\nDeploy via CI.');
  // A note the store lacks is embedded on the fly into the user cache, never the repository.
  const added = join(root, '.agent/knowledge/budget.md');
  await Bun.write(added, '# Budget\nToken budget per month.');
  const stale = await run(['search', 'token']);
  if (stale.stale !== true || stale.index?.autoEmbedded !== 1 || stale.index.unembedded !== 0)
    throw new Error('stale search');
  if (!stale.results.some((result: { heading: string }) => result.heading === 'Authentication'))
    throw new Error('stale search results');
  if (storeState() !== prior) throw new Error('auto-embedding wrote the store');
  // get scans the notes only: no credential use and no request of any kind.
  const requestsBeforeGet = await Bun.file(log).text();
  const authentication = stale.results.find(
    (result: { heading: string }) => result.heading === 'Authentication',
  );
  const passage = await run(['get', authentication.passageId], true, offline);
  if (passage.passages?.[0]?.text !== '# Authentication\nRefresh token rotation.\n\n')
    throw new Error('get text');
  const missing = await run(['get', 'sha256:' + '0'.repeat(64)], false, offline);
  if (missing.error?.code !== 'PASSAGE_NOT_FOUND') throw new Error('get unknown id');
  if ((await Bun.file(log).text()) !== requestsBeforeGet) throw new Error('get request');
  if ((await Bun.file(fetchLog).text()) !== '') throw new Error('get fetch');
  const status = await run(['status']);
  if (status.documents !== 2) throw new Error('status documents');
  if (status.stale !== true || status.index?.unembedded !== 1 || status.index.vectors !== 2)
    throw new Error('stale hint');
  if (status.layout !== 'v1' || status.lexicalProfile !== 'identifier-bm25-v1')
    throw new Error('status provenance missing');
  if (status.sourceWalk !== (process.platform === 'linux' ? 'descriptor' : 'path'))
    throw new Error('status source walk');
  if (storeState() !== prior) throw new Error('status mutation');
  const beforeGc = await run(['gc']);
  if (beforeGc.removed !== 0) throw new Error('active deletion');
  rmSync(file);
  rmSync(added);
  // A deleted passage is gone for get too: it reads the notes as they are now.
  const deleted = await run(['get', authentication.passageId], false, offline);
  if (deleted.error?.code !== 'PASSAGE_NOT_FOUND') throw new Error('get deleted passage');
  const empty = await run(['prepare']);
  if (empty.chunks !== 0 || empty.removed !== 2) throw new Error('orphan cleanup');
  const garbage = await run(['gc']);
  if (garbage.removed !== 0) throw new Error('gc after prepare');
  const emptySearch = await run(['search', 'token']);
  if (emptySearch.results.length !== 0) throw new Error('empty search');
  console.log(
    JSON.stringify({
      scenario: 'real source CLI with trusted controlled transport',
      result: 'PASS',
      requests: (await Bun.file(log).text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      searchFailureNoPartialResults: 'PASS',
      sourcePreservation: 'PASS',
      failedRefreshPreservation: 'PASS',
      staleSearchWithoutRepositoryWrites: 'PASS',
      offlineGet: 'PASS',
      gcAuthority: 'PASS',
      remainingVectors: vectorFiles().length,
      cleanup: 'fixtures removed on exit',
    }),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
