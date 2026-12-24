// One Project Graph session for one context step, run as its own process in the card's checkout
// (`node graph-session.js <request.json>`, cwd = checkout). It calls the bundled project-graph-mcp
// modules, the same code as its CLI. `usages`, `deps` and `expand` get the scanned directory explicitly:
// without a path project-graph-mcp resolves them against the workspace's last skeleton path, which
// another scan may have replaced. Nothing here calls a model.
//
// Request (JSON file): { packageDir, root, outputPath, orient?: { dirs, files, expand, maxSymbols },
// check?: { dirs, files, complexityMin, similarThreshold } }; dirs and files are relative to root.
// The result goes to outputPath, because project-graph writes diagnostics to the console.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectFocusImports, collectFocusSymbols, collectFocusWeb, focusFilesIn } from './skeleton-focus.js';

let request = JSON.parse(fs.readFileSync(process.argv[2], 'utf-8'));
let load = (relative) => import(pathToFileURL(path.join(request.packageDir, relative)).href);
let commands = [];

async function timed(command, run) {
  let started = Date.now();
  try {
    let value = await run();
    commands.push({
      command,
      ms: Date.now() - started,
      ok: true,
    });
    return value;
  } catch (error) {
    commands.push({
      command,
      ms: Date.now() - started,
      ok: false,
      error: String(error?.message ?? error).slice(0, 300),
    });
    return null;
  }
}

function prefixed(dir, file) {
  return dir === '.' || !file ? file : `${dir}/${file}`;
}

async function orient({ dirs = [], files = [], expand: wanted = [], maxSymbols = 12 }) {
  let tools = await load('src/mcp/tools.js');
  let wantedNames = new Set(wanted);
  let result = [];
  let budget = maxSymbols;
  for (let dir of dirs) {
    let scanned = path.join(request.root, dir);
    let skeleton = await timed(`skeleton ${dir}`, () => tools.getSkeleton(scanned, ['imports', 'web']));
    if (!skeleton) continue;
    let focus = focusFilesIn(dir, files);
    let symbols = collectFocusSymbols(skeleton, focus, Math.max(0, budget));
    budget -= symbols.length;
    let dependencies = [];
    let usages = [];
    for (let symbol of symbols) {
      let found = await timed(`usages ${symbol.name}`, () => tools.usages(symbol.name, scanned));
      if (Array.isArray(found)) {
        usages.push({
          symbol: symbol.name,
          callers: found.slice(0, 8).map(item => `${prefixed(dir, item.file)}:${item.line}`),
        });
      }
      let deps = await timed(`deps ${symbol.id}`, () => tools.deps(symbol.id, scanned));
      if (deps && !deps.error) {
        dependencies.push({
          symbol: symbol.id,
          imports: deps.imports || [],
          usedBy: deps.usedBy || [],
          calls: deps.calls || [],
          files: deps.files || [],
          elements: deps.elements || [],
          web: deps.web || null,
        });
      }
    }
    let expanded = [];
    for (let symbol of symbols.filter(item => wantedNames.has(item.name))) {
      let detail = await timed(`expand ${symbol.id}`, () => tools.expand(symbol.id, scanned));
      if (detail && !detail.error) {
        expanded.push({
          symbol: symbol.name,
          type: detail.type,
          file: prefixed(dir, detail.file),
          line: detail.line,
          calls: (detail.calls || []).slice(0, 20),
        });
      }
    }
    result.push({
      dir,
      summary: skeleton.s || null,
      symbols: symbols.map(symbol => ({
        ...symbol,
        file: prefixed(dir, symbol.file),
      })),
      imports: collectFocusImports(skeleton, focus).map(item => ({
        ...item,
        file: prefixed(dir, item.file),
      })),
      web: collectFocusWeb(skeleton, focus, symbols),
      dependencies,
      usages,
      expanded,
    });
  }
  return result;
}

async function check({ dirs = [], files = [], complexityMin = 10, similarThreshold = 80 }) {
  let { getDeadCode } = await load('src/analysis/dead-code.js');
  let { getComplexity } = await load('src/analysis/complexity.js');
  let { getSimilarFunctions } = await load('src/analysis/similar-functions.js');
  let touched = new Set(files);
  let inTouched = (dir, file) => touched.has(prefixed(dir, file));
  // Nested arrow functions are reported twice; one entry per name and place.
  let seen = new Set();
  let once = (key) => !seen.has(key) && Boolean(seen.add(key));
  let deadcode = [];
  let complexity = [];
  let similar = [];
  for (let dir of dirs) {
    let absolute = path.join(request.root, dir);
    let dead = await timed(`deadcode ${dir}`, () => getDeadCode(absolute));
    for (let item of dead?.items ?? []) {
      if (inTouched(dir, item.file) && once(`dead:${item.file}:${item.line}:${item.name}`)) deadcode.push({ ...item, file: prefixed(dir, item.file) });
    }
    let complex = await timed(`complexity ${dir} --min=${complexityMin}`, () => getComplexity(absolute, { minComplexity: complexityMin }));
    for (let item of complex?.items ?? []) {
      if (inTouched(dir, item.file) && once(`complexity:${item.file}:${item.line}`)) complexity.push({ ...item, file: prefixed(dir, item.file) });
    }
    let pairs = await timed(`similar ${dir} --threshold=${similarThreshold}`, () => getSimilarFunctions(absolute, { threshold: similarThreshold }));
    for (let pair of pairs?.pairs ?? []) {
      if (!inTouched(dir, pair.a?.file) && !inTouched(dir, pair.b?.file)) continue;
      similar.push({
        a: `${pair.a.name} (${prefixed(dir, pair.a.file)}:${pair.a.line})`,
        b: `${pair.b.name} (${prefixed(dir, pair.b.file)}:${pair.b.line})`,
        similarity: pair.similarity,
      });
    }
  }
  return {
    deadcode,
    complexity,
    similar,
  };
}

let output = {
  commands,
  orient: request.orient ? await orient(request.orient) : null,
  check: request.check ? await check(request.check) : null,
};
fs.writeFileSync(request.outputPath, JSON.stringify(output));
