import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { root: { type: 'string', default: '.' }, out: { type: 'string' }, mode: { type: 'string', default: 'non-vector' }, threshold: { type: 'string' }, baseline: { type: 'string' }, modelDir: { type: 'string' } } });
const {mode,modelDir} = values;
if (!['non-vector','hybrid','semantic','fault'].includes(mode) || (mode !== 'non-vector' && !modelDir)) throw Error('Expected --mode non-vector or --mode hybrid|semantic|fault --modelDir <dataDir>');
const root = resolve(values.root);
const hash = data => createHash('sha256').update(data).digest('hex');
const groups = ['身份画像','多值偏好','跨会话纠正','项目隔离','有效期','约定','同义改写','否定数字','归档撤销','证据不足'];
const topics = '编译 设计 校对 分发 归档 预算 同步 验证 安装 保存 预览 整理 绘图 渲染 构建 检查 分类 录制 复核 交付'.split(' ');
const paraphrases = [
  ['出发前订好旅馆','行程住宿如何安排'],['停电时开启备用电源','断电了怎么供能'],['雨天携带折叠伞','下暴雨该带啥'],['离职需归还门禁卡','辞职时要交回什么'],
  ['上传前对照片压缩','图像怎样减小体积'],['每周日给花浇水','植物补水安排在哪天'],['车库钥匙放在抽屉','哪里能找到开汽车库门的东西'],['夜间切换暗色主题','晚上界面怎么变黑'],
  ['上班搭地铁','通勤选哪种交通工具'],['文件损坏时从快照恢复','资料坏了怎么找回'],['午餐选择素食','中午吃荤还是吃素'],['周五发布新版本','哪天上线更新'],
  ['每月初核对账单','什么时候检查收支'],['门票在入口领取','从哪里拿入场券'],['使用耳机参加会议','开会如何避免外放'],['周末去山里徒步','休息日的户外运动是什么'],
  ['图书逾期要交罚金','借阅超时有什么后果'],['出差乘高铁','公务旅行坐什么车'],['猫粮存放在橱柜','宠物食品收在哪里'],['访客须在前台登记','来宾如何办理签到'],
];
function scenario(group, i) {
  const topic = topics[i], n = 8100 + i, a = `实验${topic}`, b = `对照${topic}`;
  const data = [
    ['我叫什么名字？','user',`称呼${i}`,`账号${n}的履历`, 'identity'],
    ['我有哪些喜好？','user',`用户喜欢${topic}`,`用户也喜欢${topic}工具`, 'coexist'],
    ['我的回复语言是什么？','user','用户偏好的回复语言：日语','用户偏好的回复语言：英文','correct'],
    [`${topic}端口`,'project',`${topic}端口为${n}`,`${topic}端口为${n+1}`,'scope'],
    [`${topic}通知`,'user',`${topic}通知仍然生效`,`${topic}通知已经失效`,'expire'],
    ['有哪些到期约定？','fact',`${topic}事项${n}`,`${topic}事项${n+1}`,'due'],
    [paraphrases[i][1],'fact',paraphrases[i][0],paraphrases[(i+7)%20][0],'semantic'],
    [`${topic}端口 ${n}`,'fact',`${topic}端口为 ${n}`,`禁止连接 ${n+1}`,'exact'],
    [`${topic}安排`,'user',`${topic}安排已确认`,`${topic}临时草案`,'undo'],
    [`未知编号 zzz${n}`,'fact',null,`无关资料 ${topic}`,'abstain'],
  ][group];
  const [query, level, target, distractor, action] = data;
  const must = !target ? [] : action === 'coexist' ? ['a','b'] : ['a'];
  return { id:`${group}-${i}`, group:groups[group], split:i<15?'dev':'holdout', query, level, target, distractor, action,
    must, allowed:action==='semantic'||action==='exact'?['a','b']:must, forbidden:must.includes('b')||['semantic','exact'].includes(action)?[]:['b'],
    project:action==='scope'?a:'', otherProject:b, time:'2026-12-28T04:00:00Z' };
}
const cases = groups.flatMap((_,g)=>topics.map((_,i)=>scenario(g,i)));
const originalNow = Date.now;
const scratch = mkdtempSync(join(tmpdir(),'weave-quality-'));
process.env.MEMWEAVE_EMBEDDING_DISCOVERY = '0';
try {
  const outfile = join(scratch,'host.mjs');
  await build({stdin:{resolveDir:root,contents:`export {default} from './src/host/index'; export * from './src/store/local-model'; export * from './src/store/vector'; export {runVectorWorker} from './src/store/vector-worker';`},outfile,bundle:true,platform:'node',format:'esm'});
  const api = await import(pathToFileURL(outfile).href);
  const plugin = api.default;
  let provider, model = null, failures = 0;
  if(mode !== 'non-vector') {
    for(const dir of ['vendor','native']) symlinkSync(resolve('lib',dir),join(scratch,dir),'junction');
    const modelId='bge-small-zh-v1.5', dataDir=resolve(modelDir);
    if(!api.localModelReady(dataDir, modelId)) throw Error('Incomplete offline model');
    const sha256=hash(readFileSync(join(dataDir,'models',modelId,'onnx/model_quantized.onnx')));
    provider=api.createLocalModelEmbeddingProvider({dataDir,modelId});
    const probe=await provider.generate('离线探针');
    if(probe.length!==512 || !probe.every(Number.isFinite) || Math.hypot(...probe)<0.9) throw Error('Bad local embedding');
    model={modelId,sha256,dimensions:probe.length,dtype:'q8'};
  }
  const report = { mode, node:process.version, platform:process.platform, cpu:cpus()[0].model,
    lock:hash(readFileSync(join(root,'pnpm-lock.yaml'))), corpus:hash(JSON.stringify(cases)), model, answerEvaluation:'not-run', results:[] };
  let tick;
  Date.now = () => tick;
  for(const c of cases){
    tick = Date.parse(c.time);
    let step;
    try {
      plugin.apply({ get:name=>name==='systemPrompt'?{section:()=>()=>{}}:undefined,
        on(name,fn){if(name==='agent/pre-step')step=fn;return ()=>{};} },{dataDir:join(scratch,c.id),embedding:{enabled:false}});
      const {service:s,env} = plugin.runtime();
      if(provider){
        const cfg={enabled:true,provider:provider.provider,model:provider.model,dimensions:provider.dimensions,fingerprint:provider.fingerprint};
        s.config.embedding=cfg;
        api.ensureVectorTables(env);
        api.setVectorConfig(env,cfg);
        api.setEmbeddingProvider(provider);
        if(mode==='semantic') s.config.recall.routes=['semantic'];
      }
      if (values.threshold !== undefined) {
        const threshold = Number(values.threshold);
        if (!(threshold >= 0.1 && threshold <= 0.95)) throw Error('Invalid threshold');
        s.config.recall.semanticMinScore = threshold;
      }
      report.threshold = s.config.recall.semanticMinScore;
      report.budget ??= s.config.budget;
      async function turn(text,session){
        const messages = [{role:'user',content:text}];
        const out = await step({agent:{session:{id:session,project:c.project}},step:1,messages},()=>({kind:'enter',messages}));
        return out.messages.slice(1).flatMap(m=>m.content.map(b=>b.text)).join('\n');
      }
      async function put(content,extra={},meta={}){
        const r = await s.remember({level:c.level,content,...extra},'human',meta);
        if(!r.ok||r.verdict!=='accepted')throw Error(`${c.id} setup: ${r.code??r.verdict}`);
        return r.id;
      }
      const ids = {};
      if(c.action==='correct'){
        await turn('以后用中文回复','old'); tick++;
        await turn('以后用英文回复','old'); tick++;
        const row=s.undoList().find(r=>r.action==='memory.update');
        if(!row||!(await s.undo(row.id,'human')).ok)throw Error('Correction undo failed');
        tick++;await turn('以后用日语回复','old');ids.a=row.target;
      } else {
        if(c.action==='identity')await s.updatePersona({enabled:true,userName:c.target},'human');
        else if(c.target)ids.a=await put(c.target,{project:c.project||null,semanticKey:c.action==='coexist'?'user.likes':'sample.a'},c.action==='due'?{dueAt:tick+3600000}:{});
        ids.b=await put(c.distractor,{project:c.action==='scope'?c.otherProject:null,semanticKey:c.action==='coexist'?'user.likes':'sample.b',validTo:c.action==='expire'?tick+1000:null});
        if(c.action==='expire')tick+=2000;
        if(c.action==='undo'){
          await s.archive(ids.b,'human');tick++;
          await s.archive(ids.a,'human');tick++;
          const row=s.undoList().find(r=>r.target===ids.a&&r.action==='memory.archive');
          if(!row||!(await s.undo(row.id,'human')).ok)throw Error('Archive undo failed');
        }
      }
      if(provider){
        report.backend=api.getVectorBackend(env);
        const stats=await api.runVectorWorker(env,provider);
        if(stats.failed || !stats.succeeded) throw Error(`${c.id} indexing ${JSON.stringify(stats)}`);
        report.indexed=(report.indexed??0)+stats.succeeded;
        if(mode==='fault')api.setEmbeddingProvider({...provider,async generate(){failures++;throw Error('offline test outage');}});
      }
      const text=await turn(c.query,'fresh');
      const visible=['a','b'].filter(k=>{const value=k==='a'?c.target:c.distractor;return value&&text.includes(value);});
      const hits=c.action==='identity'?[]:await s.recallAsync(c.query,{limit:5,project:c.project});
      const rank=hits.map(h=>Object.keys(ids).find(k=>ids[k]===h.id)??'other');
      const semantic=hits.filter(h=>h.routes.includes('semantic')).length;
      report.results.push({id:c.id,group:c.group,split:c.split,rank,semantic,visible,missing:c.must.filter(k=>!visible.includes(k)),wrong:visible.filter(k=>c.forbidden.includes(k)),must:c.must,allowed:c.allowed});
    } finally { api.setEmbeddingProvider(null); plugin.dispose(); }
  }
  report.failures=failures;
  report.semanticHits=report.results.reduce((n,r)=>n+r.semantic,0);
  console.log(mode,report.backend,report.indexed,report.semanticHits,failures);
  if(provider && (mode==='fault' ? !failures || report.semanticHits : !report.semanticHits)) throw Error('Vector path not exercised');
  for(const group of groups){
    const rows=report.results.filter(r=>r.group===group);
    console.log(group,rows.length,'missing',rows.filter(r=>r.missing.length).length,'forbidden',rows.filter(r=>r.wrong.length).length);
  }
  report.metrics = {};
  for (const split of ['dev','holdout']) for (const group of groups) {
    const rows = report.results.filter(r => r.split === split && r.group === group);
    const required = rows.reduce((n,r)=>n+r.must.length,0);
    const visible = rows.reduce((n,r)=>n+r.visible.length,0);
    const wrong = rows.reduce((n,r)=>n+r.wrong.length,0);
    const missing = rows.reduce((n,r)=>n+r.missing.length,0);
    const ranked = rows.filter(r=>r.must.length && group!=='身份画像');
    const ranks = ranked.map(r=>r.rank.slice(0,5).findIndex(k=>r.must.includes(k))+1);
    report.metrics[`${split}/${group}`] = {
      recallAt5: ranks.length ? ranks.filter(Boolean).length/ranks.length : null,
      mrrAt5: ranks.length ? ranks.reduce((n,k)=>n+(k?1/k:0),0)/ranks.length : null,
      injectionRecall: required ? (required-missing)/required : null,
      injectionPrecision: visible ? (visible-wrong)/visible : null,
      abstention: !required ? rows.filter(r=>!r.visible.length).length/rows.length : null,
    };
  }
  if (values.baseline) {
    const before = JSON.parse(readFileSync(values.baseline, 'utf8'));
    for (const key of ['mode','corpus','model','backend','budget']) {
      if (JSON.stringify(before[key]) !== JSON.stringify(report[key])) throw Error(`Incompatible ${key}`);
    }
    if (!before.metrics) throw Error('Missing baseline metrics');
    const regressions = [];
    for(const [group,metrics] of Object.entries(report.metrics)) {
      for(const [name,value] of Object.entries(metrics)) {
        const old = before.metrics[group][name];
        if (old != null && (value == null || value < old)) regressions.push(`${group}:${name}`);
      }
    }
    report.regressions = regressions;
    if (regressions.length) { console.error(regressions); process.exitCode = 1; }
  }
  if (report.results.some(r=>r.wrong.length || (r.missing.length && (r.group!=='同义改写' || mode==='hybrid' || mode==='semantic')))) process.exitCode=1;
  if(values.out)writeFileSync(values.out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
} finally { Date.now=originalNow;rmSync(scratch,{recursive:true,force:true,maxRetries:3}); }
