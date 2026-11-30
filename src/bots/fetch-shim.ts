// Evaluates inside the restricted realm before any BOT module top-level code.
// The only host reference is the existing JSON bridge, captured in this closure.
export const fetchShim = String.raw`
import __botFetchBridge from '@shadow/bot-runtime';
Object.defineProperty(globalThis, 'fetch', {value: (() => {
  const pairs = init => (Array.isArray(init) ? init : Object.entries(init ?? {})).map(([k,v]) => [String(k).toLowerCase(), String(v).trim()]);
  return async (url, init = {}) => {
    const rawMethod = String(init.method ?? 'GET');
    const upper = rawMethod.toUpperCase();
    if (['CONNECT','TRACE','TRACK'].includes(upper)) throw new TypeError('Forbidden fetch method');
    const method = ['DELETE','GET','HEAD','OPTIONS','POST','PUT'].includes(upper) ? upper : rawMethod;
    const body = init.body ?? null;
    const binary = body === null || typeof body === 'string' ? null : ArrayBuffer.isView(body)
      ? new Uint8Array(body.buffer,body.byteOffset,body.byteLength)
      : body instanceof ArrayBuffer ? new Uint8Array(body) : null;
    if (body !== null && typeof body !== 'string' && !binary) throw new TypeError('Unsupported BOT fetch request body');
    if (body !== null && ['GET','HEAD'].includes(upper)) throw new TypeError('GET and HEAD requests cannot have bodies');
    if (init.signal?.aborted) throw new Error('BOT fetch aborted');
    if (init.signal != null) throw new TypeError('Use the BOT execution signal; per-request signals are not supported');
    const headers = pairs(init.headers);
    if (typeof body === 'string' && !headers.some(([k]) => k === 'content-type')) headers.push(['content-type','text/plain;charset=UTF-8']);
    const send = (name, input) => __botFetchBridge({kind:'fetch',name,input});
    const base64 = bytes => {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      let out = '';
      for (let i=0;i<bytes.length;i+=3) {
        const a=bytes[i],b=bytes[i+1] ?? 0,c=bytes[i+2] ?? 0;
        out += alphabet[a>>2] + alphabet[((a&3)<<4)|(b>>4)] + (i+1<bytes.length ? alphabet[((b&15)<<2)|(c>>6)] : '=') + (i+2<bytes.length ? alphabet[c&63] : '=');
      }
      return out;
    };
    let receipt, uploadId;
    try {
      ({id:uploadId} = await send('request',{format:binary ? 'binary' : body === null ? null : 'text'}));
      const sendText = async (part, text) => {
        for (let i=0;i<text.length;i+=8192) await send('upload',{id:uploadId,part,chunk:text.slice(i,i+8192)});
      };
      await sendText('metadata',JSON.stringify({url:String(url),method,headers,redirect:init.redirect ?? 'follow'}));
      // One frame in flight. Binary blocks are multiples of three so their
      // base64 can be joined without embedded padding.
      if (binary) {
        for (let i=0;i<binary.length;i+=6144) await send('upload',{id:uploadId,part:'body',chunk:base64(binary.subarray(i,i+6144))});
      } else if (body !== null) await sendText('body',body);
      const {hasBody,metadataLength} = await send('dispatch',{id:uploadId});
      const parts = [];
      for (let offset=0;offset<metadataLength;offset+=8192) parts.push(await send('metadata',{id:uploadId}));
      receipt = {...JSON.parse(parts.join('')), id:hasBody ? uploadId : null};
    } catch {
      if (uploadId) await send('cancel',{id:uploadId}).catch(() => {});
      throw new TypeError('BOT fetch failed');
    }
    const rpc = (name) => send(name,{id:receipt.id}).catch(() => { throw new TypeError('BOT fetch stream failed'); });
    const pull = async () => {
      const bytes = await rpc('pull');
      return bytes === null ? {done:true,value:undefined} : {done:false,value:Uint8Array.from(bytes)};
    };
    // Like a tee, explicitly cloned bodies queue data for the slower consumer.
    const tee = (read, cancel) => {
      const queues = [[],[]], live = [true,true];
      let pending;
      return [0,1].map(i => ({
        async read() {
          while (live[i] && !queues[i].length) {
            pending ??= read().then(value => {
              for (let k=0;k<2;k++) if (live[k]) queues[k].push(value.done ? value : {done:false,value:value.value.slice()});
            }).finally(() => { pending = undefined; });
            await pending;
          }
          return live[i] ? queues[i].shift() : {done:true,value:undefined};
        },
        async cancel() { live[i]=false; queues[i].length=0; if (!live.some(Boolean)) await cancel(); },
      }));
    };
    const make = (source) => {
      let used = false, locked = false, done = false;
      const entries = new Map();
      const setCookies = [];
      for (const [k,v] of pairs(receipt.headers)) {
        if (k === 'set-cookie') setCookies.push(v);
        entries.set(k, entries.has(k) ? entries.get(k)+', '+v : v);
      }
      const finished = () => ({done:true,value:undefined});
      const read = async () => {
        used = true;
        if (done) return finished();
        try {
          const result = await source.read();
          if (done) return finished();
          done = result.done;
          return result;
        } catch (error) {
          if (done) return finished();
          throw error;
        }
      };
      const cancel = async () => { used = true; if (!done) { done=true; await source.cancel(); } };
      const body = source === null ? null : Object.freeze({
        get locked() { return locked; },
        async cancel() { if (locked) throw new TypeError('Body is locked'); await cancel(); },
        getReader() {
          if (locked) throw new TypeError('Body is locked');
          locked = true;
          let active=true, pending=false;
          return Object.freeze({async read(){ if(!active || pending) throw new TypeError('Reader unavailable'); pending=true; try {return await read();} finally {pending=false;} },
            cancel(){ if(!active) throw new TypeError('Reader released'); return cancel(); },
            releaseLock(){ if(pending) throw new TypeError('Read pending'); if(active) {active=false;locked=false;} }});
        },
        async *[Symbol.asyncIterator]() {
          const reader = this.getReader();
          try { for (;;) { const part=await reader.read(); if(part.done) break; yield part.value; } }
          finally { try {await reader.cancel();} finally {reader.releaseLock();} }
        },
      });
      const bytes = async () => {
        if (body === null) return new Uint8Array();
        if (used || locked) throw new TypeError('Response body already used');
        const parts=[]; let size=0;
        for await (const part of body) { parts.push(part); size+=part.length; }
        const out=new Uint8Array(size); let offset=0;
        for (const part of parts) {out.set(part,offset);offset+=part.length;}
        return out;
      };
      const text = async () => {
        const data = await bytes();
        let output = '';
        for(let i=0;i<data.length;) {
          const lead=data[i++];
          if(lead<128) {output+=String.fromCharCode(lead);continue;}
          const width=lead>=194 && lead<=223 ? 2 : lead>=224 && lead<=239 ? 3 : lead>=240 && lead<=244 ? 4 : 0;
          if(!width) {output+='\uFFFD';continue;}
          let cp=lead & (127 >> width), valid=true;
          for(let j=1;j<width;j++) {
            const b=data[i];
            if (!(b>=128 && b<=191) || j===1 && (lead===224 && b<160 || lead===237 && b>=160 || lead===240 && b<144 || lead===244 && b>=144)) {valid=false;break;}
            i++; cp=(cp<<6)|(b&63);
          }
          output+=valid ? String.fromCodePoint(cp) : '\uFFFD';
        }
        return output.replace(/^\uFEFF/,'');
      };
      const headers = Object.freeze({get:k=>entries.get(String(k).toLowerCase()) ?? null,has:k=>entries.has(String(k).toLowerCase()),entries:()=>entries.entries(),keys:()=>entries.keys(),values:()=>entries.values(),getSetCookie:()=>setCookies.slice(),forEach:(fn,thisArg)=>entries.forEach((v,k)=>fn.call(thisArg,v,k,headers)),[Symbol.iterator]:()=>entries.entries()});
      return Object.freeze({status:receipt.status,statusText:receipt.statusText,url:receipt.url,redirected:receipt.redirected,ok:receipt.status >= 200 && receipt.status < 300,
        headers,body,get bodyUsed() { return used; },text,bytes,arrayBuffer:async()=>(await bytes()).buffer,json:async()=>JSON.parse(await text()),clone:()=>{if (used || locked) throw new TypeError('Response body already used'); if (!source) return make(null); const [a,b]=tee(source.read,source.cancel);source=a;return make(b);}});
    };
    return make(receipt.id === null ? null : {read:pull,cancel:()=>rpc('cancel')});
  };
})()});
`
