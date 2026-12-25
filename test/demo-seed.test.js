'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const demoSeed = require('../server/demo-seed');

test('store demo seeder: ships only copyright-free CC-BY Open Movies + Public Domain TV Show with valid NFO XML', () => {
  assert.strictEqual(demoSeed.OPEN_MOVIES.length, 4);
  const titles = demoSeed.OPEN_MOVIES.map((m) => m.title);
  assert.deepStrictEqual(titles, ['Tears of Steel', 'Sintel', 'Big Buck Bunny', 'Elephants Dream']);
  for (const m of demoSeed.OPEN_MOVIES) {
    assert.match(m.plot, /Creative Commons Attribution/i);
    assert.match(m.videoUrl, /^https:\/\/archive\.org\/download\/.*\.mp4$/);
    const nfo = demoSeed.buildMovieNfo(m);
    assert.match(nfo, /<movie>/);
    assert.match(nfo, new RegExp(`<title>${m.title}</title>`));
    assert.match(nfo, new RegExp(`<year>${m.year}</year>`));
  }

  assert.strictEqual(demoSeed.OPEN_SHOWS.length, 1);
  const show = demoSeed.OPEN_SHOWS[0];
  assert.strictEqual(show.title, 'Sherlock Holmes');
  assert.strictEqual(show.year, 1954);
  assert.match(show.plot, /Public Domain/i);
  assert.strictEqual(show.episodes.length, 3);

  const showNfo = demoSeed.buildShowNfo(show);
  assert.match(showNfo, /<tvshow>/);
  assert.match(showNfo, /<title>Sherlock Holmes<\/title>/);
  assert.match(showNfo, /<year>1954<\/year>/);

  for (const ep of show.episodes) {
    assert.match(ep.videoUrl, /^https:\/\/archive\.org\/download\/.*\.mp4$/);
    const epNfo = demoSeed.buildEpisodeNfo(ep);
    assert.match(epNfo, /<episodedetails>/);
    assert.match(epNfo, new RegExp(`<season>${ep.s}</season>`));
    assert.match(epNfo, new RegExp(`<episode>${ep.e}</episode>`));
  }
});

test('store demo hardening: scrubStoreDemoSettings wipes Usenet, Debrid, indexers, IPTV, and TMDB keys', () => {
  let stored = {
    providers: [{ host: 'news.example.com', user: 'u', pass: 'p' }],
    debridProviders: [{ type: 'realdebrid', apiKey: 'secret' }],
    indexers: [{ name: 'ix', url: 'https://ix.example', apikey: 'k' }],
    builtInDebridSearch: { enabled: true },
    iptvSources: [{ id: 's1', url: 'https://tv.example/list.m3u' }],
    iptvUrl: 'https://tv.example/legacy.m3u',
    iptvMode: 'xtream',
    xtHost: 'https://xt.example',
    xtUser: 'u',
    xtPass: 'p',
    tmdbKey: 'tmdb-secret',
    openSubsKey: 'subs-secret',
    keepOtherSetting: true,
  };
  const fakeSettings = {
    update(fn) {
      stored = fn(stored);
      return stored;
    },
  };
  const res = demoSeed.scrubStoreDemoSettings(fakeSettings);
  assert.deepStrictEqual(res.providers, []);
  assert.deepStrictEqual(res.debridProviders, []);
  assert.deepStrictEqual(res.indexers, []);
  assert.deepStrictEqual(res.builtInDebridSearch, { enabled: false });
  assert.deepStrictEqual(res.iptvSources, []);
  assert.strictEqual(res.iptvUrl, null);
  assert.strictEqual(res.iptvMode, null);
  assert.strictEqual(res.xtHost, null);
  assert.strictEqual(res.xtUser, null);
  assert.strictEqual(res.xtPass, null);
  assert.strictEqual(res.tmdbKey, null);
  assert.strictEqual(res.openSubsKey, null);
  assert.strictEqual(res.audiobooksEnabled, false, 'reviewers see only the bundled films and shows');
  assert.strictEqual(res.keepOtherSetting, true);
});

test('store demo hardening: TRIBOON_STORE_DEMO=1 disables YouTube Music detection', () => {
  const ytmusic = require('../server/ytmusic');
  const prevDemo = process.env.TRIBOON_STORE_DEMO;
  const prevMusic = process.env.TRIBOON_MUSIC;
  const prevApi = process.env.TRIBOON_YTMUSICAPI;
  try {
    process.env.TRIBOON_STORE_DEMO = '1';
    delete process.env.TRIBOON_MUSIC;
    delete process.env.TRIBOON_YTMUSICAPI;
    ytmusic._resetDetection();
    ytmusic._resetYtMusicApiDetection();
    assert.strictEqual(ytmusic.detectYtdlp(), null);
    assert.strictEqual(ytmusic.detectYtMusicApi(), null);
  } finally {
    if (prevDemo === undefined) delete process.env.TRIBOON_STORE_DEMO; else process.env.TRIBOON_STORE_DEMO = prevDemo;
    if (prevMusic === undefined) delete process.env.TRIBOON_MUSIC; else process.env.TRIBOON_MUSIC = prevMusic;
    if (prevApi === undefined) delete process.env.TRIBOON_YTMUSICAPI; else process.env.TRIBOON_YTMUSICAPI = prevApi;
    ytmusic._resetDetection();
    ytmusic._resetYtMusicApiDetection();
  }
});
