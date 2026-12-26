import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PROJECT_GRAPH_CACHE_FILE, TECHNICAL_CONTEXT_DEFAULTS, prepareTechnicalContext } from '../../src/node/project-graph/technical-context.js';
import { focusGraphOf, formatTechnicalContext, technicalContextSummary } from '../../src/node/project-graph/technical-findings.js';
import { delegationTechnicalContext, technicalContextPhase } from '../../src/node/project-graph/delegation-step.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

const FILES = {
  'src/lib/pricing.js': [
    'export function computeTotal(items) {',
    '  return items.reduce((sum, item) => sum + item.price, 0);',
    '}',
    '',
  ].join('\n'),
  'src/lib/cart.js': [
    "import { computeTotal } from './pricing.js';",
    '',
    'export class Cart {',
    '  constructor() {',
    '    this.items = [];',
    '  }',
    '',
    '  total() {',
    '    return computeTotal(this.items);',
    '  }',
    '}',
    '',
  ].join('\n'),
  'scripts/report.mjs': [
    "import { Cart } from '../src/lib/cart.js';",
    '',
    'console.log(new Cart().total());',
    '',
  ].join('\n'),
  'test/pricing.test.js': [
    "import { computeTotal } from '../src/lib/pricing.js';",
    '',
    'computeTotal([]);',
    '',
  ].join('\n'),
};

const COMPLEX_DISCOUNT = [
  '',
  'export function discountFor(item, rules) {',
  '  let rate = 0;',
  '  for (let rule of rules) {',
  '    if (rule.sku === item.sku && rule.min <= item.count) rate = Math.max(rate, rule.rate);',
  '    else if (rule.category && rule.category === item.category) rate = rule.stack ? rate + rule.rate : rate;',
  '    else if (rule.any || (rule.after && rule.after < item.date) || (rule.before && rule.before > item.date)) rate += 0.01;',
  '    if (rate > 0.5 && !rule.cap) rate = 0.5;',
  '    else if (rate > 0.3 && rule.cap) rate = rule.cap > rate ? rate : rule.cap;',
  '  }',
  '  return item.price * (1 - rate);',
  '}',
  '',
].join('\n');

