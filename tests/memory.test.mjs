import test from "node:test";
import assert from "node:assert/strict";
import { createExtensionHarness, messages, plain } from "./helpers/extension-harness.mjs";
import { captureSelectedSummarySources } from "../modules/summary-sources.js";
import { buildStoryManagerBackup, parseStoryManagerBackup, applyImportedChatData } from "../modules/data-transfer-format.js";
import { estimate, messageCost, memoryDefaults } from "../modules/memory.js";

async function setup(n = 8, count = 6) {
  const chat = messages(n);
  chat.forEach((m, id) => { m.is_user = !!(id % 2); m.extra = { token_count: 100 }; });
  const chunks = chat.slice(0, count).map((message, messageId) => ({
    id: messageId+1, startMes: messageId, endMes: messageId, type:"chunk",
    text: "Synthetic development " + messageId, enabled: true, contextValid:true,
    ...captureSelectedSummarySources([{message, messageId}]),
  }));
  const h = createExtensionHarness({ chat, chunks, settings: {
    summaryEnabled: true, summaryInjectionPosition:"preset_macro", summaryInterval: 3,
  }});
  h.context.chatMetadata["story-manager-summary-state"] = {
    summaryChatInitialized:true, summaryAnchorMes:0, summaryFrontierVersion:1,
  };
  h.settings = (await h.load("modules/settings.js")).getSettings();
  h.runtime = await h.load("modules/memory-runtime.js");
  h.generator = await h.load("modules/generators/summary.js");
  h.chunks = await h.load("modules/summary-chunks.js");
  h.injection = await h.load("modules/injection.js");
  h.request = (from=0) => ({dryRun:false, chat:[
    {role:"system", content:h.injection.getSummaryMacroText()},
    ...chat.slice(from).map(m => ({role:m.is_user?"user":"assistant", content:m.mes})),
  ]});
  return h;
}

test("0.4.22 settings keep every experimental switch off", async () => {
  const h = await setup();
  for (const [k,v] of Object.entries(memoryDefaults)) assert.equal(h.settings[k],v);
  const event = h.request(), before = plain(event);
  h.runtime.checkMemoryPrompt(event);
  assert.deepEqual(event,before);
  assert.equal(await h.runtime.compressForBudget(true),null);
  assert.equal(h.calls.length,0);
});

test("token plan handles hidden rows, exact threshold, oversized messages and safety tail", async () => {
  const h = await setup(6,0), chat = h.context.chat;
  chat[1].is_system = true;
  const plan = limit => h.chunks.getNextAutomaticSummaryPlan(3,chat,{tokenLimit:limit});
  assert.deepEqual(plain(plan(200).sourceMessageIds),[0,2]);
  assert.deepEqual(plain(plan(99).sourceMessageIds),[0]);
  assert.equal(plan(401),null);
  assert.deepEqual(plain(h.chunks.getNextAutomaticSummaryPlan(3,chat).sourceMessageIds),[0,2,3]);
  assert.ok(messageCost({mes:"текст"})>0);
  assert.equal(estimate(""),0);
});

test("token mode closes a short gap before a manually generated island", async () => {
  const h = await setup(8,3);
  h.context.chatMetadata["story-manager-summary-chunks"].splice(0,2);
  assert.deepEqual(plain(h.chunks.getNextAutomaticSummaryPlan(3,h.context.chat,{tokenLimit:999}).sourceMessageIds),[0,1]);
});

test("only complete source sets are omitted in the final request, macro storage stays intact",async()=>{
  const h = await setup();
  h.settings.memoryDedup = true;
  const event = h.request(3);
  h.runtime.checkMemoryPrompt(event);
  assert.match(event.chat[0].content,/development 2/);
  assert.doesNotMatch(event.chat[0].content,/development 3/);
  assert.match(h.injection.getSummaryMacroText(),/development 3/);
  assert.equal(h.cards().length,6);
  const full = h.request();
  h.runtime.checkMemoryPrompt(full);
  assert.equal(full.chat.length,8);
  assert.equal(full.chat[0].role,"assistant");
  assert.equal(h.calls.length,0);
});

