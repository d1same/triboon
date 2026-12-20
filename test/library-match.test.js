'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  parseLibraryName,
  foldLibraryText,
  libraryNameParts,
  libraryTmdbQueries,
  libraryTitleMatches,
  pickLibraryTmdbHit,
  libraryNfoPrefersLocal,
  libraryAutoTmdbMatch,
  libraryScanUsesLocalMetaOnly,
  libraryItemMatchesTmdb,
  unboundLibraryItem,
  findLibraryArt,
} = require('../server/library-match');

test('parseLibraryName uses the last year token and drops trailing non-latin text', () => {
  assert.deepStrictEqual(parseLibraryName('Do Sag (2025) دو سگ'), { title: 'Do Sag', year: '2025' });
  assert.deepStrictEqual(parseLibraryName('Blade Runner 2049 (2017)'), { title: 'Blade Runner 2049', year: '2017' });
  assert.deepStrictEqual(parseLibraryName('Wonder.Woman.1984.2020.1080p.mkv'), { title: 'Wonder Woman 1984', year: '2020' });
});

test('library title match rejects first-hit TMDB collisions and keeps real aliases', () => {
  assert.strictEqual(
    libraryTitleMatches('Do Sag', 2025, 'The Lord of the Rings: The Return of the King', 2003, 'movie'),
    false,
    'Do Sag is not Return of the King');
  assert.strictEqual(
    libraryTitleMatches('Crystal', 2008, 'Indiana Jones and the Kingdom of the Crystal Skull', 2008, 'movie'),
    false,
    'Crystal is not Crystal Skull');
  assert.strictEqual(
    libraryTitleMatches('Impossible', 1996, 'Mission: Impossible', 1996, 'movie'),
    false,
    'one-word unique half is not enough for a movie');
  assert.strictEqual(
    libraryTitleMatches('The Return of the King', 2003, 'The Lord of the Rings: The Return of the King', 2003, 'movie'),
    true,
    'folder may be the unique catalog half');
  assert.strictEqual(
    libraryTitleMatches('Lioness', 2023, 'Special Ops: Lioness', 2023, 'tv'),
    true,
    'TV folder may be the unique catalog half');
  assert.strictEqual(
    libraryTitleMatches('matrix', 1999, 'The Matrix', 1999, 'movie'),
    true,
    'file may drop the leading article');
  assert.strictEqual(
    libraryTitleMatches('Do Sag', 2025, 'Do Sag', 2025, 'movie'),
    true);
  assert.strictEqual(
    libraryTitleMatches('Do Sag', 2025, 'Two Dogs', 2025, 'movie'),
    false,
    'English TMDB title still needs originalTitle at lookup time');
});

test('pickLibraryTmdbHit walks results instead of taking results[0]', () => {
  const rotk = {
    id: 122, title: 'The Lord of the Rings: The Return of the King',
    original_title: 'The Lord of the Rings: The Return of the King', release_date: '2003-12-01',
  };
  const doSag = {
    id: 999001, title: 'Do Sag', original_title: 'دو سگ', release_date: '2025-01-01',
  };
  assert.strictEqual(pickLibraryTmdbHit([rotk, doSag], 'Do Sag', 2025, 'movie'), doSag);
  assert.strictEqual(pickLibraryTmdbHit([rotk], 'Do Sag', 2025, 'movie'), null);
  const skull = {
    id: 217, title: 'Indiana Jones and the Kingdom of the Crystal Skull',
    original_title: 'Indiana Jones and the Kingdom of the Crystal Skull', release_date: '2008-05-22',
  };
  assert.strictEqual(pickLibraryTmdbHit([skull], 'Crystal', 2008, 'movie'), null);
  const lioness = { id: 157741, name: 'Special Ops: Lioness', original_name: 'Special Ops: Lioness', first_air_date: '2023-07-23' };
  assert.strictEqual(pickLibraryTmdbHit([lioness], 'Lioness', 2023, 'tv'), lioness);
});

