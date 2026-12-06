import http from 'node:http';
import {isIP} from 'node:net';
import {instructorAction,aiHealth,verifyGroq} from './ai-instructors.mjs';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import sharp from 'sharp';
import {randomBytes,scrypt,timingSafeEqual,createHash} from 'node:crypto';
import {promisify} from 'node:util';
const derive=promisify(scrypt),port=Number(process.env.PORT||3000),prod=process.env.NODE_ENV==='production';
const {Pool}=pg;
const pool=process.env.DATABASE_URL?new Pool({connectionString:process.env.DATABASE_URL,max:4,connectionTimeoutMillis:5000,idleTimeoutMillis:30000,statement_timeout:6000,query_timeout:8000}):null;
let initialized=false,initPromise;
pool?.on('error',err=>console.error('Database connection error',err.code||'unknown'));
async function initialize(){if(!pool)throw Object.assign(Error('Account storage is not connected yet.'),{status:503});if(initialized)return;if(!initPromise)initPromise=pool.query("CREATE TABLE IF NOT EXISTS accounts(id BIGSERIAL PRIMARY KEY,email TEXT UNIQUE NOT NULL,salt TEXT NOT NULL,hash TEXT NOT NULL,profile TEXT NOT NULL,avatar TEXT NOT NULL DEFAULT '{}'); CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,expires BIGINT NOT NULL); CREATE INDEX IF NOT EXISTS sessions_expiration_idx ON sessions(expires); CREATE TABLE IF NOT EXISTS player_progress(account_id BIGINT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,xp INTEGER NOT NULL DEFAULT 0,coins INTEGER NOT NULL DEFAULT 0,streak INTEGER NOT NULL DEFAULT 0,completed INTEGER NOT NULL DEFAULT 0,last_day DATE); ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS owned TEXT[] NOT NULL DEFAULT '{}', ADD COLUMN IF NOT EXISTS outfit TEXT, ADD COLUMN IF NOT EXISTS crown TEXT, ADD COLUMN IF NOT EXISTS headphones TEXT, ADD COLUMN IF NOT EXISTS shoes TEXT, ADD COLUMN IF NOT EXISTS preferences JSONB NOT NULL DEFAULT '{}', ADD COLUMN IF NOT EXISTS checkpoint JSONB;").then(()=>{initialized=true}).catch(e=>{initPromise=null;console.error('Database initialization failed',e.code||'unknown');throw Object.assign(Error('Account storage is temporarily unavailable. Try again.'),{status:503})});await initPromise}
async function query(sql,args=[]){if(pool&&pool.waitingCount>=24)throw fail(503,'AcademyOne is busy. Please retry shortly.');await initialize();if(pool.waitingCount>=24)throw fail(503,'AcademyOne is busy. Please retry shortly.');return pool.query(sql,args)}
async function one(sql,args=[]){return (await query(sql,args)).rows[0]||null}
const html=readFileSync(new URL('./index.html',import.meta.url));
const art=JSON.parse(readFileSync(new URL('./campus-source.json',import.meta.url),'utf8'));
const campus=await sharp(Buffer.from(art.original,'base64')).composite([{input:Buffer.from(art.patch,'base64'),left:art.left,top:art.top}]).webp({quality:91}).toBuffer();

