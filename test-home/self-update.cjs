
const fs=require('node:fs/promises');
const home='/root/dsh工作区/dsh-market-automation/test-home';
const result=home+'/self-update-result.json';
(async()=>{
 const state=JSON.parse(await fs.readFile(home+'/state.json','utf8'));
 const base=new URL(state.url).origin; const http=require('node:http');const raw=await new Promise((resolve,reject)=>{const u=new URL(state.url);const q=http.get({hostname:u.hostname,port:u.port,path:'/?token='+u.searchParams.get('token')},r=>{r.resume();resolve(r);});q.on('error',reject);});if(raw.statusCode!==303)throw Error('boot '+raw.statusCode);const cookie=(raw.headers['set-cookie']??[]).map(v=>v.split(';')[0]).join('; ');if(!cookie)throw Error('No browser-session cookie');
 const headers={cookie,origin:new URL(state.url).origin,'content-type':'application/json'};
 const p=await fetch(new URL('/dsh-market/api/v1/updates',state.url),{method:'POST',headers,body:JSON.stringify({packageName:'dshmarket'})});
 const start=await p.json();if(p.status!==202)throw Error('update '+p.status+' '+JSON.stringify(start));
 let op;for(let i=0;i<120;i++){
  await new Promise(r=>setTimeout(r,1000));
  const q=await fetch(new URL('/dsh-market/api/v1/operations?operationId='+encodeURIComponent(start.operationId),state.url),{headers});op=await q.json();
  if(!q.ok||['succeeded','failed','cancelled'].includes(op.operation?.state))break;
 }
 await fs.writeFile(result,JSON.stringify({start,operation:op,summary:await(await fetch(new URL('/dsh-market/api/v1/updates/summary?refresh=1',state.url),{headers})).json()},null,2));
})().catch(async e=>{await fs.writeFile(result,JSON.stringify({error:String(e),stack:e.stack},null,2));process.exitCode=1;});