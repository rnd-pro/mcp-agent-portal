// @ctx claude.ctx
import { spawn } from 'node:child_process';
import { createClaudeDirectEnv } from '../../../packages/agent-pool-mcp/src/runner/provider-config.js';
import { claudeRunControls, claudeRunGuard } from '../../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { claudeRunObservation } from '../../../packages/agent-pool-mcp/src/runner/provider-availability.js';
import { createModelWatch } from '../../../packages/agent-pool-mcp/src/runner/model-watch.js';
import { instructionParts, teamInstructions } from '../../../packages/agent-pool-mcp/src/runner/team-instructions.js';
import {
  createClaudeStreamNormalizer,
  extractToolCalls,
  extractToolResults,
  routeViolationEvent,
} from '../../../packages/agent-pool-mcp/src/runner/claude-stream-events.js';
import { extractClaudeResponseText } from '../../../packages/agent-pool-mcp/src/runner/claude-usage.js';
import { withoutRequestedPort } from '../server/network-access.js';

let DEFAULT_TIMEOUT_SEC = 300;

/**
 * The run's main-thread text and tool calls in order, each call with its result matched by id (the shared
 * Agent Pool stream contract, claude-stream-events.js).
 * @param {Array} events - raw stream-json events
 * @returns {Array<{type: string, text?: string, name?: string, input?: object, id?: string|null, result?: string}>}
 */
function extractContentBlocks(events) {
  let results = new Map(extractToolResults(events).map(result => [result.id, result.output]));
  let calls = extractToolCalls(events);
  let blocks = [];
  for (let ev of events) {
    if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content) || ev.parent_tool_use_id) continue;
    for (let block of ev.message.content) {
      if (block.type === 'text' && block.text) {
        blocks.push({ type: 'text', text: block.text });
      } else if (block.type === 'tool_use') {
        let call = calls.find(item => item.id === block.id);
        blocks.push({
          type: 'tool_use',
          name: block.name,
          input: call?.args ?? block.input,
          id: block.id,
          ...(results.has(block.id) ? { result: results.get(block.id) } : {}),
        });
      }
    }
  }
  return blocks;
}

/**
 * Create a Claude Code CLI adapter instance.
 * Uses @anthropic-ai/claude-code — `claude -p "prompt" --output-format stream-json`
 *
 * @param {object} [config]
 * @param {string} [config.model]
 * @returns {import('./base.js').AdapterInstance}
 */