const onboardingHtml=readFileSync(new URL('./onboarding.html',import.meta.url));
const academyRebuildPreviewHtml=readFileSync(new URL('./academy-rebuild-preview.html',import.meta.url));
const academySecondFloorPreviewHtml=readFileSync(new URL('./academy-second-floor-preview.html',import.meta.url));
const academyAdaPreviewHtml=readFileSync(new URL('./academy-ada-preview.html',import.meta.url));
const onboardingJs=readFileSync(new URL('./onboarding.js',import.meta.url));
const instructorJs=readFileSync(new URL('./instructor-world.js',import.meta.url));
const academyJs=readFileSync(new URL('./academy-interior.js',import.meta.url));
const motionJs=readFileSync(new URL('./character-motion.js',import.meta.url));
const portalJs=readFileSync(new URL('./portal-scenes.js',import.meta.url));
const collectionHtml=readFileSync(new URL('./character-collection.html',import.meta.url));
const collectionJs=readFileSync(new URL('./character-collection.js',import.meta.url));
const collectionRoster=JSON.parse(readFileSync(new URL('./character-collection.json',import.meta.url),'utf8'));
const collectionAssets=new Map(),collectionPending=new Map(),remoteCollectionCache=new Map();
function collectionFile(id,ext){return new URL('./character-assets/'+id+'.'+ext,import.meta.url)}
// Register only local, licensed, self-contained, rigged assets; the concept roster is not proof of availability.
for(const c of collectionRoster){if(!/^[a-z0-9-]+$/.test(c.id))continue;try{
 const meta=JSON.parse(readFileSync(collectionFile(c.id,'json'),'utf8'));
 if(!meta.license||!meta.source||meta.approved!==true)continue;
 let b;try{b=readFileSync(collectionFile(c.id,'glb'))}catch{b=Buffer.from(readFileSync(collectionFile(c.id,'glb.b64'),'utf8'),'base64')}
 if(b.length<20||b.length>24*1024*1024||b.toString('ascii',0,4)!=='glTF'||b.readUInt32LE(4)!==2||b.readUInt32LE(8)!==b.length||b.readUInt32LE(16)!==0x4e4f534a)continue;
 const len=b.readUInt32LE(12);if(len<2||len>b.length-20)continue;
 const j=JSON.parse(b.toString('utf8',20,20+len));if(!j.meshes?.length||!j.skins?.length||[...(j.buffers||[]),...(j.images||[])].some(x=>x.uri&&!x.uri.startsWith('data:')))continue;
 let poster=false;try{const bytes=readFileSync(collectionFile(c.id,'webp'));poster=bytes.length>12&&bytes.length<2*1024*1024&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP'}catch{}
 collectionAssets.set(c.id,{license:String(meta.license),source:String(meta.source),poster,bytes:b});
}catch{}}
const collectionRevision='0128ca510d653bb04d6d1e4885bd8890b5050b4f';
for(const c of collectionRoster){let a=c.asset;if(a?.license==='CC0-1.0'&&/^public\/glb\/modular_(men|women)\/[A-Za-z0-9]+\.glb$/.test(a.path)&&/^[a-f0-9]{40}$/.test(a.sha)){collectionAssets.set(c.id,{...a,remote:true,poster:false})}}
async function getCollectionModel(id){const a=collectionAssets.get(id);if(!a)throw fail(404,'Unknown model');if(a.bytes)return a.bytes;if(remoteCollectionCache.has(id))return remoteCollectionCache.get(id);if(collectionPending.has(id))return collectionPending.get(id);
 const job=(async()=>{const response=await fetch('https://raw.githubusercontent.com/trebeljahr/quaternius-showcase/'+collectionRevision+'/'+a.path,{redirect:'error',signal:AbortSignal.timeout(30000)});if(!response.ok||!response.body)throw fail(502,'Model source unavailable');const reader=response.body.getReader(),chunks=[];let n=0;try{while(true){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>8*1024*1024){await reader.cancel();throw fail(502,'Model too large')}chunks.push(Buffer.from(value))}}finally{reader.releaseLock()}const b=Buffer.concat(chunks,n);
 if(createHash('sha1').update('blob '+n+'\0').update(b).digest('hex')!==a.sha)throw fail(502,'Model checksum mismatch');
 if(n<20||b.toString('ascii',0,4)!=='glTF'||b.readUInt32LE(4)!==2||b.readUInt32LE(8)!==n||b.readUInt32LE(16)!==0x4e4f534a)throw fail(502,'Invalid model');
 const len=b.readUInt32LE(12);if(len<2||len>n-20)throw fail(502,'Invalid model metadata');const m=JSON.parse(b.toString('utf8',20,20+len));if(!m.meshes?.length||!m.skins?.length||[...(m.buffers||[]),...(m.images||[])].some(x=>x.uri&&!x.uri.startsWith('data:')))throw fail(502,'Unsupported model');
 remoteCollectionCache.set(id,b);while(remoteCollectionCache.size>8)remoteCollectionCache.delete(remoteCollectionCache.keys().next().value);console.log('Character model verified',id,n,'clips',m.animations?.length||0);return b})();collectionPending.set(id,job);try{return await job}finally{collectionPending.delete(id)}}
