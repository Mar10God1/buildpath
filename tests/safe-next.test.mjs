import assert from 'node:assert/strict';
import {safeNext} from '../lib/core/safe-next.ts';
const o='https://app.example.invalid',f=x=>safeNext(x,o);
for(const bad of [null,'','https://evil.invalid','//evil.invalid','/\\\\evil.invalid','/\t/evil.invalid','javascript:alert(1)','evil','/.//evil.invalid'])assert.equal(f(bad),'/setup',String(bad));
assert.equal(f('/shared/join?token=a'),'/shared/join?token=a');assert.equal(f('/field?project=1'),'/field?project=1');
console.log('safe next: ok');
