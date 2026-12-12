'use strict';

const assert = require('assert/strict');
const test = require('node:test');

const df = require('../storage/device-folder-link');

// ── isDeviceFolderRoute ────────────────────────────────────────────────────

test('isDeviceFolderRoute matches /on-this-device and /on-this-device/* only', () => {
  for (const route of [
    '/on-this-device',
    '/on-this-device/',
    '/on-this-device/C:/vault',
    '/on-this-device///fileserver/vaults/team-notes',
  ]) {
    assert.equal(df.isDeviceFolderRoute(route), true, `should match: ${route}`);
  }

  for (const route of [
    '',
    '/',
    '/starter',
    '/vault/abc123',
    '/github/owner/repo',
    '/on-this-device-extra',
    '/on-this-device_2',
    '/x/on-this-device/a',
    null,
    undefined,
  ]) {
    assert.equal(df.isDeviceFolderRoute(route), false, `should reject: ${JSON.stringify(route)}`);
  }
});

// ── parseDeviceFolderLink: UNC network drives ──────────────────────────────

test('parseDeviceFolderLink normalizes all UNC path URL variants identically', () => {
  const expected = {
    kind: 'unc',
    isUnc: true,
    server: 'fileserver',
    share: 'vaults',
    segments: ['fileserver', 'vaults', 'team-notes'],
    displayPath: '\\\\fileserver\\vaults\\team-notes',
    normalizedPath: '\\\\fileserver\\vaults\\team-notes',
    name: 'team-notes',
    note: '',
    encodedNote: '',
  };

  const variants = [
    ['/on-this-device/\\\\fileserver\\vaults\\team-notes', ''],
    ['/on-this-device///fileserver/vaults/team-notes', ''],
    ['/on-this-device//fileserver/vaults/team-notes', ''],
    ['/on-this-device/%5C%5Cfileserver%5Cvaults%5Cteam-notes', ''],
    ['/on-this-device/%2F%2Ffileserver%2Fvaults%2Fteam-notes', ''],
    ['/on-this-device/unc/fileserver/vaults/team-notes', ''],
    ['/on-this-device/UNC/fileserver/vaults/team-notes', ''],
    ['/on-this-device/unc/fileserver/vaults/team-notes/', ''],
    ['/on-this-device', '?path=\\\\fileserver\\vaults\\team-notes'],
    ['/on-this-device/', '?path=%5C%5Cfileserver%5Cvaults%5Cteam-notes'],
  ];

  for (const [pathname, search] of variants) {
    assert.deepEqual(
      df.parseDeviceFolderLink(pathname, search),
      expected,
      `failed for ${pathname}${search}`
    );
  }
});

test('parseDeviceFolderLink handles bare UNC share roots and special characters', () => {
  const shareRoot = df.parseDeviceFolderLink('/on-this-device/unc/fileserver/vaults', '');
  assert.equal(shareRoot.kind, 'unc');
  assert.equal(shareRoot.isUnc, true);
  assert.equal(shareRoot.displayPath, '\\\\fileserver\\vaults');
  assert.equal(shareRoot.name, 'vaults');

  const special = df.parseDeviceFolderLink(
    '/on-this-device/unc/fileserver/vaults/Team%20Notes%20%2B%20Docs/%D7%AA%D7%99%D7%A7%D7%99%D7%99%D7%94%20%231',
    ''
  );
  assert.equal(special.displayPath, '\\\\fileserver\\vaults\\Team Notes + Docs\\תיקייה #1');
  assert.equal(special.name, 'תיקייה #1');
});

test('parseDeviceFolderLink rejects incomplete UNC paths', () => {
  for (const pathname of [
    '/on-this-device/\\\\fileserver',
    '/on-this-device///fileserver',
    '/on-this-device//fileserver/',
    '/on-this-device/unc',
    '/on-this-device/unc/',
    '/on-this-device/unc/fileserver',
    '/on-this-device/unc/fileserver/',
  ]) {
    assert.equal(df.parseDeviceFolderLink(pathname, ''), null, `should reject: ${pathname}`);
  }
});