test("ambiguity, hidden originals, pin, changed swipe, manual and legacy data all retain memory",async()=>{
  const h = await setup();
  h.settings.memoryDedup = true;
  const cards=h.cards();
  cards[0].pinned=true;
  cards[1].sourceSelectionVersion=2;
  delete cards[2].sourceSelectionVersion;
  h.context.chat[3].is_system=true;
  h.context.chat[4].swipe_id=1;
  const e=h.request();
  e.chat.push(e.chat[6]);
  const before=plain(e);
  h.runtime.checkMemoryPrompt(e);
  assert.deepEqual(e,before);
});

test("dry run, merged System, wrong role, duplicate macro and partial coverage stay intact",async()=>{
  const h=await setup(8,1);
  h.settings.memoryDedup=true;
  const card=h.cards()[0];
  Object.assign(card,captureSelectedSummarySources(h.context.chat.slice(0,2).map((message,messageId)=>({message,messageId}))),{endMes:1});
  for(const change of [e=>e.dryRun=true,e=>e.chat[0].content+=" instructions",e=>e.chat[1].role="user",e=>e.chat.unshift(e.chat[0]),e=>e.chat.splice(1,1),e=>e.chat.reverse()]){
    const e=h.request();change(e);const before=plain(e);
    h.runtime.checkMemoryPrompt(e);
    assert.deepEqual(e,before);
  }
});

test("budget protects pinned and recent cards and never drops originals on overflow", async()=>{
  const h=await setup();
  Object.assign(h.settings,{memoryBudget:true,memoryCap:1});
  h.cards()[0].pinned=true;
  assert.deepEqual(plain(h.runtime.budgetStatus().ids),[2,3,4]);
  await assert.rejects(h.generator.compressSummary([1]),/открепите/);
  await assert.rejects(h.generator.compressSummary([5,6]),/защищены/);
  assert.equal(h.calls.length,0);
  h.reply=async()=>"x".repeat(3000);
  await assert.rejects(h.generator.compressSummary([2,3,4],{budgetRun:true}),/не короче/);
  assert.equal(h.cards().length,6);
  assert.equal(h.chunks.archiveDepth(),0);
});

test("archive survives nested compression, replace import and successive undo",async()=>{
  const h=await setup();
  h.cards()[5].pinned=true;
  await h.generator.compressSummary([1,2]);
  const parent=h.cards().find(c=>c.type==="compressed");
  await h.generator.compressSummary([parent.id,3]);
  assert.equal(h.chunks.archiveDepth(),2);
  const backup=buildStoryManagerBackup({chatMetadata:plain(h.context.chatMetadata),settings:plain(h.settings)});
  const copy=parseStoryManagerBackup(JSON.stringify(backup));
  const other=await setup(8,0);
  applyImportedChatData(other.context.chatMetadata,copy.chatData,"replace");
  other.chunks.rollbackCompression();
  assert.equal(other.chunks.archiveDepth(),1);
  other.chunks.rollbackCompression();
  assert.equal(other.chunks.archiveDepth(),0);
  assert.deepEqual(plain(other.chunks.getSortedSummaryChunks().map(c=>c.id)),[1,2,3,4,5,6]);
  assert.equal(other.cards().find(c=>c.id===6).pinned,true);
});

test("archived source IDs follow deletion and changed swipe stays stale on undo",async()=>{
  const h=await setup();
  await h.generator.compressSummary([2,3]);
  await h.generator.compressSummary([4,5]);
  h.context.chat.splice(0,1);
  h.context.chat[0].swipe_id=1;
  h.chunks.applySummaryHistoryMutation({deletedMessageIds:[0],changedMessageIds:[0]});
  h.chunks.rollbackCompression();h.chunks.rollbackCompression();
  const c=h.cards().find(c=>c.id===2);
  assert.equal(c.startMes,0);
  assert.equal(c.contextValid,false);
  assert.equal(h.cards().find(c=>c.id===3).sourceMessageStates[0].messageId,1);
});

