import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const table = name => JSON.parse(read('docs/browser-conditions/tables/' + name + '.json'));

test('browser condition curriculum has closed references and source-separated proposals', () => {
  const lessons = table('lessons');
  const {goals, predicates, composition, relations} = table('semantics');
  const decisions = table('decisions');
  const policy = table('priority');
  assert.deepEqual(policy.map(r => r.order),policy.map((_,i) => i+1));
  assert.equal(policy[0].guard,'barrier');
  assert.deepEqual(new Set(policy.map(r=>r.decision)),new Set(Object.keys(decisions)));
  const native = read('scripts/native/browser_tables.rs');
  const catalog = native.split('pub const BROWSER_BEHAVIORS:')[1].split('];')[0];
  const operators = new Set([...native.matchAll(/BrowserOp::\w+ => "([A-Z_]+)"/g)].map(m=>m[1]));
  for (const d of Object.values(decisions)) if (d.native) assert.ok(operators.has(d.native));
  const behaviors = new Set([...catalog.matchAll(/\("([a-z_]+)", "/g)].map(m => m[1]));
  const classes = new Map(lessons.map(l => [l.id, l]));
  assert.equal(classes.size, 20);
  assert.equal(lessons.length, classes.size);
  for (let i=1; i<=20; i++) {
    const l = classes.get('T' + String(i).padStart(2,'0'));
    assert.ok(l && behaviors.has(l.behavior) && Object.hasOwn(goals, l.goal), l?.id);
    assert.ok(l.links.length && l.links.every(k => Object.hasOwn(composition,k)), l.id);
  }
  const ids = new Set(), owners = new Map(), cases = new Map(), signatures = new Map();
  const barriers = new Map(), episode = new Map();
  for (const split of ['train','dev','verification']) {
    const lines = read('playground/browser/conditions/' + split + '.jsonl').trim().split('\n');
    for (const line of lines) {
      const {id,source,lesson,status,input,expected,split:bucket} = JSON.parse(line);
      assert.equal(status,'rule_proposed', id);
      assert.equal(bucket, split, id);
      assert.ok(id && !ids.has(id) && classes.has(lesson), id);
      ids.add(id);
      assert.ok(source && (!owners.has(source) || owners.get(source) === split), id);
      owners.set(source,split);
      assert.deepEqual(Object.keys(input).sort(), ['candidates','goal','now','previous','when'], id);
      assert.equal(input.goal.behavior,classes.get(lesson).behavior,id);
      assert.ok(Object.hasOwn(predicates,input.when.test) && input.goal.effect, id);
      const {decision, choice, reason} = expected;
      episode.set(id,{input,decision});
      assert.ok(Object.hasOwn(decisions,decision) && reason,id);
      const choices = input.candidates;
      assert.equal(new Set(choices.map(c => c.key)).size,choices.length,id);
      for (const c of choices) assert.ok(c.key && operators.has(c.op) && c.target &&
        typeof c.allowed === 'boolean' && typeof c.fresh === 'boolean',id);
      if (decisions[decision].select) {
        const c = choices.find(c => c.key === choice);
        assert.ok(c?.allowed && c.fresh === true,id);
        if (input.goal.sameOwner) {
          assert.ok(relations.sameOwner, id);
          const owners = input.now.items
            ? input.now.items.filter(item => item[input.when.field] === input.when.value).map(item=>item.owner)
            : [input.now.owner];
          assert.deepEqual(owners,[c.owner],id);
          assert.ok(c.owner,id);
          assert.equal(choices.filter(other => other.target===c.target && other.owner===c.owner &&
            other.allowed && other.fresh).length,1,id);
        }
      } else assert.equal(choice,null,id);
      if (input.now.barrier) assert.equal(decision,'pause',id);
      if (input.now.consumed || input.now.receipt === 'pending') assert.notEqual(decision,'act',id);
      if (input.now.remaining === 0) assert.ok(['stop','done','unknown','pause'].includes(decision),id);
      if (lesson === 'T08') {
        assert.equal(input.goal.mode,'Ensure',id);
        const value = input.now[input.when.field];
        assert.equal(decision,value == null ? 'unknown' : value === input.goal.value ? 'done' : 'act',id);
      }
      if (lesson === 'T17') {
        assert.equal(input.goal.mode,'Maintain',id);
        assert.ok(Number.isInteger(input.now.tick) && Number.isInteger(input.goal.endTick),id);
        if (decision === 'done') assert.ok(input.now.tick >= input.goal.endTick && input.now.checked === input.goal.value,id);
      }
      if (input.now.coverage === 'occluded' || input.previous?.coverage === 'occluded')
        assert.equal(decision,'unknown',id);
      if (lesson === 'T19' && input.goal.root?.behavior === 'collect') {
        const complete = new Set(input.now.seen).size >= input.goal.root.value;
        assert.equal(input.now.query,input.goal.root.query,id);
        assert.ok(choices.some(c => c.allowed && c.fresh),id);
        assert.equal(decision,input.now.barrier ? 'pause' : complete ? 'done' : 'act',id);
        const {barrier,...facts} = input.now;
        const pair = JSON.stringify({...input,now:facts});
        if (!barriers.has(pair)) barriers.set(pair,new Set());
        barriers.get(pair).add(decision);
      }
      if (decision === 'wait') assert.ok(input.now.anchor && input.now.remaining > 0,id);
      if (decision === 'act' && ['appeared','disappeared'].includes(input.when.test)) {
        const rising = input.when.test === 'appeared';
        assert.equal(input.previous.visible,!rising,id);
        assert.equal(input.now.visible,rising,id);
        assert.ok(input.previous.scope && input.previous.scope === input.now.scope,id);
        assert.equal(input.now.consumed,false,id);
      }
      const sig = JSON.stringify(input, (key,value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))) : value);
      assert.ok(!signatures.has(sig),id + ' duplicates ' + signatures.get(sig));
      signatures.set(sig,id);
      if (split === 'train') {
        if (!cases.has(lesson)) cases.set(lesson,new Set());
        cases.get(lesson).add(JSON.stringify([decision,choice]));
      }
    }
  }
  for (const l of lessons) assert.ok(cases.get(l.id)?.size >= 2, l.id + ' needs contrasting train proposals');
  for (const branch of ['done','act']) {
    assert.ok([...barriers.values()].some(s=>s.has('pause') && s.has(branch)),branch);
  }
  const revealed = episode.get('train-018'), hidden = episode.get('train-069');
  assert.equal(revealed.decision,'act');
  assert.deepEqual(hidden.input,{...revealed.input, previous:{...revealed.input.previous,coverage:'occluded'}});
  const rollback = episode.get('train-063').input;
  assert.ok(rollback.previous.pendingEvent && rollback.previous.pendingEvent === rollback.now.invalidatedEvent);
});