// ── parseDeviceFolderLink: Windows drive & POSIX paths ─────────────────────

test('parseDeviceFolderLink parses Windows drive paths without misclassifying //C:/ as UNC', () => {
  const variants = [
    ['/on-this-device/C:/Users/alice/vault', ''],
    ['/on-this-device/C%3A%5CUsers%5Calice%5Cvault', ''],
    ['/on-this-device//C:/Users/alice/vault', ''],
    ['/on-this-device', '?path=C:\\Users\\alice\\vault'],
  ];

  for (const [pathname, search] of variants) {
    const res = df.parseDeviceFolderLink(pathname, search);
    assert.ok(res, `expected result for ${pathname}${search}`);
    assert.equal(res.kind, 'windows');
    assert.equal(res.isUnc, false);
    assert.equal(res.displayPath, 'C:\\Users\\alice\\vault');
    assert.equal(res.normalizedPath, 'c:\\users\\alice\\vault');
    assert.equal(res.name, 'vault');
  }

  const root = df.parseDeviceFolderLink('/on-this-device/D:/', '');
  assert.equal(root.kind, 'windows');
  assert.equal(root.displayPath, 'D:\\');
  assert.equal(root.normalizedPath, 'd:\\');
  assert.equal(root.name, 'D:');
});

test('parseDeviceFolderLink parses POSIX paths and preserves case', () => {
  const p1 = df.parseDeviceFolderLink('/on-this-device/Users/alice/vault', '');
  assert.equal(p1.kind, 'posix');
  assert.equal(p1.isUnc, false);
  assert.equal(p1.displayPath, '/Users/alice/vault');
  assert.equal(p1.normalizedPath, '/Users/alice/vault');
  assert.equal(p1.name, 'vault');

  const p2 = df.parseDeviceFolderLink('/on-this-device/Users/alice/My%20Vault/', '');
  assert.equal(p2.displayPath, '/Users/alice/My Vault');
  assert.equal(p2.name, 'My Vault');

  const p3 = df.parseDeviceFolderLink('/on-this-device', '?path=/Users/alice/vault');
  assert.deepEqual(p3, p1);
});

// ── ?note= deep-linking ────────────────────────────────────────────────────

test('parseDeviceFolderLink extracts and normalizes optional ?note= query param', () => {
  const simple = df.parseDeviceFolderLink('/on-this-device/unc/fileserver/vaults/team', '?note=Welcome');
  assert.equal(simple.note, 'Welcome');
  assert.equal(simple.encodedNote, 'Welcome');

  const nested = df.parseDeviceFolderLink(
    '/on-this-device/C:/Users/alice/vault',
    '?note=/Docs//Team%20Guide/'
  );
  assert.equal(nested.note, 'Docs/Team Guide');
  assert.equal(nested.encodedNote, 'Docs/Team%20Guide');

  const special = df.parseDeviceFolderLink(
    '/on-this-device',
    '?path=' + encodeURIComponent('\\\\fileserver\\vaults\\team') + '&note=' + encodeURIComponent('Q&A/C++ Notes')
  );
  assert.equal(special.note, 'Q&A/C++ Notes');
  assert.equal(special.encodedNote, 'Q%26A/C%2B%2B%20Notes');
});

// ── Invalid inputs, traversal, malformed percent-escapes ───────────────────

