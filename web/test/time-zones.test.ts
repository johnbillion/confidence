import './dom.ts';
import {test} from 'node:test';import assert from 'node:assert/strict';
import {timeZoneSuffix,describeTime} from '../src/app/ui/schedule.tsx';
test('zone labels compare IANA zones, normalise UTC aliases, and tolerate old or invalid servers',()=>{
 assert.equal(timeZoneSuffix('UTC','America/New_York'),' America/New_York');
 assert.equal(timeZoneSuffix('Europe/London','Europe/London'),'');
 assert.equal(timeZoneSuffix('Etc/UTC','UTC'),'');
 assert.equal(timeZoneSuffix(undefined,'America/New_York'),'');
 assert.equal(timeZoneSuffix('invalid-zone','UTC'),'');
 const local=Intl.DateTimeFormat().resolvedOptions().timeZone;
 const other=local==='Pacific/Auckland'?'UTC':'Pacific/Auckland';
 assert.ok(describeTime(Date.now(),Date.now(),other).endsWith(` ${local}`));
});
