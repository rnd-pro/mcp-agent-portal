// On macOS /usr/bin/git is a launcher that looks up the developer tools on every call, longer than most fixture
// commands take. Importing this module puts the folder of the Git it starts right before the launcher on PATH: same
// program and version, and whatever stood earlier on PATH (the refusing `security` of the isolated run) stays first.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

if (process.platform === 'darwin') {
  let folders = process.env.PATH.split(path.delimiter);
  let launcher = folders.findIndex(folder => fs.existsSync(path.join(folder, 'git')));
  let programs = execFileSync('git', ['--exec-path'], {
    encoding: 'utf8',
  }).trim();
  if (folders[launcher] === '/usr/bin' && fs.existsSync(path.join(programs, 'git'))) {
    folders.splice(launcher, 0, programs);
    process.env.PATH = folders.join(path.delimiter);
  }
}