test('parseDeviceFolderLink rejects traversal, malformed encoding, and empty /on-this-device', () => {
  assert.equal(df.parseDeviceFolderLink('/on-this-device', ''), null);
  assert.equal(df.parseDeviceFolderLink('/on-this-device/', ''), null);
  assert.equal(df.parseDeviceFolderLink('/on-this-device//', ''), null);
  assert.equal(df.parseDeviceFolderLink('/on-this-device/Users/alice/../secret', ''), null);
  assert.equal(df.parseDeviceFolderLink('/on-this-device/unc/fileserver/share/../other', ''), null);
  assert.equal(df.parseDeviceFolderLink('/on-this-device/Users/%ZZ/vault', ''), null);
  assert.equal(df.parseDeviceFolderLink('/on-this-device///%ZZ/share', ''), null);
  assert.equal(df.parseDeviceFolderLink('/vault/abc', ''), null);
});

// ── parseDevicePath, normalizeDevicePath, extractVaultName ─────────────────

test('parseDevicePath handles quoted paths and Windows extended-length prefixes', () => {
  const quoted = df.parseDevicePath('  "\\\\fileserver\\vaults\\team-notes"  ');
  assert.equal(quoted.kind, 'unc');
  assert.equal(quoted.displayPath, '\\\\fileserver\\vaults\\team-notes');

  const extUnc = df.parseDevicePath('\\\\?\\UNC\\fileserver\\vaults\\team-notes');
  assert.equal(extUnc.kind, 'unc');
  assert.equal(extUnc.displayPath, '\\\\fileserver\\vaults\\team-notes');

  const extWin = df.parseDevicePath('\\\\?\\C:\\Users\\alice\\vault');
  assert.equal(extWin.kind, 'windows');
  assert.equal(extWin.displayPath, 'C:\\Users\\alice\\vault');

  assert.equal(df.parseDevicePath(''), null);
  assert.equal(df.parseDevicePath('bad\0path'), null);
});

test('normalizeDevicePath is case/slash/trailing-slash invariant for UNC & Windows, case-sensitive for POSIX', () => {
  assert.equal(
    df.normalizeDevicePath('\\\\FileServer\\Vaults\\Team-Notes\\'),
    df.normalizeDevicePath('//fileserver/vaults/team-notes')
  );
  assert.equal(
    df.normalizeDevicePath('C:/Users/Alice/Vault/'),
    df.normalizeDevicePath('c:\\users\\alice\\vault')
  );
  assert.equal(df.normalizeDevicePath('/Users/alice/Vault/'), '/Users/alice/Vault');
  assert.notEqual(
    df.normalizeDevicePath('/Users/alice/Vault'),
    df.normalizeDevicePath('/users/alice/vault')
  );
});

test('extractVaultName returns the leaf folder name', () => {
  assert.equal(df.extractVaultName('\\\\fileserver\\vaults\\team-notes\\'), 'team-notes');
  assert.equal(df.extractVaultName('\\\\fileserver\\vaults'), 'vaults');
  assert.equal(df.extractVaultName('C:\\Users\\alice\\My Vault\\'), 'My Vault');
  assert.equal(df.extractVaultName('/Users/alice/vault/'), 'vault');
  assert.equal(df.extractVaultName(''), null);
});

// ── buildDeviceFolderUrl & round-trip ──────────────────────────────────────

test('buildDeviceFolderUrl formats UNC, Windows, and POSIX URLs cleanly', () => {
  assert.equal(
    df.buildDeviceFolderUrl('\\\\fileserver\\vaults\\Team Notes'),
    '/on-this-device/unc/fileserver/vaults/Team%20Notes'
  );
  assert.equal(
    df.buildDeviceFolderUrl('C:\\Users\\alice\\My Vault'),
    '/on-this-device/C:/Users/alice/My%20Vault'
  );
  assert.equal(
    df.buildDeviceFolderUrl('/Users/alice/My Vault'),
    '/on-this-device/Users/alice/My%20Vault'
  );
  assert.equal(
    df.buildDeviceFolderUrl('/unc/foo/bar'),
    '/on-this-device?path=%2Func%2Ffoo%2Fbar'
  );
  assert.equal(
    df.buildDeviceFolderUrl('\\\\fileserver\\vaults\\team', 'Docs/Getting Started'),
    '/on-this-device/unc/fileserver/vaults/team?note=Docs/Getting%20Started'
  );
  assert.equal(
    df.buildDeviceFolderUrl('/unc/foo/bar', 'Index'),
    '/on-this-device?path=%2Func%2Ffoo%2Fbar&note=Index'
  );
  assert.equal(df.buildDeviceFolderUrl(''), null);
});

