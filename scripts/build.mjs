// Builds the store zips from this folder:
//   store/submiturl-<version>.zip          Chrome Web Store (manifest.json as is)
//   store/submiturl-<version>-firefox.zip  Firefox Add-ons (manifest adapted below)
// Usage: node scripts/build.mjs   (needs the `zip` command)
import { readFileSync, writeFileSync, rmSync, mkdirSync, cpSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const ver = manifest.version;
const FILES = ['manifest.json', 'icons', 'src'];

/** The same extension for Firefox: a background script instead of a service
 *  worker, the sidebar instead of Chrome's side panel, and Mozilla's add-on id
 *  and data-collection declaration. */
export function firefoxManifest(m) {
  const out = structuredClone(m);
  delete out.minimum_chrome_version;
  // AMO caps add-on names at 50 characters.
  out.name = 'SubmitURL: Auto Submit URLs to Search Console';
  out.permissions = out.permissions.filter((p) => !['sidePanel', 'favicon'].includes(p));
  out.background = { scripts: [m.background.service_worker], type: m.background.type };
  out.sidebar_action = {
    default_panel: 'src/panel/panel.html',
    default_title: m.short_name || m.name,
    default_icon: m.icons,
    open_at_install: false,
  };
  out.browser_specific_settings = {
    gecko: {
      id: 'submiturl@submiturl.me',
      strict_min_version: '140.0',
      // SubmitURL keeps everything in the browser and sends nothing to us.
      data_collection_permissions: { required: ['none'] },
    },
    // Not offered on Android (no sidebar there), but the validator checks this
    // key against Android too: data_collection_permissions needs 142 there.
    gecko_android: { strict_min_version: '142.0' },
  };
  return out;
}

function zip(dir, out) {
  rmSync(out, { force: true });
  execFileSync('zip', ['-qr', out, ...FILES, '-x', '*.DS_Store'], { cwd: dir, stdio: 'inherit' });
  console.log('built', out.replace(root, ''));
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  zip(root, join(root, 'store', `submiturl-${ver}.zip`));
  const ff = join(root, 'build', 'firefox');
  rmSync(ff, { recursive: true, force: true });
  mkdirSync(ff, { recursive: true });
  for (const f of ['icons', 'src']) cpSync(join(root, f), join(ff, f), { recursive: true });
  writeFileSync(join(ff, 'manifest.json'), `${JSON.stringify(firefoxManifest(manifest), null, 2)}\n`);
  zip(ff, join(root, 'store', `submiturl-${ver}-firefox.zip`));
}
