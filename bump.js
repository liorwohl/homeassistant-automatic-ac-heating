import fs from 'node:fs';

// Bump the patch version in package.json
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const parts = pkg.version.split('.');
parts[2] = String(Number.parseInt(parts[2], 10) + 1);
pkg.version = parts.join('.');
fs.writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`);

// Sync the new version into config.yaml
let yaml = fs.readFileSync('config.yaml', 'utf8');
yaml = yaml.replace(/version:\s*.*/, `version: "${pkg.version}"`);
fs.writeFileSync('config.yaml', yaml);

console.log(`✅ Auto-bumped version to ${pkg.version}`);