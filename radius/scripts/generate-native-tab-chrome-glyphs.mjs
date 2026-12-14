#!/usr/bin/env node
// Build-time translation only: no SVG parsing, filesystem IO or web rendering
// is needed by native controls. Unknown path commands fail explicitly.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync,realpathSync} from 'node:fs'
import {dirname,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..')
const reference='2477b908b6853f69c6da48933c7bfebe8d555216'
const hash=s=>createHash('sha256').update(s).digest('hex')
const number=x=>{assert(Number.isFinite(x));return String(Object.is(x,-0)?0:x)}
const point=([x,y])=>`CGPoint(x: ${number(x)}, y: ${number(y)})`
// Test the same translator without loading packages or repository source.
if(process.argv[2]==='--path'){
  assert.equal(process.argv.length,4,'--path requires exactly one SVG path')
  console.log(JSON.stringify(pathCommands(process.argv[3])))
  process.exit(0)
}
if(process.argv[2]==='--shape'){
  assert.equal(process.argv.length,4,'--shape requires exactly one SVG node')
  const paths=shapePaths(JSON.parse(process.argv[3]))
  console.log(JSON.stringify({paths,commands:paths.flatMap(pathCommands)}))
  process.exit(0)
}
const lucide=realpathSync(resolve(root,'radius/node_modules/lucide-react'))
assert.equal(JSON.parse(readFileSync(resolve(lucide,'package.json'))).version,'0.500.0')
const provenance=[]
const glyphs=[]
const sourcePath='radius/src/renderer/features/tabs/components/tabs-sidebar-primitives.tsx'
const source=execFileSync('git',['show',reference+':'+sourcePath],{cwd:root,encoding:'utf8'})
const close=source.match(/const CLOSE_ICON_PATH =\s*'([^']+)'/)?.[1]
assert(close)
provenance.push({path:sourcePath,commit:reference,sha256:hash(source)})
glyphs.push({name:'sidebarClose',viewBox:8,filled:true,paths:[close]})
for(const [name,file]of [['chevronDown','chevron-down'],['folderOpen','folder-open'],['folderClosed','folder-closed'],['squarePen','square-pen'],['groupClose','x'],['worktreeSplit','split'],['addressSplit','columns-2'],['addressBookmark','bookmark'],['addressDownload','download'],['addressSearch','search'],['profileUserRound','user-round'],
  ['gitPullRequest','git-pull-request'],['gitPullRequestDraft','git-pull-request-draft'],
  ['gitPullRequestClosed','git-pull-request-closed'],['gitMerge','git-merge'],['workflow','workflow']]){
  const path=`dist/esm/icons/${file}.js`,source=readFileSync(resolve(lucide,path),'utf8')
  const array=source.match(/const __iconNode = ([\s\S]*?);\nconst /)?.[1]
  assert(array,file);const nodes=parseNodes(array)
  const paths=nodes.flatMap(shapePaths)
  provenance.push({package:'lucide-react',version:'0.500.0',path,sha256:hash(source)})
  glyphs.push({name,viewBox:24,filled:false,paths,nodes})
}
const addressSourcePath='radius/src/renderer/features/navigation/components/address-bar.tsx'
const addressSource=execFileSync('git',['show',reference+':'+addressSourcePath],{cwd:root,encoding:'utf8'})
const siteSettings=addressSource.match(/function SiteSettingsIcon[\s\S]*?<path d="([^"]+)"/)?.[1]
assert(siteSettings)
provenance.push({path:addressSourcePath,commit:reference,sha256:hash(addressSource)})
glyphs.push({name:'addressSettings',viewBox:256,filled:true,paths:[siteSettings]})
const hatPath='radius/src/renderer/shared/icons/hat-glasses.ts'
const hatSource=execFileSync('git',['show',reference+':'+hatPath],{cwd:root,encoding:'utf8'})
const hatNodes=parseNodes(hatSource.match(/createLucideIcon\('hat-glasses', ([\s\S]+)\)/)?.[1])
provenance.push({path:hatPath,commit:reference,sha256:hash(hatSource)})
glyphs.push({name:'privateHatGlasses',viewBox:24,filled:false,paths:hatNodes.flatMap(shapePaths),nodes:hatNodes})

