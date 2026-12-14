import { createSourceEngineLoader } from 'symbiote-ui/display/source-engine';

// The code engine loads on the first Code or Changes view that shows text, in its own chunk; the board, chat and
// every other section never request it. Until it arrives, or when it cannot load, the library's basic viewer stays.
export const loadSourceEngine = createSourceEngineLoader(() => import('symbiote-ui/display/source-engine/codemirror'));
