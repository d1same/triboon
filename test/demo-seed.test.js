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
