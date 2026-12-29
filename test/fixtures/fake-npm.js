// Stands in for npm with one global package, cc-account. FAKE_NPM names a folder: `times.json` there is npm's list
// of versions, `root` the global packages, and `log` gets each install. An installed copy answers an agent as its
// version, or says nothing when the version is in `broken`; one in `refused` cannot be installed.
import fs from 'node:fs';
import path from 'node:path';

const home = process.env.FAKE_NPM;
const [command, ...args] = process.argv.slice(2);
const root = path.join(home, 'root');
const listed = (file) => (fs.existsSync(path.join(home, file)) ? fs.readFileSync(path.join(home, file), 'utf8').split(' ') : []);

if (command === 'root') console.log(root);
else if (command === 'view') console.log(fs.readFileSync(path.join(home, 'times.json'), 'utf8'));
else if (command === 'install' && args[0] === '-g') {
  const version = args[1].split('@')[1];
  fs.appendFileSync(path.join(home, 'log'), `${version}\n`);
  if (listed('refused').includes(version)) process.exit(1);
  const folder = path.join(root, 'cc-account');
  fs.mkdirSync(path.join(folder, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ version, type: 'module' }));
  const answer = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'cc-account', version } } });
  fs.writeFileSync(path.join(folder, 'bin', 'cc-account.js'), listed('broken').includes(version) ? 'process.exit(1);' : `console.log(${JSON.stringify(answer)});`);
} else process.exit(1);