test('stored TMDB ids are unbound when the file/folder title does not describe them', () => {
  const doSagFile = path.join('M:', 'IR', 'PERSIAN MOVIES', 'Do Sag (2025) دو سگ', 'Do Sag (2025) دو سگ.mkv');
  const bad = {
    kind: 'movie', tmdbId: 122, title: 'The Lord of the Rings: The Return of the King',
    year: 2025, file: doSagFile,
  };
  assert.strictEqual(libraryItemMatchesTmdb(bad), false);
  const unbound = unboundLibraryItem(bad);
  assert.strictEqual(unbound.tmdbId, null);
  assert.strictEqual(unbound.title, 'Do Sag');

  const matrix = {
    kind: 'movie', tmdbId: 603, title: 'The Matrix', year: 1999,
    file: path.join('/media', 'matrix.mkv'),
  };
  assert.strictEqual(libraryItemMatchesTmdb(matrix), true);
  assert.strictEqual(unboundLibraryItem(matrix).tmdbId, 603);

  const forced = { ...bad, matchOverride: 122 };
  assert.strictEqual(libraryItemMatchesTmdb(forced), true, 'admin override still wins');

  const leftoverArt = {
    ...bad,
    matchOverride: 'none',
    poster: '/abc123.jpg',
    backdrop: '/def456.jpg',
  };
  const folderOnly = unboundLibraryItem(leftoverArt);
  assert.strictEqual(folderOnly.tmdbId, null, 'folder-info override drops the TMDB id');
  assert.strictEqual(folderOnly.poster, null, 'folder-info override drops the leftover TMDB poster');
  assert.strictEqual(folderOnly.backdrop, null, 'folder-info override drops the leftover TMDB backdrop');

  const originalOk = {
    kind: 'movie', tmdbId: 999001, title: 'Two Dogs', originalTitle: 'Do Sag',
    year: 2025, file: doSagFile,
  };
  assert.strictEqual(libraryItemMatchesTmdb(originalOk), true);
});

test('per-library tmdbMatch local skips auto TMDB except admin numeric picks', () => {
  const persian = { id: 'abc', tmdbMatch: 'local' };
  assert.strictEqual(libraryAutoTmdbMatch(persian), false);
  assert.strictEqual(libraryAutoTmdbMatch({ tmdbMatch: 'auto' }), true);
  assert.strictEqual(libraryAutoTmdbMatch({}), true, 'missing field stays auto');
  assert.strictEqual(libraryScanUsesLocalMetaOnly(persian, undefined, false), true);
  assert.strictEqual(libraryScanUsesLocalMetaOnly(persian, 999001, false), false,
    'Fix TMDB match still allowed on a local-only library');
  assert.strictEqual(libraryScanUsesLocalMetaOnly({ tmdbMatch: 'auto' }, undefined, false), false);
});

test('NFO without a TMDB id stays on folder info and does not search Hollywood', () => {
  assert.strictEqual(libraryNfoPrefersLocal({ title: 'دختر برقی', year: '2026' }, undefined), true);
  assert.strictEqual(libraryNfoPrefersLocal({ title: 'Dokhtar Barghi', tmdbId: 123 }, undefined), false,
    'an NFO uniqueid is an explicit TMDB pick');
  assert.strictEqual(libraryNfoPrefersLocal(null, undefined), false, 'no NFO still allows TMDB search');
  assert.strictEqual(libraryNfoPrefersLocal({ title: 'The Office' }, 2316), false,
    'admin match override still searches that id');
  assert.strictEqual(libraryNfoPrefersLocal({ title: 'The Office', tmdbId: 2316 }, 'none'), true,
    'folder-info override wins even if the NFO had an id');
});

