"use client";
import {useCallback,useEffect,useState} from "react";
import Link from "next/link";
import "../operations.css";
type Model={model:string;requests:number;successRate:number|null;rateLimitCount:number;rateLimitRate:number|null;overloadCount:number;overloadRate:number|null;averageLatencyMs:number|null;fallbackRate:number|null;schemaFailureRate:number|null;inputTokens:number;outputTokens:number};
type Provider={provider:string;requests:number;successRate:number|null;rateLimitCount:number;rateLimitRate:number|null;overloadCount:number;overloadRate:number|null;averageLatencyMs:number|null;fallbackRate:number|null;schemaFailureRate:number|null;inputTokens:number;outputTokens:number;totalTokens:number;creditsCharged:number;creditsRolledBack:number;agentCreditsCharged:number;creditRollbackRate:number|null;models:Model[]};
type Data={windowHours:number;since:string;until:string;generatedAt:string;providers:Provider[];creditsCharged:number;creditsRolledBack:number;agentCreditsCharged:number;creditRollbackRate:number|null;note:string};
const percent=(v:number|null)=>v===null?"—":(v*100).toFixed(1)+"%";
const fmt=(v:number)=>new Intl.NumberFormat().format(v);
function Metric({label,value,hint}:{label:string;value:string;hint:string}){return <article><small>{label}</small><strong>{value}</strong><span>{hint}</span></article>;}
export default function AIProviderHealthPage(){
 const [data,setData]=useState<Data|null>(null),[hours,setHours]=useState(168),[loading,setLoading]=useState(true),[error,setError]=useState("");
 const load=useCallback(async()=>{setLoading(true);setError("");try{const r=await fetch("/api/operations/providers?hours="+hours,{cache:"no-store"});const d=await r.json();if(!r.ok)throw new Error(d.error||"Could not load provider health.");setData(d as Data);}catch(e){setError(e instanceof Error?e.message:"Could not load provider health.");}finally{setLoading(false);}},[hours]);
 useEffect(()=>{void load();},[load]);
 const providers=data?.providers??[],requests=providers.reduce((s,p)=>s+p.requests,0),tokens=providers.reduce((s,p)=>s+p.totalTokens,0),charged=data?.creditsCharged??0,rolled=data?.creditsRolledBack??0;
 return <main className="operations-shell">
  <header className="operations-header"><div><Link href="/dashboard/operations">← Operations</Link><p>AI PLATFORM CONTROL</p><h1>Provider health</h1><span>Reliability, rate limits, latency, fallbacks, quality and usage for this workspace.</span></div>
   <div className="provider-health-actions"><select aria-label="Metrics period" value={hours} onChange={e=>setHours(Number(e.target.value))}><option value={24}>Last 24 hours</option><option value={168}>Last 7 days</option><option value={720}>Last 30 days</option></select><button onClick={()=>void load()} disabled={loading}>↻ Refresh</button></div>
  </header>
  {error&&<p className="operations-error" role="alert">{error}</p>}
  {loading&&!data?<p>Loading provider health…</p>:<>
   <section className="operations-stats">
    <Metric label="PROVIDER ATTEMPTS" value={fmt(requests)} hint="Recorded provider attempts"/>
    <Metric label="TOKEN USAGE" value={fmt(tokens)} hint="Input + output tokens"/>
    <Metric label="GENERATION CREDITS CHARGED" value={fmt(charged)} hint="Validated workflow generations"/>
    <Metric label="RESERVATIONS RELEASED" value={fmt(rolled)} hint="Failed generations; no charge"/>
    <Metric label="GENERATION ROLLBACK RATE" value={percent(data?.creditRollbackRate??null)} hint="Released ÷ finalized reservations"/>
    <Metric label="AGENT CREDITS CHARGED" value={fmt(data?.agentCreditsCharged??0)} hint="Agent runs charged at start"/>
    <Metric label="PROVIDERS OBSERVED" value={fmt(providers.length)} hint="With attempts in this period"/>
   </section>
   {!providers.length?<section className="operations-panel"><h2>No provider metrics yet</h2><p>Metrics appear after an instrumented workflow generation or agent request.</p></section>:
    providers.map(p=><section className="operations-panel provider-health-card" key={p.provider}>
     <div className="provider-health-title"><div><h2>{p.provider}</h2><small>{fmt(p.requests)} provider attempts</small></div><span className="ops-state">{percent(p.successRate)} success</span></div>
     <div className="operations-stats provider-health-stats">
      <Metric label="SUCCESS RATE" value={percent(p.successRate)} hint="Successful ÷ all attempts"/>
      <Metric label="429 FREQUENCY" value={percent(p.rateLimitRate)} hint={fmt(p.rateLimitCount)+" HTTP 429 responses"}/>
      <Metric label="503 FREQUENCY" value={percent(p.overloadRate)} hint={fmt(p.overloadCount)+" HTTP 503 responses"}/>
      <Metric label="AVERAGE LATENCY" value={p.averageLatencyMs===null?"—":fmt(p.averageLatencyMs)+" ms"} hint="Per provider attempt"/>
      <Metric label="FALLBACK FREQUENCY" value={percent(p.fallbackRate)} hint="Fallback model/provider attempts"/>
      <Metric label="SCHEMA FAILURE RATE" value={percent(p.schemaFailureRate)} hint="Invalid output ÷ schema-checked"/>
      <Metric label="INPUT TOKENS" value={fmt(p.inputTokens)} hint="Provider-reported tokens"/>
      <Metric label="OUTPUT TOKENS" value={fmt(p.outputTokens)} hint="Provider-reported tokens"/>
     </div>
     <h3>Model breakdown</h3><div className="operations-table provider-health-table">
      <div className="operations-table-head"><span>MODEL</span><span>ATTEMPTS</span><span>SUCCESS</span><span>429 / 503</span><span>LATENCY</span><span>FALLBACK</span><span>SCHEMA FAIL</span></div>
      {p.models.map(m=><div className="operations-table-row" key={m.model}><span>{m.model}</span><span>{fmt(m.requests)}</span><span>{percent(m.successRate)}</span><span>{fmt(m.rateLimitCount)} / {fmt(m.overloadCount)}</span><span>{m.averageLatencyMs===null?"—":fmt(m.averageLatencyMs)+" ms"}</span><span>{percent(m.fallbackRate)}</span><span>{percent(m.schemaFailureRate)}</span></div>)}
     </div>
    </section>)
   }
   <section className="operations-panel"><h2>Definitions and data boundaries</h2>
    <p>Success rate counts each provider attempt, including retries. Average latency includes failed attempts. Fallback frequency counts attempts selected as a fallback. Schema failure uses only structured requests with validation active.</p>
    <p>Credit rollback rate measures workflow-generation reservation holds released before charge divided by all finalized generation reservations. It is not a refund of credits already consumed. Agent-run charges are shown separately because the current agent billing path consumes credits at run start and does not use the workflow reservation release lifecycle.</p>
    <p>Stored data is restricted to provider/model/task, status, latency, fallback flags, token counts and credit counters. Prompts, API keys, credentials, user identifiers, lead information and raw provider responses are excluded.</p>
    <p>Period: {data?.since?new Date(data.since).toLocaleString():"—"} – {data?.until?new Date(data.until).toLocaleString():"—"} · Updated {data?.generatedAt?new Date(data.generatedAt).toLocaleString():"—"}</p>
   </section>
   <p className="operations-footnote">{data?.note}</p>
  </>}
 </main>;
}
