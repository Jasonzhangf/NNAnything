// Split by authored source BEFORE deriving paired examples. Public regression only.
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
      body:'<label>Nickname <input name="nickname" placeholder="nickname"></label>',
      conditions:[{id:'edit',kind:'fill_slot',slotName:'nickname',expectedValue:'sun'}],
      barrier:'<div>请完成安全验证</div>'},
    {split:'dev',source:'expand-details',lesson:'T01',
      body:'<details><summary role="button">Show</summary><p>Opened</p></details>',
      conditions:[{id:'expand',kind:'click_target',expectedValue:'Show'},{id:'proof',kind:'reach_text',expectedValue:'Opened'}],
      barrier:'<aside>访问异常</aside>'},
    {split:'verification',source:'sibling-cards',lesson:'T07',
      body:'<article>West<button onclick="this.textContent=\'Wrong\'">Open</button></article>'+
           '<article>East<button onclick="this.textContent=\'EastReady\'">Open</button></article>',
      containerFilter:{mustInclude:['East'],mustExclude:['West']},
      conditions:[{id:'open',kind:'click_target',expectedValue:'Open'},{id:'proof',kind:'reach_text',expectedValue:'EastReady'}],
      barrier:'<footer>操作过于频繁</footer>'}
  ]
};
