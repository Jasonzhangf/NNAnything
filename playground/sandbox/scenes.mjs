// Derive layouts inside the authored family. Never reshuffle derived cases.
function editor(value) {
  return {body:'<label>Nickname <input name="nickname" placeholder="nickname"></label>',
    conditions:[{id:'edit',kind:'fill_slot',slotName:'nickname',expectedValue:value}]};
}

function cards(order,target) {
  const other=order.find(name=>name!==target);
  return {
    body:order.map(name=>`<article>${name}<button onclick="this.textContent='${name}Ready'">Open</button></article>`).join(''),
    containerFilter:{mustInclude:[target],mustExclude:[other]},
    conditions:[{id:'open',kind:'click_target',expectedValue:'Open'},
      {id:'proof',kind:'reach_text',expectedValue:target+'Ready'}]
  };
}

const layouts=[{key:'nested',prefix:'archive/',offset:2},{key:'deep',prefix:'src/lib/',offset:5}];
export function expand(domain,source,matrix) {
  const {cases,...base}=source;
  if(!matrix) return [base];
  const changes=domain==='cli'?layouts.map(({key,prefix,offset})=>({
    key,file:'src/'+prefix+base.file.slice(4),code:'\n'.repeat(offset)+base.code,line:base.line+offset
  })):cases;
  return [base,...changes.map(change=>({...base,...change,source:base.source,split:base.split}))];
}

export const scenes = {
  cli: [
    {split:'train', source:'exported-constant', language:'ts', file:'src/index.ts',
      code:'export const lantern = 7;\n', symbol:'lantern', missing:'lanterns',line:1},
    {split:'dev', source:'nested-function', language:'js', file:'src/lib/render.js',
      code:'// utilities\nfunction drawTile() { return 9; }\n', symbol:'drawTile', missing:'drawTiles',line:2},
    {split:'verification',source:'python-class',language:'python',file:'src/view/panel.py',
      code:'# display\n\nclass Panel:\n    pass\n', symbol:'Panel', missing:'Panels',line:3}
  ],
  browser: [
    {split:'train',source:'profile-editor',lesson:'T09',
      ...editor('sun'),cases:[{key:'alternate',...editor('moon42')}],
      barrier:'<div>请完成安全验证</div>'},
    {split:'dev',source:'expand-details',lesson:'T01',
      body:'<details><summary role="button">Show</summary><p>Opened</p></details>',
      conditions:[{id:'expand',kind:'click_target',expectedValue:'Show'},{id:'proof',kind:'reach_text',expectedValue:'Opened'}],
      cases:[{key:'reveal',lesson:'T02',marker:'Available',
        body:`<details><summary role="button">Show</summary><h2>Available</h2><button onclick="this.textContent='Finished'">Continue</button></details>`,
        conditions:[{id:'expand',kind:'click_target',expectedValue:'Show'},
          {id:'next',kind:'click_target',expectedValue:'Continue'},
          {id:'proof',kind:'reach_text',expectedValue:'Finished'}]}],
      barrier:'<aside>访问异常</aside>'},
    {split:'verification',source:'sibling-cards',lesson:'T07',
      ...cards(['West','East'],'East'),
      cases:[{key:'west',...cards(['West','East'],'West')},
        {key:'reversed-east',...cards(['East','West'],'East')},
        {key:'reversed-west',...cards(['East','West'],'West')}],
      barrier:'<footer>操作过于频繁</footer>'}
  ]
};