test('buildDeviceFolderUrl round-trips through parseDeviceFolderLink for all path kinds', () => {
  const cases = [
    { path: '\\\\fileserver\\vaults\\Team Notes', note: 'Docs/Team Guide' },
    { path: 'C:\\Users\\alice\\My Vault', note: 'Welcome' },
    { path: '/Users/alice/My Vault', note: 'Q&A/C++ Notes' },
    { path: '/unc/foo/bar', note: 'Sub/Note 1' },
  ];

  for (const c of cases) {
    const built = df.buildDeviceFolderUrl(c.path, c.note);
    assert.ok(built, `expected URL for ${c.path}`);
    const qIdx = built.indexOf('?');
    const pathname = qIdx === -1 ? built : built.slice(0, qIdx);
    const search = qIdx === -1 ? '' : built.slice(qIdx);
    const parsed = df.parseDeviceFolderLink(pathname, search);
    assert.ok(parsed, `round-trip failed for ${built}`);
    assert.equal(parsed.normalizedPath, df.normalizeDevicePath(c.path));
    assert.equal(parsed.note, c.note);
  }
});

// ── /vault/<folder-location>: parseVaultFolderLink & buildVaultFolderUrl ───

test('buildVaultFolderUrl emits /vault/<drive>/<path>, /vault/unc/..., and uses /.obsidian/ delimiter for notes', () => {
  assert.equal(
    df.buildVaultFolderUrl('C:\\Users\\alice\\Downloads\\testvault'),
    '/vault/C/Users/alice/Downloads/testvault'
  );
  assert.equal(
    df.buildVaultFolderUrl('C:\\'),
    '/vault/C'
  );
  assert.equal(
    df.buildVaultFolderUrl('\\\\fileserver\\common\\docs'),
    '/vault/unc/fileserver/common/docs'
  );
  assert.equal(
    df.buildVaultFolderUrl(
      '\\\\fileserver\\common\\docs',
      'project-alpha/stage-1/sprint-01/notes/edges.md'
    ),
    '/vault/unc/fileserver/common/docs/.obsidian/project-alpha/stage-1/sprint-01/notes/edges.md'
  );
  assert.equal(
    df.buildVaultFolderUrl('\\\\fileserver\\vaults\\Team Notes', 'Docs/Getting Started.md'),
    '/vault/unc/fileserver/vaults/Team%20Notes/.obsidian/Docs/Getting%20Started.md'
  );
  assert.equal(
    df.buildVaultFolderUrl('C:\\Users\\alice\\My Vault', 'Welcome.md'),
    '/vault/C/Users/alice/My%20Vault/.obsidian/Welcome.md'
  );
  assert.equal(
    df.buildVaultFolderUrl('/Users/alice/My Vault', 'Q&A/C++ Notes.md'),
    '/vault/Users/alice/My%20Vault/.obsidian/Q%26A/C%2B%2B%20Notes.md'
  );
  assert.equal(
    df.buildVaultFolderUrl('/unc/foo/bar', 'Index.md'),
    '/vault?path=%2Func%2Ffoo%2Fbar&note=Index.md'
  );
  assert.equal(
    df.buildVaultFolderUrl('/c/foo/bar'),
    '/vault?path=%2Fc%2Ffoo%2Fbar'
  );
  assert.equal(df.buildVaultFolderUrl(''), null);
});