function parseNodes(array){
  assert.equal(typeof array,'string')
  // Parse the repository/package's literal data only; never execute icon code.
  return JSON.parse(array.replace(/'([^'\\]*)'/g,(_,value)=>JSON.stringify(value))
    .replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g,'$1"$2":').replace(/,\s*([\]}])/g,'$1'))
}

export function shapePaths(node){
  assert(Array.isArray(node)&&node.length===2,'expected SVG [tag, attributes]')
  const [tag,a]=node;assert(a&&typeof a==='object'&&!Array.isArray(a))
  const allowed={path:['d'],rect:['x','y','width','height','rx','ry'],circle:['cx','cy','r'],line:['x1','y1','x2','y2'],polyline:['points']}
  assert(allowed[tag],'unsupported SVG shape '+tag)
  for(const key of Object.keys(a))assert(key==='key'||allowed[tag].includes(key),'unsupported SVG attribute '+key)
  const scalar=(name,fallback)=>{
    if(a[name]===undefined){assert(fallback!==undefined,'missing '+name);return fallback}
    assert(['string','number'].includes(typeof a[name])&&String(a[name]).trim()!=='')
    const value=Number(a[name]);assert(Number.isFinite(value));return value
  }
  if(tag==='path'){assert.equal(typeof a.d,'string');return [a.d]}
  if(tag==='line')return [`M${scalar('x1',0)} ${scalar('y1',0)}L${scalar('x2',0)} ${scalar('y2',0)}`]
  if(tag==='polyline'){
    assert.equal(typeof a.points,'string')
    const tokens=a.points.match(/[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g)??[]
    assert.equal(tokens.join(''),a.points.replace(/[\s,]+/g,''))
    const points=tokens.map(Number);assert(points.length>=4&&points.length%2===0&&points.every(Number.isFinite))
    return ['M'+points.slice(0,2).join(' ')+'L'+points.slice(2).join(' ')]
  }
  if(tag==='circle'){
    const cx=scalar('cx',0),cy=scalar('cy',0),r=scalar('r');assert(r>=0)
    return r===0?[]:[`M${cx+r} ${cy}A${r} ${r} 0 0 1 ${cx-r} ${cy}A${r} ${r} 0 0 1 ${cx+r} ${cy}Z`]
  }
  const x=scalar('x',0),y=scalar('y',0),w=scalar('width'),h=scalar('height')
  assert(w>=0&&h>=0);if(w===0||h===0)return []
  let rx=scalar('rx',a.ry===undefined?0:scalar('ry')),ry=scalar('ry',rx)
  assert(rx>=0&&ry>=0);rx=Math.min(rx,w/2);ry=Math.min(ry,h/2)
  if(rx===0||ry===0)return [`M${x} ${y}H${x+w}V${y+h}H${x}Z`]
  return [`M${x+rx} ${y}H${x+w-rx}A${rx} ${ry} 0 0 1 ${x+w} ${y+ry}V${y+h-ry}A${rx} ${ry} 0 0 1 ${x+w-rx} ${y+h}H${x+rx}A${rx} ${ry} 0 0 1 ${x} ${y+h-ry}V${y+ry}A${rx} ${ry} 0 0 1 ${x+rx} ${y}Z`]
}

export function pathCommands(source){
  const tokens=source.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g)??[]
  assert.equal(tokens.join(''),source.replace(/[\s,]+/g,''),'unrecognized SVG token')
  let index=0,command,at=[0,0],start=[0,0];const lines=[]
  const read=()=>{assert(index<tokens.length&&!/^[a-z]$/i.test(tokens[index]));const value=Number(tokens[index++]);assert(Number.isFinite(value));return value}
  while(index<tokens.length){
    if(/^[a-z]$/i.test(tokens[index]))command=tokens[index++]
    assert(command,'missing path command')
    const relative=command===command.toLowerCase(),op=command.toUpperCase()
    const pair=()=>{const p=[read(),read()];return relative?[p[0]+at[0],p[1]+at[1]]:p}
    if(op==='Z'){lines.push('path.closeSubpath()');at=[...start];command=undefined;continue}
    if(op==='M'||op==='L'){
      const to=pair();lines.push(`path.${op==='M'?'move':'addLine'}(to: ${point(to)})`);at=to
      if(op==='M'){start=[...at];command=relative?'l':'L'}
    }else if(op==='H'||op==='V'){
      const axis=op==='H'?0:1,to=[...at];to[axis]=read()+(relative?at[axis]:0)
      lines.push(`path.addLine(to: ${point(to)})`);at=to
    }else if(op==='A'){
      let rx=Math.abs(read()),ry=Math.abs(read());const phi=read()*Math.PI/180,large=read(),sweep=read(),to=pair()
      assert([0,1].includes(large)&&[0,1].includes(sweep))
      if(at[0]===to[0]&&at[1]===to[1])continue
      if(rx===0||ry===0){lines.push(`path.addLine(to: ${point(to)})`);at=to;continue}
      const c=Math.cos(phi),s=Math.sin(phi),dx=(at[0]-to[0])/2,dy=(at[1]-to[1])/2,x=c*dx+s*dy,y=-s*dx+c*dy
      const scale=x*x/(rx*rx)+y*y/(ry*ry);if(scale>1){rx*=Math.sqrt(scale);ry*=Math.sqrt(scale)}
      const factor=(large===sweep?-1:1)*Math.sqrt(Math.max(0,(rx*rx*ry*ry-rx*rx*y*y-ry*ry*x*x)/(rx*rx*y*y+ry*ry*x*x)))
      const cxp=factor*rx*y/ry,cyp=-factor*ry*x/rx,cx=c*cxp-s*cyp+(at[0]+to[0])/2,cy=s*cxp+c*cyp+(at[1]+to[1])/2
      const ux=(x-cxp)/rx,uy=(y-cyp)/ry,vx=(-x-cxp)/rx,vy=(-y-cyp)/ry,begin=Math.atan2(uy,ux)
      let delta=Math.atan2(ux*vy-uy*vx,ux*vx+uy*vy);if(!sweep&&delta>0)delta-=2*Math.PI;if(sweep&&delta<0)delta+=2*Math.PI
      lines.push(`path.addArc(center: .zero, radius: 1, startAngle: ${number(begin)}, endAngle: ${number(begin+delta)}, clockwise: ${!sweep}, transform: CGAffineTransform(a: ${number(rx*c)}, b: ${number(rx*s)}, c: ${number(-ry*s)}, d: ${number(ry*c)}, tx: ${number(cx)}, ty: ${number(cy)}))`)
      at=to
    }else throw Error(`Unsupported SVG command ${command}`)
  }
  return lines
}
const cases=glyphs.map(g=>`    case .${g.name}:\n${g.paths.flatMap(pathCommands).map(x=>'      '+x).join('\n')}`).join('\n')
const swift=`// Generated by radius/scripts/generate-native-tab-chrome-glyphs.mjs.\n// sidebarClose/addressSettings are exact Radius filled SVG assets.\n// Other shapes: lucide-react0.500.0 or Radius's custom Lucide node data;\n// see THIRD_PARTY_NOTICES.md. Source commit ${reference}.\n// Native draw geometry only: no runtime SVG parsing or web icon layer.\nimport CoreGraphics\n\nenum RadiusNativeTabChromeGlyph: CaseIterable, Sendable {\n  case ${glyphs.map(x=>x.name).join(', ')}\n  var viewBox: CGFloat {\n    switch self { case .sidebarClose: 8; case .addressSettings: 256; default: 24 }\n  }\n  var filled: Bool { self == .sidebarClose || self == .addressSettings }\n  func path() -> CGPath {\n    let path = CGMutablePath()\n    switch self {\n${cases}\n    }\n    return path\n  }\n}\n`
const target=resolve(root,'radius/native/macos-native-browser-shell/src/swift/Sources/RadiusNativeTabs/RadiusNativeTabChromeGlyphs.generated.swift')
if(process.argv.includes('--check')){assert.equal(readFileSync(target,'utf8'),swift);console.log(JSON.stringify({generatedSourceCurrent:true,glyphs:glyphs.length,provenance}))}
else console.log(JSON.stringify({swift,provenance,glyphs,license:readFileSync(resolve(lucide,'LICENSE'),'utf8')}))
