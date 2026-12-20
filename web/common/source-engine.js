import { createSourceEngineLoader } from 'symbiote-ui/display/source-engine';
import { tPortal } from './localization.js';

// The code engine loads on the first Code or Changes view that shows text, in its own chunk; the board, chat and
// every other section never request it. Until it arrives, or when it cannot load, the library's basic viewer stays.
export const loadSourceEngine = createSourceEngineLoader(() => import('symbiote-ui/display/source-engine/codemirror'));

// The code engine's own text (fold gutter titles and folded ranges), keyed by its English phrase.
const ENGINE_PHRASE_KEYS = {
  'Fold line': 'codeViewer.foldLine',
  'Unfold line': 'codeViewer.unfoldLine',
  'Folded lines': 'codeViewer.foldedLines',
  'Unfolded lines': 'codeViewer.unfoldedLines',
  'folded code': 'codeViewer.foldedCode',
  unfold: 'codeViewer.unfold',
};

/**
 * Hands the viewer the code engine's phrases in the current locale, then starts the engine.
 * @param {{ setSourceEngine: Function, enginePhrases?: Record<string, string> }} viewer a source viewer or source diff
 */
export function attachSourceEngine(viewer) {
  viewer.enginePhrases = Object.fromEntries(Object.entries(ENGINE_PHRASE_KEYS).map(([phrase, key]) => [
    phrase,
    tPortal(key),
  ]));
  viewer.setSourceEngine(loadSourceEngine);
}