test('parseVaultFolderLink parses Windows (with or without colon), UNC, and POSIX /vault/ URLs', () => {
  const winNoColon = df.parseVaultFolderLink('/vault/C/Users/alice/Downloads/testvault', '');
  assert.equal(winNoColon.kind, 'windows');
  assert.equal(winNoColon.displayPath, 'C:\\Users\\alice\\Downloads\\testvault');
  assert.equal(winNoColon.normalizedPath, 'c:\\users\\alice\\downloads\\testvault');
  assert.equal(winNoColon.name, 'testvault');

  const winLower = df.parseVaultFolderLink('/vault/c/Users/alice/Downloads/testvault/', '?note=Welcome');
  assert.equal(winLower.kind, 'windows');
  assert.equal(winLower.displayPath, 'C:\\Users\\alice\\Downloads\\testvault');
  assert.equal(winLower.note, 'Welcome');

  const winColon = df.parseVaultFolderLink('/vault/C:/Users/alice/Downloads/testvault', '');
  assert.equal(winColon.kind, 'windows');
  assert.equal(winColon.displayPath, 'C:\\Users\\alice\\Downloads\\testvault');

  const winRoot = df.parseVaultFolderLink('/vault/D', '');
  assert.equal(winRoot.kind, 'windows');
  assert.equal(winRoot.displayPath, 'D:\\');

  const unc = df.parseVaultFolderLink('/vault/unc/fileserver/common/docs', '?note=Team/Overview');
  assert.equal(unc.kind, 'unc');
  assert.equal(unc.isUnc, true);
  assert.equal(unc.server, 'fileserver');
  assert.equal(unc.share, 'common');
  assert.equal(unc.displayPath, '\\\\fileserver\\common\\docs');
  assert.equal(unc.note, 'Team/Overview');

  const posix = df.parseVaultFolderLink('/vault/Users/alice/My%20Vault', '');
  assert.equal(posix.kind, 'posix');
  assert.equal(posix.displayPath, '/Users/alice/My Vault');

  const queryPosix = df.parseVaultFolderLink('/vault', '?path=%2Func%2Ffoo%2Fbar&note=Index');
  assert.equal(queryPosix.kind, 'posix');
  assert.equal(queryPosix.displayPath, '/unc/foo/bar');
  assert.equal(queryPosix.note, 'Index');
});

test('parseVaultFolderLink leaves vault hash IDs and known vault IDs on /vault/<id>[/<note>]', () => {
  assert.equal(df.parseVaultFolderLink('/vault/82cb9d9523877b21', ''), null);
  assert.equal(df.parseVaultFolderLink('/vault/82cb9d9523877b21/Welcome', ''), null);
  assert.equal(df.parseVaultFolderLink('/vault/0000demo0000demo', ''), null);
  assert.equal(df.parseVaultFolderLink('/vault/0000demo0000demo/Welcome', ''), null);
  assert.equal(df.parseVaultFolderLink('/vault/abc123', ''), null);
  assert.equal(df.parseVaultFolderLink('/vault', ''), null);
  assert.equal(df.parseVaultFolderLink('/vault/', ''), null);
  assert.equal(df.parseVaultFolderLink('/vault/unc/fileserver', ''), null);
  assert.equal(df.parseVaultFolderLink('/vault/C/Users/alice/../secret', ''), null);

  // Known vault ID takes precedence even if it collides with a single letter or multi-segment prefix
  const opts = { isKnownVaultId: (id) => id === 'x' || id === 'myvault' };
  assert.equal(df.parseVaultFolderLink('/vault/x/Features/Tags', '', opts), null);
  assert.equal(df.parseVaultFolderLink('/vault/myvault/Notes/Welcome', '', opts), null);
});

