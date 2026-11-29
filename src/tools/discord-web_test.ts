import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DiscordWebTool } from './discord-web.ts'
import type { ExecutionContext } from './context.ts'
import type { DiscordApi } from '../channels/discord-directory.ts'
const ctx={projectId:'p',sessionId:'web:owner',signal:new AbortController().signal} as ExecutionContext
const message={id:'30',channel_id:'10',type:0,author:{id:'8',username:'human'},content:'untrusted',timestamp:'2026-01-01T00:00:00Z'}
function fixture(api:DiscordApi){
 const discoveries:unknown[]=[]
 const deps={authorized:(s:string)=>s==='web:owner',connections:()=>[{id:'bot'}],api:(c:string)=>{if(c!=='bot')throw Error('outside Project');return api},discover:async(...a:unknown[])=>{discoveries.push(a)}}
 return {discoveries,tool:(name:ConstructorParameters<typeof DiscordWebTool>[0])=>new DiscordWebTool(name,'p',deps)}
}
test('independent tool discovery schemas reject dispatcher/foreign fields and enforce Web Project scope before API',async()=>{
 let calls=0;const f=fixture(async()=>{calls++;return message})
 for(const name of ['discord_connections','discord_directory','discord_threads','channel_message_get'] as const){
  const tool=f.tool(name);assert.equal(tool.parameters.additionalProperties,false);assert.equal('action' in tool.parameters.properties!,false)
  await assert.rejects(tool.execute({action:'inspect'},ctx))
  for(const context of [{...ctx,projectId:'other'},{...ctx,sessionId:'discord:10'},{...ctx,remoteWorkdir:{}}])await assert.rejects(tool.execute({},context as ExecutionContext),/Trusted/)
 }
 assert.equal(calls,0)
 assert.deepEqual(JSON.parse(await f.tool('discord_connections').execute({},ctx)),[{id:'bot'}])
 await assert.rejects(f.tool('channel_message_get').execute({connection:'foreign',conversation:'10',messageId:'30'},ctx),/outside Project/)
 assert.equal(calls,0)
 assert.equal(JSON.parse(await f.tool('channel_message_get').execute({connection:'bot',conversation:'10',messageId:'30'},ctx)).id,'30')
})
test('public archive pagination and discovery; parent mismatch and non-advancement fail closed',async()=>{
 const paths:string[]=[];const f=fixture(async path=>{paths.push(path);return path.includes('before=')?{threads:[],has_more:false}:{threads:[{id:'20',parent_id:'10',thread_metadata:{archive_timestamp:'2026-01-01T00:00:00Z'}}],has_more:true}})
 const tool=f.tool('discord_threads'),args={connection:'bot',conversation:'10',archived:true,limit:1}
 const first=JSON.parse(await tool.execute(args,ctx));assert.equal(first.nextBefore,'2026-01-01T00:00:00Z');assert.deepEqual(f.discoveries,[['bot','10',['20']]])
 assert.equal(JSON.parse(await tool.execute({...args,before:first.nextBefore},ctx)).nextBefore,null);assert.match(paths[1],/before=2026/)
 const invalid=fixture(async()=>({threads:[{id:'20',parent_id:'11',thread_metadata:{archive_timestamp:first.nextBefore}}],has_more:true}))
 await assert.rejects(invalid.tool('discord_threads').execute(args,ctx),/parent mismatch/);assert.equal(invalid.discoveries.length,0)
 const stuck=fixture(async()=>({threads:[{id:'20',parent_id:'10',thread_metadata:{archive_timestamp:first.nextBefore}}],has_more:true}))
 await assert.rejects(stuck.tool('discord_threads').execute({...args,before:first.nextBefore},ctx),/did not advance/)
 const denied=fixture(async()=>{throw Error('Discord 403')});await assert.rejects(denied.tool('discord_threads').execute(args,ctx),/403/)
})
test('platform directory and active threads preserve guild pagination and register thread ancestry',async()=>{
 const paths:string[]=[];const f=fixture(async path=>{
  paths.push(path)
  if(path==='/users/@me')return {id:'8',username:'bot',bot:true}
  if(path.startsWith('/users/@me/guilds'))return [{id:'1',name:'guild',icon:null}]
  if(path==='/guilds/1')return {id:'1',name:'guild',owner_id:'8'}
  if(path.endsWith('/roles'))return [{id:'1',name:'everyone',permissions:'0'}]
  if(path.endsWith('/members/8'))return {user:{id:'8',username:'bot',bot:true},roles:[]}
  if(path.endsWith('/channels'))return [{id:'10',type:0,guild_id:'1',permission_overwrites:[]}]
  if(path.endsWith('/threads/active'))return {threads:[{id:'20',type:11,guild_id:'1',parent_id:'10',thread_metadata:{archived:false,locked:false}}]}
  throw Error(path)
 })
 const directory=JSON.parse(await f.tool('discord_directory').execute({connection:'bot',guild:'1',after:'0'},ctx));assert.equal(directory.channels.length,2);assert.ok(paths.some(p=>p.includes('&after=0')))
 const threads=JSON.parse(await f.tool('discord_threads').execute({connection:'bot',conversation:'10',guild:'1'},ctx));assert.deepEqual(threads.threads.map((t:any)=>t.id),['20']);assert.equal(f.discoveries.length,2)
 await assert.rejects(f.tool('discord_threads').execute({connection:'bot',conversation:'10'},ctx))
 const wrong=fixture(async()=>({...message,channel_id:'11'}));await assert.rejects(wrong.tool('channel_message_get').execute({connection:'bot',conversation:'10',messageId:'30'},ctx),/Invalid Discord message/)
})
