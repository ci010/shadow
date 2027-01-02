import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {collectDiscordHistory} from './discord-stream.ts'
import {ChannelMessageStream} from './message-stream.ts'
import {DiscordChannel} from './discord.ts'
import {Bus} from '../bus/bus.ts'
import { ingressErrorDetail } from './ingress-diagnostic.ts'

test('Discord receipt failures retain CREATE/UPDATE phases and never disclose response details', async t => {
  const channel = new DiscordChannel(new Bus(), { token: 'synthetic' })
  t.after(() => channel.stop())
  const privateText = 'private-message signed-url token=secret'
  const message = { id: '1', channel_id: '10', guild_id: '100', author: { id: '8' }, content: privateText }
  const inspect = () => channel.inspectReceipt('10', new AbortController().signal)
  channel.setPassiveCollector(async () => { await inspect(); throw new Error('unexpected receipt success') })
  channel.setStreamCollector(async () => { await inspect() })
  let respond: () => Response = () => new Response(privateText, { status: 403 })
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => String(input).endsWith('/users/@me')
    ? Response.json({ id: '900', username: 'bot', bot: true }) : respond())
  const fails = (event: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE', reason: string) =>
    assert.rejects(channel['handleDispatch'](event, message), error => {
      const phase = event === 'MESSAGE_UPDATE' ? 'stream' : 'dispatch'
      assert.equal(ingressErrorDetail(error), `phase=${phase} category=discord_receipt:${reason}`)
      return true
    })
  await fails('MESSAGE_CREATE', 'http_403')
  await fails('MESSAGE_UPDATE', 'http_403')
  respond = () => Response.json({ id: '10', guild_id: '100', type: 12, name: privateText })
  await fails('MESSAGE_UPDATE', 'unsupported_location')
  respond = () => { throw new Error(privateText) }
  await fails('MESSAGE_CREATE', 'request_failed')
  respond = () => new Response(privateText, { status: 429 })
  await fails('MESSAGE_UPDATE', 'invalid_rate_limit')
  respond = () => Response.json({ retry_after: privateText }, { status: 429 })
  await fails('MESSAGE_CREATE', 'invalid_rate_limit')
  let attempts = 0
  respond = () => { attempts++; return Response.json({ retry_after: 0.001 }, { status: 429 }) }
  await fails('MESSAGE_UPDATE', 'http_429')
  assert.equal(attempts, 4)
})

