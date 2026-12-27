import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const dist = join(root, 'dist');

mkdirSync(dist, { recursive: true });

for (const name of ['iii-config.yaml', 'iii-config.docker.yaml', 'docker-compose.yml']) {
  rmSync(join(dist, name), { force: true });
}

const envExample = join(root, '.env.example');
if (existsSync(envExample)) copyFileSync(envExample, join(dist, '.env.example'));

const viewerDist = join(dist, 'viewer');
mkdirSync(viewerDist, { recursive: true });
for (const name of ['index.html', 'favicon.svg']) {
  copyFileSync(join(root, 'src', 'viewer', name), join(viewerDist, name));
}

const skillFiles = JSON.parse(readFileSync(new URL('../src/mcp/skill-files.json', import.meta.url), 'utf8'));
for (const [name, files] of Object.entries(skillFiles)) {
  const source = join(root, 'plugin', 'skills', name);
  if (!lstatSync(source).isDirectory()) throw new Error(`Invalid skill directory: ${name}`);
  const destination = join(dist, 'skills', name);
  mkdirSync(destination, { recursive: true });
  for (const file of files) {
    if (!lstatSync(join(source, file)).isFile()) throw new Error(`Invalid skill asset: ${name}/${file}`);
    copyFileSync(join(source, file), join(destination, file));
  }
}