test("a pin set during a compression response prevents replacement",async()=>{
  const h=await setup();
  h.reply=async()=>{h.cards()[0].pinned=true;return "short";};
  await assert.rejects(h.generator.compressSummary([1,2]));
  assert.equal(h.cards().length,6);
  assert.equal(h.chunks.archiveDepth(),0);
});

test("one optional budget request protects recent history and releases the generation lock",async()=>{
  const h=await setup();
  Object.assign(h.settings,{summaryAutoEnabled:true,memoryBudget:true,memoryCap:1});
  assert.equal(await h.runtime.compressForBudget(true),null);
  h.settings.memoryAutoCompress=true;
  h.reply=async()=>"Archive";
  assert.equal(await h.runtime.compressForBudget(true),"Archive");
  assert.equal(h.calls.length,1);
  assert.deepEqual(plain(h.cards().filter(c=>c.type==="chunk").map(c=>c.id)),[5,6]);
  assert.equal((await h.load("modules/generation-state.js")).isGenerationInProgress(),false);
  assert.equal(h.chunks.archiveDepth(),1);
});

test("cancel pending budget commit on opt-out or provider failure",async()=>{
  const h=await setup();
  Object.assign(h.settings,{summaryAutoEnabled:true,memoryBudget:true,memoryCap:1,memoryAutoCompress:true});
  h.reply=async()=>{h.settings.memoryAutoCompress=false;return "archive";};
  assert.equal(await h.runtime.compressForBudget(true),null);
  h.reply=async()=>{throw new Error("offline");};
  await assert.rejects(h.runtime.compressForBudget(),/offline/);
  assert.equal(h.chunks.archiveDepth(),0);
  assert.equal(h.cards().length,6);
  assert.equal((await h.load("modules/generation-state.js")).isGenerationInProgress(),false);
});

test("30 sources and 25 overlapping messages retain the entire memory block",async()=>{
  const h=await setup(62,1);
  const c=h.cards()[0];
  Object.assign(c,captureSelectedSummarySources(h.context.chat.map((message,messageId)=>({message,messageId})).slice(30,60)),{startMes:30,endMes:59});
  h.settings.memoryDedup=true;
  const partial=h.request(35);
  h.runtime.checkMemoryPrompt(partial);
  assert.equal(partial.chat[0].role,"system");
  const full=h.request(30);
  h.runtime.checkMemoryPrompt(full);
  assert.equal(full.chat[0].role,"assistant");
});

test("automatic render event creates exactly one token-sized card without summarizing the tail", async()=>{
  const noop=()=>{};
  const chat=messages(5);
  chat.forEach(m=>m.extra={token_count:100});
  chat[1].is_system=true;
  const h=createExtensionHarness({chat, settings:{
    memoryTokens:true,memoryThreshold:200,summaryInterval:10,summaryAutoEnabled:true,
  },overrides:{
    "modules/buttons.js":{updateSummaryIndicators:noop,lockAllButtons:noop,unlockAllButtons:noop,setSummaryGenerating:noop},
    "modules/ui/summary.js":{renderSummary:noop},
    "modules/ui/summary-list.js":{renderSummary:noop},
    "modules/ui/summary-progress-toast.js":{createSummaryBatchCallbacks:()=>({}),clearSummaryProgressToast:noop},
    "modules/ui/toasts.js":{toastSummarySuccess:noop,toastSummaryInfo:noop,toastSummaryError:(_t,e)=>{throw e;},toastInfo:noop},
  }});
  h.context.chatMetadata["story-manager-summary-state"]={
    summaryChatInitialized:true,summaryAnchorMes:0,summaryFrontierVersion:1,lastKnownChatLength:4,
  };
  const auto=await h.load("app/summary-auto.js");
  await auto.maybeGenerateSummary(4);
  await auto.maybeGenerateSummary(4);
  assert.equal(h.calls.length,1);
  assert.deepEqual(plain(h.cards()[0].sourceMessageStates.map(x=>x.messageId)),[0,2]);
});