export function createClaudeAdapter(config = {}) {
  let busy = false;
  let childProc = null;

  return {
    type: 'claude',
    get busy() { return busy; },

    async run({ prompt, cwd, model, timeout, reasoningEffort, stage = 'chat', routing = null }) {
      busy = true;
      try {
        // As on the Agent Pool path: team rules go to the system channel, never into the task text, and a
        // local rules file is marked as a local fallback (team-instructions.js). The run's events say which.
        let systemParts = instructionParts();
        let instructionSource = teamInstructions(null).source;

        return await new Promise((resolve) => {
          // The portal configures no MCP servers for these runs; --strict-mcp-config keeps the profile's own
          // (plugin servers, claude.ai connectors) out of them.
          let args = [
            '-p', prompt,
            '--output-format', 'stream-json',
            '--verbose',
            '--strict-mcp-config',
          ];
          if (systemParts.length > 0) {
            args.push('--append-system-prompt', systemParts.join('\n\n'));
            args.push('--system-prompt-snapshot', 'off');
          }

          let effectiveModel = model || config.model;
          if (effectiveModel === 'default') effectiveModel = null;
          if (effectiveModel) {
            args.push('--model', effectiveModel);
          }
          let runDir = cwd || process.env.HOME;
          // Native sub-agents and helper calls follow the same policy as Agent Pool runs.
          let guard = claudeRunGuard({
            stage,
          });
          // A requested effort counts only under a standing one, which caps it (modelRouting.reasoningEffort).
          let controls = claudeRunControls(guard, {
            effort: guard.effort ? reasoningEffort : null,
            cwd: runDir,
          });
          args.push(...controls.args);

          let timeoutMs = (timeout ?? DEFAULT_TIMEOUT_SEC) * 1000;

          let spawnOpts = {
            cwd: runDir,
            env: createClaudeDirectEnv({
              ...withoutRequestedPort(process.env),
              TERM: 'dumb',
              CI: '1',
              ...controls.env,
            }),
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: true,
          };

          childProc = spawn('claude', args, spawnOpts);

          let events = [];
          let watchedRoute = routing ?? {
            model: effectiveModel,
            provider: 'claude',
          };
          let normalizer = createClaudeStreamNormalizer({
            requestedModel: watchedRoute.model ?? null,
            subagentModel: guard.subagents?.model ?? null,
          });
          // The run's events in the Agent Pool contract, for the chat history (operation-routes.js).
          let runEvents = [{
            type: 'run_instructions',
            source: instructionSource,
            channel: systemParts.length > 0 ? 'system' : null,
            chars: {
              teamInstructions: 0,
              runContext: 0,
              systemPrompt: 0,
            },
            resumed: false,
          }];
          // The same live check as Agent Pool runs: an API key login, extra usage or an unauthorized model
          // stop the run at its report (model-watch.js). Events from the violating one on are not the answer.
          let violation = null;
          let violationIndex = -1;
          let answerEvents = () => violationIndex >= 0 ? events.slice(0, violationIndex) : events;
          let watch = createModelWatch({
            route: watchedRoute,
            subagentModel: guard.subagents?.model ?? null,
            onStop: (stop) => {
              violation = stop;
              violationIndex = events.length - 1;
              runEvents.push(routeViolationEvent(stop, watchedRoute));
              if (childProc?.pid) {
                try { process.kill(-childProc.pid, 'SIGTERM'); } catch (e) { console.warn('[claude] kill failed:', e.message); }
              }
            },
          });
          let stderrData = '';
          let buffer = '';
          let timeoutHandle;
          let resolved = false;

          if (timeoutMs > 0) {
            timeoutHandle = setTimeout(() => {
              clearTimeout(timeoutHandle);
              timeoutHandle = null;
              resolved = true;

              let responseText = extractClaudeResponseText(answerEvents());

              resolve({
                response: responseText || '⏳ Timeout reached. Partial results returned.',
                exitCode: null,
                errors: stderrData ? [stderrData] : [],
                totalEvents: events.length,
                events: extractContentBlocks(answerEvents()),
                runEvents,
              });

              if (childProc && childProc.pid) {
                try { process.kill(-childProc.pid, 'SIGTERM'); } catch (e) { console.warn('[claude] kill failed:', e.message); }
              }
            }, timeoutMs);
          }

          childProc.stdout.on('data', (chunk) => {
            buffer += chunk.toString();
            let lines = buffer.split('\n');
            buffer = lines.pop();
            for (let line of lines) {
              let trimmed = line.trim();
              if (!trimmed) continue;
              let parsed;
              try {
                parsed = JSON.parse(trimmed);
              } catch (e) {
                // Ignore partial JSON chunks during stream
                continue;
              }
              events.push(parsed);
              watch.observe(parsed);
              if (!violation) runEvents.push(...normalizer.normalize(parsed).filter(event => event.type !== 'message' && event.type !== 'tool_use' && event.type !== 'tool_result'));
            }
          });

          childProc.stderr.on('data', (chunk) => {
            stderrData += chunk.toString();
          });

          childProc.on('close', (code) => {
            if (timeoutHandle) clearTimeout(timeoutHandle);
            if (resolved) return;
            resolved = true;
            childProc = null;

            if (buffer.trim()) {
              try { events.push(JSON.parse(buffer.trim())); } catch (e) { console.warn('[claude] final parse error:', e.message); }
            }

            let errors = events.filter((e) => e.type === 'error');

            resolve({
              response: extractClaudeResponseText(answerEvents()),
              exitCode: code,
              errors: (violation ? [violation.message] : [])
                .concat(errors.map((e) => e.error?.message ?? JSON.stringify(e)))
                .concat(stderrData ? [stderrData] : []),
              totalEvents: events.length,
              events: extractContentBlocks(answerEvents()),
              runEvents,
              observed: claudeRunObservation(events),
              ...(violation ? { routeViolation: violation } : {}),
            });
          });

          childProc.on('error', (err) => {
            if (timeoutHandle) clearTimeout(timeoutHandle);
            if (resolved) return;
            resolved = true;
            childProc = null;
            resolve({
              response: '',
              exitCode: null,
              errors: [`Failed to spawn claude: ${err.message}`],
              totalEvents: 0,
            });
          });

          childProc.stdin.end();
        });
      } finally {
        busy = false;
        childProc = null;
      }
    },

    destroy() {
      if (childProc && childProc.pid) {
        try { process.kill(-childProc.pid, 'SIGTERM'); } catch (e) { console.warn('[claude] destroy kill failed:', e.message); }
        childProc = null;
      }
      busy = false;
    },
  };
}

export default createClaudeAdapter;
