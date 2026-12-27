/** Vite virtual-module fragment shared by the two native WebView fixtures. */
export const mobileSocketFixture = `
  fixture.sockets=[];
  fixture.tickets=[];
  fixture.ticket=request=>{
    if(request.url!==(fixture.origin ?? 'https://main.example')+'/api/live/ws' || request.method!=='POST' || request.body!==null ||
      request.headers.get('authorization')!=='Bearer synthetic-native-access-token' ||
      request.redirect!=='error' || request.credentials!=='omit') throw new Error('Unexpected live ticket request');
    const proof='ticket.'+crypto.randomUUID();
    fixture.tickets.push(proof);
    return Response.json({protocol:'shadow.live.v1', proof});
  };
  window.WebSocket=class extends EventTarget {
    constructor(url,protocols){
      super();
      if(url!==(fixture.origin ?? 'https://main.example').replace(/^http/,'ws')+'/api/live/ws' || protocols.length!==2 || protocols[0]!=='shadow.live.v1' ||
        protocols[1]!==fixture.tickets.at(-1) || fixture.sockets.some(s=>s.proof===protocols[1])) throw new Error('Unexpected live handshake');
      this.proof=protocols[1];
      fixture.sockets.push(this);
      queueMicrotask(()=>this.dispatchEvent(new Event('open')));
    }
    send(text){
      const {id,subscriptions}=JSON.parse(text);
      if(!subscriptions) return;
      this.subscribed=true;
      const data=JSON.stringify({type:'subscribed',id,cursor:'00000000-0000-4000-8000-000000000000:0',added:subscriptions,removed:[],rejected:[]});
      queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data})));
    }
    close(){this.closed=true;}
  };
`
