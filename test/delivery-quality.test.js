import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ad, clock, htmlResponse, jsonResponse, memoryStore, run, scriptedSite } from './harness.js';
import { CHARGE_SHOPIFY } from '../src/constants.js';
import { compareAffiliateSnapshots } from '../src/affiliate.js';

const sharedInput = { ads: [ad()], stateScope: 'qa', respectRobots: false };
const env = { APIFY_USER_ID: 'fixture-user' };
function siteAt(status) {
  const routes = {'shop.test/landing': status === 'timeout' ? {error:'timeout'} : htmlResponse('Buy now', status)};
  return scriptedSite(routes);
}

test('unknown affiliate observations cannot trigger or overwrite a known redirect baseline', async () => {
  const previous = {links:{x:{destinationUrl:'https://shop.test/landing',finalUrl:'https://merchant.test/',destinationStatus:'ok',trackingStatus:'ok',trackingIssueTypes:[]}}};
  const unknown = {...previous.links.x,finalUrl:'https://shop.test/landing',destinationStatus:'timeout',trackingStatus:'not_configured'};
  assert.deepEqual(compareAffiliateSnapshots(previous,{x:unknown}),[]);
  const store = memoryStore();
  const time = clock();
  const redirect = scriptedSite({'shop.test/landing':{status:302,headers:{location:'https://merchant.test/'},body:''},'merchant.test/':htmlResponse('Buy now')});
  const input = {...sharedInput,ads:[ad({expectedDomain:'merchant.test'})]};
  const first = await run(input,{site:redirect,store,clock:time,runId:'qa-1',env});
  assert.equal(first.rows[0].destinationStatus,'ok');
  time.advance(60000);
  const second = await run(input,{site:siteAt('timeout'),store,clock:time,runId:'qa-2',env});
  assert.deepEqual(second.summary.changeAlerts,[]);
  time.advance(60000);
  const third = await run(input,{site:redirect,store,clock:time,runId:'qa-3',env});
  assert.deepEqual(third.summary.changeAlerts,[]);
});

test('same product is fetched once but each selected variant is classified correctly', async () => {
  let checked=0;
  for(let n=0;n<100;n++) {
    const routes={}; const ads=[]; const products=3;
    for(let p=0;p<products;p++) {
      let variants=[];
      for(let v=0;v<5;v++) {
        const id=String(1000+p*10+v); const available=(n+v)%2===0;
        variants.push({id:Number(id),title:`Variant ${id}`,available,price:1000+v});
        const path=`/landing-${p}-${v}`;
        routes[`shop.test${path}`]=htmlResponse('Buy now');
        ads.push(ad({adId:`${p}-${v}`,destinationUrl:`https://shop.test${path}`,shopifyProductUrl:`https://shop.test/products/p-${p}`,variantId:id}));
      }
      routes[`shop.test/products/p-${p}.js`]=jsonResponse({id:p+1,variants});
    }
    if(n%2) ads.reverse();
    const site=scriptedSite(routes);
    const result=await run({ads,respectRobots:false},{site,runId:`stress-${n}`});
    assert.equal(result.rows.length,15);
    for(const row of result.rows) {
      const v=Number(row.shopifyVariantId)%10;
      assert.equal(row.shopifyAvailability,(n+v)%2===0?'in_stock':'out_of_stock');
      assert.equal(row.shopifyVariantTitle,`Variant ${row.shopifyVariantId}`);
      assert.equal(row.shopifyPriceMinor,1000+v);
      checked++;
    }
    assert.equal(site.calls.filter(x=>x.path.startsWith('/products/')).length,3);
    assert.equal(result.charges.filter(x=>x.eventName===CHARGE_SHOPIFY).length,3);
    assert.equal(result.summary.shopifyCharged,3);
  }
  assert.equal(checked,1500);
});

test('conflicting Shopify variants on a single destination are rejected rather than silently misassigned', async () => {
  const base={shopifyProductUrl:'https://shop.test/products/coat'};
  await assert.rejects(run({ads:[ad({...base,variantId:'123'}),ad({...base,adId:'ad-2',variantId:'456'})]}, {site:scriptedSite({})}), /invalid items/);
});

test('case-sensitive destination paths and query values remain distinct', async () => {
  const site=scriptedSite({'shop.test/Item?x=ABC':htmlResponse('Buy now'), 'shop.test/item?x=abc':htmlResponse('missing',404)});
  const result=await run({ads:[ad({destinationUrl:'https://shop.test/Item?x=ABC'}),ad({adId:'2',destinationUrl:'https://shop.test/item?x=abc'})],respectRobots:false},{site});
  assert.equal(result.rows.length,2);
  assert.deepEqual(result.rows.map(x=>x.destinationStatus),['ok','broken']);
});

test('separate authenticated scopes do not share affiliate baselines', async () => {
  const store=memoryStore();
  const first=await run(sharedInput,{site:siteAt(200),store,runId:'user-a',env:{APIFY_USER_ID:'owner-a'}});
  const second=await run(sharedInput,{site:siteAt(404),store,runId:'user-b',env:{APIFY_USER_ID:'owner-b'}});
  assert.notEqual(first.summary.affiliateWrite.key,second.summary.affiliateWrite.key);
  assert.deepEqual(second.summary.changeAlerts,[]);
});
