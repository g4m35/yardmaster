import { cpSync, chmodSync, existsSync, writeFileSync } from 'node:fs';
import { revisionModule } from './build-revision.mjs';
// The dashboard is built from dashboard/ into src/dashboard/index.html by npm run build:dashboard.
if (!existsSync('src/dashboard/index.html')) throw new Error('src/dashboard/index.html is missing. Run npm run build:dashboard first.');
cpSync('src/dashboard', 'dist/dashboard', { recursive: true });
chmodSync('dist/cli.js', 0o755);
writeFileSync('dist/revision.js', revisionModule());
