'use strict';
const path=require('node:path');
require('dotenv').config({path:path.join(__dirname,'../.env.local'),quiet:true});
require('dotenv').config({quiet:true});
const express=require('express'),crypto=require('node:crypto');
const {getDatabase}=require('./db'),{createCarrier}=require('./carrier'),{createOrderService}=require('./orders'),{VARIANTS,isPlainObject}=require('./domain');
const {requestOrigin,clientIp,verifySameOrigin,createSecurity}=require('./security');

function eventContext(req,env){
 const cookies=Object.fromEntries(String(req.headers.cookie||'').split(';').map(p=>{const i=p.indexOf('=');return i<0?[]:[p.slice(0,i).trim(),p.slice(i+1)];}).filter(p=>p.length===2));
 const rawAttr=isPlainObject(req.body)?req.body.attribution:null;
 const input=isPlainObject(rawAttr)?rawAttr:{},context={};
 for(const key of ['fbc','fbp']){
  const value=cookies['_'+key]||input[key];
  if(typeof value==='string'&&/^fb\.\d\.\d{13}\.[^\s;]{1,500}$/.test(value))context[key]=value;
 }
 const ip=clientIp(req,env);
 if(ip)context.client_ip_address=ip;
 context.client_user_agent=String(req.headers['user-agent']||'').slice(0,1024);
 const base=requestOrigin(req,env);
 const rawSourceUrl=isPlainObject(req.body)&&typeof req.body.eventSourceUrl==='string'?req.body.eventSourceUrl:'/';
 try{const url=new URL(rawSourceUrl,base);context.event_source_url=url.origin===base?url.href.slice(0,2048):base+'/';}
 catch{context.event_source_url=base+'/';}
 for(const key of ['campaign_id','adset_id','ad_id','utm_source','utm_medium','utm_campaign','utm_content','placement','fbclid'])
  if(typeof input[key]==='string')context[key]=input[key].slice(0,500);
 const rawObs=input.observedAt;
 const observedAt=typeof rawObs==='number'||typeof rawObs==='string'?Number(rawObs):NaN;
 if(Number.isFinite(observedAt)&&observedAt>0&&observedAt<=Date.now()+300000&&observedAt>=Date.now()-90*86400000)
  context.attribution_observed_at=new Date(observedAt).toISOString();
 return context;
}

