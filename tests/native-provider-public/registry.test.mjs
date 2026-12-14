import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,mkdirSync,copyFileSync,writeFileSync,readFileSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {loadRegistry,validateRegistry,repositoryRoot,acceptanceStatus,sha256} from './registry.mjs';
import {bundleInventory,currentDiagnostics} from './cli-parity.mjs';

const registry=loadRegistry();
function clone(){return structuredClone(registry);}
function temporary(t){const path=mkdtempSync(join(tmpdir(),'zryna-public-native-registry-'));t.after(()=>rmSync(path,{recursive:true,force:true}));return path;}
function retainedFixtureRoot(t){const root=temporary(t);for(const p of [...registry.registries,...registry.syntaxCorpusAuthority,registry.m3BuildOracle,registry.m1BuildOracle,registry.currentM1OwnerBinding,...JSON.parse(readFileSync(join(repositoryRoot,registry.currentM1OwnerBinding.path))).owners,registry.currentM3BuildAuthority.owner,...registry.currentM3BuildAuthority.cases.map(c=>c.snapshot),...registry.sources.map(c=>c.source)]){const target=join(root,p.path);mkdirSync(dirname(target),{recursive:true});copyFileSync(join(repositoryRoot,p.path),target);}return root;}

test('only the reviewed advice differs for the rejected M2 bare import', () => {
  const item = registry.cliBuildCases.find(row => row.id === 'm2-build:invalid/bare-import/main.zry');
  const expected = currentDiagnostics(repositoryRoot, item);
  assert.match(expected[0].guidance, /named imports/);
  assert.match(expected[0].guidance, /typed local/);
  assert.notEqual(item.diagnostics[0].guidance, expected[0].guidance);
  for (const key of ['code', 'guidance', 'message', 'primary', 'severity', 'extra']) {
    const changed = structuredClone(item);
    changed.diagnostics[0][key] = 'altered';
    assert.throws(() => currentDiagnostics(repositoryRoot, changed));
  }
  for (const other of registry.cliBuildCases.filter(row => row !== item)) {
    assert.deepEqual(currentDiagnostics(repositoryRoot, other), other.diagnostics);
  }
});

test('the current rejection cannot come from a changed snapshot of the same length', t => {
  const root = temporary(t);
  const path = 'tests/native-provider-public/m2-module-rejection-v1.json';
  const item = registry.cliBuildCases.find(row => row.id === 'm2-build:invalid/bare-import/main.zry');
  const original = readFileSync(join(repositoryRoot, path), 'utf8');
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), original.replace('typed local', 'other local'));
  assert.throws(() => currentDiagnostics(root, item), /frozen input hash/);
});

test('frozen current sources include97 M3 roots and genuine unchanged69-root oracle',()=>{
 assert.equal(registry.sources.length,114);assert.equal(registry.sources.filter(c=>c.protocol===4).length,97);
 assert.equal(registry.cliBuildCases.filter(c=>c.profile==='data-ownership-v1'&&c.disposition==='accepted').length,35);
 assert.equal(registry.cliBuildCases.filter(c=>c.profile==='data-ownership-v1'&&c.disposition==='rejected').length,36);
 assert.equal(registry.historicalH4.blockedCaseIds.length,30);
});
test('missing, duplicated and extra source identities cannot shrink the corpus',()=>{
 for(const mutate of [r=>r.sources.pop(),r=>{r.sources[1]=r.sources[0];},r=>r.sources.push(r.sources[0])]){const changed=clone();mutate(changed);assert.throws(()=>validateRegistry(changed));}
});
test('whole source byte changes fail before executing a compiler',t=>{
 const root=retainedFixtureRoot(t),pin=registry.sources[0].source;writeFileSync(join(root,pin.path),Buffer.concat([readFileSync(join(root,pin.path)),Buffer.from('\n')]));assert.throws(()=>validateRegistry(registry,root),/assert|input|size|false/i);
});
test('unregistered source fixtures fail complete physical census',t=>{
 const root=retainedFixtureRoot(t);writeFileSync(join(root,'tests/m3-fixtures/unregistered.zry'),'');assert.throws(()=>validateRegistry(registry,root));
});
test('coherently rehashed alteredM3 oracle cannot replace independent frozen decisions',t=>{
 const root=retainedFixtureRoot(t),r=clone(),path=join(root,r.m3BuildOracle.path),oracle=JSON.parse(readFileSync(path));oracle.fixtures[0].disposition='accepted';const bytes=Buffer.from(JSON.stringify(oracle));writeFileSync(path,bytes);r.m3BuildOracle.bytes=bytes.length;r.m3BuildOracle.sha256=sha256(bytes);assert.throws(()=>validateRegistry(r,root));
});
test('not-run required lanes remain incomplete and omitted lanes reject',()=>{
 const lanes=Object.fromEntries(registry.requiredAcceptanceLanes.map(id=>[id,{status:'not-run'}]));assert.equal(acceptanceStatus(registry,lanes),'incomplete');delete lanes['ordinary-installed-no-node'];assert.throws(()=>acceptanceStatus(registry,lanes));
});
test('zero-case or skipped lanes cannot mint complete acceptance',()=>{
 for(const entry of [{status:'passed',executed:0,failed:0,skipped:0},{status:'passed',executed:1,failed:0,skipped:1},{status:'passed',executed:1,failed:1,skipped:0}]){const lanes=Object.fromEntries(registry.requiredAcceptanceLanes.map(id=>[id,entry]));assert.throws(()=>acceptanceStatus(registry,lanes));}
});
test('complete bundle inventory includes nested bytes and rejects links',t=>{
 const root=temporary(t);mkdirSync(join(root,'nested'));writeFileSync(join(root,'nested','artifact.wasm'),Buffer.from([0,97,115,109]));writeFileSync(join(root,'manifest.json'),'{}');assert.deepEqual(bundleInventory(root).map(p=>p.path),['manifest.json','nested/artifact.wasm']);
 if(process.platform!=='win32'){symlinkSync('manifest.json',join(root,'alias'));assert.throws(()=>bundleInventory(root));}
});

