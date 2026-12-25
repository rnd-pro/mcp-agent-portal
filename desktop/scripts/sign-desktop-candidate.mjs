#!/usr/bin/env node
// Signs a candidate by hand, with the checks of the automatic signer.
import { runSigner } from '../../src/node/runtime-continuity/candidate-signer.js';

await runSigner();
