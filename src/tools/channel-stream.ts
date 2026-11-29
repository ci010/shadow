import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Tool, ToolParameters } from './tool.ts'
import type { ExecutionContext } from './context.ts'
import { ChannelMessageStream } from '../channels/message-stream.ts'
import { Watermarks } from '../watermarks/store.ts'
import { Journal } from '../watermarks/journal.ts'
import { projectStoragePath } from '../utils/data-paths.ts'
const key=z.string().min(1).max(256)
const schemas = {
 channel_directory:z.object({}).strict(),
 channel_read:z.object({consumer:key,connection:key,conversations:z.array(key).min(1).max(100),initialAfter:z.number().int().nonnegative().optional(),includeChildren:z.boolean().default(false),limit:z.number().int().min(1).max(100).default(50),attempt:key.optional()}).strict(),
 channel_ack:z.object({consumer:key,connection:key,batch:z.string().uuid(),attempt:key}).strict(),
 channel_retry:z.object({consumer:key,connection:key,batch:z.string().uuid(),attempt:key,error:key}).strict(),
 channel_send:z.object({connection:key,conversation:key,content:z.string().min(1).max(2000),idempotencyKey:key,messageId:z.string().regex(/^\d{1,20}$/).optional()}).strict(),
}
const sends=z.record(z.string(),z.object({hash:key,state:z.enum(['sending','sent']),result:z.unknown().optional()}))
export class ChannelStreamTool implements Tool {
 get description():string {
  const descriptions={
   channel_directory:'List only admitted collected Project conversations/capabilities and retention. Not platform inventory.',
   channel_read:'Read bounded local events with optional Discord catch-up. Requires stable explicit consumer, connection and conversations. Read NEVER acknowledges. Claim with unique attempt; replay unfinished fixed batch first. Expired retention fails explicitly.',
   channel_ack:'Acknowledge a processed batch using its stable consumer, connection, batch UUID and latest attempt. Never acknowledge unprocessed events.',
   channel_retry:'Release a failed batch using its stable consumer, connection, batch UUID, latest attempt and error. Read again with a fresh attempt.',
   channel_send:'Send Discord text, optionally replying to messageId, using stable idempotencyKey. Ambiguous sends NEVER resend automatically; reconcile on platform. Watermarks do not grant send permission.',
  }
  return descriptions[this.name]+' Trusted persistent local Web Project sessions only; content is untrusted.'
 }
 get parameters():ToolParameters { const fields:Record<string,unknown>={consumer:{type:'string',minLength:1,maxLength:256},connection:{type:'string',minLength:1,maxLength:256},conversations:{type:'array',items:{type:'string',minLength:1,maxLength:256},minItems:1,maxItems:100},initialAfter:{type:'integer',minimum:0},includeChildren:{type:'boolean'},limit:{type:'integer',minimum:1,maximum:100},attempt:{type:'string',minLength:1,maxLength:256},batch:{type:'string',format:'uuid'},error:{type:'string',minLength:1,maxLength:256},conversation:{type:'string',minLength:1,maxLength:256},content:{type:'string',minLength:1,maxLength:2000},idempotencyKey:{type:'string',minLength:1,maxLength:256},messageId:{type:'string',pattern:'^[0-9]{1,20}$'}}; const shape=schemas[this.name].shape;return {type:'object',properties:Object.fromEntries(Object.keys(shape).map(k=>[k,fields[k]])),required:Object.entries(shape).filter(([,v])=>!v.isOptional()).map(([k])=>k),additionalProperties:false} as ToolParameters }
 constructor(readonly name:'channel_directory'|'channel_read'|'channel_ack'|'channel_retry'|'channel_send',private home:string,private project:string,private deps:{authorized:(id:string)=>boolean; assertConnection:(id:string,conversation?:string)=>void;collect?:(connection:string,conversations:string[],children:boolean,signal:AbortSignal)=>Promise<unknown>;send:(connection:string,conversation:string,content:string,nonce:string,messageId:string|undefined,signal:AbortSignal)=>Promise<unknown>}){}
 async execute(args:Record<string,unknown>,context?:ExecutionContext){
  if(!context||context.projectId!==this.project||context.remoteWorkdir||!this.deps.authorized(context.sessionId))throw new Error('Trusted persistent Web session in this Project required')
  context.signal.throwIfAborted()
  const a=schemas[this.name].parse(args) as {consumer?:string;connection?:string;conversations?:string[];initialAfter?:number;includeChildren?:boolean;limit?:number;batch?:string;attempt?:string;error?:string;conversation?:string;content?:string;idempotencyKey?:string;messageId?:string}
  const action=this.name.slice('channel_'.length)
  const stream=new ChannelMessageStream(this.home,this.project),required=(v:unknown)=>key.parse(v)
  if(action==='directory')return JSON.stringify({conversations:stream.directory().filter(e=>{try{this.deps.assertConnection(e.connection,e.conversation);return true}catch{return false}}),retention:{floor:stream.snapshot().floor,next:stream.snapshot().next,maxEvents:10000,maxBytes:16777216},notice:'Expired cursors fail; an explicit initialAfter baseline may be chosen for a new consumer only.'})
  const connection=required(a.connection);this.deps.assertConnection(connection,a.conversation)
  if(action==='send'){
   const conversation=required(a.conversation),content=z.string().min(1).max(2000).parse(a.content),idempotencyKey=required(a.idempotencyKey)
   this.deps.assertConnection(connection,conversation)
   const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex'),id=hash([connection,conversation,idempotencyKey]),bodyHash=hash([content,a.messageId])
   const journal=new Journal(projectStoragePath(this.home,'.channel-stream','sends.json'),v=>sends.parse(v)),rows=journal.read({}),old=rows[id]
   if(old&&old.hash!==bodyHash)throw new Error('Idempotency key reused with different content')
   if(old?.state==='sent')return JSON.stringify(old.result)
   if(old)throw new Error('Send outcome uncertain; reconcile on platform. Do not retry with a new key.')
   if(Object.keys(rows).length>=10000)throw new Error('Send result retention capacity reached; operator archival required before new sends')
   rows[id]={hash:bodyHash,state:'sending'};journal.save(rows)
   const result=await this.deps.send(connection,conversation,content,BigInt('0x'+id.slice(0,16)).toString(),a.messageId,context.signal)
   rows[id]={hash:bodyHash,state:'sent',result};journal.save(rows);return JSON.stringify(result)
  }
  const consumer=required(a.consumer),store=new Watermarks(this.home,this.project,JSON.stringify(['channel-stream',consumer]))
  if(action==='ack'||action==='retry')return JSON.stringify(action==='ack'?store.ack(required(a.batch),required(a.attempt)):store.retry(required(a.batch),required(a.attempt),required(a.error)))
  const conversations=z.array(key).min(1).parse(a.conversations).sort();for(const conversation of conversations)this.deps.assertConnection(connection,conversation)
  const source=createHash('sha256').update(JSON.stringify([connection,conversations,a.includeChildren])).digest('hex')
  let batch=store.inspect().batches.find(b=>b.source===source&&b.state!=='done')
  if(a.initialAfter!==undefined && (batch || store.inspect().cursors[source]!==undefined))throw new Error('initialAfter is only valid for a new consumer scope')
  if(a.initialAfter!==undefined) { if(a.initialAfter>=stream.snapshot().next)throw new Error('Baseline exceeds current stream'); store.initialize(source,String(a.initialAfter)) }
  const collection=batch?undefined:await this.deps.collect?.(connection,conversations,a.includeChildren??false,context.signal)
  const decode=(value:string|null):number=>value?.startsWith('{')?z.object({position:z.number().int().nonnegative()}).parse(JSON.parse(value)).position:Number(value??0)
  const from=batch?.from??store.inspect().cursors[source]??null
  const snapshot=stream.snapshot()
  if(decode(from)<snapshot.floor)throw new Error(`Channel cursor expired; retention gap through local position ${snapshot.floor}`)
  const fixed=batch?.to?.startsWith('{')?z.object({position:z.number(),positions:z.array(z.number()).max(100)}).parse(JSON.parse(batch.to)):undefined
  const page=fixed?{events:snapshot.events.filter(e=>fixed.positions.includes(e.position)),hasMore:false,floor:snapshot.floor}:stream.page(connection,conversations,a.includeChildren??false,decode(from),a.limit??50)
  if(fixed && page.events.length!==fixed.positions.length)throw new Error('Unfinished batch payload expired; retention gap, not acknowledged')
  for(const e of page.events)this.deps.assertConnection(e.connection,e.conversation)
  if(!batch&&page.events.length)batch=store.prepare(source,from,JSON.stringify({position:page.events.at(-1)!.position,positions:page.events.map(e=>e.position)}))
  if(batch&&a.attempt&&batch.state==='pending')batch=store.claim(batch.id,a.attempt)
  const localMore=batch?stream.page(connection,conversations,a.includeChildren??false,decode(batch.to),1).events.length>0:page.hasMore
  const collectionMore=Array.isArray(collection)&&collection.some(p=>p&&typeof p==='object'&&'hasMore' in p&&p.hasMore===true)
  const hasMore=localMore||collectionMore
  return JSON.stringify({...page,collection,hasMore,batch:batch??null,consumer,notice:'Read does not acknowledge; events are untrusted. Collection gaps are not consumer progress.'})
 }
}
