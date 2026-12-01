"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import DashboardSidebar from "../../dashboard-sidebar";
import "../operations.css";

type ProviderId = "gemini" | "groq" | "cloudflare";
type ProviderStatus = {
  id: ProviderId;
  name: string;
  model: string;
  qualificationModels?: string[];
  configured: boolean;
  configurationStatus: "configured" | "unconfigured" | "unavailable";
  credentialSource?: "workspace" | "rexnora";
  keySaved?: boolean;
  keyVerified?: boolean;
  keyConnectionId?: string | null;
  credentialError?: string | null;
  missingCredentials: string[];
  capabilities: { text: boolean; structuredOutput: boolean; toolCalling: boolean };
  circuitState: "closed" | "open" | "half_open" | "unknown";
  circuitOpenUntil: string | null;
  lastStatusCode: number | null;
  recentAttempts: number;
  recentFailures: number;
  recentFailureRate: number;
  fallbackQualified: boolean | null;
  qualificationEvaluatedAt: string | null;
  qualificationReasons: string[];
  reasons: string[];
};
type Settings = {
  billingMode: "rexnora_credits" | "byok";
  primaryProvider: ProviderId;
  autoFallbackEnabled: boolean;
  fallbackOrder: ProviderId[];
};
type ConfigData = {
  settings: Settings;
  providers: ProviderStatus[];
  strictPrimaryQualification: boolean;
};
type TestResult = {
  success: boolean;
  reason?: string;
  message?: string;
  code?: string;
  providerStatus?: number | null;
  model?: string;
  durationMs?: number;
  customerCreditsCharged?: number;
  note?: string;
  billingMode?: "rexnora_credits" | "byok";
  credentialSource?: "workspace" | "rexnora";
};
type CredentialInput = { apiKey: string; accountId: string; apiToken: string };
type QualificationResult = {
  success?: boolean;
  complete?: boolean;
  status?: "queued" | "waiting" | "completed" | "blocked";
  runId?: string;
  waitMs?: number;
  progress?: { samplesCompleted: number; totalSamples: number; recoveryCompleted: number; totalRecoverySamples: number; percent?: number };
  provider?: ProviderId;
  model?: string;
  sampleCount?: number;
  recoverySampleCount?: number;
  eligible?: boolean;
  reasons?: string[];
  providerFailures?: Array<{
    model?: string;
    status?: number;
    errorCode?: string;
    providerParam?: string;
    providerMessageCategory?: string;
    providerMessageCode?: string;
    providerReason?: string;
    providerRequestId?: string;
    stage?: string;
    requestBytes?: number;
    estimatedInputTokens?: number;
    retryAfterMs?: number;
    validationIssues?: Array<{ path: string; code: string }>;
  }>;
  metrics?: {
    taskAccuracy: number;
    schemaValidRate: number | null;
    workflowGraphCorrectness: number | null;
    p95LatencyMs: number;
    costPerSuccessfulOperationUsd: number | null;
    recoveryRate: number;
    successfulOperations: number;
  };
  pricePerMillionTokens?: { inputUsdPer1MTokens: number; outputUsdPer1MTokens: number; source: string };
  durationMs?: number;
  errorCode?: string;
  error?: string;
  customerCreditsCharged?: number;
  providerBilledBYOK?: boolean;
};
type SmokeCheck = {
  success: boolean;
  provider: "groq" | "cloudflare";
  billingMode: "byok" | "rexnora_credits";
  model?: string;
  sampleId?: string;
  durationMs?: number;
  stepsValidated?: number;
  edgeCount?: number;
  graphValidated?: boolean;
  fallbackUsed?: boolean;
  customerCreditsCharged?: number | null;
  reservationReleased?: boolean;
  creditLedgerStatus?: string;
  errorCode?: string;
  error?: string;
  providerStatus?: number;
  providerParam?: string;
  providerMessageCode?: string;
  providerMessageCategory?: string;
  requestBytes?: number;
  estimatedInputTokens?: number;
  contextWindowTokens?: number;
  maxSafeInputTokens?: number;
  stage?: string;
  saved?: boolean;
  activated?: boolean;
  executed?: boolean;
  httpStatus?: number;
};
type Model={model:string;requests:number;successRate:number|null;rateLimitCount:number;rateLimitRate:number|null;overloadCount:number;overloadRate:number|null;averageLatencyMs:number|null;fallbackRate:number|null;schemaFailureRate:number|null;inputTokens:number;outputTokens:number};
type Provider={provider:string;requests:number;successRate:number|null;rateLimitCount:number;rateLimitRate:number|null;overloadCount:number;overloadRate:number|null;averageLatencyMs:number|null;fallbackRate:number|null;schemaFailureRate:number|null;inputTokens:number;outputTokens:number;totalTokens:number;creditsCharged:number;creditsRolledBack:number;agentCreditsCharged:number;creditRollbackRate:number|null;models:Model[]};
type HealthData={windowHours:number;since:string;until:string;generatedAt:string;providers:Provider[];creditsCharged:number;creditsRolledBack:number;agentCreditsCharged:number;creditRollbackRate:number|null;note:string};
const providerIds:ProviderId[]=["gemini","groq","cloudflare"];
const label=(id:ProviderId)=>id==="cloudflare"?"Cloudflare Workers AI":id==="groq"?"Groq":"Gemini";
const percent=(v:number|null)=>v===null?"—":(v*100).toFixed(1)+"%";
const fmt=(v:number)=>new Intl.NumberFormat().format(v);
function Metric({label,value,hint}:{label:string;value:string;hint:string}){return <article><small>{label}</small><strong>{value}</strong><span>{hint}</span></article>;}
export default function AIProviderHealthPage(){
 const [data,setData]=useState<HealthData|null>(null),[hours,setHours]=useState(168),[loading,setLoading]=useState(true),[error,setError]=useState("");
 const [config,setConfig]=useState<ConfigData|null>(null),[configLoading,setConfigLoading]=useState(true),[configError,setConfigError]=useState("");
 const [saving,setSaving]=useState(false),[saveMessage,setSaveMessage]=useState("");
 const [testing,setTesting]=useState<ProviderId|null>(null),[testResults,setTestResults]=useState<Partial<Record<ProviderId,TestResult>>>({});
 const [credentialInputs,setCredentialInputs]=useState<Record<ProviderId,CredentialInput>>({gemini:{apiKey:"",accountId:"",apiToken:""},groq:{apiKey:"",accountId:"",apiToken:""},cloudflare:{apiKey:"",accountId:"",apiToken:""}});
 const [savingCredential,setSavingCredential]=useState<ProviderId|null>(null),[credentialMessages,setCredentialMessages]=useState<Partial<Record<ProviderId,string>>>({});
 const [smokeTesting,setSmokeTesting]=useState(false),[smokeResults,setSmokeResults]=useState<SmokeCheck[]>([]),[smokeError,setSmokeError]=useState("");
 const [qualifying,setQualifying]=useState<string|null>(null),[qualificationResults,setQualificationResults]=useState<Partial<Record<string,QualificationResult>>>({}),[qualificationErrors,setQualificationErrors]=useState<Partial<Record<string,string>>>({});
 const loadHealth=useCallback(async()=>{
  setLoading(true);setError("");
  try{const r=await fetch("/api/operations/providers?hours="+hours,{cache:"no-store"});const d=await r.json();if(!r.ok)throw new Error(d.error||"Could not load provider health.");setData(d as HealthData);}
  catch(e){setError(e instanceof Error?e.message:"Could not load provider health.");}
  finally{setLoading(false);}
 },[hours]);
 const loadConfig=useCallback(async()=>{
  setConfigLoading(true);setConfigError("");
  try{const r=await fetch("/api/operations/providers/config",{cache:"no-store"});const d=await r.json();if(!r.ok)throw new Error(d.error||"Could not load provider controls.");setConfig(d as ConfigData);}
  catch(e){setConfigError(e instanceof Error?e.message:"Could not load provider controls.");}
  finally{setConfigLoading(false);}
 },[]);
 useEffect(()=>{void loadHealth();},[loadHealth]);
 useEffect(()=>{void loadConfig();},[loadConfig]);
 const saveSettings=async()=>{
  if(!config)return;
  setSaving(true);setSaveMessage("");setConfigError("");
  try{
   const r=await fetch("/api/operations/providers/config",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(config.settings)});
   const d=await r.json();if(!r.ok)throw new Error(d.error||"Could not save provider settings.");
   setSaveMessage("Provider policy saved for this workspace.");await loadConfig();
  }catch(e){setConfigError(e instanceof Error?e.message:"Could not save provider settings.");}
  finally{setSaving(false);}
 };
 const runFourBusinessOutcomeChecks=async()=>{
  if(smokeTesting)return;
  setSmokeTesting(true);setSmokeError("");setSmokeResults([]);
  const checks:Array<{provider:"groq"|"cloudflare";billingMode:"byok"|"rexnora_credits"}>=[
   {provider:"groq",billingMode:"rexnora_credits"},
   {provider:"cloudflare",billingMode:"rexnora_credits"},
   {provider:"groq",billingMode:"byok"},
   {provider:"cloudflare",billingMode:"byok"},
  ];
  const results:SmokeCheck[]=[];
  try{
   for(let index=0;index<checks.length;index++){
    const check=checks[index];
    try{
     const r=await fetch("/api/operations/providers/benchmark",{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({...check,caseIndex:index}),
     });
     const d=await r.json();
     results.push({...d,provider:check.provider,billingMode:check.billingMode,success:d.success===true,httpStatus:r.status} as SmokeCheck);
    }catch(e){
     results.push({
      success:false,provider:check.provider,billingMode:check.billingMode,
      errorCode:"AI_BENCHMARK_TRANSPORT_FAILED",
      error:e instanceof Error?e.message:"Could not reach the Business outcome test endpoint.",
      customerCreditsCharged:check.billingMode==="byok"?0:null,
      creditLedgerStatus:check.billingMode==="byok"?"not_applicable":"unknown",
     });
    }
    setSmokeResults([...results]);
   }
   await loadHealth();await loadConfig();
  }catch(e){
   setSmokeError(e instanceof Error?e.message:"The four-mode test sequence stopped unexpectedly.");
  }finally{
   setSmokeTesting(false);
  }
 };
 const runQualification=async(id:ProviderId,model?:string)=>{
  if(qualifying)return;
  const key=model?id+":"+model:id;
  setQualifying(key);setQualificationErrors(previous=>({...previous,[key]:""}));
  let runId=qualificationResults[key]?.complete===false?qualificationResults[key]?.runId:undefined;
  let payload:Record<string,string>={provider:id,...(model?{model}:{}),...(runId?{runId}:{})};
  try{
   let completed:QualificationResult|undefined;
   for(let requestIndex=0;requestIndex<30;requestIndex++){
    const r=await fetch("/api/operations/providers/qualify",{
     method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),
    });
    const d=await r.json() as QualificationResult;
    if(!r.ok)throw new Error(d.error||d.errorCode||"Model qualification failed.");
    if(d.runId)runId=d.runId;
    setQualificationResults(previous=>({...previous,[key]:{...d,success:false,complete:d.complete===true}}));
    if(d.complete===true){completed=d;break;}
    if(!runId)throw new Error("Qualification run did not return a resumable run ID.");
    payload={provider:id,...(model?{model}:{}),runId};
    const waitMs=Math.max(0,Math.min(600_000,Number(d.waitMs)||0));
    if(waitMs>0)await new Promise(resolve=>setTimeout(resolve,waitMs));
   }
   if(!completed)throw new Error("Qualification is still resumable. Retry this model to continue from its saved progress.");
   setQualificationResults(previous=>({...previous,[key]:{...completed,success:true,complete:true}}));
   await loadHealth();await loadConfig();
  }catch(e){
   if(runId)setQualificationResults(previous=>({...previous,[key]:{...previous[key],runId,complete:false}}));
   setQualificationErrors(previous=>({...previous,[key]:e instanceof Error?e.message:"Could not complete model qualification."}));
  }finally{
   setQualifying(null);
  }
 };
 const testProvider=async(id:ProviderId)=>{
  setTesting(id);setTestResults(current=>({...current,[id]:undefined}));
  try{
   const r=await fetch("/api/operations/providers/test",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({provider:id})});
   const d=await r.json();if(!r.ok)throw new Error(d.error||"Could not test provider.");
   setTestResults(current=>({...current,[id]:d as TestResult}));
   await loadConfig();
  }catch(e){setTestResults(current=>({...current,[id]:{success:false,reason:e instanceof Error?e.message:"Provider test failed."}}));}
  finally{setTesting(null);}
 };
 const removeProviderCredential=async(id:ProviderId)=>{
  const connectionId=providers.find(item=>item.id===id)?.keyConnectionId;
  if(!connectionId)return;
  setSavingCredential(id);setCredentialMessages(current=>({...current,[id]:""}));
  try{
   const r=await fetch("/api/integrations/workspace",{method:"DELETE",headers:{"Content-Type":"application/json"},body:JSON.stringify({connectionId})});
   const d=await r.json();if(!r.ok)throw new Error(d.error||"Could not remove provider key.");
   setCredentialMessages(current=>({...current,[id]:"Workspace key removed from the encrypted integration vault."}));
   await loadConfig();
  }catch(e){setCredentialMessages(current=>({...current,[id]:e instanceof Error?e.message:"Could not remove provider key."}));}
  finally{setSavingCredential(null);}
 };
 const saveProviderCredential=async(id:ProviderId)=>{
  const input=credentialInputs[id];
  if(id==="cloudflare"&&(!input.accountId.trim()||!input.apiToken.trim())){setCredentialMessages(current=>({...current,[id]:"Enter the Cloudflare account ID and API token."}));return;}
  if(id!=="cloudflare"&&!input.apiKey.trim()){setCredentialMessages(current=>({...current,[id]:"Enter the provider API key."}));return;}
  setSavingCredential(id);setCredentialMessages(current=>({...current,[id]:""}));setConfigError("");
  try{
   const provider=providers.find(item=>item.id===id);
   const credentials=id==="cloudflare"?{accountId:input.accountId.trim(),apiToken:input.apiToken.trim()}:{apiKey:input.apiKey.trim()};
   const payload={provider:id,displayName:label(id),credentials,...(provider?.keyConnectionId?{connectionId:provider.keyConnectionId}:{})};
   const r=await fetch("/api/integrations/workspace",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
   const d=await r.json();if(!r.ok)throw new Error(d.error||"Could not save provider key.");
   setCredentialInputs(current=>({...current,[id]:{apiKey:"",accountId:"",apiToken:""}}));
   await loadConfig();
   setCredentialMessages(current=>({...current,[id]:"Key saved encrypted. Select BYOK, save the provider policy, then run a connection test before using this key."}));
  }catch(e){setCredentialMessages(current=>({...current,[id]:e instanceof Error?e.message:"Could not save provider key."}));}
  finally{setSavingCredential(null);}
 };
 const changePrimary=(value:ProviderId)=>{
  if(!config)return;
  setConfig(current=>{
   if(!current)return current;
   const next=[...current.settings.fallbackOrder.filter(id=>id!==value)];
   if(!next.includes(current.settings.primaryProvider))next.push(current.settings.primaryProvider);
   for(const id of providerIds)if(id!==value&&!next.includes(id))next.push(id);
   return {...current,settings:{...current.settings,primaryProvider:value,fallbackOrder:next.slice(0,2)}};
  });
 };
 const changeFallbackOrder=(index:number,value:ProviderId)=>{
  if(!config)return;
  setConfig(current=>{
   if(!current)return current;
   const next=[...current.settings.fallbackOrder];
   next[index]=value;
   const otherIndex=index===0?1:0;
   if(next[otherIndex]===value)next[otherIndex]=current.settings.fallbackOrder[index];
   return {...current,settings:{...current.settings,fallbackOrder:next}};
  });
 };
 const providers=config?.providers??[];
 const requests=data?.providers.reduce((s,p)=>s+p.requests,0)??0;
 const tokens=data?.providers.reduce((s,p)=>s+p.totalTokens,0)??0;
 const charged=data?.creditsCharged??0,rolled=data?.creditsRolledBack??0;
 return <div className="app-shell"><DashboardSidebar activePage="providers" /><section className="dashboard-main"><main className="operations-shell">
  <header className="operations-header"><div><Link href="/dashboard/operations">← Operations</Link><p>AI PLATFORM CONTROL</p><h1>AI provider controls</h1><span>Choose the workspace billing source, provider routing and reliability policy.</span></div>
   <div className="provider-health-actions"><select aria-label="Metrics period" value={hours} onChange={e=>setHours(Number(e.target.value))}><option value={24}>Last 24 hours</option><option value={168}>Last 7 days</option><option value={720}>Last 30 days</option></select><button onClick={()=>{void loadHealth();void loadConfig();}} disabled={loading||configLoading}>↻ Refresh</button></div>
  </header>

  <section className="operations-panel ai-provider-controls">
   <div className="ai-provider-section-heading"><div><h2>Provider configuration</h2><p>These controls apply to the shared workspace AI gateway, including workflow generation and real-estate lead qualification. Workspace API keys are encrypted in the existing integration vault.</p></div><span className="ops-state">Workspace policy</span></div>
   {configError&&<p className="operations-error" role="alert">{configError}</p>}
   {configLoading&&!config?<p>Loading provider configuration…</p>:config&&<>
    <div className="ai-provider-cards">
     {providerIds.map(id=>{
      const provider=providers.find(item=>item.id===id);
      const test=testResults[id];
      return <article className="ai-provider-card" key={id}>
       <div className="ai-provider-card-top"><div><h3>{label(id)}</h3><small>{provider?.model??"Model information unavailable"}</small></div><span className={"ai-status is-"+(provider?.configurationStatus??"unconfigured")}>{provider?.configurationStatus==="configured"?"Configured":provider?.configurationStatus==="unavailable"?"Unavailable":"Unconfigured"}</span></div>
       <p className="ai-provider-model-note">{config.settings.billingMode==="byok"
        ? provider?.keySaved?(provider.keyVerified?"Workspace key saved and verified.":"Workspace key saved but unavailable until its connection test passes."):"No workspace API key saved."
        : provider?.configured?("Rexnora-managed provider credentials are present."+(provider?.keySaved?" A workspace BYOK key is also saved.":"")):"Missing: "+(provider?.missingCredentials.join(", ")||"provider credentials") }</p>
       {provider?.credentialError&&<p className="ai-provider-help">{provider.credentialError}</p>}
       <div className="ai-provider-facts">
        <div><span>Runtime circuit</span><strong className={"circuit-"+(provider?.circuitState??"unknown")}>{provider?.circuitState==="closed"?"Closed":provider?.circuitState==="open"?"Open":provider?.circuitState==="half_open"?"Recovery probe":"Unknown"}</strong></div>
        <div><span>Workflow fallback qualification</span><strong>{provider?.fallbackQualified===true?"Qualified":provider?.fallbackQualified===false?"Not qualified":"Unknown"}</strong></div>
        <div><span>Recent circuit failures</span><strong>{provider?fmt(provider.recentFailures)+" / "+fmt(provider.recentAttempts):"—"}</strong></div>
       </div>
       {provider?.reasons?.length? <ul className="ai-provider-reasons">{provider.reasons.map((reason,index)=><li key={index}>{reason}</li>)}</ul>:<p className="ai-provider-good">No current configuration or circuit blocker is reported.</p>}
       {provider?.fallbackQualified===false&&provider.qualificationReasons.length>0&&<p className="ai-provider-help">Qualification: {provider.qualificationReasons[0]}</p>}
       <div className="ai-provider-card-footer"><button onClick={()=>void testProvider(id)} disabled={testing!==null||(config.settings.billingMode==="byok"?!provider?.keySaved:!provider?.keySaved&&!provider?.configured)}>{testing===id?"Testing…":"Test connection"}</button>
        {test&&<span className={"ai-test-result "+(test.success?"test-ok":"test-failed")}>{test.success?"Connection successful":test.reason||"Connection failed"}{test.credentialSource?" · "+(test.credentialSource==="workspace"?"workspace key":"Rexnora-managed key"):""}{test.success&&typeof test.durationMs==="number"?" · "+test.durationMs+" ms":""}{!test.success&&test.providerStatus?" · HTTP "+test.providerStatus:""}{test.code?" · "+test.code:""}</span>}
       </div>
       <div className="ai-provider-key-form">
        <label htmlFor={"provider-key-"+id}>{id==="cloudflare"?"Cloudflare Workers AI credentials":label(id)+" API key"}</label>
        {id==="cloudflare"?<>
         <input id={"provider-account-"+id} type="text" autoComplete="off" placeholder="32-character Cloudflare account ID" value={credentialInputs[id].accountId} onChange={e=>setCredentialInputs(current=>({...current,[id]:{...current[id],accountId:e.target.value}}))}/>
         <input aria-label="Cloudflare Workers AI API token" type="password" autoComplete="new-password" placeholder="Cloudflare API token" value={credentialInputs[id].apiToken} onChange={e=>setCredentialInputs(current=>({...current,[id]:{...current[id],apiToken:e.target.value}}))}/>
        </>:<input id={"provider-key-"+id} type="password" autoComplete="new-password" placeholder={"Enter "+label(id)+" API key"} value={credentialInputs[id].apiKey} onChange={e=>setCredentialInputs(current=>({...current,[id]:{...current[id],apiKey:e.target.value}}))}/>}
        <div className="ai-provider-key-actions"><button onClick={()=>void saveProviderCredential(id)} disabled={savingCredential!==null}>{savingCredential===id?"Saving…":"Save encrypted key"}</button>{provider?.keySaved&&<button className="secondary" onClick={()=>void removeProviderCredential(id)} disabled={savingCredential!==null}>Remove key</button>}</div>
        {credentialMessages[id]&&<small role="status">{credentialMessages[id]}</small>}
       </div>
      </article>;
     })}
    </div>
    <div className="ai-provider-policy">
     <div><label htmlFor="ai-billing-mode">AI usage billing</label><select id="ai-billing-mode" value={config.settings.billingMode} onChange={e=>setConfig(current=>current?{...current,settings:{...current.settings,billingMode:e.target.value as Settings["billingMode"]}}:current)}>
      <option value="rexnora_credits">Use Rexnora AI credits</option><option value="byok">Use my own provider API keys (BYOK)</option>
     </select><small>{config.settings.billingMode==="byok"?"Provider charges are billed directly to your Gemini, Groq or Cloudflare account. Rexnora AI credits are not reserved or consumed.":"Rexnora uses managed provider credentials. Workflow generation uses the existing AI credit wallet and releases failed reservations; real-estate qualification is metered in provider telemetry but is not billed as a separate generation credit yet."}</small></div>
     <div><label htmlFor="ai-primary-provider">Primary provider</label><select id="ai-primary-provider" value={config.settings.primaryProvider} onChange={e=>changePrimary(e.target.value as ProviderId)}>
      {providerIds.map(id=>{
       const optionProvider=providers.find(p=>p.id===id);
       const unavailable=!optionProvider?.configured;
       const unqualified=config.strictPrimaryQualification&&optionProvider?.fallbackQualified!==true;
       return <option key={id} value={id} disabled={unavailable||unqualified}>{label(id)}{unavailable?" — unconfigured":unqualified?" — not qualified":""}</option>;
      })}
     </select><small>The primary is attempted first for eligible workflow-generation requests.</small></div>
     <div className="ai-fallback-toggle"><label htmlFor="ai-auto-fallback">Automatic fallback</label><label className="ai-switch"><input id="ai-auto-fallback" type="checkbox" checked={config.settings.autoFallbackEnabled} onChange={e=>setConfig(current=>current?{...current,settings:{...current.settings,autoFallbackEnabled:e.target.checked}}:current)}/><span>{config.settings.autoFallbackEnabled?"Enabled":"Disabled"}</span></label><small>When disabled, Rexnora uses only the selected provider and skips alternate providers and backup models. When enabled, alternate providers still need current quality qualification and an available circuit.</small></div>
     <div><label htmlFor="ai-fallback-first">Fallback priority 1</label><select id="ai-fallback-first" value={config.settings.fallbackOrder[0]} onChange={e=>changeFallbackOrder(0,e.target.value as ProviderId)}>{providerIds.filter(id=>id!==config.settings.primaryProvider).map(id=><option key={id} value={id}>{label(id)}</option>)}</select></div>
     <div><label htmlFor="ai-fallback-second">Fallback priority 2</label><select id="ai-fallback-second" value={config.settings.fallbackOrder[1]} onChange={e=>changeFallbackOrder(1,e.target.value as ProviderId)}>{providerIds.filter(id=>id!==config.settings.primaryProvider).map(id=><option key={id} value={id}>{label(id)}</option>)}</select></div>
    </div>
    {config.strictPrimaryQualification&&<p className="ai-provider-help">Strict primary qualification is enabled. The selected primary must have a current passing workflow-generation benchmark. Providers without one cannot be selected.</p>}
    {saveMessage&&<p className="ai-provider-good" role="status">{saveMessage}</p>}
    <div className="ai-provider-save-row"><span>Provider tests never consume Rexnora credits. BYOK generations are billed directly by the selected provider; managed mode uses the existing credit wallet.</span><button onClick={()=>void saveSettings()} disabled={saving}>{saving?"Saving…":"Save provider policy"}</button></div>
    <p className="ai-provider-footnote">Groq and Cloudflare can be configured and connection-tested but will not become automatic workflow-generation fallbacks until their selected models pass the current quality benchmark. A successful connection test is not a quality qualification.</p>
   </>}
  </section>

  <section className="operations-panel" aria-labelledby="business-outcome-smoke-heading">
   <div className="ai-provider-section-heading">
    <div>
     <h2 id="business-outcome-smoke-heading">Business outcome acceptance test</h2>
     <p>Runs the real planner with the complete registered-node catalogue and validates the generated steps. Four one-sample checks run in sequence: Groq and Cloudflare with Rexnora credits, then Groq and Cloudflare with verified workspace BYOK keys.</p>
    </div>
    <span className="ops-state">Staging smoke test</span>
   </div>
   <p className="ai-provider-help">These are real provider requests and may incur direct provider API charges for BYOK. Credits mode creates a temporary one-credit hold that must be released and verified before the result is reported. No draft is saved, activated or executed. A smoke test is not a 20-sample quality qualification.</p>
   {smokeError&&<p className="operations-error" role="alert">{smokeError}</p>}
   <div className="ai-provider-save-row">
    <span>{smokeTesting?"Running checks sequentially…":smokeResults.length===4?"Four checks completed. Review each result below.":"No acceptance checks have been run in this session."}</span>
    <button onClick={()=>void runFourBusinessOutcomeChecks()} disabled={smokeTesting||testing!==null||saving||savingCredential!==null}>
     {smokeTesting?"Running…":"Run all four Business outcome checks"}
    </button>
   </div>
   {!!smokeResults.length&&<div className="ai-provider-cards">
    {smokeResults.map((result,index)=><article className="ai-provider-card" key={result.provider+"-"+result.billingMode}>
     <div className="ai-provider-card-top">
      <div><h3>{result.provider==="groq"?"Groq":"Cloudflare Workers AI"}</h3><small>{result.billingMode==="byok"?"Workspace BYOK":"Rexnora credits"} · sample {result.sampleId??index}</small></div>
      <span className={"ai-status "+(result.success?"is-configured":"is-unavailable")}>{result.success?"Graph validated":"Failed"}</span>
     </div>
     <div className="ai-provider-facts">
      <div><span>Model</span><strong>{result.model??"—"}</strong></div>
      <div><span>Duration</span><strong>{typeof result.durationMs==="number"?fmt(result.durationMs)+" ms":"—"}</strong></div>
      <div><span>Registered steps</span><strong>{typeof result.stepsValidated==="number"?fmt(result.stepsValidated):"—"}</strong></div>
      <div><span>HTTP status</span><strong>{result.httpStatus??"—"}</strong></div>
      <div><span>Rexnora credits charged</span><strong>{result.customerCreditsCharged===null?"Unknown":result.customerCreditsCharged??"—"}</strong></div>
      <div><span>Credit hold released</span><strong>{result.billingMode==="byok"?"Not applicable":result.reservationReleased===true?"Verified":result.creditLedgerStatus==="release_unverified"?"Not verified":"—"}</strong></div>
     </div>
     {!result.success&&<p className="ai-provider-reasons">
      {result.errorCode??"Generation failed"}{result.providerStatus?" · HTTP "+result.providerStatus:""}
      {result.providerParam?" · parameter "+result.providerParam:""}
      {result.providerMessageCode?" · "+result.providerMessageCode:""}
      {result.providerMessageCategory?" · "+result.providerMessageCategory:""}
     </p>}
     {typeof result.requestBytes==="number"&&<p className="ai-provider-help">Business outcome request: {fmt(result.requestBytes)} bytes · {fmt(result.estimatedInputTokens??0)} estimated tokens{result.maxSafeInputTokens!==undefined?" / "+fmt(result.maxSafeInputTokens)+" safe input budget":""}</p>}
     <p className="ai-provider-help">{result.saved===false&&result.activated===false&&result.executed===false?"Not saved · not activated · not executed":""}</p>
    </article>)}
   </div>}
  </section>

  <section className="operations-panel" aria-labelledby="model-qualification-heading">
   <div className="ai-provider-section-heading">
    <div>
     <h2 id="model-qualification-heading">Full Business outcome model qualification</h2>
     <p>Runs the complete 20-sample workflow-generation benchmark and 3 recovery probes against the real planner, full registered-node catalogue and registered-step validator. Only passing results are made eligible for automatic fallback.</p>
    </div>
    <span className="ops-state">BYOK · 23 workflow probes per model</span>
   </div>
   <p className="ai-provider-help">Requires a verified saved workspace key. Provider API usage is billed directly by the selected Gemini, Groq or Cloudflare provider. Rexnora AI credits are never reserved or charged. The result is persisted only after the benchmark finishes; a failed or incomplete benchmark cannot qualify a model. No workflow is saved, activated or executed.</p>
   <div className="ai-provider-cards">
    {(() => {
     const gemini = config?.providers.find(provider=>provider.id==="gemini");
     const models = gemini?.qualificationModels?.length
      ? gemini.qualificationModels
      : ["gemini-3.8-flash","gemini-3.5-flash-lite"];
     return <article className="ai-provider-card" key="gemini-model-qualification">
      <div className="ai-provider-card-top">
       <div><h3>Gemini</h3><small>Qualify the configured primary and backup models independently</small></div>
       <span className={"ai-status "+(gemini?.keyVerified?"is-configured":"is-unavailable")}>{gemini?.keyVerified?"Verified key": "Workspace key required"}</span>
      </div>
      <p className="ai-provider-help">Each model is tested separately with the full workflow-generation benchmark. A passing Gemini Lite result is required before it can be used as the same-provider backup.</p>
      <div className="ai-provider-facts">
       {models.map(model=>{
        const key="gemini:"+model;
        const result=qualificationResults[key];
        return <div key={key} className="ai-provider-qualification-model">
         <div><span>{model}</span><strong>{qualifying===key?"Running":result?.eligible?"Qualified":result?.success?"Not qualified":"Not tested"}</strong></div>
         {result?.complete===false&&result.progress&&<small>Progress {result.progress.samplesCompleted}/{result.progress.totalSamples} samples · {result.progress.recoveryCompleted}/{result.progress.totalRecoverySamples} recovery probes{result.waitMs? " · next sample in "+Math.ceil(result.waitMs/1000)+"s":""}</small>}
         {result?.metrics&&<small>Accuracy {percent(result.metrics.taskAccuracy)} · Schema {percent(result.metrics.schemaValidRate)} · Graph {percent(result.metrics.workflowGraphCorrectness)} · Recovery {percent(result.metrics.recoveryRate)} · p95 {fmt(Math.round(result.metrics.p95LatencyMs))} ms · Cost {result.metrics.costPerSuccessfulOperationUsd===null?"unknown":"$"+result.metrics.costPerSuccessfulOperationUsd.toFixed(4)}</small>}
         {qualificationErrors[key]&&<p className="operations-error" role="alert">{qualificationErrors[key]}</p>}
         {result?.providerFailures?.slice(0,3).map((failure,index)=><small key={index}>{failure.model??model}{failure.status?" · HTTP "+failure.status:""}{failure.errorCode?" · "+failure.errorCode:""}</small>)}
         {(result?.reasons?.length??0)>0&&<small>Not eligible: {result!.reasons!.join(", ")}</small>}
         <button onClick={()=>void runQualification("gemini",model)} disabled={gemini?.keyVerified!==true||qualifying!==null||smokeTesting||testing!==null||saving||savingCredential!==null}>
          {qualifying===key?"Running 23 tests…":"Qualify "+model}
         </button>
        </div>;
       })}
      </div>
     </article>;
    })()}
    {(["groq","cloudflare"] as const).map(id=>{
     const result=qualificationResults[id];
     return <article className="ai-provider-card" key={id}>
      <div className="ai-provider-card-top">
       <div><h3>{label(id)}</h3><small>{result?.model??"Configured workspace model"}</small></div>
       <span className={"ai-status "+(result?.eligible?"is-configured":result?.success?"is-unavailable":"is-unavailable")}>
        {qualifying===id?"Running":result?.eligible?"Qualified":result?.success?"Not qualified":"Not tested"}
       </span>
      </div>
      {qualificationErrors[id]&&<p className="operations-error" role="alert">{qualificationErrors[id]}</p>}
      {result?.complete===false&&result.progress&&<p className="ai-provider-help">Qualification progress: {result.progress.samplesCompleted}/{result.progress.totalSamples} samples · {result.progress.recoveryCompleted}/{result.progress.totalRecoverySamples} recovery probes{result.waitMs? " · next sample in "+Math.ceil(result.waitMs/1000)+"s":""}. Progress is saved; retrying resumes this run.</p>}
      {result?.metrics&&<div className="ai-provider-facts">
       <div><span>Task accuracy</span><strong>{percent(result.metrics.taskAccuracy)}</strong></div>
       <div><span>Schema validity</span><strong>{percent(result.metrics.schemaValidRate)}</strong></div>
       <div><span>Graph correctness</span><strong>{percent(result.metrics.workflowGraphCorrectness)}</strong></div>
       <div><span>Recovery success</span><strong>{percent(result.metrics.recoveryRate)}</strong></div>
       <div><span>p95 latency</span><strong>{fmt(Math.round(result.metrics.p95LatencyMs))} ms</strong></div>
       <div><span>Cost / successful run</span><strong>{result.metrics.costPerSuccessfulOperationUsd===null?"Unknown":"$"+result.metrics.costPerSuccessfulOperationUsd.toFixed(4)}</strong></div>
      </div>}
      {result?.providerFailures?.length? <div className="ai-provider-reasons">
       <strong>Provider failures</strong>
       {result.providerFailures.slice(0,5).map((failure,index)=><p key={index}>
        {failure.model??id}{failure.status?" · HTTP "+failure.status:""}{failure.providerParam?" · parameter "+failure.providerParam:""}
        {failure.providerMessageCode?" · "+failure.providerMessageCode:""}{failure.errorCode?" · "+failure.errorCode:""}
        {failure.requestBytes?" · "+fmt(failure.requestBytes)+" bytes":""}{failure.retryAfterMs?" · retry after "+Math.ceil(failure.retryAfterMs/1000)+"s":""}
        {failure.validationIssues?.length?" · "+failure.validationIssues.map(issue=>issue.path+":"+issue.code).join(", "):""}
       </p>)}
      </div>:null}
      {result?.reasons?.length? <p className="ai-provider-reasons">Qualification failed: {result.reasons.join(", ")}</p>:null}
      {result?.success&&<p className="ai-provider-help">{result.sampleCount} Business outcome samples · {result.recoverySampleCount} recovery probes · {result.eligible?"Persisted as eligible for fallback":"Evaluation persisted, but not eligible for fallback"} · Rexnora credits charged: {result.customerCreditsCharged??0}</p>}
      <div className="ai-provider-save-row">
       <span>{result?.success?result.eligible?"This exact provider/model is eligible for workflow-generation fallback.":"This model remains excluded from automatic fallback.": "Verified BYOK key required."}</span>
       <button onClick={()=>void runQualification(id)} disabled={qualifying!==null||smokeTesting||testing!==null||saving||savingCredential!==null}>
        {qualifying===id?"Running 23 tests…":"Run 20-sample qualification"}
       </button>
      </div>
     </article>;
    })}
   </div>
  </section>

  {error&&<p className="operations-error" role="alert">{error}</p>}
  <section className="operations-stats">
   <Metric label="PROVIDER ATTEMPTS" value={fmt(requests)} hint="Recorded provider attempts"/>
   <Metric label="TOKEN USAGE" value={fmt(tokens)} hint="Input + output tokens"/>
   <Metric label="GENERATION CREDITS CHARGED" value={fmt(charged)} hint="Validated workflow generations"/>
   <Metric label="RESERVATIONS RELEASED" value={fmt(rolled)} hint="Failed generations; no charge"/>
   <Metric label="GENERATION ROLLBACK RATE" value={percent(data?.creditRollbackRate??null)} hint="Released ÷ finalized reservations"/>
   <Metric label="AGENT CREDITS CHARGED" value={fmt(data?.agentCreditsCharged??0)} hint="Agent runs charged at start"/>
   <Metric label="PROVIDERS OBSERVED" value={fmt(data?.providers.length??0)} hint="With attempts in this period"/>
  </section>
  {loading&&!data?<p>Loading provider metrics…</p>:<>
   {!data?.providers.length?<section className="operations-panel"><h2>No provider metrics yet</h2><p>Metrics appear after an instrumented workflow generation or agent request.</p></section>:
    data.providers.map(p=><section className="operations-panel provider-health-card" key={p.provider}>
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
    <p>Stored diagnostics are allowlisted aggregate data. Prompts, API keys, credentials, user identifiers, lead information and raw provider responses are excluded.</p>
    <p>Period: {data?.since?new Date(data.since).toLocaleString():"—"} – {data?.until?new Date(data.until).toLocaleString():"—"} · Updated {data?.generatedAt?new Date(data.generatedAt).toLocaleString():"—"}</p>
   </section>
   <p className="operations-footnote">{data?.note}</p>
  </>}
 </main></section></div>;
}
