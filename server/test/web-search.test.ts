import {test} from 'node:test';import assert from 'node:assert/strict';import {parseSearchResults} from '../src/agents/web-search.ts';
test('search results parse quoted brackets, preserve Markdown, and reject unsafe or duplicate links',()=>{
 const parsed=parseSearchResults('**Summary**\nLinks: '+JSON.stringify([{title:'A [reference]',url:'https://example.com/a'},{title:'duplicate',url:'https://example.com/a'},{title:'unsafe',url:'javascript:alert(1)'},{url:'https://bad.example'}])+'\nMore detail.');
 assert.deepEqual(parsed,{results:[{title:'A [reference]',url:'https://example.com/a'}],summary:'**Summary**\n\nMore detail.'});
 assert.equal(parseSearchResults('Links: [broken'),null);assert.equal(parseSearchResults('normal tool output'),null);
});