test('parseVaultFolderLink splits /.obsidian/ (and raw /.obsidian/../) into vault root + target note', () => {
  const uncWithMarker = df.parseVaultFolderLink(
    '/vault/unc/fileserver/common/docs/.obsidian/project-alpha/stage-1/sprint-01/notes/edges.md',
    ''
  );
  assert.equal(uncWithMarker.kind, 'unc');
  assert.equal(uncWithMarker.displayPath, '\\\\fileserver\\common\\docs');
  assert.equal(uncWithMarker.normalizedPath, '\\\\fileserver\\common\\docs');
  assert.equal(uncWithMarker.name, 'docs');
  assert.equal(uncWithMarker.note, 'project-alpha/stage-1/sprint-01/notes/edges.md');

  // Raw /.obsidian/../ form (if passed directly without browser dot-segment collapse)
  const uncWithDotDot = df.parseVaultFolderLink(
    '/vault/unc/fileserver/common/docs/.obsidian/../project-alpha/stage-1/sprint-01/notes/edges.md',
    ''
  );
  assert.deepEqual(uncWithDotDot, uncWithMarker);

  // Windows path with /.obsidian/
  const winWithMarker = df.parseVaultFolderLink(
    '/vault/C/Users/alice/Downloads/testvault/.obsidian/Notes/Welcome.md',
    ''
  );
  assert.equal(winWithMarker.kind, 'windows');
  assert.equal(winWithMarker.displayPath, 'C:\\Users\\alice\\Downloads\\testvault');
  assert.equal(winWithMarker.note, 'Notes/Welcome.md');

  // Reject additional .. traversal after /.obsidian/..
  assert.equal(
    df.parseVaultFolderLink('/vault/unc/fileserver/common/docs/.obsidian/../../secret.md', ''),
    null
  );
});

test('buildVaultFolderUrl round-trips through parseVaultFolderLink for all path kinds', () => {
  const cases = [
    { path: 'C:\\Users\\alice\\Downloads\\testvault', note: 'Welcome.md' },
    { path: '\\\\fileserver\\common\\docs', note: 'Docs/Team Guide.md' },
    { path: '/Users/alice/My Vault', note: 'Q&A/C++ Notes.md' },
    { path: '/unc/foo/bar', note: 'Sub/Note 1.md' },
    { path: '/c/foo/bar', note: '' },
  ];

  for (const c of cases) {
    const built = df.buildVaultFolderUrl(c.path, c.note);
    assert.ok(built, `expected URL for ${c.path}`);
    const qIdx = built.indexOf('?');
    const pathname = qIdx === -1 ? built : built.slice(0, qIdx);
    const search = qIdx === -1 ? '' : built.slice(qIdx);
    const parsed = df.parseVaultFolderLink(pathname, search);
    assert.ok(parsed, `round-trip failed for ${built}`);
    assert.equal(parsed.normalizedPath, df.normalizeDevicePath(c.path));
    assert.equal(parsed.note, c.note);
  }
});

test('splitPickedVaultPath splits a deep document link at the picked vault folder', () => {
  const uncLink = df.parseVaultFolderLink(
    '/vault/unc/fileserver/common/docs/project-alpha/stage-1/notes/edges.md',
    ''
  );
  assert.deepEqual(df.splitPickedVaultPath(uncLink, 'docs'), {
    devicePath: '\\\\fileserver\\common\\docs',
    note: 'project-alpha/stage-1/notes/edges.md',
  });
  assert.deepEqual(df.splitPickedVaultPath(uncLink, 'DOCS'), {
    devicePath: '\\\\fileserver\\common\\docs',
    note: 'project-alpha/stage-1/notes/edges.md',
  });
  assert.deepEqual(df.splitPickedVaultPath(uncLink, 'other-name'), {
    devicePath: '\\\\fileserver\\common\\docs\\project-alpha\\stage-1\\notes\\edges.md',
    note: '',
  });

  const winLink = df.parseVaultFolderLink('/vault/C/Users/alice/testvault/Notes/Welcome.md', '');
  assert.deepEqual(df.splitPickedVaultPath(winLink, 'testvault'), {
    devicePath: 'C:\\Users\\alice\\testvault',
    note: 'Notes/Welcome.md',
  });
});