function createApp(options={}){
 const env=options.env||process.env,app=express();app.disable('x-powered-by');
 const nonProduction=!!env.VERCEL_ENV&&env.VERCEL_ENV!=='production';
 const integrationsAllowed=!nonProduction&&(!!options.service||env.VERCEL_ENV==='production'||(!env.VERCEL&&env.ALLOW_LOCAL_LIVE_INTEGRATIONS==='true'));
 app.use(express.json({limit:'24kb',strict:false}));
 let service=options.service,fallbackSecurity;
 const getService=()=>service||(service=createOrderService({db:getDatabase(),carrier:createCarrier(env),legacyCarrier:env.NOEST_LEGACY_USER_GUID&&env.NOEST_LEGACY_API_TOKEN?createCarrier({...env,NOEST_USER_GUID:env.NOEST_LEGACY_USER_GUID,NOEST_API_TOKEN:env.NOEST_LEGACY_API_TOKEN}):null,env}));
 const getSecurity=()=>{
  const svc=getService();
  return svc.security||(fallbackSecurity||(fallbackSecurity=createSecurity({db:null,env})));
 };
 const background=options.background||(task=>{
  const safe=task().catch(()=>console.error('[orders] BACKGROUND_TASK_FAILED'));
  if(env.VERCEL)require('@vercel/functions').waitUntil(safe);
 });
 app.use('/api',(req,res,next)=>{
  res.set('Cache-Control','no-store');res.set('X-Content-Type-Options','nosniff');
  if(!['GET','HEAD'].includes(req.method)){
   if(req.headers.origin&&req.headers.origin!==requestOrigin(req,env))return res.status(403).json({error:'ORIGIN_NOT_ALLOWED'});
   if(!isPlainObject(req.body))return res.status(400).json({error:'INVALID_BODY'});
  }
  next();
 });
 function liveOnly(req,res,next){
  if(!integrationsAllowed)return res.status(503).json({error:'ORDERING_DISABLED_FOR_PREVIEW'});
  next();
 }
 app.get('/api/health',(req,res)=>res.json({ok:true,orderingEnabled:integrationsAllowed,ordersConfigured:integrationsAllowed&&!!env.DATABASE_URL&&!!env.NOEST_API_TOKEN&&!!env.NOEST_USER_GUID}));
 app.get('/api/products',(req,res)=>{
  res.json({unitPrice:2900,variants:Object.values(VARIANTS),orderingEnabled:integrationsAllowed});
  if(integrationsAllowed)background(()=>getService().runMaintenance());
 });
 app.get('/api/delivery',liveOnly,async(req,res,next)=>{try{res.json(await getService().getReferences());}catch(e){next(e);}});
 app.post('/api/orders/challenge',liveOnly,async(req,res,next)=>{
  try{
   verifySameOrigin(req,env,{requireOrigin:true});
   const ip=clientIp(req,env),sec=getSecurity();
   await sec.enforceChallengeLimit(ip);
   res.json(sec.issueChallenge(ip));
  }catch(e){next(e);}
 });
 app.post('/api/orders',liveOnly,async(req,res,next)=>{
  try{
   verifySameOrigin(req,env,{requireOrigin:true});
   const ip=clientIp(req,env),sec=getSecurity();
   const serverOrderId=await sec.verifyOrderChallenge(req.body,ip);
   const result=await getService().create({...req.body,idempotencyKey:serverOrderId},eventContext(req,env));
   if(result.status==='accepted')background(()=>getService().flushEvents(1,result.orderId));
   res.status(result.status==='accepted'?201:result.status==='rejected'?422:202).json(result);
  }catch(e){next(e);}
 });
 app.post('/api/orders/receipt',liveOnly,async(req,res,next)=>{
  try{
   const ip=clientIp(req,env);
   await getSecurity().enforceReceiptLimit(ip);
   const receipt=await getService().receipt(req.body.orderId,req.body.receiptToken);
   if(!receipt)return res.status(404).json({error:'RECEIPT_NOT_FOUND'});
   res.json(receipt);
  }catch(e){next(e);}
 });
 function internal(req,res,next){
  const supplied=Buffer.from(req.headers.authorization||''),expected=Buffer.from('Bearer '+(env.CRON_SECRET||''));
  if(!env.CRON_SECRET||supplied.length!==expected.length||!crypto.timingSafeEqual(supplied,expected))return res.status(401).json({error:'UNAUTHORIZED'});
  next();
 }
 app.get('/api/internal/metrics',liveOnly,internal,async(req,res,next)=>{try{res.json(await getService().metrics());}catch(e){next(e);}});
 app.get('/api/internal/reconcile',liveOnly,internal,async(req,res,next)=>{
  try{const result=await getService().runMaintenance({force:true,includeReferences:true});res.status(result.ok?200:503).json(result);}catch(e){next(e);}
 });
 app.post('/api/internal/reconcile-order',liveOnly,internal,async(req,res,next)=>{
  try{res.json(await getService().reconcilePending(req.body.orderId,req.body.tracking));}catch(e){next(e);}
 });
 app.use('/api',(req,res)=>res.status(404).json({error:'NOT_FOUND'}));
 app.use('/assets',express.static(path.join(__dirname,'../assets'),{dotfiles:'deny'}));
 app.get(['/','/index.html'],(req,res)=>res.sendFile(path.join(__dirname,'../index.html')));
 app.get(['/merci','/merci.html'],(req,res)=>{res.set('Cache-Control','no-store');res.sendFile(path.join(__dirname,'../merci.html'));});
 app.use((req,res)=>res.status(404).send('Not found'));
 app.use((err,req,res,next)=>{
  if(res.headersSent)return next(err);
  if(err.type==='entity.parse.failed')return res.status(400).json({error:'INVALID_JSON'});
  if(err.status===413||err.type==='entity.too.large')return res.status(413).json({error:'PAYLOAD_TOO_LARGE'});
  if(err.status===429){
   if(err.retryAfter)res.set('Retry-After',String(err.retryAfter));
   return res.status(429).json({error:err.message||'RATE_LIMITED',...(err.retryAfter?{retryAfter:err.retryAfter}:{})});
  }
  const clientErr=[400,401,403,404,409,422].includes(err.status);
  if(!clientErr)console.error('[orders]',/^[A-Z_]+$/.test(err.message)?err.message:'DEPENDENCY_FAILED');
  res.status(clientErr?err.status:503).json({
   error:clientErr&&/^[A-Z0-9_]+$/.test(err.message)?err.message:clientErr?'INVALID_REQUEST':'SERVICE_UNAVAILABLE',
   ...(clientErr&&err.field?{field:err.field}:{})
  });
 });
 return app;
}
const app=createApp();
if(require.main===module)app.listen(process.env.PORT||3000,()=>console.log('Arena Sport server ready'));
module.exports=app;module.exports.createApp=createApp;