test("automatic budget Stop aborts provider and leaves old cards untouched", async()=>{
  const h=await setup();
  const api=await h.load("modules/summary-cancellation.js");
  Object.assign(h.settings,{summaryAutoEnabled:true,memoryBudget:true,memoryCap:1,memoryAutoCompress:true});
  h.reply=async({signal})=>{
    assert.equal(api.requestSummaryStop(),true);
    assert.equal(signal.aborted,true);
    return "ignored";
  };
  assert.equal(await h.runtime.compressForBudget(true),null);
  assert.equal(h.calls.length,1);
  assert.equal(h.cards().length,6);
  assert.equal(h.chunks.archiveDepth(),0);
});

test("economy preview needs no provider and skips hidden messages and newest reply", async () => {
  const h = await setup(11, 6);
  assert.equal(h.runtime.economyPreview(), null);
  Object.assign(h.settings,{memoryEconomy:true,summaryInterval:30,memoryRecent:true,memoryCompact:true});
  h.context.chat[7].is_system = true;
  const p = h.runtime.economyPreview();
  assert.deepEqual(plain(p.selectedMessages.map(e=>e.messageId)),[6,8,9]);
  assert.match(p.label,/300 ток/);
  assert.equal(h.calls.length,0);
  assert.equal(p.beforeSend(),true);
  await h.generator.generateSummaryChunk(p);
  assert.equal(h.calls.length,1);
  assert.match(h.calls[0].systemPrompt,/at most 45 English words/);
  assert.match(h.calls[0].prompt,/Synthetic development 5/);
  assert.doesNotMatch(h.calls[0].prompt,/Synthetic development 4/);
  assert.equal(h.runtime.economyPreview(),null);
});

test("economy rejects stale approvals before calling provider", async () => {
  for (const change of ["hide","swipe","switch","edit","mode"]) {
    const h = await setup(10,6);
    h.settings.memoryEconomy=true;
    const p=h.runtime.economyPreview();
    if (change==="hide") h.context.chat[7].is_system=true;
    if (change==="swipe") h.context.chat[7].swipe_id=2;
    if (change==="switch") h.context.chatMetadata={...h.context.chatMetadata};
    if (change==="edit") h.context.chat[7].mes="edited";
    if (change==="mode") h.settings.memoryEconomy=false;
    assert.equal(p.beforeSend(),false);
    assert.equal(await h.generator.generateSummaryChunk(p),null);
    assert.equal(h.calls.length,0);
  }
});

test("economy pauses automatic summaries and compression even when enabled", async () => {
  const h=await setup(15,6);
  Object.assign(h.settings,{memoryEconomy:true,summaryAutoEnabled:true,memoryBudget:true,memoryCap:1,memoryAutoCompress:true});
  assert.equal(await h.runtime.compressForBudget(true),null);
  const noop=()=>{};
  const a=createExtensionHarness({chat:messages(35),settings:{summaryInterval:10,summaryAutoEnabled:true,memoryEconomy:true},overrides:{
    "modules/buttons.js":{updateSummaryIndicators:noop},
    "modules/ui/summary.js":{renderSummary:noop},
    "modules/ui/summary-list.js":{renderSummary:noop},
    "modules/ui/summary-progress-toast.js":{createSummaryBatchCallbacks:()=>({}),clearSummaryProgressToast:noop},
    "modules/ui/toasts.js":{toastSummarySuccess:noop,toastSummaryInfo:noop,toastSummaryError:noop,toastInfo:noop},
  }});
  a.context.chatMetadata["story-manager-summary-state"]={summaryChatInitialized:true,summaryAnchorMes:0,summaryFrontierVersion:1,lastKnownChatLength:34};
  await (await a.load("app/summary-auto.js")).maybeGenerateSummary(34);
  assert.equal(a.calls.length+h.calls.length,0);
  assert.equal(a.cards().length,0);
});