test('current clone-prefix BUILD decisions retain separate original owner authority',()=>{
 assert.equal(registry.cliBuildCases.length,88);assert.equal(registry.currentM3BuildAuthority.cases.length,2);
 const changed=clone();changed.cliBuildCases.find(c=>c.id==='m3-current-build:clone-prefix-aggregate').disposition='rejected';assert.throws(()=>validateRegistry(changed));
});

test('current M1 oracle preserves original owner multiplicity and all diagnostic fields',()=>{
 const row=registry.cliBuildCases.find(c=>c.id==='m1-build:gatedBooleanSource');assert.deepEqual(row.diagnosticCodes,['ZRYNA-I1006','ZRYNA-I1006','ZRYNA-I1006']);assert.equal(row.diagnostics[2].primary.span.start,53);assert.equal(row.diagnostics[2].primary.span.end,58);
 for(const mutate of [r=>r.cliBuildCases.find(c=>c.id===row.id).diagnosticCodes.pop(),r=>r.cliBuildCases.find(c=>c.id===row.id).diagnostics[0].message='different owner diagnostic']){const changed=clone();mutate(changed);assert.throws(()=>validateRegistry(changed));}
});


test('v2 current M1 binding preserves the frozen oracle and closes the current owner census',()=>{
 assert.equal(registry.format,'zryna.native-provider-public-registry.v2');assert.equal(registry.version,2);
 const binding=JSON.parse(readFileSync(join(repositoryRoot,registry.currentM1OwnerBinding.path)));
 assert.equal(binding.historicalOracleSha256,registry.m1BuildOracle.sha256);
 assert.deepEqual(binding.owners.map(owner=>owner.path),['crates/zryna-ir/src/lib.rs','crates/zryna-ir/src/scalar_type.rs','crates/zryna-semantics/src/lib.rs']);
 for(const mutate of [r=>{r.format='zryna.native-provider-public-registry.v1';r.version=1;},r=>{r.unreviewedOwner=true;},r=>{delete r.currentM1OwnerBinding;}]){const changed=clone();mutate(changed);assert.throws(()=>validateRegistry(changed));}
});

test('current M1 owner drift rejects before any compiler execution',t=>{
 const owners=JSON.parse(readFileSync(join(repositoryRoot,registry.currentM1OwnerBinding.path))).owners;
 for(const owner of owners){const root=retainedFixtureRoot(t),path=join(root,owner.path);writeFileSync(path,Buffer.concat([readFileSync(path),Buffer.from('\n')]));assert.throws(()=>validateRegistry(registry,root));}
});

test('coherently rehashed unknown duplicate unsafe or changed current M1 bindings cannot replace independent review',t=>{
 for(const mutate of [b=>{b.unreviewed=true;},b=>{b.owners.push(b.owners[0]);},b=>{b.owners[0].path='../outside.rs';},b=>{b.owners[0].sha256='0'.repeat(64);},b=>{b.historicalOracleSha256='0'.repeat(64);}]){
  const root=retainedFixtureRoot(t),changed=clone(),pin=changed.currentM1OwnerBinding,binding=JSON.parse(readFileSync(join(root,pin.path)));mutate(binding);const bytes=Buffer.from(JSON.stringify(binding));writeFileSync(join(root,pin.path),bytes);pin.bytes=bytes.length;pin.sha256=sha256(bytes);assert.throws(()=>validateRegistry(changed,root),/independent current M1 owner binding/);
 }
 const root=retainedFixtureRoot(t),changed=clone(),pin=changed.currentM1OwnerBinding;
 const bytes=Buffer.from(readFileSync(join(root,pin.path),'utf8').replace('"owners":','"owners": [], "owners":'));writeFileSync(join(root,pin.path),bytes);pin.bytes=bytes.length;pin.sha256=sha256(bytes);assert.throws(()=>validateRegistry(changed,root),/independent current M1 owner binding/);
});

test('a rehashed historical M1 oracle cannot substitute new diagnostics under the current binding',t=>{
 const root=retainedFixtureRoot(t),changed=clone(),pin=changed.m1BuildOracle,oracle=JSON.parse(readFileSync(join(root,pin.path)));oracle.cases[2].diagnostics[0].message='substituted diagnostic';const bytes=Buffer.from(JSON.stringify(oracle));writeFileSync(join(root,pin.path),bytes);pin.bytes=bytes.length;pin.sha256=sha256(bytes);assert.throws(()=>validateRegistry(changed,root));
});