function canUseKing(a){const owners=(process.env.ACADEMY_OWNER_EMAILS||process.env.ACADEMY_OWNER_EMAIL||'').split(',').map(v=>v.trim().toLowerCase()).filter(Boolean);return !!(a&&typeof a.email==='string'&&owners.includes(a.email.trim().toLowerCase()))}
function collectionCatalog(accountRow){return collectionRoster.map(({asset,...c})=>{let a=collectionAssets.get(c.id),locked=c.id==='male-king'&&!canUseKing(accountRow);return {...c,locked,selectable:!!a&&!locked,ready:!!a,model:a?'/character-assets/'+c.id+'.glb':null,poster:a?.poster?'/character-assets/'+c.id+'.webp':null,license:a?.license||null,source:a?.source||null}})}
const humanPreviewHtml=readFileSync(new URL('./human-preview.html',import.meta.url));
const humanPreviewJs=readFileSync(new URL('./human-preview.js',import.meta.url));
const avatarLicense=readFileSync(new URL('./avatar-license.txt',import.meta.url));
const assetRevision='2fd9ec82fbe1613d40ae38aadcca3f410725f740';
const permittedAvatars=new Set(['ethan','carlos','priya','emma','andre','hannah']);
const avatarCache=new Map(),avatarPending=new Map();
async function loadAvatar(id){
 if(!permittedAvatars.has(id))throw fail(404,'Unknown avatar');
 if(avatarCache.has(id)){const b=avatarCache.get(id);avatarCache.delete(id);avatarCache.set(id,b);return b}
 if(avatarPending.has(id))return avatarPending.get(id);
 const pending=(async()=>{
 const url='https://raw.githubusercontent.com/memoriesrohit/avatar-studio/'+assetRevision+'/models/'+id+'_casual.glb';
 const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000)});
 if(!response.ok||!response.body)throw fail(502,'Source 3D model unavailable');
 const max=24*1024*1024;
 if(Number(response.headers.get('content-length'))>max)throw fail(502,'Model exceeds preview size limit');
 const reader=response.body.getReader(),chunks=[];let n=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>max){await reader.cancel();throw fail(502,'Model exceeds preview size limit')}chunks.push(Buffer.from(value))}}finally{reader.releaseLock()}
 const bytes=Buffer.concat(chunks,n);
 if(n<20||bytes.toString('ascii',0,4)!=='glTF'||bytes.readUInt32LE(4)!==2||bytes.readUInt32LE(8)!==n)throw fail(502,'Source did not return a valid GLB');
 const jsonLength=bytes.readUInt32LE(12);
 if(jsonLength<2||jsonLength>n-20||bytes.readUInt32LE(16)!==0x4e4f534a)throw fail(502,'Invalid GLB metadata');
 let manifest;try{manifest=JSON.parse(bytes.toString('utf8',20,20+jsonLength))}catch{throw fail(502,'Invalid GLB metadata')}
 if(!manifest.meshes?.length||!manifest.skins?.length||!manifest.animations?.length)throw fail(502,'Source is not a rigged animated model');
 if((manifest.buffers||[]).some(b=>b.uri&&!b.uri.startsWith('data:'))||(manifest.images||[]).some(b=>b.uri&&!b.uri.startsWith('data:')))throw fail(502,'Model is not self-contained');
 avatarCache.set(id,bytes);while(avatarCache.size>2)avatarCache.delete(avatarCache.keys().next().value);
 console.log('Human preview asset validated:',id,'bytes:',n,'meshes:',manifest.meshes.length,'animations:',manifest.animations.length);
 return bytes;
 })();
 avatarPending.set(id,pending);try{return await pending}catch(e){console.warn('Human preview asset failed:',id,e.status||e.name);throw fail(e.status||502,'3D model is temporarily unavailable. Retry the preview.')}finally{avatarPending.delete(id)}
}
const hairRevision='852e48f316b90a0937234886630e4fb4cdfd1f78';
const hairIds=new Set(['short02','short04','afro01','bob01','bob02','long01','ponytail01','braid01']);
const hairCache=new Map(),hairPending=new Map();
async function loadHair(id){
 if(!hairIds.has(id))throw fail(404,'Unknown hairstyle');
 if(hairCache.has(id))return hairCache.get(id);
 if(hairPending.has(id))return hairPending.get(id);
 const pending=(async()=>{const res=await fetch('https://raw.githubusercontent.com/kblood/CharacterCreator/'+hairRevision+'/output/hair_'+id+'.glb',{redirect:'error',signal:AbortSignal.timeout(25000)});
 if(!res.ok||!res.body)throw fail(502,'Hair asset unavailable');
 const max=4*1024*1024,reader=res.body.getReader(),chunks=[];let n=0;try{while(true){let {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>max){await reader.cancel();throw fail(502,'Hair asset too large')}chunks.push(Buffer.from(value))}}finally{reader.releaseLock()}
 const b=Buffer.concat(chunks,n);if(n<20||b.toString('ascii',0,4)!=='glTF'||b.readUInt32LE(4)!==2||b.readUInt32LE(8)!==n||b.readUInt32LE(16)!==0x4e4f534a)throw fail(502,'Invalid hair asset');
 const len=b.readUInt32LE(12);if(len<2||len>n-20)throw fail(502,'Invalid asset metadata');
 const j=JSON.parse(b.toString('utf8',20,20+len));if(!j.meshes?.length||[...(j.buffers||[]),...(j.images||[])].some(v=>v.uri&&!v.uri.startsWith('data:')))throw fail(502,'Hair asset is not self-contained');
 hairCache.set(id,b);while(hairCache.size>6)hairCache.delete(hairCache.keys().next().value);return b})();
 hairPending.set(id,pending);try{return await pending}catch(e){console.warn('Hair asset download:',id,e.name);throw fail(e.status||502,'Hair download failed')}finally{hairPending.delete(id)}
}
const assetTags=new WeakMap(),vendorCache=new Map();
function sendBytes(res,bytes,type,cache='no-cache'){
 let headers={'Content-Type':type,'Content-Length':bytes.length,'Cache-Control':cache};
 if(cache!=='no-store'){let tag=assetTags.get(bytes);if(!tag){tag='"'+createHash('sha256').update(bytes).digest('base64url')+'"';assetTags.set(bytes,tag)}headers.ETag=tag;if(res.req.headers['if-none-match']===tag){delete headers['Content-Length'];res.writeHead(304,headers);return res.end()}}
 res.writeHead(200,headers);res.end(bytes)
}
function vendorBytes(file){if(vendorCache.has(file))return vendorCache.get(file);const b=readFileSync(new URL('./node_modules/three/'+file,import.meta.url));vendorCache.set(file,b);while(vendorCache.size>64)vendorCache.delete(vendorCache.keys().next().value);return b}
let activePasswords=0;
async function passwordHash(pass,salt){if(activePasswords>=2)throw fail(503,'Many people are signing in. Please try again in a few seconds.');activePasswords++;try{return await derive(pass,salt,64)}finally{activePasswords--}}
let sessionCleanupAt=0;
async function cleanupSessions(){const now=Date.now();if(now-sessionCleanupAt<600000)return;sessionCleanupAt=now;try{await query('DELETE FROM sessions WHERE expires<=$1',[now])}catch{sessionCleanupAt=0}}


