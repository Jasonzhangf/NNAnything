import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

const routes = JSON.parse(readFileSync(new URL('../scripts/native/publisher-routes.json', import.meta.url)));
for (const [home, article] of [
  ['https://www.ithome.com/', '/1/050/753.htm'],
  ['https://www.theverge.com/', '/tech/123456/alpha-beta'],
  ['https://techcrunch.com/', '/2027/01/01/alpha-beta/'],
]) {
  test(`publisher route contract: ${home}`, () => {
    const rows = routes.filter(([url]) => url === home);
    assert.equal(rows.length, 1);
    const grammar = new RegExp(rows[0][1]);
    assert(grammar.test(article));
    for (const invalid of ['/category/alpha/', `${article}?utm_source=test`, `${article}#top`]) {
      assert.equal(grammar.test(invalid), false, invalid);
    }
  });
}