test("window hints use actual messages and distinguish missing sources",async()=>{
  const h=await setup(24,18);
  h.settings.memoryEconomy=true;
  h.runtime.checkMemoryPrompt(h.request());
  assert.match(h.runtime.economyPreview().label,/отложить/);
  h.runtime.checkMemoryPrompt(h.request(18));
  assert.match(h.runtime.economyPreview().label,/Близко/);
  h.runtime.checkMemoryPrompt(h.request(19));
  assert.match(h.runtime.economyPreview().label,/№18\./);
  assert.equal(h.calls.length,0);
});

test("macro diagnoses merged, repeated, missing, changed and wrong-role blocks",async()=>{
  const h=await setup();
  const issue=(...entries)=>h.runtime.macroIssue(entries,"### Story Summary test","preset_macro");
  const block={role:"system",content:"### Story Summary test"};
  assert.equal(issue(block),"");
  assert.match(issue(block,block),/Повтор/);
  assert.match(issue({...block,role:"user"}),/System/);
  assert.match(issue({...block,content:"other "+block.content}),/объединена/);
  assert.match(issue({...block,content:"### Story Summary xxx"}),/изменён/);
  assert.match(issue(),/не найден/);
});

test("compact instruction scales and remains optional, no automatic rewriting", async()=>{
  const h=await setup(15,4);
  const api=await h.load("modules/economy.js");
  const entries=h.context.chat.slice(4,13).map((message,i)=>({messageId:4+i,message}));
  for (const e of entries) e.message.extra.token_count=560;
  const build=()=>api.summaryRequest(entries,{start:4,end:12},h.settings);
  assert.equal(build().systemPrompt,h.settings.summaryPrompt);
  h.settings.memoryCompact=true;
  assert.equal(build().words,162);
  assert.match(build().prompt,/development 0/);
  const before=build().input;
  h.settings.memoryRecent=true;
  assert.ok(build().input<before);
  assert.equal(h.cards().length,4);
  assert.equal(h.calls.length,0);
});

test("reasons distinguish pinning and missing original",async()=>{
  const h=await setup();
  const api=await h.load("modules/memory.js");
  h.cards()[1].pinned=true;
  const report=api.inspectPrompt(h.context.chat,h.request(2).chat,h.cards(),0);
  assert.match(report.reasons[0],/№0/);
  assert.match(report.reasons[1],/закреплена/);
});

test("confirmation queue recovers a card deleted before upgrade without rewinding paid automation", async () => {
  const h = await setup(82, 60);
  const state = h.context.chatMetadata["story-manager-summary-state"];
  state.summaryAnchorMes = 69;
  Object.assign(h.settings, { memoryEconomy: true, summaryInterval: 30 });
  const preview = h.runtime.economyPreview();
  assert.deepEqual(plain(preview.range), { start: 60, end: 80 });
  assert.equal(preview.beforeSend(), true);
  assert.equal(state.summaryAnchorMes, 69);
  assert.equal(h.chunks.getNextAutomaticSummaryPlan(10, h.context.chat).start, 69);
  assert.equal(h.calls.length, 0);
  await h.generator.generateSummaryChunk(preview);
  assert.equal(h.calls.length, 1);
  assert.equal(h.runtime.economyPreview(), null);
});

test("deleted middle card refreshes queue and cancels stale preview, disabled and hidden stay skipped", async () => {
  const h = await setup(12, 8);
  h.context.chatMetadata["story-manager-summary-state"].summaryAnchorMes = 8;
  Object.assign(h.settings, { memoryEconomy: true, summaryInterval: 30 });
  const previous = h.runtime.economyPreview();
  const entities = await h.load("modules/entities.js");
  h.cards()[2].enabled = false;
  assert.equal(h.runtime.economyPreview().range.start, 8);
  h.context.chat[3].is_system = true;
  entities.deleteEntity("summaryChunks", 4);
  entities.deleteEntity("summaryChunks", 5);
  assert.equal(previous.beforeSend(), false);
  assert.deepEqual(plain(h.runtime.economyPreview().range), { start: 4, end: 4 });
  assert.equal(h.calls.length, 0);
});