const digest=x=>createHash('sha256').update(x).digest('hex'),ttl=7*24*3600,attempts=new Map();
const fail=(status,message)=>Object.assign(Error(message),{status});
function json(res,status,body,headers={}){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...headers});res.end(JSON.stringify(body))}
function cookie(value,age){return 'academy_session='+value+'; HttpOnly; SameSite=Lax; Path=/; Max-Age='+age+(prod?'; Secure':'')}
// Anonymous AI sessions are separate from login sessions and never grant account privileges.
const guestAIIds=new Map(),guestAIUsage=new Map();
let guestAIDay='',guestAITotal=0;
function guestAI(req,res,action){
 const now=Date.now(),day=new Date(now).toISOString().slice(0,10);
 if(day!==guestAIDay){guestAIDay=day;guestAITotal=0;guestAIUsage.clear()}
 for(const [k,v] of guestAIIds)if(v<now)guestAIIds.delete(k);
 let id=(req.headers.cookie||'').match(/(?:^|;\s*)academy_guest_ai=([a-f0-9]{64})(?:;|$)/)?.[1];
 if(!id||!guestAIIds.has(id)){
  id=randomBytes(32).toString('hex');while(guestAIIds.size>=2000)guestAIIds.delete(guestAIIds.keys().next().value);
  guestAIIds.set(id,now+86400000);
  res.setHeader('Set-Cookie','academy_guest_ai='+id+'; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400'+(prod?'; Secure':''));
 }
 if(action!=='status'){
  const forwarded=String(req.headers['x-forwarded-for']||'').split(',').map(x=>x.trim()).filter(Boolean).at(-1);
  const ip=process.env.RENDER&&isIP(forwarded||'')?forwarded:req.socket.remoteAddress;
  const used=guestAIUsage.get(ip)||0;
  if(used>=120||guestAITotal>=500)throw fail(429,'Guest AI daily capacity reached. Try again tomorrow.');
  guestAIUsage.set(ip,used+1);guestAITotal++;
 }
 return 'guest:'+id;
}
function token(req){return (req.headers.cookie||'').match(/(?:^|;\s*)academy_session=([a-f0-9]{64})(?:;|$)/)?.[1]}
async function account(req){const t=token(req);return t?one('SELECT a.* FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.token=$1 AND s.expires>$2',[digest(t),Date.now()]):null}
const view=a=>a?{email:a.email,profile:JSON.parse(a.profile),avatar:JSON.parse(a.avatar)}:null;
async function session(req,res,a){const t=token(req);if(t)await query('DELETE FROM sessions WHERE token=$1',[digest(t)]);const raw=randomBytes(32).toString('hex');await cleanupSessions();await query('INSERT INTO sessions(token,account_id,expires) VALUES($1,$2,$3)',[digest(raw),a.id,Date.now()+ttl*1000]);json(res,200,{user:view(a)},{'Set-Cookie':cookie(raw,ttl)})}
async function body(req){if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))throw fail(415,'JSON required');let chunks=[],size=0;for await(const c of req){size+=c.length;if(size>16384)throw fail(413,'Request too large');chunks.push(c)}try{let d=JSON.parse(Buffer.concat(chunks));if(!d||typeof d!=='object'||Array.isArray(d))throw Error();return d}catch{throw fail(400,'Invalid request')}}
function limit(req,path){const now=Date.now();for(const [k,v] of attempts)if(v.until<now)attempts.delete(k);const forwarded=String(req.headers['x-forwarded-for']||'').split(',').map(x=>x.trim()).filter(Boolean);const candidate=forwarded.at(-1);const ip=process.env.RENDER&&isIP(candidate||'')?candidate:req.socket.remoteAddress;const k=ip+':'+path;let v=attempts.get(k)||{count:0,until:now+60000};v.count++;attempts.set(k,v);while(attempts.size>10000)attempts.delete(attempts.keys().next().value);if(v.count>(path==='/api/register'?40:60))throw fail(429,'Too many attempts. Try again in a minute.')}
function limitAccount(email,path){const key='account:'+digest(email)+':'+path,now=Date.now(),v=attempts.get(key)||{count:0,until:now+60000};v.count++;attempts.set(key,v);if(v.count>(path==='/api/register'?5:12))throw fail(429,'Too many attempts for this account. Try again in a minute.')}
function cleanProfile(p={}){if(!p||typeof p!=='object')throw fail(400,'Invalid profile');let first=typeof p.first==='string'?p.first.trim():'',last=typeof p.last==='string'?p.last.trim():'';if(!first||!last||first.length>40||last.length>40)throw fail(400,'Enter valid first and last names.');let out={first,last};for(const [k,opts] of Object.entries({language:['Armenian','English','Russian','Other'],code:['C++','C','Python','JavaScript','Not yet'],experience:['Beginner','Intermediate','Advanced']})){if(opts.includes(p[k]))out[k]=p[k]}return out}
function cleanAvatar(a={}){if(!a||typeof a!=='object')throw fail(400,'Invalid character');let out={};if(typeof a.characterId==='string'&&collectionAssets.has(a.characterId))out.characterId=a.characterId;for(const k of ['skin','hairColor','shirt','pants'])if(typeof a[k]==='string'&&/^#[0-9a-f]{6}$/i.test(a[k]))out[k]=a[k];for(const [k,opts] of Object.entries({body:['a','b'],hair:['short','long','bald'],style:['jacket','tee','hoodie'],preset:['man-in-hoodie','woman-in-denim-jacket','man-in-flannel-shirt','woman-in-oversized-sweater']}))if(opts.includes(a[k]))out[k]=a[k];if(a.custom&&typeof a.custom==='object'&&!Array.isArray(a.custom)){const custom={};for(const key of ['face','skin','hair','hairColor','brows','eyes','eyeColor','nose','ears','smile','build','top','bottom','shoes','accessory']){const n=a.custom[key];if(Number.isInteger(n)&&n>=0&&n<=9)custom[key]=n}const height=a.custom.height;if(Number.isInteger(height)&&height>=145&&height<=205)custom.height=height;out.custom=custom}return out}


const storeItems=[{"id":"violet-hoodie","name":"Violet Color","slot":"outfit","price":120,"color":"#7652bc"},{"id":"midnight-jacket","name":"Midnight Color","slot":"outfit","price":220,"color":"#202934"},{"id":"emerald-shirt","name":"Emerald Color","slot":"outfit","price":180,"color":"#237b60"},{"id":"crimson-royal","name":"Crimson Color","slot":"outfit","price":400,"color":"#8b1937"},{"id":"bronze-crown","name":"Bronze Crown","slot":"crown","price":200,"color":"#b87948"},{"id":"silver-crown","name":"Silver Crown","slot":"crown","price":350,"color":"#c0cbd8"},{"id":"gold-crown","name":"Gold Crown","slot":"crown","price":500,"color":"#e5b84e"}];
async function storeView(a){const p=await one('SELECT * FROM player_progress WHERE account_id=$1',[a.id]);const admin=canUseKing(a);return {admin,items:storeItems,owned:admin?storeItems.map(i=>i.id):p?.owned||[],outfit:p?.outfit||null,crown:p?.crown||null,coins:admin?1000000:p?.coins||0}}
function adminProgress(p,a){return {...p,hp:100,maxHp:100,admin:canUseKing(a),...(canUseKing(a)?{level:100,xp:9900,levelXp:100,nextXp:100,coins:1000000,title:'Academy Legend'}:{})}}

const learningQuestions=[
 {q:'Which C++ keyword prevents implicit conversion through a constructor?',options:['virtual','explicit','mutable','static'],answer:1,why:'explicit prevents implicit conversion through that constructor.'},
 {q:'What does RAII associate resource lifetime with?',options:['Object lifetime','CPU frequency','Network latency','File names'],answer:0,why:'RAII binds resource ownership to object lifetime.'},
 {q:'Which data structure follows FIFO order?',options:['Stack','Tree','Queue','Set'],answer:2,why:'A queue removes items in first-in, first-out order.'},
 {q:'What does dereferencing a deleted C++ object risk?',options:['Automatic recovery','Undefined behavior','A guaranteed compiler error','A faster program'],answer:1,why:'Dereferencing a pointer to a destroyed object is undefined behavior.'},
 {q:'Which Git command creates a local commit?',options:['git fetch','git status','git clone','git commit'],answer:3,why:'git commit records staged changes locally.'},
 {q:'What does a mutex help protect?',options:['Shared data from concurrent access','Screen resolution','Disk capacity','Source file names'],answer:0,why:'A mutex provides mutual exclusion for a critical section.'},
 {q:'Which complexity describes binary search on a sorted array?',options:['O(n)','O(n²)','O(log n)','O(2ⁿ)'],answer:2,why:'Binary search halves the remaining interval on each step.'},
 {q:'Which C++ container owns one object exclusively?',options:['std::shared_ptr','std::unique_ptr','std::weak_ptr','raw pointer'],answer:1,why:'unique_ptr expresses exclusive ownership and automatically releases its resource.'}
];
const questionTranslations={"hy":[["C++-ի ո՞ր բանալի բառն է կանխում կոնստրուկտորի միջոցով անբացահայտ փոխարկումը։",["virtual","explicit","mutable","static"],"explicit-ը կանխում է անբացահայտ փոխարկումը։"],["RAII-ն ինչի՞ հետ է կապում ռեսուրսի կյանքի տևողությունը։",["Օբյեկտի կյանքի տևողության","Պրոցեսորի հաճախականության","Ցանցի ուշացման","Ֆայլերի անունների"],"RAII-ն ռեսուրսի կառավարումը կապում է օբյեկտի կյանքի տևողության հետ։"],["Ո՞ր տվյալների կառուցվածքն է հետևում FIFO սկզբունքին։",["Ստեկ","Ծառ","Հերթ","Բազմություն"],"Հերթում առաջին մուտք գործած տարրն առաջինն է դուրս գալիս։"],["Ի՞նչ հետևանք կարող է ունենալ ջնջված C++ օբյեկտի ցուցիչի ապահղումը։",["Ավտոմատ վերականգնում","Չսահմանված վարք","Երաշխավորված կոմպիլյացիայի սխալ","Ավելի արագ ծրագիր"],"Ջնջված օբյեկտի հասանելիությունը չսահմանված վարք է։"],["Git-ի ո՞ր հրամանն է ստեղծում տեղական commit։",["git fetch","git status","git clone","git commit"],"git commit-ը գրանցում է նախապատրաստված փոփոխությունները։"],["Ի՞նչ է պաշտպանում mutex-ը։",["Ընդհանուր տվյալները միաժամանակյա հասանելիությունից","Էկրանի լուծաչափը","Սկավառակի տարողությունը","Ֆայլերի անունները"],"Mutex-ը ապահովում է կրիտիկական հատվածի փոխադարձ բացառումը։"],["Ո՞րն է տեսակավորված զանգվածում երկուական որոնման բարդությունը։",["O(n)","O(n²)","O(log n)","O(2ⁿ)"],"Յուրաքանչյուր քայլում որոնման միջակայքը կիսվում է։"],["Ո՞ր C++ խելացի ցուցիչն է ապահովում բացառիկ սեփականություն։",["std::shared_ptr","std::unique_ptr","std::weak_ptr","raw pointer"],"unique_ptr-ը ապահովում է բացառիկ սեփականություն և ազատում ռեսուրսը։"]],"ru":[["Какое ключевое слово C++ запрещает неявное преобразование через конструктор?",["virtual","explicit","mutable","static"],"explicit запрещает неявное преобразование через этот конструктор."],["С чем RAII связывает время жизни ресурса?",["Временем жизни объекта","Частотой процессора","Задержкой сети","Именами файлов"],"RAII связывает управление ресурсом со временем жизни объекта."],["Какая структура данных следует FIFO?",["Стек","Дерево","Очередь","Множество"],"Очередь извлекает элементы в порядке поступления."],["Чем опасно разыменование указателя на удалённый объект C++?",["Автоматическим восстановлением","Неопределённым поведением","Гарантированной ошибкой компиляции","Ускорением программы"],"Это неопределённое поведение."],["Какая команда Git создаёт локальный коммит?",["git fetch","git status","git clone","git commit"],"git commit записывает подготовленные изменения."],["Что помогает защищать mutex?",["Общие данные от одновременного доступа","Разрешение экрана","Объём диска","Имена файлов"],"Mutex обеспечивает взаимное исключение."],["Какова сложность бинарного поиска в отсортированном массиве?",["O(n)","O(n²)","O(log n)","O(2ⁿ)"],"На каждом шаге интервал делится пополам."],["Какой умный указатель C++ обеспечивает исключительное владение?",["std::shared_ptr","std::unique_ptr","std::weak_ptr","raw pointer"],"unique_ptr обеспечивает исключительное владение и освобождает ресурс."]]};
function localizedQuestion(day,lang){const i=Math.floor(Date.parse(day+'T00:00:00Z')/86400000)%learningQuestions.length,q=learningQuestions[i],t=questionTranslations[lang]?.[i];return t?{...q,q:t[0],options:t[1],why:t[2]}:q}
function learningDay(){return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Yerevan',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date())}
function dailyQuestion(day){return learningQuestions[Math.floor(Date.parse(day+'T00:00:00Z')/86400000)%learningQuestions.length]}
function progressView(p,day){const xp=p?.xp||0,level=1+Math.floor(xp/100),previous=new Date(Date.parse(day+'T00:00:00Z')-86400000).toISOString().slice(0,10),last=p?.last_day_text||null;return {xp,level,levelXp:xp%100,nextXp:100,coins:p?.coins||0,streak:last===day||last===previous?p.streak:0,completed:p?.completed||0,discoveries:0,title:level>=50?'Academy Legend':level>=41?'Master':level>=31?'Architect':level>=21?'Engineer':level>=11?'Developer':level>=6?'Explorer':'Newcomer',dailyDone:last===day}}
async function readProgress(id,day){const p=await one('SELECT *,last_day::text AS last_day_text FROM player_progress WHERE account_id=$1',[id]);return progressView(p,day)}

const server=http.createServer(async(req,res)=>{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');try{const path=new URL(req.url,'http://localhost').pathname;
if(req.method==='GET'&&path==='/academy-ada-preview'){res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");return sendBytes(res,academyAdaPreviewHtml,'text/html; charset=utf-8')}
if(req.method==='GET'&&path==='/academy-second-floor-preview'){res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");return sendBytes(res,academySecondFloorPreviewHtml,'text/html; charset=utf-8')}
if(req.method==='GET'&&path==='/academy-rebuild-preview'){res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");return sendBytes(res,academyRebuildPreviewHtml,'text/html; charset=utf-8')}
if(req.method==='GET'&&path==='/onboarding'){res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; worker-src 'self' blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");return sendBytes(res,onboardingHtml,'text/html; charset=utf-8')}
if(req.method==='GET'&&path==='/instructor-world.js')return sendBytes(res,instructorJs,'text/javascript; charset=utf-8');
if(req.method==='GET'&&path==='/onboarding.js')return sendBytes(res,onboardingJs,'text/javascript; charset=utf-8');
if(req.method==='GET'&&path==='/academy-interior.js')return sendBytes(res,academyJs,'text/javascript; charset=utf-8');
if(req.method==='GET'&&path==='/character-motion.js')return sendBytes(res,motionJs,'text/javascript; charset=utf-8');
if(req.method==='GET'&&path==='/portal-scenes.js')return sendBytes(res,portalJs,'text/javascript; charset=utf-8');
if(req.method==='GET'&&path==='/characters'){res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");return sendBytes(res,collectionHtml,'text/html; charset=utf-8')}
if(req.method==='GET'&&path==='/character-collection.js')return sendBytes(res,collectionJs,'text/javascript; charset=utf-8');
// Temporary public preview, independent of account creation.
if(req.method==='GET'&&path==='/api/preview-entry'){
 let a=null;if(token(req)){try{a=await account(req)}catch{}}
 const day=learningDay(),q=dailyQuestion(day);
 return json(res,200,{user:view(a),characters:collectionCatalog(a),items:storeItems,question:{day,text:q.q,options:q.options,translations:Object.fromEntries(['hy','ru','en'].map(lang=>{const t=localizedQuestion(day,lang);return [lang,{text:t.q,options:t.options}]}))}})
}
if(req.method==='POST'&&path==='/api/preview-answer'){
 const expected=process.env.PUBLIC_ORIGIN||process.env.RENDER_EXTERNAL_URL||(prod?'https://':'http://')+req.headers.host;
 if(req.headers.origin!==expected)throw fail(403,'Invalid request origin');limit(req,path);
 const d=await body(req),day=learningDay(),q=dailyQuestion(day);
 if(d.day!==day)throw fail(409,'The daily question changed. Reload it.');
 if(!Number.isInteger(d.answer)||d.answer<0||d.answer>=q.options.length)throw fail(400,'Choose an answer');
 return json(res,200,{correct:d.answer===q.answer,...(d.answer===q.answer?{explanation:localizedQuestion(day,d.lang).why}:{})})
}
if(req.method==='GET'&&path==='/api/character-collection'){res.setHeader('Cache-Control','private, no-store');return json(res,200,{characters:collectionCatalog(await account(req))})}
if(req.method==='GET'&&path.startsWith('/character-assets/')){const m=path.match(/^\/character-assets\/([a-z0-9-]+)\.(glb|webp)$/);if(!m||!collectionAssets.has(m[1])||(m[2]==='webp'&&!collectionAssets.get(m[1]).poster))throw fail(404,'Asset unavailable');// The original CC0 model is public for preview; equip permission is checked in POST /api/state.
return sendBytes(res,m[2]==='glb'?await getCollectionModel(m[1]):readFileSync(collectionFile(m[1],m[2])),m[2]==='glb'?'model/gltf-binary':'image/webp','public, max-age=86400')}
if(req.method==='GET'&&path==='/character-preview'){res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");return sendBytes(res,humanPreviewHtml,'text/html; charset=utf-8')}
if(req.method==='GET'&&path==='/human-preview.js')return sendBytes(res,humanPreviewJs,'text/javascript; charset=utf-8');
if(req.method==='GET'&&path==='/avatar-license.txt')return sendBytes(res,avatarLicense,'text/plain; charset=utf-8');
if(req.method==='GET'&&path==='/vendor/three/examples/jsm/libs/draco/gltf/draco_decoder.wasm'){return sendBytes(res,vendorBytes('examples/jsm/libs/draco/gltf/draco_decoder.wasm'),'application/wasm','public, max-age=3600')}
if(req.method==='GET'&&path.startsWith('/vendor/three/')){const file=path.slice('/vendor/three/'.length);if(!/^(build\/three(?:\.core|\.module)?\.js|examples\/jsm\/[a-zA-Z0-9_./-]+\.js)$/.test(file)||file.split('/').some(x=>x==='..'||x==='.'||!x))throw fail(404,'Not found');let data;try{data=vendorBytes(file)}catch{throw fail(404,'Module not found')}return sendBytes(res,data,'text/javascript; charset=utf-8','public, max-age=3600')}
if(req.method==='GET'&&path.startsWith('/hair-models/')){const m=path.match(/^\/hair-models\/([a-z0-9]+)\.glb$/);if(!m||!hairIds.has(m[1]))throw fail(404,'Not found');return sendBytes(res,await loadHair(m[1]),'model/gltf-binary','public, max-age=86400')}
if(req.method==='GET'&&path.startsWith('/avatar-models/')){const m=path.match(/^\/avatar-models\/(ethan|carlos|priya|emma|andre|hannah)\.glb$/);if(!m)throw fail(404,'Not found');const data=await loadAvatar(m[1]);return sendBytes(res,data,'model/gltf-binary','public, max-age=86400')}
if(req.method==='GET'&&path==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(html)}if(req.method==='GET'&&path==='/assets/campus-v052.webp'){res.writeHead(200,{'Content-Type':'image/webp','Cache-Control':'public, max-age=86400'});return res.end(campus)}if(req.method==='GET'&&path==='/health')return json(res,200,{status:'ok',release:'1.5.0',ai:aiHealth()});if(req.method==='GET'&&path==='/api/me'){await initialize();return json(res,200,{user:view(await account(req))})}if(req.method==='GET'&&path==='/api/preferences'){const a=await account(req);if(!a)throw fail(401,'Please log in');const p=await one('SELECT preferences,checkpoint FROM player_progress WHERE account_id=$1',[a.id]);return json(res,200,{preferences:p?.preferences||{},checkpoint:p?.checkpoint||null})}if(req.method==='GET'&&path==='/api/store'){const a=await account(req);if(!a)throw fail(401,'Please log in');return json(res,200,await storeView(a))}if(req.method==='GET'&&path==='/api/progression'){const a=await account(req);if(!a)throw fail(401,'Please log in');const day=learningDay(),q=dailyQuestion(day);return json(res,200,{progress:adminProgress(await readProgress(a.id,day),a),question:{day,text:q.q,options:q.options,translations:Object.fromEntries(['hy','ru','en'].map(lang=>{const t=localizedQuestion(day,lang);return [lang,{text:t.q,options:t.options}]}))}})}if(req.method==='GET'&&path==='/api/status'){await query('SELECT 1');return json(res,200,{status:'ok',storage:'postgres',release:'1.5.0'})}if(req.method==='POST'&&path==='/api/instructors'){const expected=process.env.PUBLIC_ORIGIN||process.env.RENDER_EXTERNAL_URL||(prod?'https://':'http://')+req.headers.host;if(req.headers.origin!==expected)throw fail(403,'Invalid request origin');limit(req,path);const a=await account(req),d=await body(req);return json(res,200,await instructorAction(a?a.id:guestAI(req,res,d.action),d))}
if(req.method!=='POST'||!['/api/register','/api/login','/api/logout','/api/state','/api/progression/answer','/api/store/buy','/api/store/equip','/api/preferences','/api/checkpoint'].includes(path))throw fail(404,'Not found');const expected=process.env.PUBLIC_ORIGIN||process.env.RENDER_EXTERNAL_URL||(prod?'https://':'http://')+req.headers.host;if(req.headers.origin!==expected)throw fail(403,'Invalid request origin');const d=await body(req);if(path==='/api/logout'){let t=token(req);if(t)await query('DELETE FROM sessions WHERE token=$1',[digest(t)]);return json(res,200,{ok:true},{'Set-Cookie':cookie('',0)})}if(path==='/api/preferences'||path==='/api/checkpoint'){const a=await account(req);if(!a)throw fail(401,'Please log in');if(path==='/api/preferences'){const p={lang:['hy','en','ru'].includes(d.lang)?d.lang:'en',sensitivity:Math.max(.4,Math.min(2,Number(d.sensitivity)||1)),sound:d.sound!==false,portalSound:d.portalSound!==false,portalVolume:typeof d.portalVolume==='number'&&Number.isFinite(d.portalVolume)?Math.max(0,Math.min(1,d.portalVolume)):.55,quality:['auto','low','high'].includes(d.quality)?d.quality:'auto'};await query("INSERT INTO player_progress(account_id,preferences) VALUES($1,$2::jsonb) ON CONFLICT(account_id) DO UPDATE SET preferences=EXCLUDED.preferences",[a.id,JSON.stringify(p)])}else{const {x,z,yaw,level}=d;if(![x,z,yaw].every(Number.isFinite)||(level===1?(x< -39.1||x>26.3||z< -25.7||z>6.8):(!(x>=-23.7&&x<=-6.7&&z>=-8.255&&z<=3.746)&&(z<0?(x< -30.5||(x>12.5&&!(x<=19.75&&z>=-21.85&&z<=-12.51))):(x>11.2||x< -17.5||x< -11&&!(z>10&&z<18||z>=23&&x>=-14)))))||z< -46||z>35||![0,1].includes(level))throw fail(400,'Invalid checkpoint');await query("INSERT INTO player_progress(account_id,checkpoint) VALUES($1,$2::jsonb) ON CONFLICT(account_id) DO UPDATE SET checkpoint=EXCLUDED.checkpoint",[a.id,JSON.stringify({x,z,yaw,level,layout:d.layout===3?3:d.layout===2?2:1})])}return json(res,200,{ok:true})}if(path==='/api/store/buy'||path==='/api/store/equip'){const a=await account(req);if(!a)throw fail(401,'Please log in');const admin=canUseKing(a),item=storeItems.find(i=>i.id===d.id);await query('INSERT INTO player_progress(account_id) VALUES($1) ON CONFLICT DO NOTHING',[a.id]);if(path==='/api/store/buy'){if(!item)throw fail(400,'Unknown item');if(!admin){const p=await one('UPDATE player_progress SET coins=coins-$2,owned=array_append(owned,$3) WHERE account_id=$1 AND coins >= $2 AND NOT ($3=ANY(owned)) RETURNING account_id',[a.id,item.price,item.id]);if(!p){const state=await storeView(a);if(!state.owned.includes(item.id))throw fail(409,'Not enough Academy Coins')}}}else{const slot=item?.slot||d.slot;if(!['outfit','crown'].includes(slot)||(!item&&d.id!==null))throw fail(400,'Unknown item or slot');const sql='UPDATE player_progress SET '+slot+'=$2 WHERE account_id=$1 AND ($2::text IS NULL OR $3::boolean OR $2=ANY(owned)) RETURNING account_id';if(!await one(sql,[a.id,item?.id||null,admin]))throw fail(403,'Buy this item first')}return json(res,200,await storeView(a))}if(path==='/api/progression/answer'){const a=await account(req);if(!a)throw fail(401,'Please log in');limit(req,path);const day=learningDay(),q=dailyQuestion(day);if(d.day!==day)throw fail(409,'The daily question changed. Reload it.');if(!Number.isInteger(d.answer)||d.answer<0||d.answer>=q.options.length)throw fail(400,'Choose an answer');if(d.answer!==q.answer)return json(res,200,{correct:false,progress:adminProgress(await readProgress(a.id,day),a)});const p=await one("INSERT INTO player_progress(account_id,xp,coins,streak,completed,last_day) VALUES($1,40,20,1,1,$2::date) ON CONFLICT(account_id) DO UPDATE SET xp=player_progress.xp+40,coins=player_progress.coins+20,completed=player_progress.completed+1,streak=CASE WHEN player_progress.last_day=$2::date-1 THEN player_progress.streak+1 ELSE 1 END,last_day=$2::date WHERE player_progress.last_day IS NULL OR player_progress.last_day<$2::date RETURNING *,last_day::text AS last_day_text",[a.id,day]);return json(res,200,{correct:true,awarded:!!p,explanation:localizedQuestion(day,d.lang).why,progress:adminProgress(p?progressView(p,day):await readProgress(a.id,day),a)})}if(path==='/api/state'){let a=await account(req);if(!a)throw fail(401,'Please log in');if(d.avatar?.characterId==='male-king'&&!canUseKing(a))throw fail(403,'Exclusive character');await query('UPDATE accounts SET profile=$1,avatar=$2 WHERE id=$3',[JSON.stringify(cleanProfile(d.profile)),JSON.stringify(cleanAvatar(d.avatar)),a.id]);return json(res,200,{ok:true})}limit(req,path);const email=typeof d.email==='string'?d.email.trim().toLowerCase():'',pass=d.password;if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254||typeof pass!=='string'||pass.length>128||!pass.length)throw fail(400,'Enter a valid email and password.');limitAccount(email,path);if(path==='/api/register'){if(canUseKing({email}))throw fail(403,'This address is reserved. Log in with your existing account.');if(pass.length<8||pass!==d.confirm)throw fail(400,'Use at least 8 characters and matching passwords.');const p=cleanProfile(d),salt=randomBytes(16).toString('hex'),hash=(await passwordHash(pass,salt)).toString('hex');let a;try{a=await one('INSERT INTO accounts(email,salt,hash,profile) VALUES($1,$2,$3,$4) RETURNING *',[email,salt,hash,JSON.stringify(p)])}catch(e){if(e.code==='23505')throw fail(409,'An account with this email already exists.');throw e}return await session(req,res,a)}const a=await one('SELECT * FROM accounts WHERE email=$1',[email]),h=await passwordHash(pass,a?.salt||'dummy-salt-for-timing');if(!a||!timingSafeEqual(h,Buffer.from(a.hash,'hex')))throw fail(401,'Incorrect email or password. If you registered on an earlier preview, create your account again.');return await session(req,res,a)}catch(e){if(!e.status)console.error('Request failed',e.code||e.name);if(!res.headersSent){const status=e.status||(['57014','53300','57P03','ETIMEDOUT','ECONNREFUSED'].includes(e.code)||/timeout|connection terminated/i.test(e.message||'')?503:500);json(res,status,{error:e.status?e.message:status===503?'AcademyOne is temporarily busy. Please retry.':'Something went wrong.'},status===503||status===429?{'Retry-After':'5'}:{})}else res.end()}});
server.requestTimeout=30000;server.headersTimeout=15000;server.keepAliveTimeout=5000;
server.listen(port,'0.0.0.0',()=>{console.log('AcademyOne listening on '+port);void verifyGroq()});
