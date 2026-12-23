import {test} from 'node:test';import assert from 'node:assert/strict';
import {createServer} from 'node:http';import {readFile} from 'node:fs/promises';import {resolve,extname,sep} from 'node:path';import {fileURLToPath} from 'node:url';import {chromium} from 'playwright';
const root=fileURLToPath(new URL('../dist/',import.meta.url));
test('menus use real anchored popovers above clipping containers, with selection and dismissal',async()=>{
 const server=createServer(async(req,res)=>{try{res.setHeader('Content-Security-Policy', "style-src 'self'");const path=new URL(req.url,'http://localhost').pathname;if(path==='/'){res.setHeader('content-type','text/html');res.end('<link rel="stylesheet" href="/styles.css"><div id="fixture"></div>');return;}const file=resolve(root,'.'+path);if(!file.startsWith(root.endsWith(sep)?root:root+sep)){res.writeHead(404).end();return;}res.setHeader('content-type',extname(file)==='.js'||extname(file)==='.mjs'?'text/javascript':extname(file)==='.css'?'text/css':'application/octet-stream');res.end(await readFile(file));}catch{res.writeHead(404).end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await chromium.launch(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{});const page=await browser.newPage({viewport:{width:412,height:860}});await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(async()=>{const[{h,render},{Menu,useContextMenu}]=await Promise.all([import('/vendor/preact.mjs'),import('/js/web/src/app/ui/common.js')]);const items=[{label:'New session',onClick:()=>{window.picked='new';}},{label:'Disabled',disabled:true,onClick:()=>{window.picked='disabled';}}];function Demo(){const context=useContextMenu(()=>items);return h('div',{onContextMenu:context.onContextMenu,style:{position:'fixed',inset:0}},h('div',{style:{position:'absolute',bottom:'80px',right:'8px',width:'100px',height:'40px',overflow:'hidden'}},h(Menu,{up:true,items,trigger:open=>h('button',{onClick:open},'Open menu')})),context.menu);}render(h(Demo),document.getElementById('fixture'));});
  await page.getByRole('button',{name:'Open menu'}).click();let menu=page.getByRole('menu');await menu.waitFor();assert.equal(await menu.evaluate(el=>el.matches(':popover-open')),true);assert.notEqual(await menu.evaluate(el=>getComputedStyle(el).positionAnchor),'auto');let rect=await menu.boundingBox();assert.ok(rect.x>=0&&rect.y>=0&&rect.x+rect.width<=412&&rect.y+rect.height<=860);
  await page.getByRole('menuitem',{name:'New session'}).click();assert.equal(await page.evaluate(()=>window.picked),'new');assert.equal(await page.getByRole('menu').count(),0);
  await page.getByRole('button',{name:'Open menu'}).click();await page.keyboard.press('Escape');assert.equal(await page.getByRole('menu').count(),0);
  // Repeated trigger clicks must close and reopen the native popover without stale toggle state.
  await page.getByRole('button',{name:'Open menu'}).click();
  await page.getByRole('button',{name:'Open menu'}).click();
  assert.equal(await page.getByRole('menu').count(),0);
  await page.getByRole('button',{name:'Open menu'}).click();
  await page.getByRole('menuitem',{name:'Disabled'}).isDisabled().then(disabled=>assert.equal(disabled,true));
  await page.keyboard.press('Escape');
  await page.mouse.click(405,850,{button:'right'});menu=page.getByRole('menu');await menu.waitFor();assert.equal(await menu.evaluate(el=>el.matches(':popover-open')),true);rect=await menu.boundingBox();assert.ok(rect.x+rect.width<=412&&rect.y+rect.height<=860);await page.mouse.click(5,5);assert.equal(await page.getByRole('menu').count(),0);
 }finally{await browser?.close();await new Promise(r=>server.close(r));}
});
