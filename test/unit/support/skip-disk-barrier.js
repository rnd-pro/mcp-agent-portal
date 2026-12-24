// The state files of a unit test are temporary, but every admission and lease commit still waits for the disk to
// store them. Importing this module drops that wait in the test process: the bytes are written as before and any
// reader sees them. It cannot show a missing disk barrier, so a test of the barrier itself must not import it.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

/**
 * Keeps the error of a closed or invalid descriptor.
 * @param {number} fd
 */
fs.fsyncSync = fd => {
  fs.fstatSync(fd);
};
syncBuiltinESMExports();
