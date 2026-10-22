import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleOfExecutable, permissionTargets } from '../electron/permission-targets.js';

test('the bundle is the .app that contains the executable', () => {
  assert.equal(bundleOfExecutable('/p/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'), '/p/node_modules/electron/dist/Electron.app');
  assert.equal(bundleOfExecutable('/Applications/BiCaption.app/Contents/MacOS/BiCaption'), '/Applications/BiCaption.app');
  assert.equal(bundleOfExecutable('/usr/local/bin/global-hotkey'), null);
});

test('the app and the hotkey helper are named and located separately, so the right copy can be added to the privacy list', () => {
  const targets = permissionTargets(
    '/Users/me/bicaption/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
    '/Users/me/bicaption/GlobalHotkeyHelper.app/Contents/MacOS/global-hotkey',
  );
  assert.deepEqual(targets.app, { name: 'Electron', path: '/Users/me/bicaption/node_modules/electron/dist/Electron.app' });
  assert.deepEqual(targets.helper, { name: 'GlobalHotkeyHelper', path: '/Users/me/bicaption/GlobalHotkeyHelper.app' });
  // A helper that is not inside an app bundle has nothing to add to the list.
  assert.equal(permissionTargets('/x/Electron.app/Contents/MacOS/Electron', '/usr/bin/helper').helper, null);
});