test('the cover named in movie.nfo wins over a second picture in the folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triboon-nfo-art-'));
  fs.writeFileSync(path.join(dir, 'face.jpg'), 'cover');
  fs.writeFileSync(path.join(dir, 'extra.jpg'), 'extra');
  fs.writeFileSync(path.join(dir, 'movie.nfo'), '<movie><art><poster>face.jpg</poster></art></movie>');
  const cover = findLibraryArt(dir, { videoBase: 'Movie' });
  assert.strictEqual(path.basename(cover), 'face.jpg');
  fs.writeFileSync(path.join(dir, 'movie.nfo'), '<movie><thumb>../secret.jpg</thumb></movie>');
  assert.strictEqual(findLibraryArt(dir, { videoBase: 'Movie' }), null, 'an NFO cannot point outside the folder');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('library: Greek and other original titles match whole folded names, never a shared number or year', () => {
  const hit = { id: 1, title: 'A Small World', original_title: 'Μικρός Κόσμος', release_date: '2024-01-01' };
  const near = { ...hit, id: 2, original_title: 'Μικρός Κόσμος Αύριο' };
  const remake = { ...hit, id: 3, release_date: '1990-02-03' };
  for (const label of ['ΜΙΚΡΟΣ ΚΟΣΜΟΣ (2024)', 'Μικροσ Κοσμοσ [2024]', 'Μικρός Κόσμος (2024)'.normalize('NFD')]) {
    assert.strictEqual(pickLibraryTmdbHit([near, remake, hit], label, null, 'movie'), hit, label);
  }
  assert.strictEqual(pickLibraryTmdbHit([near], 'Μικρός Κόσμος', null, 'movie'), null);
  for (const title of ['Весна', 'アオイ花', '夏日', '가을', 'सवेरा']) {
    const match = { id: 4, name: title, first_air_date: '2014-01-02' };
    assert.strictEqual(pickLibraryTmdbHit([{ id: 5, name: title + ' 2' }, match], title, null, 'tv'), match);
  }
  assert.notStrictEqual(foldLibraryText('काला'), foldLibraryText('कला'), 'vowels that distinguish words survive');
  assert.notStrictEqual(foldLibraryText('май'), foldLibraryText('маи'), 'Russian short i survives');
});

test('library: Persian and Greek sequel numbers anchor both ways, including digit variants', () => {
  for (const [title, digit] of [['خانه آبی', '۲'], ['Πόλη', '2'], ['星球', '２']]) {
    const first = { id: 1, title, release_date: '2024-01-01' };
    const second = { ...first, id: 2, title: title + ' 2' };
    assert.strictEqual(pickLibraryTmdbHit([first, second], title + ' ' + digit + ' (2024)', null, 'movie'), second);
    assert.strictEqual(pickLibraryTmdbHit([second, first], title + ' (2024)', null, 'movie'), first);
    assert.strictEqual(pickLibraryTmdbHit([second], '2 (2024)', null, 'movie'), null);
  }
  for (const n of ['II', '(II)', 'III']) {
    assert.strictEqual(pickLibraryTmdbHit([{ title: 'Πόλη', release_date: '2024' }], 'Πόλη ' + n + ' (2024)', null, 'movie'), null);
  }
  assert.strictEqual(pickLibraryTmdbHit([{ title: 'خانه 2', release_date: '2023-04-01' }], 'خانه ۳ (۱۴۰۲)', null, 'movie'), null);
  assert.strictEqual(pickLibraryTmdbHit([{ title: 'خانه ۱۳۹۰', release_date: '2011-01-01' }], 'خانه (۲۰۱۱)', null, 'movie'), null);
});

test('library: bilingual folders keep Greek and Persian after years, search both aliases, and reject conflicting originals', () => {
  const label = 'Argos (2024) Άργος [1080P]';
  const right = { id: 1, title: 'Argos', original_title: 'Άργος', release_date: '2024-03-01' };
  const conflict = { ...right, id: 2, original_title: 'Αρχαίο Άργος' };
  const latin = { ...right, id: 3, original_title: 'Argos' };
  assert.deepStrictEqual(libraryTmdbQueries(label), ['Argos Άργος', 'Άργος', 'Argos']);
  assert.deepStrictEqual(libraryTmdbQueries('Άργος [2024] Argos'), ['Άργος Argos', 'Άργος', 'Argos']);
  assert.deepStrictEqual(libraryTmdbQueries('Sima (۱۳۸۲) سیما [۱۰۸۰p]'), ['Sima سیما', 'سیما', 'Sima']);
  assert.deepStrictEqual(libraryTmdbQueries('خانه ۲ (۱۴۰۲)'), ['خانه ۲']);
  assert.strictEqual(pickLibraryTmdbHit([conflict], label, null, 'movie'), null);
  assert.strictEqual(pickLibraryTmdbHit([latin, conflict, right], label, null, 'movie'), right);
  assert.strictEqual(pickLibraryTmdbHit([latin], 'Argos Άργος', null, 'movie'), null);
  assert.strictEqual(pickLibraryTmdbHit([latin], label, null, 'movie'), latin);
  assert.strictEqual(pickLibraryTmdbHit([latin], 'Argos (2024) Άργος 2', null, 'movie'), null);
});

