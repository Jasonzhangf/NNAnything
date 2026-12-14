// Syntax observations only. Never import or execute files from the queried repository.
import ts from 'typescript';

export function inspectSource(file,text){
  const tree=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
  const arrays=new Set(), owners=[], calls=new Map();
  let checker;
  function visit(node,owner){
    if(ts.isCallExpression(node)){
      const name=ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      if(ts.isIdentifier(name)) calls.set(name.getStart(tree),name);
    }
    if(ts.isFunctionLike(node)){
      const name=node.name;
      owner=name && ts.isIdentifier(name) ? name : undefined;
    }
    if(ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
       ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) &&
       node.initializer && ts.isArrayLiteralExpression(node.initializer)){
      arrays.add(node.name.getStart(tree));
    }
    if(owner && ts.isStringLiteralLike(node)){
      const pos=tree.getLineAndCharacterOfPosition(owner.getStart(tree));
      owners.push({start:node.getStart(tree),end:node.end,name:owner.text,line:pos.line+1,col:pos.character+1});
    }
    ts.forEachChild(node,child=>visit(child,owner));
  }
  if(!tree.parseDiagnostics.length) visit(tree,undefined);
  // Native columns may count Unicode code points or bytes. Accept only unambiguous ASCII prefixes.
  function offset(m,target){
    const start=tree.getLineStarts()[m.line-1], at=start+m.col-1;
    return start!==undefined && /^[\x00-\x7f]*$/.test(text.slice(start,at)) &&
      text.startsWith(target,at) ? at : -1;
  }
  return {
    bindsCall(m,owner){
      const name=calls.get(offset(m,owner.name));
      if(!name) return false;
      if(!checker){
        const options={allowJs:true,noLib:true,noResolve:true,types:[]};
        const host=ts.createCompilerHost(options);
        host.getSourceFile=path=>path===file ? tree : undefined;
        checker=ts.createProgram([file],options,host).getTypeChecker();
      }
      const declarations=checker.getSymbolAtLocation(name)?.declarations;
      if(declarations?.length!==1 || !declarations[0].name) return false;
      const pos=tree.getLineAndCharacterOfPosition(declarations[0].name.getStart(tree));
      return pos.line+1===owner.line && pos.character+1===owner.col;
    },
    isConstArray:(m,target)=>arrays.has(offset(m,target)),
    owner(m,target){
      const at=offset(m,target);
      const o=owners.find(x=>x.start<at && at+target.length<x.end);
      if(o && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(o.name)) return {name:o.name,line:o.line,col:o.col};
    }
  };
}
