import {test} from 'node:test';
import assert from 'node:assert/strict';
import {latencyCheck} from '../scripts/latency-check.mjs';

test('one temporary tab only, immediate read matches each write, cleanup on mismatch',async()=>{
  for(const fail of [false,true]) {
    let title,last,deleted=0;
    const client=async(path,body)=>{
      if (body?.requests?.[0].addSheet) {
        const properties=body.requests[0].addSheet.properties;
        title=properties.title;
        assert.ok(properties.hidden);
        return {replies:[{addSheet:{properties:{...properties,sheetId:17}}}]};
      }
      if (body?.requests) {
        assert.deepEqual(body.requests,[{deleteSheet:{sheetId:17}}]);deleted++;return {};
      }
      if (body?.data) {
        last=body.data[0];assert.ok(last.range.includes(title));return {totalUpdatedCells:16};
      }
      assert.equal(new URLSearchParams(path.split('?')[1]).get('ranges'),last.range);
      return {valueRanges:[{values:fail?[[]]:last.values}]};
    };
    const result=latencyCheck({client,runs:3,lookup:async()=>true,probe:async()=>true});
    if (fail) await assert.rejects(result,/mismatch/);
    else assert.equal((await result).combined.n,3);
    assert.equal(deleted,1);
  }
});