function gitIn(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

function writeFiles(root, files) {
  for (let [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

function cacheFiles(root) {
  return fs.readdirSync(root, { recursive: true }).filter(file => String(file).endsWith(PROJECT_GRAPH_CACHE_FILE));
}

describe('technical context step (Project Graph, model-free)', () => {
  let root;
  let baseSha;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'technical-context-'));
    writeFiles(root, FILES);
    gitIn(root, 'init', '-q');
    gitIn(root, 'add', '.');
    gitIn(root, 'commit', '-q', '-m', 'base');
    baseSha = gitIn(root, 'rev-parse', 'HEAD');
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('orients on the file scope at the working revision, records the commands and leaves no cache file', async () => {
    let record = await prepareTechnicalContext({
      phase: 'orient',
      checkout: root,
      entries: ['src/lib/pricing.js'],
      taskText: 'Change computeTotal',
    });
    assert.equal(record.error, null);
    assert.equal(record.revision.sha, baseSha);
    assert.equal(record.revision.dirty, false);
    assert.deepEqual(record.scope.dirs, ['src/lib']);
    assert.equal(record.refreshed, true);
    let commands = record.commands.map(item => item.command);
    assert.ok(commands.some(command => command.startsWith('skeleton src/lib')));
    assert.ok(commands.some(command => command.startsWith('git grep')));
    let symbols = record.orient.flatMap(dir => dir.symbols).map(symbol => symbol.name);
    assert.ok(symbols.includes('computeTotal'));
    let consumers = record.consumers.find(item => item.symbol === 'computeTotal');
    assert.ok(consumers.kinds.test >= 1);
    assert.ok(consumers.consumers.some(line => line.startsWith('src/lib/cart.js')));
    assert.deepEqual(cacheFiles(root), [], 'the cache stays in the step\'s temporary directory');

    let prompt = formatTechnicalContext(record);
    assert.match(prompt, new RegExp(`at revision ${baseSha.slice(0, 10)} \\(fresh\\)`));
    assert.match(prompt, /consumers of computeTotal/);
    assert.equal(focusGraphOf(record).revision, record.revision.key);
    assert.equal(technicalContextSummary(record).revision, record.revision.key);
  });

  it('reuses findings while the checkout is unchanged and refreshes them after a change', async () => {
    let first = await prepareTechnicalContext({
      phase: 'orient',
      checkout: root,
      entries: ['src/lib/cart.js'],
    });
    let reused = await prepareTechnicalContext({
      phase: 'orient',
      checkout: root,
      entries: ['src/lib/cart.js'],
      previous: first,
      runSession: () => assert.fail('an unchanged checkout must not run Project Graph again'),
    });
    assert.equal(reused.refreshed, false);
    assert.equal(reused.key, first.key);

    fs.appendFileSync(path.join(root, 'src/lib/cart.js'), '\nexport const CART_LIMIT = 10;\n');
    try {
      let refreshed = await prepareTechnicalContext({
        phase: 'orient',
        checkout: root,
        entries: ['src/lib/cart.js'],
        previous: first,
      });
      assert.equal(refreshed.refreshed, true);
      assert.equal(refreshed.revision.dirty, true);
      assert.equal(refreshed.staleRevision, first.revision.key);
      assert.notEqual(refreshed.key, first.key);
      assert.match(formatTechnicalContext(refreshed), /Refreshed: the previous findings were for/);
    } finally {
      gitIn(root, 'checkout', '--', 'src/lib/cart.js');
    }
  });

  it('checks the touched files after edits and verifies dead code leads against real consumers', async () => {
    fs.appendFileSync(path.join(root, 'src/lib/pricing.js'), COMPLEX_DISCOUNT);
    fs.writeFileSync(path.join(root, 'scripts/discounts.mjs'), "import { discountFor } from '../src/lib/pricing.js';\n\ndiscountFor({}, []);\n");
    try {
      let record = await prepareTechnicalContext({
        phase: 'check',
        checkout: root,
        baseRef: baseSha,
        policy: {
          ...TECHNICAL_CONTEXT_DEFAULTS,
          complexityMin: 5,
        },
      });
      assert.equal(record.error, null);
      assert.deepEqual(record.scope.files, ['scripts/discounts.mjs', 'src/lib/pricing.js']);
      let commands = record.commands.map(item => item.command);
      assert.ok(commands.some(command => command.startsWith('deadcode')));
      assert.ok(commands.some(command => command.startsWith('complexity')));
      assert.ok(commands.some(command => command.startsWith('similar')));
      assert.ok(record.check.complexity.some(item => item.name === 'discountFor'));
      // Project Graph reports the export unused (it does not read .mjs); its only consumer is a script.
      let lead = record.check.deadcode.find(item => item.name === 'discountFor');
      assert.equal(lead.verdict, 'used');
      assert.ok(lead.kinds.mjs >= 1);
      assert.deepEqual(cacheFiles(root), []);
      assert.match(formatTechnicalContext(record), /complexity \d+ \(\w+\) discountFor/);
    } finally {
      gitIn(root, 'checkout', '--', 'src/lib/pricing.js');
      fs.rmSync(path.join(root, 'scripts/discounts.mjs'));
    }
  });

  it('skips a checkout outside git and a run without file scope, keeping the working rules', async () => {
    let plain = fs.mkdtempSync(path.join(os.tmpdir(), 'technical-context-plain-'));
    try {
      let outside = await prepareTechnicalContext({ phase: 'orient', checkout: plain, entries: ['a.js'] });
      assert.equal(outside.skipped, 'not_a_git_checkout');
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
    let unreadable = await prepareTechnicalContext({ phase: 'check', checkout: root, changed: null });
    assert.match(formatTechnicalContext(unreadable), /not run, changed files of the card unreadable/);
    let unscoped = await prepareTechnicalContext({ phase: 'orient', checkout: root, entries: [] });
    assert.equal(unscoped.skipped, 'no_file_scope');
    assert.match(formatTechnicalContext(unscoped), /not run, no file scope/);
    assert.match(formatTechnicalContext(unscoped), /After editing, check the touched directories/);
  });

  it('runs the step for a board stage and records it on the run and the card', async () => {
    let stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'technical-context-board-'));
    let sg = new StateGraph({
      snapshotPath: path.join(stateDir, 'state.json'),
      walPath: path.join(stateDir, 'state.wal'),
      chatsDir: path.join(stateDir, 'chats'),
    });
    let calls = [];
    let clock = 1_000;
    let idSeq = 0;
    let service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: root,
      proxyManager: {
        requestFromChild: async (server, _method, payload) => {
          if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: 'ok' }] };
          calls.push({ server, args: payload.arguments });
          return {
            content: [{ type: 'text', text: 'Started task 00000001-0000-4000-8000-000000000000' }],
            structuredContent: {
              taskId: '00000001-0000-4000-8000-000000000000',
              routing: payload.arguments.route,
            },
          };
        },
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    try {
      service.ensureBoard();
      service.createOrUpdateCard({
        id: 'cart',
        title: 'Cap the cart',
        body: 'Limit Cart items.',
        columnId: 'ready',
        cwd: root,
        owner: 'backend-engineer',
        files: ['src/lib/cart.js'],
        acceptanceCriteria: ['Tests pass'],
        actor: 'test',
      });
      await service.orchestrateWorkItem({ cardId: 'cart', force: true });
      let delegated = calls.filter(call => call.server === 'agent-pool');
      assert.equal(delegated.length, 1, 'the step itself calls no agent');
      assert.match(delegated[0].args.prompt, /Technical context \(Project Graph, model-free\) at revision/);
      assert.equal(delegated[0].args.focus_graph.files[0], 'src/lib/cart.js');
      let run = Object.values(sg.get('workflowRuns')).find(item => item.cardId === 'cart');
      assert.equal(run.technicalContext.phase, 'orient');
      assert.equal(run.technicalContext.revision, `${baseSha}`);
      assert.ok(run.technicalContext.commands.some(command => command.startsWith('skeleton src/lib')));
      let card = service.getCard('cart');
      assert.equal(card.metadata.technicalContext.orient.revision.sha, baseSha);
      assert.deepEqual(cacheFiles(root), []);
    } finally {
      await sg.flushChatWrites();
      sg.flush();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('gives each stage the phase of the policy', () => {
    let policy = TECHNICAL_CONTEXT_DEFAULTS;
    assert.equal(technicalContextPhase(null, ['a.js'], policy), 'orient');
    assert.equal(technicalContextPhase(null, [], policy), null);
    assert.equal(technicalContextPhase('execute', [], policy), 'orient');
    assert.equal(technicalContextPhase('audit', [], policy), 'check');
    assert.equal(technicalContextPhase('publish', ['a.js'], policy), null);
    assert.equal(technicalContextPhase('execute', ['a.js'], { ...policy, enabled: false }), null);
  });

  it('adds the findings to the delegation prompt and passes the earlier record of the phase', async () => {
    let seen = null;
    let step = await delegationTechnicalContext({
      prompt: 'Do the work',
      cwd: root,
      stage: 'execute',
      files: ['src/lib/cart.js'],
    }, {
      previous: {
        orient: { key: 'earlier' },
      },
      policy: TECHNICAL_CONTEXT_DEFAULTS,
      prepare: async (input) => {
        seen = input;
        return prepareTechnicalContext(input);
      },
    });
    assert.equal(seen.phase, 'orient');
    assert.deepEqual(seen.previous, { key: 'earlier' });
    assert.ok(step.prompt.startsWith('Do the work\n\nTechnical context (Project Graph, model-free)'));
    assert.ok(step.focusGraph.symbols.some(symbol => symbol.name === 'Cart'));
    let off = await delegationTechnicalContext({
      prompt: 'Do the work',
      cwd: root,
      stage: 'execute',
      context_mode: 'off',
    }, {
      policy: TECHNICAL_CONTEXT_DEFAULTS,
      prepare: () => assert.fail('context mode off runs no step'),
    });
    assert.equal(off.record, null);
    assert.equal(off.prompt, 'Do the work');
  });
});