test('library: strict movie years reject remakes but a numeric title is still a title', () => {
  const original = { id: 1, title: 'New Dawn', release_date: '1954-01-01' };
  const sameYear = { ...original, id: 2, release_date: '2024-02-02' };
  assert.strictEqual(pickLibraryTmdbHit([original], 'New Dawn (2024)', null, 'movie'), null);
  assert.strictEqual(pickLibraryTmdbHit([{ ...original, release_date: '2023' }, sameYear], 'New Dawn (2024)', null, 'movie'), sameYear);
  assert.ok(pickLibraryTmdbHit([{ title: 'Glass Runner 2049', release_date: '2017' }], 'Glass Runner 2049', null, 'movie'));
  assert.strictEqual(libraryNameParts('۱۹۱۷ (۲۰۱۹)').year, '2019');
  assert.ok(pickLibraryTmdbHit([{ title: '1917', release_date: '2019' }], '۱۹۱۷ (۲۰۱۹)', null, 'movie'));
  assert.strictEqual(libraryNameParts('|GR| Μικρή πόλη [UHD]').display, 'Μικρή πόλη');
  assert.strictEqual(libraryNameParts('IR - شهر کوچک [HD]').display, 'شهر کوچک');
  assert.strictEqual(libraryTitleMatches('ΜΙΚΡΟΣ ΚΟΣΜΟΣ', 2024, 'Μικρός Κόσμος', 2024, 'movie'), true);
  assert.strictEqual(libraryNameParts('Μικρός Κόσμος [2024]').display, 'Μικρός Κόσμος');
  assert.strictEqual(libraryNameParts('Άργος(2024)').display, 'Άργος');
  assert.strictEqual(libraryNameParts('🎬 Άργος [HD] [2024]').display, '🎬 Άργος');
  assert.strictEqual(libraryNameParts('Μικρός.Κόσμος.1080p.WEB-DL.mkv', { file: true }).display, 'Μικρός Κόσμος');
});

test('library: stored auto matches for generic files are checked against actual multilingual folder labels', () => {
  for (const [folder, title] of [['Παράδεισος', 'Παράδεισος'], ['کفش آبی (۱۴۰۳)', 'کفش آبی']]) {
    const row = { kind: 'movie', titleSource: 'folder', matchSource: 'auto', tmdbId: 7, year: '2024',
      title, originalTitle: title, file: path.join('Movies', folder, 'video.mp4') };
    assert.strictEqual(libraryItemMatchesTmdb(row), true);
    assert.strictEqual(libraryItemMatchesTmdb({ ...row, originalTitle: 'Different' }), false);
    assert.strictEqual(libraryItemMatchesTmdb({ ...row, file: path.join('Movies', 'Other', 'video.mp4') }), false);
  }
});

test('library: both bilingual names must account for numbers even when RTL places the sequel first', () => {
  const hit = { title: 'Gate 2', original_title: 'دروازه ۲', release_date: '2011' };
  assert.strictEqual(pickLibraryTmdbHit([hit], 'Gate 2 (2011) ۲ دروازه', null, 'movie'), hit);
  assert.strictEqual(pickLibraryTmdbHit([hit], 'Gate 2 (2011) ۳ دروازه', null, 'movie'), null);
  assert.strictEqual(pickLibraryTmdbHit([hit], 'Wrong 2 (2011) ۲ دروازه', null, 'movie'), null);
  const both = { title: 'Line 1160', original_title: 'خط ۶۰', release_date: '2020' };
  assert.strictEqual(pickLibraryTmdbHit([both], 'Line 1160 (2020) خط ۶۰', null, 'movie'), both);
  assert.strictEqual(pickLibraryTmdbHit([both], 'Line 1160 (2020) خط', null, 'movie'), null);
});
