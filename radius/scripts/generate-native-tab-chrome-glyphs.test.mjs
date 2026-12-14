import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const generator=fileURLToPath(new URL('./generate-native-tab-chrome-glyphs.mjs',import.meta.url))
function run(source){return spawnSync(process.execPath,[generator,'--path',source],{encoding:'utf8'})}
function translate(source){const r=run(source);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout)}
function arc(source){
  const line=translate(source).find(line=>line.startsWith('path.addArc'))
  assert(line)
  const match=line.match(/startAngle: ([^,]+), endAngle: ([^,]+), clockwise: (true|false), transform: CGAffineTransform\(a: ([^,]+), b: ([^,]+), c: ([^,]+), d: ([^,]+), tx: ([^,]+), ty: ([^)]+)/)
  assert(match)
  const [,begin,end,clockwise,a,b,c,d,tx,ty]=match
  return {begin:+begin,end:+end,clockwise:clockwise==='true',a:+a,b:+b,c:+c,d:+d,tx:+tx,ty:+ty}
}
function position(arc,t){return [arc.tx+arc.a*Math.cos(t)+arc.c*Math.sin(t),arc.ty+arc.b*Math.cos(t)+arc.d*Math.sin(t)]}
function near(actual,expected){actual.forEach((value,index)=>assert(Math.abs(value-expected[index])<1e-9,`${actual} != ${expected}`))}

test('absolute/relative commands and repeated moveto coordinates retain endpoints',()=>{
  assert.deepEqual(translate('M1 2 3 4 l2 -1 h3 v2 z m1 1'),[
    'path.move(to: CGPoint(x: 1, y: 2))','path.addLine(to: CGPoint(x: 3, y: 4))',
    'path.addLine(to: CGPoint(x: 5, y: 3))','path.addLine(to: CGPoint(x: 8, y: 3))',
    'path.addLine(to: CGPoint(x: 8, y: 5))','path.closeSubpath()',
    'path.move(to: CGPoint(x: 2, y: 3))'])
})
test('zero-radius arcs become lines; coincident endpoints do not introduce a circle',()=>{
  assert.deepEqual(translate('M0 0 A0 3 0 0 1 4 5 A2 2 0 1 1 4 5'),[
    'path.move(to: CGPoint(x: 0, y: 0))','path.addLine(to: CGPoint(x: 4, y: 5))'])
})
for(const sweep of [0,1])for(const large of [0,1])test(`SVG arc flags ${large}/${sweep} retain branch and endpoints`,()=>{
  const a=arc(`M1 0 A1 1 0 ${large} ${sweep} 0 1`)
  near(position(a,a.begin),[1,0]);near(position(a,a.end),[0,1])
  assert.equal(a.clockwise,!sweep)
  assert.equal(Math.sign(a.end-a.begin),sweep?1:-1)
  assert.equal(Math.abs(a.end-a.begin)>Math.PI,!!large)
  near([Math.abs(a.end-a.begin)],[large?1.5*Math.PI:0.5*Math.PI])
})
test('undersized radii are enlarged to reach endpoints',()=>{
  const a=arc('M0 0 A1 1 0 0 1 10 0')
  near(position(a,a.begin),[0,0]);near(position(a,a.end),[10,0])
  near([a.a,a.d,a.tx,a.ty],[5,5,5,0])
})
test('rotated ellipse preserves endpoints and unequal radii',()=>{
  const a=arc('M2 3 A8 4 37 1 0 9 7')
  near(position(a,a.begin),[2,3]);near(position(a,a.end),[9,7])
  near([Math.hypot(a.a,a.b),Math.hypot(a.c,a.d)],[8,4])
  near([Math.atan2(a.b,a.a)],[37*Math.PI/180])
})
test('relative arc endpoint and numeric exponent syntax are preserved',()=>{
  const a=arc('M1e1,-2e0 a3 4 0 0 1 -2.5 4.5')
  near(position(a,a.begin),[10,-2]);near(position(a,a.end),[7.5,2.5])
})
test('unrecognized, truncated, nonfinite and unsupported SVG cannot silently draw',()=>{
  for(const input of ['M1','M0 0 Q1 2 3 4','M0 0 A1 1 0 2 0 2 2','M0 0 @1 2','M1e999 0','0 0','M0 0Z1 2']){
    assert.notEqual(run(input).status,0,input)
  }
})
test('committed generated geometry remains exactly reproducible',()=>{
  const result=spawnSync(process.execPath,[generator,'--check'],{encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  const receipt=JSON.parse(result.stdout)
  assert.equal(receipt.generatedSourceCurrent,true)
  assert.equal(receipt.glyphs,19)
  assert.equal(receipt.provenance.length,19)
})

function shape(node){return spawnSync(process.execPath,[generator,'--shape',JSON.stringify(node)],{encoding:'utf8'})}
function translateShape(node){const r=shape(node);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout)}
test('rect radius defaults, clamps and zero dimensions preserve SVG shape semantics',()=>{
  const rounded=translateShape(['rect',{x:'3',y:'3',width:'18',height:'18',rx:'2'}])
  assert.equal(rounded.commands.filter(x=>x.startsWith('path.addArc')).length,4)
  assert.equal(rounded.commands[0],'path.move(to: CGPoint(x: 5, y: 3))')
  const clamped=translateShape(['rect',{width:4,height:2,ry:8}])
  assert.equal(clamped.paths[0],'M2 0H2A2 1 0 0 1 4 1V1A2 1 0 0 1 2 2H2A2 1 0 0 1 0 1V1A2 1 0 0 1 2 0Z')
  assert.deepEqual(translateShape(['rect',{width:0,height:10}]).commands,[])
  assert.deepEqual(translateShape(['rect',{width:4,height:2,rx:2,ry:0}]).paths,['M0 0H4V2H0Z'])
})
test('circle uses two complete semicircles and zero radius is empty',()=>{
  const circle=translateShape(['circle',{cx:'17',cy:'18',r:'3'}])
  assert.equal(circle.commands[0],'path.move(to: CGPoint(x: 20, y: 18))')
  assert.equal(circle.commands.filter(x=>x.startsWith('path.addArc')).length,2)
  assert.equal(circle.commands.at(-1),'path.closeSubpath()')
  assert.deepEqual(translateShape(['circle',{r:0}]).commands,[])
})
test('lines and polylines preserve exact open endpoints',()=>{
  assert.deepEqual(translateShape(['line',{x1:12,y1:15,x2:12,y2:3}]).commands,
    ['path.move(to: CGPoint(x: 12, y: 15))','path.addLine(to: CGPoint(x: 12, y: 3))'])
  assert.deepEqual(translateShape(['polyline',{points:'7,10 12 15 17 10'}]).commands,
    ['path.move(to: CGPoint(x: 7, y: 10))','path.addLine(to: CGPoint(x: 12, y: 15))','path.addLine(to: CGPoint(x: 17, y: 10))'])
})
test('unhandled SVG attributes, invalid numbers and unsupported shapes fail closed',()=>{
  for(const node of [['rect',{width:2,height:-1}],['rect',{width:2,height:2,rx:-1}],
    ['circle',{r:-3}],['circle',{r:'NaN'}],['circle',{r:'2',transform:'scale(2)'}],
    ['line',{x1:''}],['polyline',{points:'1 2 3'}],['polyline',{points:'1 2 ? 3 4'}],
    ['ellipse',{rx:3,ry:2}],['path',{d:'M0 0',fill:'red'}]])assert.notEqual(shape(node).status,0,JSON.stringify(node))
})
