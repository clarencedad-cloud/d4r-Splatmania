// Build the release and publish it to design4real.de/apps/splatmania/.
//
//   node scripts/deploy.mjs            build, upload, switch over, verify
//   node scripts/deploy.mjs --dry-run  build and upload, show what would change, touch nothing live
//
// Needs an SSH host named "siteground" in ~/.ssh/config (key based, see FORK-NOTES).
// Files on the server that the build does not contain (the media folder) stay.
// The state before each deploy is kept on the server as ~/splatmania-backup.tgz.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = 'siteground';
const TARGET = 'www/design4real.de/public_html/apps/splatmania';
const URL = 'https://design4real.de/apps/splatmania/';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dryRun = process.argv.includes('--dry-run');

const run = (cmd, args, options = {}) => {
    const result = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32', ...options });
    if (result.status !== 0) {
        throw new Error(`${cmd} ${args.join(' ')} failed`);
    }
};

const walk = (dir, out = []) => {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
            walk(path, out);
        } else {
            out.push(path);
        }
    }
    return out;
};

const work = mkdtempSync(join(tmpdir(), 'splatmania-deploy-'));
const app = join(work, 'app');

try {
    // 1. release build into its own folder, dist/ stays as it is
    console.log('Building release ...');
    run('npx', ['rollup', '-c'], { cwd: root, env: { ...process.env, OUT_DIR: app, BUILD_TYPE: 'release' } });

    // 2. no source maps on the server
    for (const path of walk(app)) {
        if (path.endsWith('.map')) {
            rmSync(path);
        } else if (/\.(js|mjs|css)$/.test(path)) {
            const text = readFileSync(path, 'utf8');
            const clean = text.replace(/\n?\/[/*]# sourceMappingURL=[^\n]*\s*$/, '\n');
            if (clean !== text) writeFileSync(path, clean);
        }
    }
    copyFileSync(join(root, 'scripts', 'deploy.htaccess'), join(app, '.htaccess'));

    const files = walk(app);
    const scans = files.filter(path => /\.(ply|splat|sog|spz|ksplat|ssproj|npy)$/i.test(path));
    if (scans.length) {
        throw new Error(`Build contains scan files, not uploading: ${scans.join(', ')}`);
    }
    const buildId = /index\.js\?v=([a-z0-9]+)/.exec(readFileSync(join(app, 'index.html'), 'utf8'))?.[1];
    if (!buildId) {
        throw new Error('No build id in index.html');
    }
    console.log(`Build ${buildId}: ${files.length} files`);

    // 3. upload one archive
    run('tar', ['-czf', '../app.tgz', '.'], { cwd: app, shell: false });
    run('scp', ['-q', 'app.tgz', `${HOST}:splatmania-deploy.tgz`], { cwd: work, shell: false });

    // 4. unpack next to the live folder, then copy over
    const remote = `
set -e
T=$HOME/${TARGET}
S=$HOME/splatmania-deploy
test -f "$T/index.html"
rm -rf "$S"; mkdir -p "$S"
tar -xzf $HOME/splatmania-deploy.tgz -C "$S"
stale=""
for f in "$T"/*.js; do
    [ -e "$S/$(basename "$f")" ] || stale="$stale $f"
done
if [ "${dryRun ? 1 : 0}" = 1 ]; then
    echo "Would change:"; rsync -rlci --dry-run "$S"/ "$T"/
    echo "Would remove:$stale"
else
    tar -czf $HOME/splatmania-backup.tgz -C "$T" --exclude=./media .
    rsync -rlc --exclude=index.html --exclude=sw.js "$S"/ "$T"/
    rsync -rlc "$S"/ "$T"/
    [ -z "$stale" ] || rm -f $stale
    echo "Live folder updated."
fi
rm -rf "$S" $HOME/splatmania-deploy.tgz
`;
    execFileSync('ssh', [HOST, 'bash -s'], { input: remote.replace(/\r/g, ''), stdio: ['pipe', 'inherit', 'inherit'] });

    // 5. the site must hand out the new build
    if (!dryRun) {
        const html = await (await fetch(`${URL}?deploy=${buildId}`, { cache: 'no-store' })).text();
        if (!html.includes(`index.js?v=${buildId}`)) {
            throw new Error(`${URL} does not serve build ${buildId} yet`);
        }
        console.log(`OK: ${URL} serves build ${buildId}`);
    } else {
        console.log('Dry run: nothing changed on the site.');
    }
} finally {
    rmSync(work, { recursive: true, force: true });
}