test('history pagination is bounded, deduped and separate from consumer; malformed pages rejected',async t=>{
 const home=mkdtempSync(join(process.cwd(),'.channel-history-test-'));t.after(()=>rmSync(home,{recursive:true,force:true}))
 const paths:string[]=[];let next=1
 const api=async(path:string)=>{paths.push(path);const start=next;next+=100;return Array.from({length:100},(_,i)=>({id:String(start+i),channel_id:'10',type:0,author:{id:'8',username:'human'},content:'message',timestamp:'2026-01-01T00:00:00Z'})).reverse()}
 const signal=new AbortController().signal
 assert.equal((await collectDiscordHistory(home,'p','bot','10',api,signal)).hasMore,true)
 await collectDiscordHistory(home,'p','bot','10',api,signal)
 assert.match(paths[1]!,/after=100/)
 const stream=new ChannelMessageStream(home,'p');assert.equal(stream.snapshot().events.length,201);assert.equal(stream.snapshot().events[0].kind,'gap')
 await assert.rejects(collectDiscordHistory(home,'p','bot','10',async()=>[{id:'1',channel_id:'wrong'}],signal))
})
test('gateway collection also admits ordinary messages silently to conversation history; own messages never trigger',async t=>{
 const channel=new DiscordChannel(new Bus(),{token:'synthetic',triggerMode:'mention',reactionEmoji:''});t.after(()=>channel.stop());Object.assign(channel,{botUserId:'900'})
 const collected:unknown[]=[],received:{silent?:boolean;content:string}[]=[]
 channel.setStreamCollector(async e=>{collected.push(e)})
 channel.setReceiver(async m=>{received.push(m);return {status:'accepted',sessionId:'discord:10',inputId:m.messageId}})
 const dispatch=(event:string,data:Record<string,unknown>)=>(channel as unknown as {handleDispatch:(e:string,d:Record<string,unknown>)=>Promise<void>}).handleDispatch(event,data)
 const msg={id:'1',channel_id:'10',guild_id:'100',author:{id:'8',username:'human'},content:'ordinary',mentions:[]}
 // No REST channel-name lookup in this synthetic fixture.
 Object.assign(channel,{channelNameCache:new Map([['10','test']])})
 await dispatch('MESSAGE_CREATE',msg);assert.equal(collected.length,1);assert.equal(received.length,1)
 assert.equal(received[0]!.content,'ordinary')
 assert.equal(received[0]!.silent,true,'Non-mentions must reach the session for persistence without waking the model')
 await dispatch('MESSAGE_CREATE',{...msg,id:'2',content:'<@900> hello',mentions:[{id:'900'}]});assert.equal(received.length,2)
 assert.deepEqual(received.map(message=>message.silent),[true,false])
 await dispatch('MESSAGE_CREATE',{...msg,id:'3',author:{id:'900',bot:true}});assert.equal(received.length,2)
 await dispatch('MESSAGE_UPDATE',{...msg,content:'edit',edited_timestamp:'2026-01-01T00:00:00Z'})
 await dispatch('MESSAGE_DELETE',{id:'1',channel_id:'10',guild_id:'100'})
 assert.equal(collected.length,4)
})
test('history overlap dedupes platform IDs and admission filters unauthorized senders without widening collection',async t=>{
 const home=mkdtempSync(join(process.cwd(),'.channel-overlap-test-'));t.after(()=>rmSync(home,{recursive:true,force:true}))
 const stream=new ChannelMessageStream(home,'p');await stream.append({connection:'bot',conversation:'10',platform:'discord',kind:'created',message:'1',sender:'8',content:'gateway'})
 const raw=(id:string,sender:string)=>({id,channel_id:'10',type:0,author:{id:sender,username:'human'},content:'history',timestamp:'2026-01-01T00:00:00Z'})
 const signal=new AbortController().signal
 await collectDiscordHistory(home,'p','bot','10',async()=>[raw('1','8'),raw('2','9')],signal,undefined,async sender=>sender==='8')
 assert.equal(stream.snapshot().events.filter(e=>e.message==='1').length,1)
 assert.equal(stream.snapshot().events.some(e=>e.sender==='9'),false)
 await assert.rejects(collectDiscordHistory(home,'p','bot','10',async()=>[raw('3','8')],signal,undefined,async()=>{throw Error('permission inspection unavailable')}),/unavailable/)
})

test('legacy all mode and automatic reply pings do not count as explicit mentions', async t => {
  const channel = new DiscordChannel(new Bus(), { token: 'synthetic', triggerMode: 'all', reactionEmoji: '' })
  t.after(() => channel.stop())
  Object.assign(channel, { botUserId: '900', channelNameCache: new Map([['10', 'test']]) })
  const received: { silent?: boolean; content: string }[] = []
  channel.setReceiver(async m => {
    received.push(m)
    return { status: 'accepted', sessionId: 'discord:10', inputId: m.messageId }
  })
  const reply = (content: string, mentions = [{ id: '900' }]) => channel['handleDispatch']('MESSAGE_CREATE', {
    id: String(received.length + 1), channel_id: '10', guild_id: '100', author: { id: '8', username: 'human' },
    message_reference: { message_id: '99' }, referenced_message: { author: { id: '900' } }, content, mentions,
  })
  await reply('plain reply', [])
  await reply('automatic ping')
  await reply('@everyone <@901> <@&900>')
  await reply('<@900> not a platform mention', [])
  await reply('`<@900>`')
  await reply('\\<@900>')
  await reply('direct <@!900>')
  assert.deepEqual(received.map(m => m.silent), [true, true, true, true, true, true, false])
  assert.equal(received[4]?.content, '`<@900>`', 'Silent history keeps literal tokens intact')
  assert.equal(received.at(-1)?.content, 'direct')
})
