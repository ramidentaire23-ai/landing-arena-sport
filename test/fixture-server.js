'use strict';
const {fixture}=require('./helpers');
const {createApp}=require('../server');
(async()=>{
 const f=await fixture();
 const app=createApp({service:f.service,env:{CRON_SECRET:'fixture-only'},background:()=>{}});
 app.get('/__fixture/status',(req,res)=>res.json({carrierCalls:f.calls.length}));
 const port=Number(process.env.FIXTURE_PORT||3106);
 const server=app.listen(port,()=>console.log(`Local fixture server ready on ${port}; no live NOEST or Meta requests.`));
 async function stop(){server.close();await f.close();process.exit();}
 process.on('SIGTERM',stop);process.on('SIGINT',stop);
})();
