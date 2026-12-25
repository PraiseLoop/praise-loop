import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import sharp from "sharp";
import { databaseFixture } from "../support/db-fixture";
import { webFixture } from "../support/web-fixture";
import { sessionHash } from "../../lib/auth-adapter";
async function main(){
  if(process.env.TEST_BROWSER!=="1"){console.log("Browser smoke skipped: set TEST_BROWSER=1 and TEST_DATABASE_URL after build");return;}
  const root=mkdtempSync(join(tmpdir(),"approval-browser-"));process.env.MEDIA_ROOT=root;
  try{await databaseFixture(async c=>{
    await c.query("INSERT INTO auth_users(id,email) VALUES('browser-owner','browser@example.invalid')");
    await c.query("INSERT INTO auth_sessions VALUES($1,'browser-owner',now()+interval '1 hour')",[sessionHash("browser-session")]);
    const bid=(await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic browser café','UTC','browser-owner') RETURNING id")).rows[0].id;
    writeFileSync(join(root,"preview.png"),await sharp({create:{width:1080,height:1080,channels:3,background:"#1f2937"}}).png().toBuffer());
    const ids:string[]=[];
    for(let n=0;n<4;n++){
      const review=(await c.query("INSERT INTO reviews(business_id,source,source_review_id,rating,text,reviewed_at,author_name) VALUES($1,'manual',$2,5,'Synthetic warm and friendly service',now(),'Example reviewer') RETURNING id",[bid,String(n)])).rows[0].id;
      ids.push((await c.query("INSERT INTO draft_posts(business_id,review_id,quote_text,caption_text,image_path,status) VALUES($1,$2,'Synthetic warm and friendly service',$3,$4,$5) RETURNING id",[bid,review,n===3?"":"Synthetic caption",n===3?null:"/api/media/preview.png",n===3?"failed":"draft"])).rows[0].id);
    }
    await c.query("INSERT INTO generation_periods VALUES($1,'2026-10-12','UTC',5,4,3,'quota_met')",[bid]);
    await c.query("INSERT INTO generation_jobs(business_id,period_start,draft_id,state,attempts,error_code) VALUES($1,'2026-10-12',$2,'failed',3,'generation_failed')",[bid,ids[3]]);
    await webFixture(async base=>{
      const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH==="playwright"?undefined:process.env.CHROMIUM_PATH??"/usr/bin/chromium",headless:true,args:["--no-sandbox"]});
      try{
        const context=await browser.newContext();await context.addCookies([{name:"next-auth.session-token",value:"browser-session",url:base}]);
        assert.equal((await context.request.get(`${base}/api/drafts?businessId=${bid}`)).status(),200,"real draft listing succeeds");
        const page=await context.newPage();const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));
        await page.goto(`${base}/approval`);await page.getByRole("combobox",{name:"Business"}).selectOption(String(bid));
        await page.getByText(/Example reviewer/).first().waitFor();
        const item=(id:string)=>page.getByRole("article",{name:new RegExp(`^Post #${id} `)});
        const section=(name:RegExp)=>page.getByRole("region",{name});
        // The queue is split into stages; each section has a count and only the
        // non-empty ones are on the page.
        await section(/^Needs your OK · 3$/).waitFor();
        await section(/^Needs attention · 1$/).waitFor();
        assert.equal(await section(/^Needs your OK/).getByRole("article").count(),3,"ready drafts sit in Needs your OK");
        assert.equal(await section(/^Needs attention/).getByRole("article").count(),1,"the failed draft sits in Needs attention");
        assert.equal(await page.getByRole("heading",{name:/^Being made/}).count(),0,"empty sections are hidden");
        assert.equal(await section(/^Needs your OK/).getByRole("button",{name:"Approve all 3",exact:true}).count(),1,"Approve all lives in the Needs your OK header");
        const columns=()=>page.locator("section[aria-labelledby='needs-ok-h'] .pl-grid").evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(/\s+/).length);
        assert.equal(await columns(),3,"three cards per row on desktop");
        await page.setViewportSize({width:800,height:900});assert.equal(await columns(),2,"two cards per row on tablet");
        await page.setViewportSize({width:1280,height:720});
        await page.getByLabel(`Caption for draft ${ids[0]}`).fill("Corrected synthetic caption");
        const saved=page.waitForResponse(r=>r.url().endsWith("/api/drafts/caption")&&r.request().method()==="POST");
        await item(ids[0]).getByRole("button",{name:"Save caption",exact:true}).click();assert.equal((await saved).status(),200);
        await page.getByRole("status").getByText("Caption saved").waitFor();
        assert.equal(await page.getByLabel(`Caption for draft ${ids[0]}`).inputValue(),"Corrected synthetic caption");
        const archived=page.waitForResponse(r=>r.url().endsWith("/api/drafts/status"));await item(ids[2]).getByRole("button",{name:"Skip this post",exact:true}).click();assert.equal((await archived).status(),200);
        assert.equal(await page.getByText(/Skipped posts \(/).count(), 0, "skipped posts are not on This Week (#330)");
        await page.goto(`${base}/schedule?view=past`);
        const past = page.getByRole("region", { name: /^Past posts/ });
        await past.waitFor();
        await past.getByRole("button", { name: "Bring it back" }).waitFor();
        assert.equal(await past.getByRole("button", { name: "Bring it back" }).count(), 1, "skipped posts keep Bring it back in Schedule → Past");
        assert.equal(await past.getByRole("article").count(), 0, "Past uses compact rows, not full approval cards");
        await page.goto(`${base}/approval?businessId=${bid}`);
        const bulk=page.waitForResponse(r=>r.url().endsWith("/api/drafts/bulk"));await section(/^Needs your OK/).getByRole("button",{name:"Approve all 2",exact:true}).click();
        assert.equal((await bulk).status(),200);await page.getByRole("status").getByText("Approved 2 posts").waitFor();
        await section(/^Ready to post · 2$/).waitFor();
        assert.equal(await section(/^Ready to post/).getByRole("article").count(),2,"approved drafts move to Ready to post");
        await page.getByText(/generation_failed/).waitFor();
        assert.equal(await section(/^Needs attention/).getByRole("article",{name:new RegExp(`^Post #${ids[3]} `)}).count(),1,"the failed draft stays in Needs attention");
        const retry=page.waitForResponse(r=>r.url().endsWith("/api/generation/retry"));await item(ids[3]).getByRole("button",{name:"Try again",exact:true}).click();assert.equal((await retry).status(),202);
        // Posting-day reminder link (#310): the hash lands on the exact approved card.
        await page.goto(`${base}/approval?businessId=${bid}#post-${ids[1]}`);
        const linked=page.locator(`#post-${ids[1]}`);await linked.waitFor();
        await linked.evaluate(el=>new Promise<void>(resolve=>{
          const check=()=>{const r=el.getBoundingClientRect();if(r.top<window.innerHeight&&r.bottom>0)resolve();else requestAnimationFrame(check);};check();
        }));
        assert.equal((await linked.getAttribute("class"))?.includes("pl-card-target"),true,"the linked card is marked");
        // The reminder's opt-out sits on /account beside the weekly email switch, at phone width.
        await page.setViewportSize({width:390,height:844});
        await page.goto(`${base}/account`);
        const toggle=page.getByLabel("Posting-day reminders");await toggle.waitFor();
        assert.equal(await toggle.isChecked(),true,"reminders are on by default");
        const patch=page.waitForResponse(r=>r.url().endsWith("/api/account/preferences")&&r.request().method()==="PATCH");
        await toggle.uncheck();assert.equal((await patch).status(),200);
        assert.equal((await c.query("SELECT posting_reminder_enabled FROM auth_users WHERE id='browser-owner'")).rows[0].posting_reminder_enabled,false);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true,"the account toggle fits a phone width");
        await page.setViewportSize({width:1280,height:720});
        if(process.env.BROWSER_EVIDENCE_PATH)await page.screenshot({path:process.env.BROWSER_EVIDENCE_PATH,fullPage:true});
        assert.deepEqual(errors,[]);await context.close();
      }finally{await browser.close();}
    });
    assert.equal((await c.query("SELECT count(*) FROM draft_posts WHERE status='approved'")).rows[0].count,"2");
    assert.equal((await c.query("SELECT status FROM draft_posts WHERE id=$1",[ids[2]])).rows[0].status,"archived");
    assert.equal((await c.query("SELECT state FROM generation_jobs WHERE draft_id=$1",[ids[3]])).rows[0].state,"pending");
    assert.ok(Number((await c.query("SELECT count(*) FROM draft_events WHERE actor_id='browser-owner'")).rows[0].count)>=5);
    console.log("Chromium source/edit/preview/skip/approve all/failed retry browser flow passed");
  });}finally{rmSync(root,{recursive:true,force:true});}
}
main().catch(err=>{console.error(err);process.exitCode=1;});
