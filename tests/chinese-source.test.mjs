import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeSyntax, parseReality, parseRealityWithLocations } from '../src/parser.mjs';
import { tryCompileReality } from '../src/compiler.mjs';
import { compileSourceSelfHosted } from '../src/selfhost-compiler.mjs';
import { runNativeBytecode } from '../src/native-vm.mjs';

const en = "reality Test {\n  facet 世界.能量:Number=100\n  subject 创造者 { warrant world.write on 世界 }\n  emergence 唤醒 {\n    cause 创造者\n    when 世界.能量 > 0\n    needs world.write on 世界\n    alter 世界.能量 <- 世界.能量 * 2\n    preserve 世界.能量 >= 0\n    witness \"现实。能量\"\n  }\n  foresee 唤醒\n  realize 唤醒\n}";
const zh = "现实 Test 【\n  属性 世界。能量：数值＝100\n  主体 创造者 【 授权 world。write 于 世界 】\n  规则 唤醒 【\n    发起者 创造者\n    条件 世界。能量 大于 0\n    需要 world。write 于 世界\n    改变 世界。能量 改为 世界。能量 乘 2\n    保持 世界。能量 ≥ 0\n    见证 “现实。能量”\n  】\n  预演 唤醒\n  实现 唤醒\n】";
const mixed = "reality Test 【\n  facet 世界。能量：数值＝100\n  主体 创造者 【 授权 world。write 于 世界 】\n  规则 唤醒 【\n    发起者 创造者\n    条件 世界。能量 大于 0\n    需要 world。write 于 世界\n    改变 世界。能量 ← 世界。能量 * 2\n    保持 世界。能量 ≥ 0\n    见证 “现实。能量”\n  】\n  预演 唤醒\n  realize 唤醒\n】";
test('Chinese syntax, raw ranges and legacy names', () => {
  for (const source of [zh, mixed]) {
    assert.equal(nativeSyntax(source), en);
    assert.equal(tryCompileReality(source).ok, true);
    const {ast, locations} = parseRealityWithLocations(source);
    assert.equal(locations.get(ast.body[0]).start.line, 1);
    assert.equal(ast.body[0].path, '世界.能量');
    assert.equal(tryCompileReality(source.replace('授权 world。write 于 世界', '')).ok, false);
  }
  assert.equal(parseReality('reality X { facet 属性 : Number = 1 }').body[0].path, '属性');
  assert.equal(tryCompileReality('reality X { facet x : 真值 = 真 }').ok, true);
});
test('native compilation and invariant rejection', () => {
  for (const source of [en, zh, mixed]) {
    const result = runNativeBytecode(compileSourceSelfHosted(source));
    assert.equal(result.state['世界.能量'], 200);
  }
  assert.throws(() => runNativeBytecode(compileSourceSelfHosted(zh.replace('≥ 0', '≥ 201'))), /preserve|bound/i);
});
